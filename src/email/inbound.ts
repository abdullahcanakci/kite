import PostalMime, { type Address as ParsedAddress, type Email } from "postal-mime";
import type { Env } from "../env";
import { htmlToText, newId, normalizeAddress, now, oneLine, previewOf } from "../lib/util";
import { first, marks, run } from "../services/db";
import { inlinePartsOf } from "../services/images";
import { type AttachmentInfo, bodyKey, type MessageBody, rawKey } from "../services/messages";
import { routeFor } from "../services/projects";
import { notify } from "../services/push";

/** Cloudflare's inbound limit. */
export const MAX_INBOUND_BYTES = 25 * 1024 * 1024;
const HEADER_ID_MAX = 998;
const REFERENCES_MAX = 20;
const TO_MAX = 100;

/** A Message-ID as it appears in headers: `<left@right>`, no spaces or extra brackets. */
export const MESSAGE_ID = /^<[^<>\s"]{1,500}@[^<>\s"]{1,400}>$/;

async function sha256OfBytes(...parts: Uint8Array[]): Promise<string> {
  const total = parts.reduce((sum, part) => sum + part.length, 0);
  const joined = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    joined.set(part, offset);
    offset += part.length;
  }
  const digest = await crypto.subtle.digest("SHA-256", joined);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/**
 * The message's own Message-ID, or a stable stand-in for one without: a hash of the raw bytes and
 * the recipient, so a retried delivery dedupes. The stand-in is not `<...>`-shaped and so is never
 * sent back out as In-Reply-To.
 */
async function messageIdOf(parsed: Email, bytes: Uint8Array, recipient: string): Promise<string> {
  const id = oneLine(parsed.messageId ?? "");
  if (id) return id.slice(0, HEADER_ID_MAX);
  return `kite-sha256:${await sha256OfBytes(bytes, new TextEncoder().encode(`\n${recipient}`))}`;
}

/** Message ids from In-Reply-To first, then References (newest last, so we take the last few). */
function referencedIds(parsed: Email): string[] {
  const found = (value: string | undefined) => (value ?? "").match(/<[^<>\s]+>/g) ?? [];
  const inReplyTo = found(parsed.inReplyTo);
  const references = found(parsed.references).slice(-REFERENCES_MAX).reverse();
  return [...new Set([...inReplyTo, ...references])].filter((id) => MESSAGE_ID.test(id)).slice(0, REFERENCES_MAX + 1);
}

function mailboxes(list: ParsedAddress[] | undefined): string[] {
  const out: string[] = [];
  for (const entry of list ?? []) {
    for (const box of entry.group ?? [entry]) {
      if (!box.address) continue;
      try {
        out.push(normalizeAddress(box.address));
      } catch {
        // Unparseable addresses are dropped; the raw message keeps them.
      }
    }
  }
  return [...new Set(out)].slice(0, TO_MAX);
}

function fromAddressOf(parsed: Email, envelopeFrom: string): string {
  return mailboxes(parsed.from ? [parsed.from] : [])[0] ?? oneLine(envelopeFrom).toLowerCase().slice(0, 320);
}

function attachmentsOf(parsed: Email): AttachmentInfo[] {
  return parsed.attachments.map((attachment) => ({
    filename: oneLine(attachment.filename ?? "").slice(0, 255),
    type: oneLine(attachment.mimeType ?? "application/octet-stream").slice(0, 255),
    size:
      typeof attachment.content === "string"
        ? new TextEncoder().encode(attachment.content).length
        : attachment.content.byteLength,
  }));
}

/** The stored message this one answers, matched by Message-ID within the same project. */
async function parentOf(env: Env, projectId: string, ids: string[]): Promise<{ id: string; thread_id: string } | null> {
  if (!ids.length) return null;
  const rows = await env.DB.prepare(
    `SELECT id, thread_id, header_message_id FROM messages
     WHERE project_id = ? AND header_message_id IN (${marks(ids.length)}) ORDER BY created_at DESC`,
  )
    .bind(projectId, ...ids)
    .all<{ id: string; thread_id: string; header_message_id: string }>();
  // Prefer the most specific reference: In-Reply-To, then the latest References entry.
  for (const id of ids) {
    const row = rows.results.find((candidate) => candidate.header_message_id === id);
    if (row) return { id: row.id, thread_id: row.thread_id };
  }
  return null;
}

