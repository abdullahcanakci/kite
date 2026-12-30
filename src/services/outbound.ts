import { type Actor, maySendAs, require, requireOwner } from "../auth/actor";
import { MESSAGE_ID } from "../email/inbound";
import { sendMail } from "../email/mailer";
import type { Env } from "../env";
import { AppError, badRequest, conflict, forbidden, htmlToText, newId, normalizeAddress, notFound, now, oneLine, previewOf } from "../lib/util";
import { all, first, marks, run } from "./db";
import { bodyKey, type MessageBody, type MessageRow, type MessageSummary, readBody, toSummary, versionOf, visibleRow } from "./messages";
import { senderAddress } from "./projects";
import { type Defer, notifyLater } from "./push";
import { getTemplate, getTemplateByName, renderTemplate, type Template } from "./templates";

/** One shape for drafts and sends. With a template, subject/text/html are not allowed. */
export interface ComposeInput {
  project_id?: unknown;
  from?: unknown;
  to?: unknown;
  subject?: unknown;
  text?: unknown;
  html?: unknown;
  template_id?: unknown;
  template_name?: unknown;
  variables?: unknown;
  /** Kite id of the message this answers. */
  in_reply_to?: unknown;
}

/** Fields `updateDraft` accepts. The project cannot change. See `updateDraft` for how content is replaced. */
export type DraftUpdate = Omit<ComposeInput, "project_id">;

export interface OutboundResult {
  message: MessageSummary;
  /** E.g. a recipient that bounced or complained before. Never blocks. */
  warnings: string[];
}

/** How long a message must have been 'sending' before the owner may resolve it by hand. */
export const STUCK_AFTER_MS = 10 * 60 * 1000;

const TO_MAX = 50;
const SUBJECT_MAX = 998;
const BODY_MAX_BYTES = 1024 * 1024;

interface Composed {
  projectId: string;
  from: string;
  fromAddressId: string;
  to: string[];
  subject: string;
  text: string;
  html: string;
  template: { id: string; name: string } | null;
  variables: Record<string, unknown> | undefined;
  inReplyTo: MessageRow | null;
}

type Mode = "draft" | "send";

const bytes = (value: string): number => new TextEncoder().encode(value).length;
const isSet = (value: unknown): boolean => value !== undefined && value !== null;

function readTo(value: unknown): string[] {
  const list = typeof value === "string" ? [value] : value;
  if (!Array.isArray(list) || !list.length) throw badRequest("A message needs at least one recipient");
  const to = [...new Set(list.map((address) => normalizeAddress(address)))];
  if (to.length > TO_MAX) throw badRequest(`At most ${TO_MAX} recipients`);
  return to;
}

function readSubject(value: string): string {
  const subject = oneLine(value);
  if (subject.length > SUBJECT_MAX) throw badRequest(`The subject can be at most ${SUBJECT_MAX} characters`);
  return subject;
}

function readText(value: unknown, part: string): string {
  if (!isSet(value)) return "";
  if (typeof value !== "string") throw badRequest(`The ${part} must be text`);
  return value;
}

function readVariables(value: unknown): Record<string, unknown> {
  if (!isSet(value)) return {};
  if (typeof value !== "object" || Array.isArray(value)) throw badRequest("variables must map names to values");
  return value as Record<string, unknown>;
}

/** The actor may use a template only with templates_read; getTemplate* checks that. */
async function loadTemplate(env: Env, actor: Actor, projectId: string, input: ComposeInput): Promise<Template> {
  if (isSet(input.template_id) && isSet(input.template_name)) throw badRequest("Give template_id or template_name, not both");
  return isSet(input.template_id)
    ? getTemplate(env, actor, projectId, String(input.template_id))
    : getTemplateByName(env, actor, projectId, String(input.template_name));
}

/** Who may compose here, checked before anything about the project is looked up, so agents cannot probe. */
function checkPermission(actor: Actor, projectId: string, mode: Mode, withTemplate: boolean): void {
  if (mode === "draft") {
    require(actor, projectId, "email_draft");
    if (withTemplate) require(actor, projectId, "templates_read");
    return;
  }
  if (withTemplate) require(actor, projectId, "email_send_template", "templates_read");
  else require(actor, projectId, "email_send_free");
}

async function resolveSender(env: Env, actor: Actor, projectId: string, from: string) {
  const address = await senderAddress(env, projectId, from);
  if (!address) throw badRequest(`${from} is not an address of this project that can send`);
  if (!maySendAs(actor, projectId, address.id)) throw forbidden(`This agent may not send as ${from}`);
  return address;
}

