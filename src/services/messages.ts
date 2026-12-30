import { type Actor, can, type Permission, reachable, requireOwner } from "../auth/actor";
import type { Env } from "../env";
import { badRequest, normalizeAddress, notFound } from "../lib/util";
import { all, first, marks } from "./db";
import type { InlinePartInfo } from "./images";

export type MessageDirection = "in" | "out";
export type AuthorKind = "external" | "owner" | "agent";
export const AUTHOR_KINDS: AuthorKind[] = ["external", "owner", "agent"];
export type MessageStatus = "received" | "draft" | "sending" | "sent" | "delivered" | "bounced" | "failed" | "discarded";
export const MESSAGE_STATUSES: MessageStatus[] = ["received", "draft", "sending", "sent", "delivered", "bounced", "failed", "discarded"];

/** A row of `messages` as stored. */
export interface MessageRow {
  id: string;
  project_id: string;
  direction: MessageDirection;
  status: MessageStatus;
  from_addr: string;
  to_addrs: string;
  envelope_to: string | null;
  subject: string;
  preview: string;
  header_message_id: string | null;
  in_reply_to: string | null;
  thread_id: string;
  author_kind: AuthorKind;
  author_agent_id: string | null;
  author_name: string | null;
  approved_at: string | null;
  template_id: string | null;
  template_name: string | null;
  raw_key: string | null;
  body_key: string | null;
  size: number;
  has_attachments: number;
  provider_id: string | null;
  error: string | null;
  created_at: string;
  sent_at: string | null;
  sending_at: string | null;
}

/** A message in a list: metadata and a text preview, never a body. Storage keys are not exposed. */
export interface MessageSummary {
  id: string;
  project_id: string;
  direction: MessageDirection;
  status: MessageStatus;
  from_addr: string;
  to_addrs: string[];
  envelope_to: string | null;
  subject: string;
  preview: string;
  header_message_id: string | null;
  in_reply_to: string | null;
  thread_id: string;
  author_kind: AuthorKind;
  author_agent_id: string | null;
  author_name: string | null;
  approved_at: string | null;
  template_id: string | null;
  template_name: string | null;
  size: number;
  has_attachments: boolean;
  has_raw: boolean;
  provider_id: string | null;
  error: string | null;
  created_at: string;
  sent_at: string | null;
  /** When the message last moved to 'sending'. */
  sending_at: string | null;
  /**
   * Changes whenever a draft's content, sender or recipients change. Pass it to `approveDraft` so
   * the owner approves exactly the version they looked at. Null when there is no stored body.
   */
  version: string | null;
}

export interface AttachmentInfo {
  filename: string;
  type: string;
  size: number;
}

/**
 * The readable body kept in R2 at `body/<project id>/<message id>.json`. `html` is hostile: render
 * it only in a sandboxed iframe. Inbound bodies have `attachments`; outbound ones may have `variables`.
 */
export interface MessageBody {
  subject: string;
  text: string;
  html: string;
  attachments?: AttachmentInfo[];
  /**
   * Embedded images (Content-ID parts the panel can show), recorded at ingest. Absent on mail
   * received before it was recorded: the panel then asks for every cid: the HTML names.
   */
  inline?: InlinePartInfo[];
  variables?: Record<string, unknown>;
}

export interface DeliveryEventView {
  id: string;
  event: string;
  recipient: string | null;
  reason: string | null;
  code: string | null;
  occurred_at: string;
}

export interface MessageDetail extends MessageSummary {
  /** Null if the body object is missing from R2. */
  body: MessageBody | null;
  /** Outbound only; empty for inbound. */
  delivery_events: DeliveryEventView[];
}

export interface MessageFilter {
  project_id?: string;
  direction?: MessageDirection;
  status?: MessageStatus | MessageStatus[];
  thread_id?: string;
  q?: string;
  /** One whole address: the envelope recipient or an entry of the To list, ignoring case. */
  to?: string;
  /** Only messages the actor wrote: an agent's own drafts and sends, or the owner's. */
  mine?: boolean;
  /** Who wrote it: received mail is "external". */
  author_kind?: AuthorKind;
  limit?: number;
  /** `next_cursor` from the previous page. */
  cursor?: string;
}

export interface MessagePage {
  messages: MessageSummary[];
  /** Null on the last page. */
  next_cursor: string | null;
}

export interface RawMessage {
  message: MessageSummary;
  /** The .eml as received. Single use. */
  raw: ReadableStream;
  size: number;
}

const LIMIT_DEFAULT = 50;
const LIMIT_MAX = 200;
const Q_MAX = 200;

