import { type Actor, requireOwner } from "../auth/actor";
import type { Env } from "../env";
import { AppError, badRequest, conflict, newId, notFound, now } from "../lib/util";
import {
  b64urlEncode,
  buildPushRequest,
  checkEndpoint,
  deliver,
  type Fetcher,
  parsePushKeys,
  parseVapidKey,
  type PushOptions,
  validVapidSubject,
  type VapidKey,
} from "../lib/webpush";
import { all, first, run } from "./db";

/*
 * Web Push to the owner's devices: new inbound mail, an agent draft waiting for approval, and an
 * outbound message that bounced or failed. The owner can mute a project: then none of its events
 * push, on any device.
 *
 * A push reaches a device outside Cloudflare Access: it keeps arriving after the device's Access
 * session ends. So only the owner (through Access, on /api) can add a device, every device is listed
 * with a Remove action, a device can hide sender and subject, and a subscription the push service
 * reports gone (404/410) is deleted at once. Notifications carry extracted text only, never message
 * HTML, cut to a few dozen characters. There is no MCP tool: agents have no path to any of this
 * (list_projects shows them only whether a project is muted).
 *
 * Sending is best-effort and never throws: `notify` is called from the email and queue handlers and
 * from draft creation, and a push failure must not fail, delay or retry any of them.
 */

export type PushEventKind = "inbound" | "drafts" | "delivery";
export const PUSH_EVENT_KINDS: PushEventKind[] = ["inbound", "drafts", "delivery"];

export interface PushAvailability {
  available: boolean;
  /** Names of the missing or invalid settings. Never their values. */
  missing: string[];
}

export interface PushSubscriptionView {
  id: string;
  /** The push service URL, so the panel can tell which row is the device it runs on. */
  endpoint: string;
  /** Which push service, from the endpoint's host: "Google", "Mozilla", "Apple", "Microsoft". */
  service: string;
  label: string;
  events: Record<PushEventKind, boolean>;
  hide_details: boolean;
  created_at: string;
  last_success_at: string | null;
  last_error: string | null;
  failure_count: number;
}

export interface PushStatus extends PushAvailability {
  /** The VAPID public key (base64url) for `PushManager.subscribe`; absent when unavailable. */
  public_key?: string;
  subscriptions: PushSubscriptionView[];
}

export interface PushTestResult {
  delivered: boolean;
  /** True when the push service said the subscription is gone and Kite deleted it. */
  removed: boolean;
  error: string | null;
}

/** Something that happened, for `notify`. Text fields are cleaned and cut here, not by callers. */
export type PushEvent =
  | { kind: "inbound"; projectId: string; messageId: string; threadId: string; from: string; subject: string }
  | { kind: "drafts"; projectId: string; messageId: string; agentName: string; subject: string }
  | { kind: "delivery"; projectId: string; messageId: string; status: "bounced" | "failed"; recipient: string | null; subject: string };

/** What the service worker gets (public/sw.js reads exactly these fields). */
export interface PushPayload {
  v: 1;
  title: string;
  body: string;
  /** Notifications with the same tag replace each other on the device. */
  tag: string;
  /** Which panel page a tap opens; the service worker builds the path from these two values only. */
  open?: { view: "inbox" | "drafts" | "sent"; id: string };
}

/** Runs a promise after the response, as `ctx.waitUntil` does. */
export type Defer = (promise: Promise<unknown>) => void;

export interface PushDeps {
  fetcher?: Fetcher;
  timeoutMs?: number;
}

/** A device limit, and the most devices one event is sent to. One owner has a handful. */
export const MAX_SUBSCRIPTIONS = 20;
const LABEL_MAX = 60;
const TITLE_MAX = 80;
const BODY_MAX = 140;
const PROJECT_MAX = 40;

const TTL: Record<PushEventKind | "test", number> = {
  inbound: 24 * 60 * 60,
  drafts: 3 * 24 * 60 * 60,
  delivery: 24 * 60 * 60,
  test: 5 * 60,
};

interface Vapid {
  key: VapidKey;
  subject: string;
}