/** Validates and renders a message. Throws before anything is stored. */
async function compose(env: Env, actor: Actor, input: ComposeInput, mode: Mode): Promise<Composed> {
  if (typeof input.project_id !== "string" || !input.project_id) throw badRequest("A message needs a project_id");
  const projectId = input.project_id;
  const withTemplate = isSet(input.template_id) || isSet(input.template_name);
  checkPermission(actor, projectId, mode, withTemplate);

  const inReplyTo = isSet(input.in_reply_to) ? await visibleRow(env, actor, String(input.in_reply_to)) : null;
  if (inReplyTo && inReplyTo.project_id !== projectId) throw badRequest("in_reply_to must be a message of the same project");

  const to = readTo(input.to);
  let subject: string;
  let text: string;
  let html: string;
  let template: Composed["template"] = null;
  let variables: Record<string, unknown> | undefined;
  let defaultSender: string | null = null;

  if (withTemplate) {
    if (isSet(input.subject) || isSet(input.text) || isSet(input.html)) {
      throw badRequest("With a template, give variables instead of subject, text or html");
    }
    const found = await loadTemplate(env, actor, projectId, input);
    variables = readVariables(input.variables);
    const rendered = renderTemplate(found, variables);
    ({ subject, text, html } = rendered);
    template = { id: found.id, name: found.name };
    defaultSender = found.default_sender;
  } else {
    if (isSet(input.variables)) throw badRequest("variables are only used with a template");
    html = readText(input.html, "html body");
    text = readText(input.text, "text body");
    if (!html.trim() && !text.trim()) throw badRequest("A message needs a text or an html body");
    if (!text.trim()) text = htmlToText(html);
    const given = isSet(input.subject) ? readText(input.subject, "subject") : "";
    subject = given || (inReplyTo ? replySubject(inReplyTo.subject) : "");
    if (!oneLine(subject)) throw badRequest("A message needs a subject");
  }
  subject = readSubject(subject);
  if (!subject) throw badRequest("A message needs a subject");
  if (bytes(text) + bytes(html) > BODY_MAX_BYTES) {
    throw new AppError(413, "too_large", `The message body can be at most ${BODY_MAX_BYTES / 1024} KB`);
  }

  const fromValue = isSet(input.from) ? input.from : defaultSender;
  if (!isSet(fromValue)) throw badRequest("A message needs a from address");
  const from = normalizeAddress(fromValue);
  const address = await resolveSender(env, actor, projectId, from);

  return { projectId, from, fromAddressId: address.id, to, subject, text, html, template, variables, inReplyTo };
}

function replySubject(original: string): string {
  const subject = oneLine(original);
  return /^re:/i.test(subject) ? subject : `Re: ${subject}`.trim();
}

function author(actor: Actor): { kind: "owner" | "agent"; agentId: string | null; name: string } {
  return actor.kind === "owner"
    ? { kind: "owner", agentId: null, name: actor.email }
    : { kind: "agent", agentId: actor.agentId, name: actor.name };
}

function bodyOf(message: Composed): MessageBody {
  return {
    subject: message.subject,
    text: message.text,
    html: message.html,
    ...(message.variables ? { variables: message.variables } : {}),
  };
}

/** A row read again after a write. It can have been deleted in between, which is the usual 404. */
async function rowById(env: Env, id: string): Promise<MessageRow> {
  const row = await first<MessageRow>(env.DB, "SELECT * FROM messages WHERE id = ?", id);
  if (!row) throw notFound("Message");
  return row;
}

/** Warns about recipients that bounced or complained before. */
async function warningsFor(env: Env, projectId: string, to: string[]): Promise<string[]> {
  if (!to.length) return [];
  const rows = await all<{ address: string; reason: string | null }>(
    env.DB,
    `SELECT address, reason FROM bounced_addresses WHERE project_id = ? AND address IN (${marks(to.length)}) ORDER BY address`,
    projectId, ...to,
  );
  return rows.map((row) =>
    `${row.address} bounced before${row.reason ? ` (${oneLine(row.reason).slice(0, 200)})` : ""}; the message may not arrive`,
  );
}

async function result(env: Env, id: string): Promise<OutboundResult> {
  return resultOf(env, await rowById(env, id));
}

async function resultOf(env: Env, row: MessageRow): Promise<OutboundResult> {
  return { message: toSummary(row), warnings: await warningsFor(env, row.project_id, toSummary(row).to_addrs) };
}