export const bodyKey = (projectId: string, id: string): string => `body/${projectId}/${id}.json`;
export const rawKey = (projectId: string, id: string): string => `raw/${projectId}/${id}.eml`;

/**
 * A message's version: the random file name of its body object. Every draft edit writes a new body
 * object, so the name changes with every edit. The storage key itself is not exposed.
 */
export const versionOf = (key: string | null): string | null =>
  key ? key.slice(key.lastIndexOf("/") + 1).replace(/\.json$/, "") : null;

export function toSummary(row: MessageRow): MessageSummary {
  const { raw_key, body_key, to_addrs, has_attachments, ...rest } = row;
  let to: string[] = [];
  try {
    const parsed = JSON.parse(to_addrs) as unknown;
    if (Array.isArray(parsed)) to = parsed.filter((value): value is string => typeof value === "string");
  } catch {
    // Stored by Kite as JSON; an unreadable value shows as no recipients rather than failing the list.
  }
  return { ...rest, to_addrs: to, has_attachments: has_attachments === 1, has_raw: !!raw_key, version: versionOf(body_key) };
}

/** Permissions that let an agent write mail in a project: a draft or either kind of send. */
const AUTHOR_PERMISSIONS: Permission[] = ["email_draft", "email_send_template", "email_send_free"];

/** Project ids where the agent may write mail, so it may see what it wrote there. */
function authorProjects(actor: Extract<Actor, { kind: "agent" }>): string[] {
  return [...actor.grants].filter(([, grant]) => AUTHOR_PERMISSIONS.some((p) => grant.permissions.has(p))).map(([id]) => id);
}

/**
 * Who may see a message: the owner; an agent with email_read in its project; or the agent that wrote
 * it, while it still holds a draft or send permission there (its own drafts and sent mail, nothing else).
 */
export function canSee(actor: Actor, row: Pick<MessageRow, "project_id" | "author_agent_id">): boolean {
  if (actor.kind === "owner") return true;
  if (can(actor, row.project_id, "email_read")) return true;
  return row.author_agent_id === actor.agentId && AUTHOR_PERMISSIONS.some((p) => can(actor, row.project_id, p));
}

/** The row, if the actor may see it. Anything else is a 404, so agents cannot probe other projects. */
export async function visibleRow(env: Env, actor: Actor, id: string): Promise<MessageRow> {
  const row = typeof id === "string" && id ? await first<MessageRow>(env.DB, "SELECT * FROM messages WHERE id = ?", id) : null;
  if (!row || !canSee(actor, row)) throw notFound("Message");
  return row;
}

export async function readBody(env: Env, key: string | null): Promise<MessageBody | null> {
  if (!key) return null;
  const object = await env.MAIL.get(key);
  return object ? ((await object.json()) as MessageBody) : null;
}

function encodeCursor(row: { created_at: string; id: string }): string {
  return btoa(JSON.stringify([row.created_at, row.id]));
}

function decodeCursor(cursor: string): [string, string] {
  try {
    const value = JSON.parse(atob(cursor)) as unknown;
    if (Array.isArray(value) && value.length === 2 && value.every((part) => typeof part === "string")) {
      return value as [string, string];
    }
  } catch {
    // fall through
  }
  throw badRequest("Not a valid cursor");
}

function readStatuses(value: MessageFilter["status"]): MessageStatus[] {
  const list = Array.isArray(value) ? value : [value];
  for (const status of list) {
    if (!MESSAGE_STATUSES.includes(status as MessageStatus)) throw badRequest(`Unknown status: ${String(status).slice(0, 40)}`);
  }
  return list as MessageStatus[];
}