function vapidOf(env: Env): { vapid: Vapid | null; missing: string[] } {
  const missing: string[] = [];
  const key = parseVapidKey(env.VAPID_PRIVATE_KEY);
  if (!key) missing.push("VAPID_PRIVATE_KEY");
  if (!validVapidSubject(env.VAPID_SUBJECT)) missing.push("VAPID_SUBJECT");
  return { vapid: key && !missing.length ? { key, subject: env.VAPID_SUBJECT! } : null, missing };
}

interface SubscriptionRow {
  id: string;
  endpoint: string;
  p256dh: string;
  auth: string;
  label: string;
  notify_inbound: number;
  notify_drafts: number;
  notify_delivery: number;
  hide_details: number;
  created_at: string;
  last_success_at: string | null;
  last_error: string | null;
  failure_count: number;
}

const COLUMN: Record<PushEventKind, "notify_inbound" | "notify_drafts" | "notify_delivery"> = {
  inbound: "notify_inbound",
  drafts: "notify_drafts",
  delivery: "notify_delivery",
};

function serviceOf(endpoint: string): string {
  const host = new URL(endpoint).hostname;
  if (host === "fcm.googleapis.com") return "Google";
  if (host.endsWith(".mozilla.com")) return "Mozilla";
  if (host.endsWith(".apple.com")) return "Apple";
  if (host.endsWith(".windows.com")) return "Microsoft";
  return host;
}

function toView(row: SubscriptionRow): PushSubscriptionView {
  return {
    id: row.id,
    endpoint: row.endpoint,
    service: serviceOf(row.endpoint),
    label: row.label,
    events: { inbound: !!row.notify_inbound, drafts: !!row.notify_drafts, delivery: !!row.notify_delivery },
    hide_details: !!row.hide_details,
    created_at: row.created_at,
    last_success_at: row.last_success_at,
    last_error: row.last_error,
    failure_count: row.failure_count,
  };
}

/**
 * Text for a lock screen: one line, no control or bidirectional-override characters (which could
 * make a subject read as something else), cut to `max` characters.
 */
export function cleanText(value: unknown, max: number): string {
  const text = String(value ?? "")
    .replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  const chars = [...text];
  return chars.length > max ? `${chars.slice(0, max - 1).join("").trimEnd()}…` : text;
}

async function listRows(env: Env): Promise<SubscriptionRow[]> {
  return all<SubscriptionRow>(env.DB, "SELECT * FROM push_subscriptions ORDER BY created_at");
}

async function rowOf(env: Env, id: string): Promise<SubscriptionRow> {
  const row = await first<SubscriptionRow>(env.DB, "SELECT * FROM push_subscriptions WHERE id = ?", String(id ?? ""));
  if (!row) throw notFound("Device");
  return row;
}

// ---- Owner

export function pushAvailability(env: Env, actor: Actor): PushAvailability {
  requireOwner(actor);
  const { missing } = vapidOf(env);
  return { available: missing.length === 0, missing };
}

export async function pushStatus(env: Env, actor: Actor): Promise<PushStatus> {
  requireOwner(actor);
  const { vapid, missing } = vapidOf(env);
  const subscriptions = (await listRows(env)).map(toView);
  return vapid ? { available: true, missing, public_key: vapid.key.publicKey, subscriptions } : { available: false, missing, subscriptions };
}

export interface SubscribeInput {
  /** `PushSubscription.toJSON()` from the browser. */
  subscription?: { endpoint?: unknown; keys?: { p256dh?: unknown; auth?: unknown } };
  /** The endpoint this one replaces (`pushsubscriptionchange`): that row is updated, keeping its settings. */
  old_endpoint?: unknown;
  label?: unknown;
  events?: unknown;
  hide_details?: unknown;
}

export interface UpdateSubscriptionInput {
  label?: unknown;
  events?: unknown;
  hide_details?: unknown;
}

function parseLabel(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string") throw badRequest("label must be text");
  return cleanText(value, LABEL_MAX);
}

