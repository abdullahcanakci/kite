import { type Actor, requireOwner } from "../auth/actor";
import type { Env } from "../env";
import { newId, normalizeAddress, notFound, now, oneLine, sha256Hex, splitAddress } from "../lib/util";
import { all, first, run } from "./db";
import type { MessageStatus } from "./messages";
import { type Defer, notifyLater } from "./push";

export type DeliveryEventKind = "delivered" | "deferred" | "bounced" | "failed" | "rejected" | "complained" | "other";
const KINDS: DeliveryEventKind[] = ["delivered", "deferred", "bounced", "failed", "rejected", "complained"];
const TYPE_PREFIX = "cf.email.sending.message.";

/** A delivery event reduced to what Kite stores. Built by `parseDeliveryEvent`, which never throws. */
export interface ParsedDeliveryEvent {
  eventId: string;
  event: DeliveryEventKind;
  messageId: string | null;
  sender: string | null;
  recipient: string | null;
  subject: string | null;
  domain: string | null;
  reason: string | null;
  code: string | null;
  hardBounce: boolean;
  occurredAt: string;
  payload: string;
}

export interface BouncedAddress {
  project_id: string;
  address: string;
  reason: string | null;
  last_bounced_at: string;
}

const FALLBACK_WINDOW_MS = 24 * 60 * 60 * 1000;
/** Allows for clock differences between the send and the event's timestamp. */
const FALLBACK_SKEW_MS = 10 * 60 * 1000;

/**
 * How bad an outcome is. A message shows its worst outcome across recipients, whatever order the
 * events arrive in: a later 'delivered' for one recipient never hides a bounce for another.
 * 'delivered' therefore means "delivered to at least one recipient, and nothing worse so far".
 */
const RANK: Partial<Record<MessageStatus, number>> = { sent: 1, delivered: 2, failed: 3, bounced: 4 };

const record = (value: unknown): Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : {};

const text = (value: unknown, max = 1000): string | null =>
  typeof value === "string" && value.trim() ? oneLine(value).slice(0, max) : typeof value === "number" ? String(value) : null;

function address(value: unknown): string | null {
  try {
    return typeof value === "string" ? normalizeAddress(value) : null;
  } catch {
    return null;
  }
}

function timestamp(value: unknown): string {
  if (typeof value === "string") {
    const time = Date.parse(value);
    if (!Number.isNaN(time)) return new Date(time).toISOString();
  }
  return now();
}

/** Reads an event tolerantly. Unknown or malformed events become 'other'. */
export async function parseDeliveryEvent(body: unknown): Promise<ParsedDeliveryEvent> {
  let value = body;
  if (typeof value === "string") {
    try {
      value = JSON.parse(value);
    } catch {
      // stays a string: stored as 'other'
    }
  }
  let payloadText: string;
  try {
    payloadText = typeof body === "string" ? body : JSON.stringify(body) ?? "null";
  } catch {
    payloadText = String(body);
  }
  const event = record(value);
  const payload = record(event.payload);
  const delivery = record(payload.delivery);
  const bounce = record(payload.bounce);
  const type = typeof event.type === "string" ? event.type : "";
  const suffix = type.startsWith(TYPE_PREFIX) ? type.slice(TYPE_PREFIX.length) : "";
  const kind = (KINDS as string[]).includes(suffix) ? (suffix as DeliveryEventKind) : "other";
  const eventId = text(payload.eventId, 200) ?? `kite-sha256:${await sha256Hex(payloadText)}`;
  return {
    eventId,
    event: kind,
    messageId: text(payload.messageId, 998),
    sender: address(payload.sender),
    recipient: address(payload.recipient),
    subject: typeof payload.subject === "string" ? oneLine(payload.subject) : null,
    domain: text(record(event.source).domain, 253)?.toLowerCase() ?? null,
    reason:
      text(bounce.reason) ??
      text(record(payload.failure).reason) ??
      text(record(payload.rejection).reason) ??
      text(record(payload.complaint).type) ??
      text(delivery.smtpResponse),
    code: text(delivery.smtpEnhancedStatusCode, 20) ?? text(delivery.smtpStatusCode, 20),
    hardBounce: kind === "bounced" && bounce.type === "hard",
    occurredAt: timestamp(record(event.metadata).eventTimestamp),
    payload: payloadText.slice(0, 64 * 1024),
  };
}