/** Newest first, paged on (created_at, id). Bodies are never included. */
export async function listMessages(env: Env, actor: Actor, filter: MessageFilter = {}): Promise<MessagePage> {
  const where: string[] = [];
  const args: unknown[] = [];

  if (actor.kind === "agent") {
    const readIds = reachable(actor, "email_read") ?? [];
    const ownIds = authorProjects(actor).filter((id) => !readIds.includes(id));
    if (filter.project_id && !readIds.includes(filter.project_id) && !ownIds.includes(filter.project_id)) {
      throw notFound("Project");
    }
    const scope: string[] = [];
    if (readIds.length) {
      scope.push(`project_id IN (${marks(readIds.length)})`);
      args.push(...readIds);
    }
    if (ownIds.length) {
      scope.push(`(project_id IN (${marks(ownIds.length)}) AND author_agent_id = ?)`);
      args.push(...ownIds, actor.agentId);
    }
    if (!scope.length) return { messages: [], next_cursor: null };
    where.push(`(${scope.join(" OR ")})`);
  }

  if (filter.project_id) {
    where.push("project_id = ?");
    args.push(filter.project_id);
  }
  if (filter.direction !== undefined) {
    if (filter.direction !== "in" && filter.direction !== "out") throw badRequest("direction is in or out");
    where.push("direction = ?");
    args.push(filter.direction);
  }
  if (filter.status !== undefined) {
    const statuses = readStatuses(filter.status);
    if (statuses.length) {
      where.push(`status IN (${marks(statuses.length)})`);
      args.push(...statuses);
    }
  }
  if (filter.author_kind !== undefined) {
    if (!AUTHOR_KINDS.includes(filter.author_kind)) throw badRequest("author_kind is external, owner or agent");
    where.push("author_kind = ?");
    args.push(filter.author_kind);
  }
  if (filter.thread_id) {
    where.push("thread_id = ?");
    args.push(String(filter.thread_id));
  }
  if (filter.mine === true) {
    if (actor.kind === "agent") {
      where.push("author_agent_id = ?");
      args.push(actor.agentId);
    } else {
      where.push("author_kind = 'owner'");
    }
  }
  const q = typeof filter.q === "string" ? filter.q.trim().slice(0, Q_MAX) : "";
  if (q) {
    // instr() rather than LIKE: D1 refuses LIKE patterns past a small length, and instr has no
    // wildcards to escape. lower() folds ASCII only, as LIKE does.
    where.push(
      "(instr(lower(subject), lower(?)) > 0 OR instr(lower(from_addr), lower(?)) > 0 OR instr(lower(to_addrs), lower(?)) > 0 OR instr(lower(preview), lower(?)) > 0 OR instr(lower(coalesce(envelope_to, '')), lower(?)) > 0)",
    );
    args.push(q, q, q, q, q);
  }
  if (filter.to !== undefined) {
    // Refused rather than cut short or ignored when malformed: an exact filter must not match other mail.
    const to = normalizeAddress(filter.to);
    // An unreadable to_addrs counts as no recipients, as in toSummary, instead of failing the list.
    where.push(
      "(lower(envelope_to) = ? OR EXISTS (SELECT 1 FROM json_each(CASE WHEN json_valid(to_addrs) THEN to_addrs ELSE '[]' END) WHERE lower(value) = ?))",
    );
    args.push(to, to);
  }
  if (filter.cursor) {
    const [createdAt, id] = decodeCursor(filter.cursor);
    where.push("(created_at < ? OR (created_at = ? AND id < ?))");
    args.push(createdAt, createdAt, id);
  }

  const requested = Number(filter.limit ?? LIMIT_DEFAULT);
  const limit = Number.isFinite(requested) ? Math.min(Math.max(Math.trunc(requested), 1), LIMIT_MAX) : LIMIT_DEFAULT;
  const rows = await all<MessageRow>(
    env.DB,
    `SELECT * FROM messages ${where.length ? `WHERE ${where.join(" AND ")}` : ""}
     ORDER BY created_at DESC, id DESC LIMIT ?`,
    ...args, limit + 1,
  );
  const page = rows.slice(0, limit);
  return {
    messages: page.map(toSummary),
    next_cursor: rows.length > limit ? encodeCursor(page[page.length - 1]!) : null,
  };
}

export async function getMessage(env: Env, actor: Actor, id: string): Promise<MessageDetail> {
  const row = await visibleRow(env, actor, id);
  const body = await readBody(env, row.body_key);
  const events =
    row.direction === "out"
      ? await all<DeliveryEventView>(
          env.DB,
          "SELECT id, event, recipient, reason, code, occurred_at FROM delivery_events WHERE message_id = ? ORDER BY occurred_at, id",
          row.id,
        )
      : [];
  return { ...toSummary(row), body, delivery_events: events };
}

/** The stored .eml of a received message. Owner, or an agent with email_read. */
export async function getRawMessage(env: Env, actor: Actor, id: string): Promise<RawMessage> {
  const row = await visibleRow(env, actor, id);
  if (!can(actor, row.project_id, "email_read") || !row.raw_key) throw notFound("Raw message");
  const object = await env.MAIL.get(row.raw_key);
  if (!object) throw notFound("Raw message");
  return { message: toSummary(row), raw: object.body, size: object.size };
}

export interface MessageCounts {
  /** Agents' drafts waiting for the owner's approval, across all projects. */
  drafts_pending: number;
}

/** Numbers for the panel's navigation. Owner only. */
export async function countMessages(env: Env, actor: Actor): Promise<MessageCounts> {
  requireOwner(actor);
  const row = await first<{ n: number }>(
    env.DB,
    "SELECT COUNT(*) AS n FROM messages WHERE status = 'draft' AND author_kind = 'agent'",
  );
  return { drafts_pending: row?.n ?? 0 };
}