function parseEvents(value: unknown): Partial<Record<PushEventKind, boolean>> {
  if (value === undefined) return {};
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw badRequest("events must be an object of true/false");
  const out: Partial<Record<PushEventKind, boolean>> = {};
  for (const [name, flag] of Object.entries(value)) {
    if (!(PUSH_EVENT_KINDS as string[]).includes(name)) throw badRequest(`Unknown event: ${name.slice(0, 40)}`);
    if (typeof flag !== "boolean") throw badRequest(`events.${name} must be true or false`);
    out[name as PushEventKind] = flag;
  }
  return out;
}

function parseFlag(value: unknown, name: string): boolean | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "boolean") throw badRequest(`${name} must be true or false`);
  return value;
}

const flagOrNull = (value: boolean | undefined) => (value === undefined ? null : value ? 1 : 0);

/**
 * Adds this device, or updates it when its endpoint is already known (a re-subscribe keeps the
 * device's settings unless new ones are given). Needs the push feature to be configured: a
 * subscription made with another server key could never receive anything.
 */
export async function subscribePush(env: Env, actor: Actor, input: SubscribeInput): Promise<PushSubscriptionView> {
  requireOwner(actor);
  if (!vapidOf(env).vapid) throw new AppError(409, "push_unavailable", "Push notifications are not set up on this Worker");
  const sub = input?.subscription;
  if (typeof sub !== "object" || sub === null) throw badRequest("Give the browser's push subscription");
  let endpoint: string;
  try {
    endpoint = checkEndpoint(sub.endpoint).href;
  } catch (error) {
    throw badRequest(`Push subscription refused: ${(error as Error).message}`);
  }
  const p256dh = sub.keys?.p256dh;
  const auth = sub.keys?.auth;
  if (typeof p256dh !== "string" || typeof auth !== "string" || p256dh.length > 200 || auth.length > 100) {
    throw badRequest("Push subscription refused: keys.p256dh and keys.auth are required");
  }
  try {
    await parsePushKeys({ p256dh, auth });
  } catch (error) {
    throw badRequest(`Push subscription refused: ${(error as Error).message}`);
  }
  const label = parseLabel(input.label);
  const events = parseEvents(input.events);
  const hide = parseFlag(input.hide_details, "hide_details");

  // pushsubscriptionchange: the browser replaced the endpoint; move the old row over to it.
  if (typeof input.old_endpoint === "string" && input.old_endpoint !== endpoint) {
    const old = await first<{ id: string }>(env.DB, "SELECT id FROM push_subscriptions WHERE endpoint = ?", input.old_endpoint);
    const taken = await first<{ id: string }>(env.DB, "SELECT id FROM push_subscriptions WHERE endpoint = ?", endpoint);
    if (old && !taken) {
      await run(
        env.DB,
        "UPDATE push_subscriptions SET endpoint = ?, p256dh = ?, auth = ?, failure_count = 0, last_error = NULL WHERE id = ?",
        endpoint, p256dh, auth, old.id,
      );
    }
  }

  const existing = await first<{ id: string }>(env.DB, "SELECT id FROM push_subscriptions WHERE endpoint = ?", endpoint);
  if (!existing) {
    const count = await first<{ n: number }>(env.DB, "SELECT COUNT(*) AS n FROM push_subscriptions");
    if ((count?.n ?? 0) >= MAX_SUBSCRIPTIONS) throw conflict(`Kite keeps at most ${MAX_SUBSCRIPTIONS} devices. Remove one first.`);
  }
  await run(
    env.DB,
    `INSERT INTO push_subscriptions (id, endpoint, p256dh, auth, label, notify_inbound, notify_drafts, notify_delivery, hide_details, created_at)
     VALUES (?, ?, ?, ?, COALESCE(?, ''), COALESCE(?, 1), COALESCE(?, 1), COALESCE(?, 1), COALESCE(?, 0), ?)
     ON CONFLICT (endpoint) DO UPDATE SET
       p256dh = excluded.p256dh,
       auth = excluded.auth,
       label = COALESCE(?, push_subscriptions.label),
       notify_inbound = COALESCE(?, push_subscriptions.notify_inbound),
       notify_drafts = COALESCE(?, push_subscriptions.notify_drafts),
       notify_delivery = COALESCE(?, push_subscriptions.notify_delivery),
       hide_details = COALESCE(?, push_subscriptions.hide_details),
       failure_count = 0,
       last_error = NULL`,
    newId(), endpoint, p256dh, auth, label ?? null, flagOrNull(events.inbound), flagOrNull(events.drafts), flagOrNull(events.delivery),
    flagOrNull(hide), now(),
    label ?? null, flagOrNull(events.inbound), flagOrNull(events.drafts), flagOrNull(events.delivery), flagOrNull(hide),
  );
  return toView((await first<SubscriptionRow>(env.DB, "SELECT * FROM push_subscriptions WHERE endpoint = ?", endpoint))!);
}