/** The status an event moves a message towards, or null when it only adds to the history. */
function outcomeOf(event: ParsedDeliveryEvent): MessageStatus | null {
  switch (event.event) {
    case "delivered":
      return "delivered";
    case "bounced":
      return event.hardBounce ? "bounced" : null; // a soft bounce is retried by Cloudflare
    case "failed":
    case "rejected":
      return "failed";
    default:
      return null; // deferred, complained, other
  }
}

async function projectOfDomain(env: Env, domain: string | null): Promise<string | null> {
  if (!domain) return null;
  return (await first<{ id: string }>(env.DB, "SELECT id FROM projects WHERE domain = ?", domain))?.id ?? null;
}

/**
 * The sent message an event is about. Whether Cloudflare's `payload.messageId` equals the id
 * `send()` returned (stored as provider_id) is unverified, so both bracketed and bare forms are
 * tried, and failing that the newest matching message (same sender, recipient and subject, sent
 * within the previous 24 hours) in the project of the sending domain.
 */
async function matchMessage(env: Env, event: ParsedDeliveryEvent): Promise<{ id: string; project_id: string } | null> {
  if (event.messageId) {
    const bare = event.messageId.replace(/^<|>$/g, "");
    const found = await first<{ id: string; project_id: string }>(
      env.DB,
      "SELECT id, project_id FROM messages WHERE direction = 'out' AND provider_id IN (?, ?) ORDER BY created_at DESC LIMIT 1",
      bare, `<${bare}>`,
    );
    if (found) return found;
  }
  const projectId = await projectOfDomain(env, event.domain ?? (event.sender ? splitAddress(event.sender).domain : null));
  if (!projectId || !event.sender || !event.recipient || event.subject === null) return null;
  const at = Date.parse(event.occurredAt);
  return first<{ id: string; project_id: string }>(
    env.DB,
    `SELECT id, project_id FROM messages
     WHERE project_id = ? AND direction = 'out' AND from_addr = ? AND subject = ? AND sent_at >= ? AND sent_at <= ?
       AND status IN ('sent', 'delivered', 'bounced', 'failed')
       AND EXISTS (SELECT 1 FROM json_each(messages.to_addrs) WHERE json_each.value = ?)
     ORDER BY sent_at DESC LIMIT 1`,
    projectId, event.sender, event.subject,
    new Date(at - FALLBACK_WINDOW_MS).toISOString(), new Date(at + FALLBACK_SKEW_MS).toISOString(), event.recipient,
  );
}

/**
 * Stores one event and applies it. Idempotent: a repeated event id is not stored again, and the
 * status update and bounce list are re-applied safely, so a retry after a partial failure completes.
 * Throws only on storage errors. When a message first bounces or fails, the owner's devices are
 * notified through `defer` (after the response), or awaited without one; that never throws.
 */