/**
 * The email() handler. Runs once per envelope recipient and may be retried, so it stores each
 * (Message-ID, recipient) once. Nothing taken from the message is used in a storage key or as SQL.
 */
export async function handleInbound(message: ForwardableEmailMessage, env: Env, ctx?: ExecutionContext): Promise<void> {
  const recipient = oneLine(message.to).toLowerCase();
  const route = await routeFor(env, recipient);
  if (!route) {
    message.setReject("Address not found");
    return;
  }
  if (message.rawSize > MAX_INBOUND_BYTES) {
    message.setReject("Message too large");
    return;
  }

  const bytes = new Uint8Array(await new Response(message.raw).arrayBuffer());
  const parsed = await PostalMime.parse(bytes);
  const headerId = await messageIdOf(parsed, bytes, recipient);

  const existing = await first(
    env.DB,
    "SELECT 1 FROM messages WHERE direction = 'in' AND header_message_id = ? AND envelope_to = ?",
    headerId, recipient,
  );
  if (existing) return;

  const { project, address } = route;
  const id = newId();
  const parent = await parentOf(env, project.id, referencedIds(parsed));
  const subject = oneLine(parsed.subject ?? "").slice(0, 998);
  const html = parsed.html ?? "";
  const text = parsed.text ?? (html ? htmlToText(html) : "");
  const attachments = attachmentsOf(parsed);
  const body: MessageBody = { subject, text, html, attachments, inline: inlinePartsOf(parsed) };
  const to = mailboxes(parsed.to);

  // Objects first, then the row: a failure leaves at worst an orphan object, never a row without its body.
  const raw = rawKey(project.id, id);
  const bodyObject = bodyKey(project.id, id);
  await env.MAIL.put(raw, bytes, { httpMetadata: { contentType: "message/rfc822" } });
  await env.MAIL.put(bodyObject, JSON.stringify(body), { httpMetadata: { contentType: "application/json" } });

  // On an error the objects stay: the insert may have committed before the error was reported, and
  // an orphan object is harmless while a row without its body loses mail.
  const result = await run(
    env.DB,
    `INSERT INTO messages (id, project_id, direction, status, from_addr, to_addrs, envelope_to, subject, preview,
       header_message_id, in_reply_to, thread_id, author_kind, raw_key, body_key, size, has_attachments, created_at)
     VALUES (?, ?, 'in', 'received', ?, ?, ?, ?, ?, ?, ?, ?, 'external', ?, ?, ?, ?, ?)
     ON CONFLICT (header_message_id, envelope_to) WHERE direction = 'in' DO NOTHING`,
    id, project.id, fromAddressOf(parsed, message.from), JSON.stringify(to.length ? to : [recipient]), recipient,
    subject, previewOf(text), headerId, parent?.id ?? null, parent?.thread_id ?? id, raw, bodyObject,
    message.rawSize || bytes.length, attachments.length ? 1 : 0, now(),
  );
  if (result.meta.changes !== 1) {
    // A concurrent run stored this delivery first.
    await env.MAIL.delete([raw, bodyObject]);
    return;
  }

  // Push, after the response; never able to fail or retry this handler. Only a run that stored a row
  // gets here, and of the rows one message makes in a project (one per envelope recipient) only the
  // first notifies.
  const event = { kind: "inbound" as const, projectId: project.id, messageId: id, threadId: parent?.thread_id ?? id, from: fromAddressOf(parsed, message.from), subject };
  const notifyOnce = async () => {
    try {
      const earliest = await first<{ id: string }>(
        env.DB,
        "SELECT id FROM messages WHERE direction = 'in' AND project_id = ? AND header_message_id = ? ORDER BY created_at, id LIMIT 1",
        project.id, headerId,
      );
      if (earliest?.id === id) await notify(env, event);
    } catch {
      // notify() never throws; this guards the lookup.
    }
  };
  if (ctx) ctx.waitUntil(notifyOnce());
  else await notifyOnce();

  if (address.copy_to) {
    try {
      await message.forward(address.copy_to);
    } catch (error) {
      // An unverified destination must not lose the stored message, and must not make the sender retry.
      const reason = error instanceof Error && error.message ? error.message : "unknown error";
      await run(env.DB, "UPDATE messages SET error = ? WHERE id = ?", `Forward to ${address.copy_to} failed: ${oneLine(reason).slice(0, 300)}`, id);
    }
  }
}