async function insertMessage(env: Env, actor: Actor, message: Composed, status: "draft" | "sending"): Promise<string> {
  const id = newId();
  const key = bodyKey(message.projectId, id);
  const who = author(actor);
  const time = now();
  // Body first: a row never points at a missing object.
  await env.MAIL.put(key, JSON.stringify(bodyOf(message)), { httpMetadata: { contentType: "application/json" } });
  await run(
    env.DB,
    `INSERT INTO messages (id, project_id, direction, status, from_addr, to_addrs, subject, preview, in_reply_to, thread_id,
       author_kind, author_agent_id, author_name, template_id, template_name, body_key, size, created_at, sending_at)
     VALUES (?, ?, 'out', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    id, message.projectId, status, message.from, JSON.stringify(message.to), message.subject, previewOf(message.text),
    message.inReplyTo?.id ?? null, message.inReplyTo?.thread_id ?? id, who.kind, who.agentId, who.name,
    message.template?.id ?? null, message.template?.name ?? null, key, bytes(message.text) + bytes(message.html), time,
    status === "sending" ? time : null,
  );
  return id;
}

/**
 * Threading headers for a reply, only from a well-formed stored Message-ID. Nothing else is ever
 * set. None when the original was deleted: the reply still goes out, unthreaded for the recipient.
 */
async function threadHeaders(env: Env, row: MessageRow): Promise<Record<string, string>> {
  if (!row.in_reply_to) return {};
  const original = await first<{ header_message_id: string | null }>(
    env.DB,
    "SELECT header_message_id FROM messages WHERE id = ? AND project_id = ?",
    row.in_reply_to, row.project_id,
  );
  const id = original?.header_message_id;
  return id && MESSAGE_ID.test(id) ? { "In-Reply-To": id, References: id } : {};
}

/** A draft can be old: the sender must still exist and be able to send when it goes out. */
async function checkSenderStillValid(env: Env, row: MessageRow): Promise<void> {
  if (!(await senderAddress(env, row.project_id, row.from_addr))) {
    throw conflict(`${row.from_addr} can no longer send for this project. Edit the message and choose another sender.`);
  }
}

/**
 * Sends a row the caller has just moved to 'sending' (the move is the guard against sending twice).
 * Only a failure of the send itself marks the message 'failed': if Cloudflare accepted it and a later
 * write failed, the row stays 'sending' rather than inviting a second send.
 */
async function deliver(env: Env, id: string): Promise<OutboundResult> {
  const row = await rowById(env, id);
  let sendError: AppError | null = null;
  let providerId = "";
  try {
    const body = await readBody(env, row.body_key);
    if (!body) throw new AppError(502, "body_missing", "The stored message body is missing");
    const sent = await sendMail(env, {
      from: row.from_addr,
      to: toSummary(row).to_addrs,
      subject: row.subject,
      text: body.text,
      html: body.html,
      headers: await threadHeaders(env, row),
    });
    providerId = sent.providerId;
  } catch (error) {
    sendError = error instanceof AppError ? error : new AppError(502, "send_failed", "The message could not be sent");
  }
  // RETURNING, not a second read: once it is no longer 'sending' the message can be deleted, and a
  // caller told "not found" about mail that went out might send it again.
  let settled: MessageRow | null;
  if (sendError) {
    settled = await first<MessageRow>(
      env.DB,
      "UPDATE messages SET status = 'failed', error = ? WHERE id = ? AND status = 'sending' RETURNING *",
      sendError.message, id,
    );
  } else {
    // Cloudflare's id looks like a Message-ID locally; if it is one, replies to this message thread (unverified).
    const headerId = MESSAGE_ID.test(providerId) ? providerId : null;
    settled = await first<MessageRow>(
      env.DB,
      `UPDATE messages SET status = 'sent', provider_id = ?, header_message_id = ?, sent_at = ?, error = NULL
       WHERE id = ? AND status = 'sending' RETURNING *`,
      providerId || null, headerId, now(), id,
    );
  }
  return resultOf(env, settled ?? (await rowById(env, id)));
}

/**
 * An agent's or the owner's draft. Needs email_draft (and templates_read with a template). An agent's
 * draft notifies the owner's devices, through `defer` (after the response) or awaited without one;
 * that never throws.
 */
export async function createDraft(env: Env, actor: Actor, input: ComposeInput, defer?: Defer): Promise<OutboundResult> {
  const message = await compose(env, actor, input, "draft");
  const id = await insertMessage(env, actor, message, "draft");
  if (actor.kind === "agent") {
    await notifyLater(env, { kind: "drafts", projectId: message.projectId, messageId: id, agentName: actor.name, subject: message.subject }, defer);
  }
  return result(env, id);
}

/** A draft the actor may change: the owner any, an agent only its own while it holds email_draft. */
async function ownDraft(env: Env, actor: Actor, id: string): Promise<MessageRow> {
  const row = await visibleRow(env, actor, id);
  if (row.direction !== "out") throw conflict("Only outgoing drafts can be changed");
  if (actor.kind === "agent") {
    require(actor, row.project_id, "email_draft");
    if (row.author_agent_id !== actor.agentId) throw forbidden("An agent can change only its own drafts");
  }
  if (row.status !== "draft") throw conflict(`This message is ${row.status}, not a draft`);
  return row;
}

/**
 * Changes a draft. from, to and in_reply_to default to the draft's own. Content (template_id,
 * template_name, variables, subject, text, html) is replaced as a group: give none to keep it, or
 * give any to replace it all. Variables alone re-render the draft's current template. A draft whose
 * original was deleted stays editable, and stays in its thread.
 */
export async function updateDraft(env: Env, actor: Actor, id: string, input: DraftUpdate): Promise<OutboundResult> {
  const row = await ownDraft(env, actor, id);
  const stored = await readBody(env, row.body_key);
  const contentGiven = ["template_id", "template_name", "subject", "text", "html"].some((key) =>
    isSet((input as Record<string, unknown>)[key]),
  );
  let content: Partial<ComposeInput>;
  if (contentGiven) {
    content = { template_id: input.template_id, template_name: input.template_name, variables: input.variables, subject: input.subject, text: input.text, html: input.html };
  } else if (row.template_id) {
    content = { template_id: row.template_id, variables: isSet(input.variables) ? input.variables : stored?.variables ?? {} };
  } else if (isSet(input.variables)) {
    throw badRequest("variables are only used with a template");
  } else {
    content = { subject: row.subject, text: stored?.text ?? "", html: stored?.html ?? "" };
  }
  const target = isSet(input.in_reply_to) ? input.in_reply_to : row.in_reply_to;
  const targetGone =
    row.in_reply_to !== null && target === row.in_reply_to && !(await first(env.DB, "SELECT 1 FROM messages WHERE id = ?", row.in_reply_to));
  const message = await compose(
    env,
    actor,
    {
      project_id: row.project_id,
      from: isSet(input.from) ? input.from : row.from_addr,
      to: isSet(input.to) ? input.to : toSummary(row).to_addrs,
      in_reply_to: targetGone ? null : target,
      ...content,
    },
    "draft",
  );
  // The edited body goes to a new object and the row switches to it in the same guarded UPDATE, so
  // an approval racing this edit sends either the old version or the new one, never a mix.
  const newKey = bodyKey(row.project_id, newId());
  await env.MAIL.put(newKey, JSON.stringify(bodyOf(message)), { httpMetadata: { contentType: "application/json" } });
  const updated = await run(
    env.DB,
    `UPDATE messages SET from_addr = ?, to_addrs = ?, subject = ?, preview = ?, in_reply_to = ?, thread_id = ?,
       template_id = ?, template_name = ?, body_key = ?, size = ?
     WHERE id = ? AND status = 'draft' AND body_key IS ?`,
    message.from, JSON.stringify(message.to), message.subject, previewOf(message.text),
    targetGone ? row.in_reply_to : (message.inReplyTo?.id ?? null),
    targetGone ? row.thread_id : (message.inReplyTo?.thread_id ?? row.id),
    message.template?.id ?? null, message.template?.name ?? null,
    newKey, bytes(message.text) + bytes(message.html), id, row.body_key,
  );
  if (!updated.meta.changes) {
    await env.MAIL.delete(newKey);
    throw conflict("This draft was sent, discarded, deleted or edited meanwhile");
  }
  if (row.body_key) await env.MAIL.delete(row.body_key);
  return result(env, id);
}

export async function discardDraft(env: Env, actor: Actor, id: string): Promise<OutboundResult> {
  await ownDraft(env, actor, id);
  const updated = await run(env.DB, "UPDATE messages SET status = 'discarded' WHERE id = ? AND status = 'draft'", id);
  if (!updated.meta.changes) throw conflict("This draft was sent or discarded meanwhile");
  return result(env, id);
}

const draftChanged = () =>
  new AppError(409, "draft_changed", "This draft changed since you opened it. Review it again before approving.");

/**
 * Owner only: the one way a draft goes out. A second approval of the same draft is a conflict and sends nothing.
 * With `expected_version` (the `version` the owner was shown), a draft edited since then is refused
 * with 409 draft_changed and nothing is sent; the check is part of the claiming UPDATE, so an edit
 * racing the approval cannot slip in between.
 */
export async function approveDraft(
  env: Env,
  actor: Actor,
  id: string,
  options: { expected_version?: string } = {},
): Promise<OutboundResult> {
  requireOwner(actor);
  const row = await visibleRow(env, actor, id);
  if (row.direction !== "out" || row.status !== "draft") throw conflict(`This message is ${row.status}, not a draft`);
  const expected = options.expected_version;
  if (expected !== undefined && expected !== versionOf(row.body_key)) throw draftChanged();
  await checkSenderStillValid(env, row);
  const time = now();
  const claimed =
    expected === undefined
      ? await run(
          env.DB,
          "UPDATE messages SET status = 'sending', approved_at = ?, sending_at = ? WHERE id = ? AND status = 'draft'",
          time, time, id,
        )
      : await run(
          env.DB,
          "UPDATE messages SET status = 'sending', approved_at = ?, sending_at = ? WHERE id = ? AND status = 'draft' AND body_key IS ?",
          time, time, id, row.body_key,
        );
  if (claimed.meta.changes !== 1) {
    const current = await rowById(env, id);
    if (expected !== undefined && current.status === "draft") throw draftChanged();
    throw conflict("This draft is already being sent");
  }
  return deliver(env, id);
}

/**
 * Sends at once. The owner always may; an agent needs email_send_template (+ templates_read) with a
 * template, or email_send_free without. Draft permission alone is not enough.
 * A failed send is returned with status 'failed' and `error`, not thrown.
 */
export async function sendNow(env: Env, actor: Actor, input: ComposeInput): Promise<OutboundResult> {
  const message = await compose(env, actor, input, "send");
  return deliver(env, await insertMessage(env, actor, message, "sending"));
}

/**
 * Owner only. Resends a message whose send itself failed (Cloudflare never accepted it). A message
 * Cloudflare accepted and later reported as failed is not retried here, so nobody gets it twice.
 */
export async function retryFailed(env: Env, actor: Actor, id: string): Promise<OutboundResult> {
  requireOwner(actor);
  const row = await visibleRow(env, actor, id);
  if (row.direction !== "out" || row.status !== "failed") throw conflict(`This message is ${row.status}, not failed`);
  if (row.provider_id) throw conflict("Cloudflare accepted this message; it failed in delivery and is not resent");
  await checkSenderStillValid(env, row);
  const claimed = await run(
    env.DB,
    "UPDATE messages SET status = 'sending', error = NULL, sending_at = ? WHERE id = ? AND status = 'failed' AND provider_id IS NULL",
    now(), id,
  );
  if (claimed.meta.changes !== 1) throw conflict("This message is already being sent");
  return deliver(env, id);
}

/**
 * Owner only. Settles a message left in 'sending' (the Worker stopped mid-send, so Kite does not
 * know whether Cloudflare accepted it). Allowed only once it has been sending for STUCK_AFTER_MS,
 * checked in the UPDATE itself, so a send still in flight is never touched.
 * 'sent' records it as sent now. 'failed' makes it retryable with `retryFailed` (provider_id stays
 * NULL); the owner should check the recipient did not get it first.
 */
export async function resolveStuck(
  env: Env,
  actor: Actor,
  id: string,
  outcome: "sent" | "failed",
): Promise<OutboundResult> {
  requireOwner(actor);
  if (outcome !== "sent" && outcome !== "failed") throw badRequest("outcome is sent or failed");
  const row = await visibleRow(env, actor, id);
  if (row.direction !== "out" || row.status !== "sending") throw conflict(`This message is ${row.status}, not sending`);
  const time = now();
  const cutoff = new Date(Date.now() - STUCK_AFTER_MS).toISOString();
  // Rows written before sending_at existed fall back to the latest time they could have started sending.
  const since = "COALESCE(sending_at, approved_at, created_at)";
  const updated =
    outcome === "sent"
      ? await run(
          env.DB,
          `UPDATE messages SET status = 'sent', sent_at = ?, error = NULL WHERE id = ? AND status = 'sending' AND ${since} < ?`,
          time, id, cutoff,
        )
      : await run(
          env.DB,
          `UPDATE messages SET status = 'failed', error = ? WHERE id = ? AND status = 'sending' AND provider_id IS NULL AND ${since} < ?`,
          "Marked as failed by the owner after the send did not finish", id, cutoff,
        );
  if (!updated.meta.changes) {
    const current = await rowById(env, id);
    if (current.status !== "sending") throw conflict(`This message is ${current.status}, not sending`);
    if (outcome === "failed" && current.provider_id) throw conflict("Cloudflare accepted this message; it cannot be marked failed");
    throw conflict(`A message can be resolved only after it has been sending for ${STUCK_AFTER_MS / 60000} minutes`);
  }
  return result(env, id);
}