export async function recordDeliveryEvent(env: Env, event: ParsedDeliveryEvent, defer?: Defer): Promise<void> {
  const message = event.event === "other" && !event.messageId ? null : await matchMessage(env, event);
  const projectId = message?.project_id ?? (await projectOfDomain(env, event.domain));
  await run(
    env.DB,
    `INSERT INTO delivery_events (id, event_id, message_id, project_id, event, recipient, reason, code, occurred_at, payload)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (event_id) DO NOTHING`,
    newId(), event.eventId, message?.id ?? null, projectId, event.event, event.recipient, event.reason, event.code,
    event.occurredAt, event.payload,
  );

  const outcome = outcomeOf(event);
  let newlyFailed = false;
  if (message && outcome) {
    const error = outcome === "delivered" ? null : `${event.recipient ?? "A recipient"}: ${event.reason ?? event.event}`;
    const lower = Object.entries(RANK)
      .filter(([, rank]) => rank < RANK[outcome]!)
      .map(([status]) => status);
    // Bounced or failed for the first time: from sent or delivered. A repeated event, or failed
    // turning into bounced, changes the status without a second notification.
    const fresh: string[] = outcome === "delivered" ? [] : lower.filter((status) => status === "sent" || status === "delivered");
    const rest = lower.filter((status) => !fresh.includes(status));
    const update = (statuses: string[]) =>
      run(
        env.DB,
        `UPDATE messages SET status = ?, error = COALESCE(?, error)
         WHERE id = ? AND status IN (${statuses.map(() => "?").join(", ")})`,
        outcome, error, message.id, ...statuses,
      );
    if (fresh.length && (await update(fresh)).meta.changes === 1) newlyFailed = true;
    else if (rest.length) await update(rest);
  }

  const listed = event.hardBounce ? event.reason ?? "hard bounce" : event.event === "complained" ? "complaint" : null;
  if (listed && projectId && event.recipient) {
    await run(
      env.DB,
      `INSERT INTO bounced_addresses (project_id, address, reason, last_bounced_at) VALUES (?, ?, ?, ?)
       ON CONFLICT (project_id, address) DO UPDATE SET
         reason = excluded.reason,
         last_bounced_at = MAX(bounced_addresses.last_bounced_at, excluded.last_bounced_at)`,
      projectId, event.recipient, listed.slice(0, 300), event.occurredAt,
    );
  }

  if (newlyFailed && message) {
    // The status is stored; nothing from here on may make the queue retry this event.
    const row = await first<{ subject: string }>(env.DB, "SELECT subject FROM messages WHERE id = ?", message.id).catch(() => null);
    await notifyLater(
      env,
      { kind: "delivery", projectId: message.project_id, messageId: message.id, status: outcome as "bounced" | "failed", recipient: event.recipient, subject: row?.subject ?? "" },
      defer,
    );
  }
}

/**
 * The queue() consumer. Each message is acked on its own; a malformed or unknown event is stored as
 * 'other' and acked. Only a storage error retries that one message.
 */
export async function handleDeliveryBatch(batch: MessageBatch<unknown>, env: Env, ctx?: ExecutionContext): Promise<void> {
  const defer: Defer | undefined = ctx ? (task) => ctx.waitUntil(task) : undefined;
  for (const message of batch.messages) {
    let event: ParsedDeliveryEvent;
    try {
      event = await parseDeliveryEvent(message.body);
    } catch {
      message.ack(); // parsing is total; this is only a guard
      continue;
    }
    try {
      await recordDeliveryEvent(env, event, defer);
      message.ack();
    } catch {
      message.retry();
    }
  }
}

/** Addresses that hard-bounced or complained. Owner only. */
export async function listBounced(env: Env, actor: Actor, projectId: string): Promise<BouncedAddress[]> {
  requireOwner(actor);
  return all<BouncedAddress>(
    env.DB,
    "SELECT * FROM bounced_addresses WHERE project_id = ? ORDER BY last_bounced_at DESC, address",
    projectId,
  );
}

/** Owner only. Kite then stops warning about the address; Cloudflare's own suppression list is separate. */
export async function clearBounced(env: Env, actor: Actor, projectId: string, address: string): Promise<void> {
  requireOwner(actor);
  const result = await run(
    env.DB,
    "DELETE FROM bounced_addresses WHERE project_id = ? AND address = ?",
    projectId, String(address ?? "").trim().toLowerCase(),
  );
  if (!result.meta.changes) throw notFound("Bounced address");
}