export async function updatePushSubscription(env: Env, actor: Actor, id: string, input: UpdateSubscriptionInput): Promise<PushSubscriptionView> {
  requireOwner(actor);
  const row = await rowOf(env, id);
  const label = parseLabel(input?.label);
  const events = parseEvents(input?.events);
  const hide = parseFlag(input?.hide_details, "hide_details");
  await run(
    env.DB,
    `UPDATE push_subscriptions SET label = COALESCE(?, label), notify_inbound = COALESCE(?, notify_inbound),
       notify_drafts = COALESCE(?, notify_drafts), notify_delivery = COALESCE(?, notify_delivery), hide_details = COALESCE(?, hide_details)
     WHERE id = ?`,
    label ?? null, flagOrNull(events.inbound), flagOrNull(events.drafts), flagOrNull(events.delivery), flagOrNull(hide), row.id,
  );
  return toView(await rowOf(env, row.id));
}

export async function deletePushSubscription(env: Env, actor: Actor, id: string): Promise<void> {
  requireOwner(actor);
  const result = await run(env.DB, "DELETE FROM push_subscriptions WHERE id = ?", String(id ?? ""));
  if (!result.meta.changes) throw notFound("Device");
}

/** Sends a test notification to one device and says what the push service answered. */
export async function testPushSubscription(env: Env, actor: Actor, id: string, deps: PushDeps = {}): Promise<PushTestResult> {
  requireOwner(actor);
  const { vapid } = vapidOf(env);
  if (!vapid) throw new AppError(409, "push_unavailable", "Push notifications are not set up on this Worker");
  const row = await rowOf(env, id);
  const payload: PushPayload = {
    v: 1,
    title: "Kite",
    body: row.hide_details ? "Test notification" : "Test notification: this device will get Kite's notifications",
    tag: "test",
  };
  const outcome = await sendTo(env, vapid, row, payload, { ttl: TTL.test, urgency: "normal" }, deps);
  return { delivered: outcome.ok, removed: outcome.gone, error: outcome.error };
}

// ---- Sending

async function topicFor(kind: string, key: string): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`${kind}:${key}`)));
  return b64urlEncode(digest).slice(0, 32);
}

async function sendTo(
  env: Env,
  vapid: Vapid,
  row: SubscriptionRow,
  payload: PushPayload,
  options: PushOptions,
  deps: PushDeps,
): Promise<{ ok: boolean; gone: boolean; error: string | null }> {
  let outcome: { ok: boolean; gone: boolean; error: string | null };
  try {
    const request = await buildPushRequest({ endpoint: row.endpoint, keys: { p256dh: row.p256dh, auth: row.auth } }, payload, vapid, options);
    outcome = await deliver(request, deps.fetcher, deps.timeoutMs);
  } catch (error) {
    // A row that no longer passes the checks (e.g. the allowlist changed): never sent to again.
    outcome = { ok: false, gone: true, error: `Refused: ${error instanceof Error ? error.message : "invalid subscription"}` };
  }
  if (outcome.gone) {
    await run(env.DB, "DELETE FROM push_subscriptions WHERE id = ?", row.id);
  } else if (outcome.ok) {
    await run(env.DB, "UPDATE push_subscriptions SET last_success_at = ?, last_error = NULL, failure_count = 0 WHERE id = ?", now(), row.id);
  } else {
    await run(env.DB, "UPDATE push_subscriptions SET last_error = ?, failure_count = failure_count + 1 WHERE id = ?", outcome.error, row.id);
  }
  return outcome;
}

/** The notification for an event, with or without details. Exported for tests. */
export function payloadFor(event: PushEvent, projectName: string, hideDetails: boolean): PushPayload {
  const project = cleanText(projectName, PROJECT_MAX) || "a project";
  switch (event.kind) {
    case "inbound":
      return {
        v: 1,
        title: hideDetails ? "Kite" : cleanText(event.from, TITLE_MAX) || "New mail",
        body: hideDetails ? `New mail in ${project}` : `${project}: ${cleanText(event.subject, BODY_MAX) || "(no subject)"}`,
        tag: `inbox:${event.threadId}`,
        open: { view: "inbox", id: event.messageId },
      };
    case "drafts":
      return {
        v: 1,
        title: hideDetails ? "Kite" : cleanText(`Draft from ${event.agentName}`, TITLE_MAX),
        body: hideDetails ? `Draft waiting in ${project}` : `${project}: ${cleanText(event.subject, BODY_MAX) || "(no subject)"}`,
        tag: `drafts:${event.messageId}`,
        open: { view: "drafts", id: event.messageId },
      };
    case "delivery": {
      const verb = event.status === "bounced" ? "bounced" : "failed";
      return {
        v: 1,
        title: hideDetails ? "Kite" : event.status === "bounced" ? "Message bounced" : "Message failed",
        body: hideDetails
          ? `A message ${verb} in ${project}`
          : cleanText(`${project}: ${event.recipient ? `to ${event.recipient}: ` : ""}${event.subject || "(no subject)"}`, BODY_MAX),
        tag: `sent:${event.messageId}`,
        open: { view: "sent", id: event.messageId },
      };
    }
  }
}

export interface NotifyResult {
  sent: number;
  removed: number;
  failed: number;
}

/**
 * Sends an event to every device that wants it, in parallel, at most MAX_SUBSCRIPTIONS, each with
 * a timeout. A muted project's events are sent to none. Never throws and never rejects: errors are counted and stored per device.
 */
export async function notify(env: Env, event: PushEvent, deps: PushDeps = {}): Promise<NotifyResult> {
  const result: NotifyResult = { sent: 0, removed: 0, failed: 0 };
  try {
    const { vapid } = vapidOf(env);
    if (!vapid) return result;
    const rows = await all<SubscriptionRow>(
      env.DB,
      `SELECT * FROM push_subscriptions WHERE ${COLUMN[event.kind]} = 1 ORDER BY created_at LIMIT ?`,
      MAX_SUBSCRIPTIONS,
    );
    if (!rows.length) return result;
    const project = await first<{ name: string; notifications_muted: number }>(
      env.DB,
      "SELECT name, notifications_muted FROM projects WHERE id = ?",
      event.projectId,
    );
    if (project?.notifications_muted) return result;
    const topicKey = event.kind === "inbound" ? event.threadId : event.messageId;
    const options: PushOptions = { ttl: TTL[event.kind], urgency: "normal", topic: await topicFor(event.kind, topicKey) };
    const outcomes = await Promise.allSettled(
      rows.map((row) => sendTo(env, vapid, row, payloadFor(event, project?.name ?? "", !!row.hide_details), options, deps)),
    );
    for (const outcome of outcomes) {
      if (outcome.status === "rejected") result.failed++;
      else if (outcome.value.ok) result.sent++;
      else if (outcome.value.gone) result.removed++;
      else result.failed++;
    }
  } catch {
    // Storage trouble while notifying must not reach the caller. Nothing about the event is logged.
    console.error("Push notifications could not be sent");
  }
  return result;
}

/** Runs `notify` through `defer` when there is one (after the response), else awaits it. */
export async function notifyLater(env: Env, event: PushEvent, defer?: Defer, deps?: PushDeps): Promise<void> {
  const task = notify(env, event, deps);
  if (defer) defer(task);
  else await task;
}
