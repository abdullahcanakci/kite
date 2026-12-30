import { createExecutionContext, createMessageBatch, waitOnExecutionContext } from "cloudflare:test";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { handleInbound } from "../src/email/inbound";
import type { Env } from "../src/env";
import { b64urlDecode, b64urlEncode, importEcdhKeyPair } from "../src/lib/webpush";
import { all, first, run } from "../src/services/db";
import { handleDeliveryBatch } from "../src/services/delivery";
import { countMessages, listMessages } from "../src/services/messages";
import { createDraft, sendNow } from "../src/services/outbound";
import { updateProject } from "../src/services/projects";
import {
  cleanText,
  deletePushSubscription,
  MAX_SUBSCRIPTIONS,
  notify,
  type PushEvent,
  type PushPayload,
  pushAvailability,
  pushStatus,
  subscribePush,
  testPushSubscription,
  updatePushSubscription,
} from "../src/services/push";
import { accessEnv, json } from "./api-helpers";
import { agent, appError, env, makeAgent, makeProject, owner, type TestProject } from "./helpers";
import { fakeEmail, rawMessage } from "./mail";
import worker from "../src/index";
import { agentKey, rpc, rpcBody } from "./mcp-helpers";

/*
 * The browser side of each subscription uses RFC 8291's example receiver key, so a fake push
 * service here can decrypt what Kite sent and check exactly what a lock screen would show.
 */
const UA_PUBLIC = "BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4";
const UA_PRIVATE = "q1dXpw3UpT5VOmu_cf_v6ih07Aems3njxI-JWgLcM94";
const AUTH = "BTBZMqHH6r4Tts7J_aSIgg";
const SUBJECT = "mailto:owner@kite.example";

let privateKeyJwk: string;
let privateD: string;
let pushEnv: Env;

beforeAll(async () => {
  const pair = (await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"])) as CryptoKeyPair;
  const jwk = (await crypto.subtle.exportKey("jwk", pair.privateKey)) as JsonWebKey;
  privateD = jwk.d!;
  privateKeyJwk = JSON.stringify({ kty: "EC", crv: "P-256", x: jwk.x, y: jwk.y, d: jwk.d });
  pushEnv = { ...env, VAPID_PRIVATE_KEY: privateKeyJwk, VAPID_SUBJECT: SUBJECT };
});

/** Reads a push request as the browser would (RFC 8291 receiver side). */
async function decryptPush(body: Uint8Array): Promise<PushPayload> {
  const salt = body.slice(0, 16);
  const asPublic = body.slice(21, 86);
  const ua = await importEcdhKeyPair(b64urlDecode(UA_PUBLIC), b64urlDecode(UA_PRIVATE));
  const asKey = await crypto.subtle.importKey("raw", asPublic, { name: "ECDH", namedCurve: "P-256" }, false, []);
  const ecdh = new Uint8Array(
    await crypto.subtle.deriveBits({ name: "ECDH", public: asKey } as unknown as SubtleCryptoDeriveKeyAlgorithm, ua.privateKey, 256),
  );
  const hkdf = async (salt: Uint8Array, ikm: Uint8Array, info: Uint8Array, length: number) => {
    const key = await crypto.subtle.importKey("raw", ikm, "HKDF", false, ["deriveBits"]);
    return new Uint8Array(await crypto.subtle.deriveBits({ name: "HKDF", hash: "SHA-256", salt, info }, key, length * 8));
  };
  const text = (s: string) => new TextEncoder().encode(s);
  const ikm = await hkdf(b64urlDecode(AUTH), ecdh, new Uint8Array([...text("WebPush: info\0"), ...b64urlDecode(UA_PUBLIC), ...asPublic]), 32);
  const cek = await hkdf(salt, ikm, text("Content-Encoding: aes128gcm\0"), 16);
  const nonce = await hkdf(salt, ikm, text("Content-Encoding: nonce\0"), 12);
  const aes = await crypto.subtle.importKey("raw", cek, "AES-GCM", false, ["decrypt"]);
  const plain = new Uint8Array(await crypto.subtle.decrypt({ name: "AES-GCM", iv: nonce }, aes, body.slice(86)));
  return JSON.parse(new TextDecoder().decode(plain.slice(0, -1)));
}

interface Pushed {
  endpoint: string;
  headers: Headers;
  payload: PushPayload;
}

/** A fake push service in place of the global fetch: records every request, answers `status(endpoint)`. */
function pushService(status: (endpoint: string) => number = () => 201) {
  const pushed: Pushed[] = [];
  const realFetch = globalThis.fetch;
  const spy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input as RequestInfo, init);
    if (!/push|fcm|notify/.test(new URL(request.url).hostname)) return realFetch(input, init);
    pushed.push({
      endpoint: request.url,
      headers: request.headers,
      payload: await decryptPush(new Uint8Array(await request.arrayBuffer())),
    });
    return new Response("push service body that must not be read", { status: status(request.url) });
  });
  return { pushed, spy };
}

let endpointCounter = 0;
const newEndpoint = (host = "fcm.googleapis.com") => `https://${host}/fcm/send/device-${++endpointCounter}-${crypto.randomUUID()}`;
const browserSubscription = (endpoint = newEndpoint()) => ({ endpoint, keys: { p256dh: UA_PUBLIC, auth: AUTH } });

async function device(options: { endpoint?: string; hide_details?: boolean; events?: Record<string, boolean>; label?: string } = {}) {
  return subscribePush(pushEnv, owner(), {
    subscription: browserSubscription(options.endpoint),
    label: options.label ?? "Test phone",
    hide_details: options.hide_details,
    events: options.events,
  });
}

beforeEach(async () => {
  // Each test starts with no devices; storage is shared within the file.
  await run(env.DB, "DELETE FROM push_subscriptions");
});
afterEach(() => vi.restoreAllMocks());

describe("availability", () => {
  it("is unavailable without the secret or a valid subject, says which, and sends nothing", async () => {
    const { pushed } = pushService();
    expect(pushAvailability(env, owner())).toEqual({ available: false, missing: ["VAPID_PRIVATE_KEY", "VAPID_SUBJECT"] });
    expect(pushAvailability({ ...pushEnv, VAPID_SUBJECT: "owner@kite.example" }, owner())).toEqual({ available: false, missing: ["VAPID_SUBJECT"] });
    expect(pushAvailability({ ...pushEnv, VAPID_PRIVATE_KEY: "not a jwk" }, owner())).toEqual({ available: false, missing: ["VAPID_PRIVATE_KEY"] });
    const status = await pushStatus(env, owner());
    expect(status).toEqual({ available: false, missing: ["VAPID_PRIVATE_KEY", "VAPID_SUBJECT"], subscriptions: [] });
    expect((await appError(subscribePush(env, owner(), { subscription: browserSubscription() }))).code).toBe("push_unavailable");

    await device(); // added while configured
    const { project } = await makeProject();
    const result = await notify(env, { kind: "inbound", projectId: project.id, messageId: crypto.randomUUID(), threadId: crypto.randomUUID(), from: "a@b.example", subject: "Hi" });
    expect(result).toEqual({ sent: 0, removed: 0, failed: 0 });
    expect(pushed).toHaveLength(0);
    expect(globalThis.fetch).not.toHaveBeenCalled();
  });

  it("gives the public key when configured, derived from the secret, and never the private key", async () => {
    await device();
    const status = await pushStatus(pushEnv, owner());
    const jwk = JSON.parse(privateKeyJwk);
    expect(status.available).toBe(true);
    expect(status.public_key).toBe(b64urlEncode(new Uint8Array([4, ...b64urlDecode(jwk.x), ...b64urlDecode(jwk.y)])));
    expect(JSON.stringify(status)).not.toContain(privateD);
    expect(status.subscriptions[0]).not.toHaveProperty("auth");
    expect(status.subscriptions[0]).not.toHaveProperty("p256dh");
  });
});

describe("devices", () => {
  it("adds a device with defaults, and updates it in place when the same endpoint subscribes again", async () => {
    const endpoint = newEndpoint();
    const added = await device({ endpoint });
    expect(added).toMatchObject({
      endpoint,
      service: "Google",
      label: "Test phone",
      events: { inbound: true, drafts: true, delivery: true },
      hide_details: false,
      last_success_at: null,
      failure_count: 0,
    });
    await updatePushSubscription(pushEnv, owner(), added.id, { hide_details: true, events: { drafts: false } });
    const again = await subscribePush(pushEnv, owner(), { subscription: browserSubscription(endpoint) });
    expect(again.id).toBe(added.id);
    expect(again).toMatchObject({ label: "Test phone", hide_details: true, events: { inbound: true, drafts: false, delivery: true } });
    expect((await pushStatus(pushEnv, owner())).subscriptions).toHaveLength(1);
  });

  it("moves a device to its new endpoint after pushsubscriptionchange, keeping its settings", async () => {
    const old = await device({ hide_details: true, label: "Old phone" });
    const endpoint = newEndpoint();
    const moved = await subscribePush(pushEnv, owner(), { subscription: browserSubscription(endpoint), old_endpoint: old.endpoint });
    expect(moved).toMatchObject({ id: old.id, endpoint, label: "Old phone", hide_details: true });
    expect((await pushStatus(pushEnv, owner())).subscriptions.map((s) => s.endpoint)).toEqual([endpoint]);
  });

  it("refuses endpoints off the allowlist and bad keys, storing nothing", async () => {
    const pub = b64urlDecode(UA_PUBLIC);
    const bad: [unknown, RegExp][] = [
      [{ endpoint: "https://evil.example/push", keys: { p256dh: UA_PUBLIC, auth: AUTH } }, /known push service/],
      [{ endpoint: "http://fcm.googleapis.com/x", keys: { p256dh: UA_PUBLIC, auth: AUTH } }, /https/],
      [{ endpoint: "https://169.254.169.254/latest", keys: { p256dh: UA_PUBLIC, auth: AUTH } }, /known push service/],
      [{ endpoint: newEndpoint(), keys: { p256dh: b64urlEncode(pub.slice(0, 33)), auth: AUTH } }, /65-byte/],
      [{ endpoint: newEndpoint(), keys: { p256dh: UA_PUBLIC, auth: b64urlEncode(new Uint8Array(8)) } }, /16 bytes/],
      [{ endpoint: newEndpoint(), keys: {} }, /required/],
      [undefined, /push subscription/],
    ];
    for (const [subscription, reason] of bad) {
      const error = await appError(subscribePush(pushEnv, owner(), { subscription: subscription as never }));
      expect(error.status).toBe(400);
      expect(error.message).toMatch(reason);
    }
    expect(await all(env.DB, "SELECT * FROM push_subscriptions")).toEqual([]);
  });

  it("validates settings, cleans the label, and keeps at most MAX_SUBSCRIPTIONS devices", async () => {
    expect((await appError(device({ events: { everything: true } }))).status).toBe(400);
    expect((await appError(subscribePush(pushEnv, owner(), { subscription: browserSubscription(), hide_details: "yes" }))).status).toBe(400);
    const labelled = await device({ label: `Phone\u202e\n${"x".repeat(100)}` });
    expect(labelled.label).not.toMatch(/[\u202e\n]/);
    expect([...labelled.label].length).toBeLessThanOrEqual(60);
    for (let i = 1; i < MAX_SUBSCRIPTIONS; i++) await device();
    expect((await appError(device())).status).toBe(409);
    // An existing device can still re-subscribe at the limit.
    expect((await subscribePush(pushEnv, owner(), { subscription: browserSubscription(labelled.endpoint) })).id).toBe(labelled.id);
  });

  it("removes a device; unknown ids are 404", async () => {
    const added = await device();
    await deletePushSubscription(pushEnv, owner(), added.id);
    expect((await pushStatus(pushEnv, owner())).subscriptions).toEqual([]);
    expect((await appError(deletePushSubscription(pushEnv, owner(), added.id))).status).toBe(404);
    expect((await appError(updatePushSubscription(pushEnv, owner(), "nope", {}))).status).toBe(404);
    expect((await appError(testPushSubscription(pushEnv, owner(), "nope"))).status).toBe(404);
  });

  it("refuses agents everywhere, whatever their grants", async () => {
    const { project } = await makeProject();
    const robot = agent({ [project.id]: { permissions: ["email_read", "email_draft", "email_send_free", "templates_write"] } });
    const added = await device();
    expect(() => pushAvailability(pushEnv, robot)).toThrow(/Only the owner/);
    for (const call of [
      pushStatus(pushEnv, robot),
      subscribePush(pushEnv, robot, { subscription: browserSubscription() }),
      updatePushSubscription(pushEnv, robot, added.id, { hide_details: true }),
      deletePushSubscription(pushEnv, robot, added.id),
      testPushSubscription(pushEnv, robot, added.id),
    ]) {
      expect((await appError(call)).status).toBe(403);
    }
  });
});

describe("sending", () => {
  let tp: TestProject;
  beforeEach(async () => {
    tp = await makeProject({ name: "Northwind" });
  });
  const inbound = (over: Partial<Extract<PushEvent, { kind: "inbound" }>> = {}): PushEvent => ({
    kind: "inbound",
    projectId: tp.project.id,
    messageId: crypto.randomUUID(),
    threadId: crypto.randomUUID(),
    from: "dana@customer.example",
    subject: "Can't reset my password",
    ...over,
  });

  it("sends sender and subject by default, with TTL, Urgency, a 32-character Topic and VAPID", async () => {
    const { pushed } = pushService();
    const added = await device();
    const event = inbound();
    expect(await notify(pushEnv, event)).toEqual({ sent: 1, removed: 0, failed: 0 });
    expect(pushed).toHaveLength(1);
    const [push] = pushed;
    expect(push!.endpoint).toBe(added.endpoint);
    expect(push!.payload).toEqual({
      v: 1,
      title: "dana@customer.example",
      body: "Northwind: Can't reset my password",
      tag: `inbox:${event.kind === "inbound" ? event.threadId : ""}`,
      open: { view: "inbox", id: event.messageId },
    });
    expect(push!.headers.get("TTL")).toBe("86400");
    expect(push!.headers.get("Urgency")).toBe("normal");
    expect(push!.headers.get("Topic")).toMatch(/^[A-Za-z0-9_-]{32}$/);
    expect(push!.headers.get("Content-Encoding")).toBe("aes128gcm");
    expect(push!.headers.get("Authorization")).toMatch(/^vapid t=.+, k=/);
    const row = await first<{ last_success_at: string | null; failure_count: number }>(env.DB, "SELECT * FROM push_subscriptions WHERE id = ?", added.id);
    expect(row!.last_success_at).not.toBeNull();
  });

  it("gives messages in one thread the same Topic, and other threads another", async () => {
    const { pushed } = pushService();
    await device();
    const threadId = crypto.randomUUID();
    await notify(pushEnv, inbound({ threadId }));
    await notify(pushEnv, inbound({ threadId }));
    await notify(pushEnv, inbound());
    const topics = pushed.map((p) => p.headers.get("Topic"));
    expect(topics[0]).toBe(topics[1]);
    expect(topics[2]).not.toBe(topics[0]);
  });

  it("with hide_details, says only what happened and where: no sender, subject or recipient", async () => {
    const { pushed } = pushService();
    await device({ hide_details: true });
    const messageId = crypto.randomUUID();
    await notify(pushEnv, inbound({ from: "secret-sender@customer.example", subject: "Secret subject" }));
    await notify(pushEnv, { kind: "drafts", projectId: tp.project.id, messageId, agentName: "Secret agent", subject: "Secret draft" });
    await notify(pushEnv, { kind: "delivery", projectId: tp.project.id, messageId, status: "bounced", recipient: "secret@outside.example", subject: "Secret bounce" });
    await notify(pushEnv, { kind: "delivery", projectId: tp.project.id, messageId, status: "failed", recipient: "secret@outside.example", subject: "Secret failure" });
    expect(pushed.map((p) => [p.payload.title, p.payload.body])).toEqual([
      ["Kite", "New mail in Northwind"],
      ["Kite", "Draft waiting in Northwind"],
      ["Kite", "A message bounced in Northwind"],
      ["Kite", "A message failed in Northwind"],
    ]);
    expect(JSON.stringify(pushed.map((p) => p.payload))).not.toMatch(/secret/i);
  });

  it("sends each event only to devices that want it", async () => {
    const { pushed } = pushService();
    const mailOnly = await device({ events: { drafts: false, delivery: false } });
    const draftsOnly = await device({ events: { inbound: false, delivery: false } });
    await notify(pushEnv, inbound());
    await notify(pushEnv, { kind: "drafts", projectId: tp.project.id, messageId: crypto.randomUUID(), agentName: "Bot", subject: "S" });
    expect(pushed.map((p) => p.endpoint)).toEqual([mailOnly.endpoint, draftsOnly.endpoint]);
  });

  it("deletes a device the push service says is gone (404, 410); other errors count and keep it", async () => {
    const gone410 = await device();
    const gone404 = await device();
    const throttled = await device();
    const broken = await device();
    pushService((endpoint) => (endpoint === gone410.endpoint ? 410 : endpoint === gone404.endpoint ? 404 : endpoint === throttled.endpoint ? 429 : 500));
    expect(await notify(pushEnv, inbound())).toEqual({ sent: 0, removed: 2, failed: 2 });
    await notify(pushEnv, inbound());
    const rows = await all<{ id: string; failure_count: number; last_error: string }>(env.DB, "SELECT * FROM push_subscriptions ORDER BY created_at");
    expect(rows.map((r) => r.id).sort()).toEqual([throttled.id, broken.id].sort());
    expect(rows.find((r) => r.id === throttled.id)).toMatchObject({ failure_count: 2, last_error: "HTTP 429" });
    expect(rows.find((r) => r.id === broken.id)).toMatchObject({ failure_count: 2, last_error: "HTTP 500" });
  });

  it("a success resets the failure count", async () => {
    const added = await device();
    let status = 500;
    pushService(() => status);
    await notify(pushEnv, inbound());
    status = 201;
    await notify(pushEnv, inbound());
    expect(await first(env.DB, "SELECT failure_count, last_error FROM push_subscriptions WHERE id = ?", added.id)).toEqual({ failure_count: 0, last_error: null });
  });

  it("sends to at most MAX_SUBSCRIPTIONS devices, in parallel", async () => {
    for (let i = 0; i < MAX_SUBSCRIPTIONS; i++) await device();
    let inFlight = 0;
    let most = 0;
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
      inFlight++;
      most = Math.max(most, inFlight);
      await new Promise((resolve) => setTimeout(resolve, 5));
      inFlight--;
      return new Response(null, { status: 201 });
    });
    expect((await notify(pushEnv, inbound())).sent).toBe(MAX_SUBSCRIPTIONS);
    expect(most).toBeGreaterThan(1);
  });

  it("never throws: a broken database or a push service that throws is absorbed", async () => {
    await device();
    vi.spyOn(globalThis, "fetch").mockRejectedValue(new TypeError("network down"));
    expect(await notify(pushEnv, inbound())).toEqual({ sent: 0, removed: 0, failed: 1 });
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const brokenDb = { prepare: () => { throw new Error("D1 is down"); } } as unknown as D1Database;
    await expect(notify({ ...pushEnv, DB: brokenDb }, inbound())).resolves.toEqual({ sent: 0, removed: 0, failed: 0 });
  });

  it("a test notification reaches one device and reports the push service's answer", async () => {
    const one = await device();
    const other = await device();
    const { pushed } = pushService((endpoint) => (endpoint === other.endpoint ? 410 : 201));
    expect(await testPushSubscription(pushEnv, owner(), one.id)).toEqual({ delivered: true, removed: false, error: null });
    expect(pushed.map((p) => p.endpoint)).toEqual([one.endpoint]);
    expect(pushed[0]!.payload).toMatchObject({ title: "Kite", tag: "test" });
    expect(pushed[0]!.payload.open).toBeUndefined();
    expect(await testPushSubscription(pushEnv, owner(), other.id)).toMatchObject({ delivered: false, removed: true });
    expect((await pushStatus(pushEnv, owner())).subscriptions.map((s) => s.id)).toEqual([one.id]);
  });

  it("keeps notification text to one clean, short line", () => {
    expect(cleanText("a\r\nb\u202ec\u0007d   e", 100)).toBe("a b c d e");
    expect([...cleanText("x".repeat(500), 80)]).toHaveLength(80);
    expect(cleanText("x".repeat(500), 80).endsWith("…")).toBe(true);
  });
});

describe("trigger points", () => {
  let tp: TestProject;
  beforeEach(async () => {
    tp = await makeProject({ name: "Northwind", addresses: ["hello", "billing"] });
  });

  const deliverMail = async (raw: string, to: string, withCtx = true) => {
    const message = fakeEmail(raw, { to });
    if (!withCtx) return handleInbound(message, pushEnv);
    const ctx = createExecutionContext();
    await handleInbound(message, pushEnv, ctx);
    await waitOnExecutionContext(ctx);
  };

  // Not mcpFetch: the tool runs while the response streams, so the context is waited on after the body is read.
  const mcpCall = async (key: string, body: unknown) => {
    const request = new Request("https://kite.example/mcp", {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", Authorization: `Bearer ${key}`, "MCP-Protocol-Version": "2025-06-18" },
      body: JSON.stringify(body),
    });
    const ctx = createExecutionContext();
    const response = await worker.fetch(request, { ...accessEnv, VAPID_PRIVATE_KEY: privateKeyJwk, VAPID_SUBJECT: SUBJECT }, ctx);
    const text = await response.text();
    await waitOnExecutionContext(ctx);
    return { status: response.status, body: await rpcBody(new Response(text, { headers: response.headers })) };
  };

  it("inbound: notifies once per stored message; a retry and a second recipient do not notify again", async () => {
    const { pushed } = pushService();
    await device();
    const raw = rawMessage({ to: `hello@${tp.project.domain}, billing@${tp.project.domain}`, subject: "Invoice question" });
    await deliverMail(raw, `hello@${tp.project.domain}`);
    await deliverMail(raw, `hello@${tp.project.domain}`); // Cloudflare retries
    await deliverMail(raw, `billing@${tp.project.domain}`); // the same message's other envelope recipient
    expect(await first<{ n: number }>(env.DB, "SELECT COUNT(*) AS n FROM messages WHERE project_id = ?", tp.project.id)).toEqual({ n: 2 });
    expect(pushed).toHaveLength(1);
    expect(pushed[0]!.payload).toMatchObject({ title: "sender@outside.example", body: "Northwind: Invoice question", open: { view: "inbox" } });
    const row = await first<{ id: string }>(env.DB, "SELECT id FROM messages WHERE project_id = ? AND envelope_to = ?", tp.project.id, `hello@${tp.project.domain}`);
    expect(pushed[0]!.payload.open!.id).toBe(row!.id);
  });

  it("inbound: a rejected or unknown address notifies nobody", async () => {
    const { pushed } = pushService();
    await device();
    const message = fakeEmail(rawMessage({}), { to: `nobody@${tp.project.domain}` });
    await handleInbound(message, pushEnv, createExecutionContext());
    expect(message.rejected).toBe("Address not found");
    expect(pushed).toHaveLength(0);
  });

  it("inbound: a failing push never fails, delays or rejects the email handler", async () => {
    await device();
    vi.spyOn(globalThis, "fetch").mockRejectedValue(new TypeError("push service down"));
    await expect(deliverMail(rawMessage({ subject: "Still stored" }), `hello@${tp.project.domain}`)).resolves.toBeUndefined();
    await expect(deliverMail(rawMessage({ subject: "Also stored" }), `hello@${tp.project.domain}`, false)).resolves.toBeUndefined();
    const subjects = await all<{ subject: string }>(env.DB, "SELECT subject FROM messages WHERE project_id = ? ORDER BY subject", tp.project.id);
    expect(subjects.map((s) => s.subject)).toEqual(["Also stored", "Still stored"]);
  });

  it("drafts: an agent's draft notifies (after the response, through defer); the owner's does not", async () => {
    const { pushed } = pushService();
    await device();
    const bot = await makeAgent({ [tp.project.id]: { permissions: ["email_draft"], senders: [tp.addresses.hello!.id] } }, "Support bot");
    const input = { project_id: tp.project.id, from: `hello@${tp.project.domain}`, to: ["c@outside.example"], subject: "Re: your order", text: "Hi" };
    const deferred: Promise<unknown>[] = [];
    const { message } = await createDraft(pushEnv, bot, input, (task) => deferred.push(task));
    expect(deferred).toHaveLength(1);
    await Promise.all(deferred);
    await createDraft(pushEnv, owner(), input);
    expect(pushed).toHaveLength(1);
    expect(pushed[0]!.payload).toMatchObject({ title: "Draft from Support bot", body: "Northwind: Re: your order", open: { view: "drafts", id: message.id } });
  });

  it("drafts: an agent drafting over MCP notifies via ctx.waitUntil, and the tool call succeeds even if push fails", async () => {
    await device();
    const { key } = await agentKey({ [tp.project.id]: { permissions: ["email_draft"], senders: [tp.addresses.hello!.id] } }, "Mcp bot");
    const call = (body: unknown) => mcpCall(key, body);
    const args = { project: tp.project.domain, from: `hello@${tp.project.domain}`, to: ["c@outside.example"], subject: "Draft over MCP", text: "Hi" };
    const { pushed } = pushService();
    const ok = await call({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "draft_email", arguments: args } });
    expect(ok.status).toBe(200);
    expect(ok.body.result.isError).not.toBe(true);
    expect(pushed.map((p) => p.payload.title)).toEqual(["Draft from Mcp bot"]);

    vi.restoreAllMocks();
    vi.spyOn(globalThis, "fetch").mockRejectedValue(new TypeError("push service down"));
    const still = await call({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "draft_email", arguments: args } });
    expect(still.status).toBe(200);
    expect(still.body.result.isError).not.toBe(true);
  });

  const mute = (notifications_muted: boolean) => updateProject(env, owner(), tp.project.id, { notifications_muted });

  it("muted, inbound: the mail is stored and listed but nothing is pushed; other projects still push; unmuting restores it", async () => {
    const { pushed, spy } = pushService();
    await device();
    await device({ hide_details: true });
    const other = await makeProject({ name: "Lumen", addresses: ["hello"] });
    await mute(true);
    await deliverMail(rawMessage({ subject: "While muted" }), `hello@${tp.project.domain}`);
    expect(pushed).toHaveLength(0);
    expect(spy).not.toHaveBeenCalled();
    const { messages } = await listMessages(env, owner(), { project_id: tp.project.id });
    expect(messages.map((m) => [m.subject, m.status])).toEqual([["While muted", "received"]]);

    await deliverMail(rawMessage({ subject: "Elsewhere" }), `hello@${other.project.domain}`);
    expect(pushed.map((p) => p.payload.body).sort()).toEqual(["Lumen: Elsewhere", "New mail in Lumen"]);

    await mute(false);
    await deliverMail(rawMessage({ subject: "Unmuted" }), `hello@${tp.project.domain}`);
    expect(pushed.slice(2).map((p) => p.payload.body).sort()).toEqual(["New mail in Northwind", "Northwind: Unmuted"]);
  });

  it("muted, drafts: an agent's draft over MCP succeeds, waits for approval and is counted, but pushes nothing", async () => {
    const { pushed, spy } = pushService();
    await device();
    const { key } = await agentKey({ [tp.project.id]: { permissions: ["email_draft"], senders: [tp.addresses.hello!.id] } }, "Mcp bot");
    const draft = (subject: string) =>
      mcpCall(key, {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "draft_email", arguments: { project: tp.project.domain, from: `hello@${tp.project.domain}`, to: ["c@outside.example"], subject, text: "Hi" } },
      });
    const before = (await countMessages(env, owner())).drafts_pending;
    await mute(true);
    const made = await draft("While muted");
    expect(made.status).toBe(200);
    expect(made.body.result.isError).not.toBe(true);
    expect(pushed).toHaveLength(0);
    expect(spy).not.toHaveBeenCalled();
    expect(await all(env.DB, "SELECT subject, status, author_kind FROM messages WHERE project_id = ?", tp.project.id)).toEqual([
      { subject: "While muted", status: "draft", author_kind: "agent" },
    ]);
    expect((await countMessages(env, owner())).drafts_pending).toBe(before + 1);

    await mute(false);
    await draft("Unmuted");
    expect(pushed.map((p) => p.payload.body)).toEqual(["Northwind: Unmuted"]);
  });

  describe("delivery", () => {
    let providerId = "";
    beforeEach(() => {
      vi.spyOn(env.EMAIL, "send").mockImplementation(async () => ({ messageId: providerId }));
    });

    async function sent(subject = "Your invoice") {
      providerId = `<${crypto.randomUUID()}@${tp.project.domain}>`;
      const { message } = await sendNow(env, owner(), { project_id: tp.project.id, from: `hello@${tp.project.domain}`, to: ["c@outside.example"], subject, text: "Body" });
      return message;
    }

    const event = (kind: string, messageId: string, eventId = crypto.randomUUID()) => {
      const payload: Record<string, unknown> = { eventId, messageId, sender: `hello@${tp.project.domain}`, recipient: "c@outside.example", subject: "Your invoice" };
      if (kind === "bounced") payload.bounce = { type: "hard", reason: "550 5.1.1 User unknown" };
      if (kind === "failed") payload.failure = { reason: "Connection refused" };
      return { type: `cf.email.sending.message.${kind}`, source: { domain: tp.project.domain }, payload, metadata: { eventTimestamp: new Date().toISOString() } };
    };

    async function consume(...bodies: unknown[]) {
      const batch = createMessageBatch("kite-email-events", bodies.map((body, i) => ({ id: `m${i}`, timestamp: new Date(), attempts: 1, body })));
      const ctx = createExecutionContext();
      await handleDeliveryBatch(batch, pushEnv, ctx);
      await waitOnExecutionContext(ctx);
    }

    it("notifies when a message first bounces; a repeated event or a second bounce does not", async () => {
      const message = await sent();
      const { pushed } = pushService();
      await device();
      const bounce = event("bounced", message.provider_id!);
      await consume(event("delivered", message.provider_id!));
      await consume(bounce);
      await consume(bounce); // the queue redelivers
      await consume(event("bounced", message.provider_id!)); // another bounce event for the same message
      expect(pushed).toHaveLength(1);
      expect(pushed[0]!.payload).toMatchObject({ title: "Message bounced", body: "Northwind: to c@outside.example: Your invoice", open: { view: "sent", id: message.id } });
    });

    it("muted: a bounce and a failure are recorded but not pushed; unmuting restores pushes", async () => {
      const [bounced, failed, later] = [await sent("One"), await sent("Two"), await sent("Three")];
      const { pushed, spy } = pushService();
      await device();
      await mute(true);
      await consume(event("bounced", bounced.provider_id!), event("failed", failed.provider_id!));
      expect(pushed).toHaveLength(0);
      expect(spy).not.toHaveBeenCalled();
      const status = async (id: string) => (await first<{ status: string }>(env.DB, "SELECT status FROM messages WHERE id = ?", id))!.status;
      expect([await status(bounced.id), await status(failed.id)]).toEqual(["bounced", "failed"]);
      expect(await first(env.DB, "SELECT COUNT(*) AS n FROM delivery_events WHERE message_id IN (?, ?)", bounced.id, failed.id)).toEqual({ n: 2 });

      await mute(false);
      await consume(event("bounced", later.provider_id!));
      expect(pushed.map((p) => p.payload.body)).toEqual(["Northwind: to c@outside.example: Three"]);
    });

    it("failed, then bounced, notifies once", async () => {
      const message = await sent();
      const { pushed } = pushService();
      await device();
      await consume(event("failed", message.provider_id!));
      await consume(event("bounced", message.provider_id!));
      expect(pushed.map((p) => p.payload.title)).toEqual(["Message failed"]);
      expect((await first<{ status: string }>(env.DB, "SELECT status FROM messages WHERE id = ?", message.id))!.status).toBe("bounced");
    });

    it("a failing push never makes the queue retry", async () => {
      const message = await sent();
      await device();
      vi.spyOn(globalThis, "fetch").mockRejectedValue(new TypeError("push service down"));
      const batch = createMessageBatch("kite-email-events", [{ id: "x", timestamp: new Date(), attempts: 1, body: event("bounced", message.provider_id!) }]);
      const ctx = createExecutionContext();
      const ack = vi.fn();
      const retry = vi.fn();
      batch.messages[0]!.ack = ack;
      batch.messages[0]!.retry = retry;
      await handleDeliveryBatch(batch, pushEnv, ctx);
      await waitOnExecutionContext(ctx);
      expect(ack).toHaveBeenCalledOnce();
      expect(retry).not.toHaveBeenCalled();
    });
  });
});

describe("routes", () => {
  const routeEnv = () => ({ ...accessEnv, VAPID_PRIVATE_KEY: privateKeyJwk, VAPID_SUBJECT: SUBJECT });

  it("subscribe, list, update, test and remove through /api, behind Access", async () => {
    const { pushed } = pushService();
    const status = await json("/api/push", { env: routeEnv() });
    expect(status.status).toBe(200);
    expect(status.body).toMatchObject({ available: true, subscriptions: [] });
    expect(status.body.public_key).toMatch(/^[A-Za-z0-9_-]{87}$/);

    const created = await json("/api/push/subscriptions", {
      method: "POST",
      env: routeEnv(),
      body: { subscription: browserSubscription(), label: "Laptop", events: { delivery: false } },
    });
    expect(created.status).toBe(201);
    const id = created.body.subscription.id;
    expect(created.body.subscription).toMatchObject({ label: "Laptop", events: { inbound: true, drafts: true, delivery: false } });

    const patched = await json(`/api/push/subscriptions/${id}`, { method: "PATCH", env: routeEnv(), body: { hide_details: true } });
    expect(patched.body.subscription.hide_details).toBe(true);

    const tested = await json(`/api/push/subscriptions/${id}/test`, { method: "POST", env: routeEnv() });
    expect(tested.body).toEqual({ delivered: true, removed: false, error: null });
    expect(pushed).toHaveLength(1);

    expect((await json(`/api/push/subscriptions/${id}`, { method: "DELETE", env: routeEnv() })).status).toBe(204);
    expect((await json("/api/push", { env: routeEnv() })).body.subscriptions).toEqual([]);
  });

  it("without Access, or from another site, or with an agent key: refused", async () => {
    expect((await json("/api/push", { env: routeEnv(), auth: false })).status).toBe(401);
    const { key } = await agentKey({});
    expect((await json("/api/push", { env: routeEnv(), auth: false, headers: { Authorization: `Bearer ${key}` } })).status).toBe(401);
    const crossSite = await json("/api/push/subscriptions", {
      method: "POST",
      env: routeEnv(),
      body: { subscription: browserSubscription() },
      headers: { Origin: "https://evil.example" },
    });
    expect(crossSite.status).toBe(403);
  });

  it("reports unavailable without the secret; subscribing is 409", async () => {
    expect((await json("/api/push")).body).toEqual({ available: false, missing: ["VAPID_PRIVATE_KEY", "VAPID_SUBJECT"], subscriptions: [] });
    const refused = await json("/api/push/subscriptions", { method: "POST", body: { subscription: browserSubscription() } });
    expect(refused.status).toBe(409);
    expect(refused.body.error.code).toBe("push_unavailable");
  });

  it("gives agents no MCP tool for push or devices", async () => {
    const { key } = await agentKey({});
    const { body } = await rpc(key, "tools/list");
    const names: string[] = body.result.tools.map((tool: { name: string }) => tool.name);
    expect(names.length).toBeGreaterThan(0);
    expect(names.filter((name) => /push|notif|device|subscri|vapid/i.test(name))).toEqual([]);
  });

  it("never puts the private key in a response, a stored row or a log line", async () => {
    pushService(() => 500);
    const logged: string[] = [];
    for (const level of ["log", "error", "warn", "info", "debug"] as const) {
      vi.spyOn(console, level).mockImplementation((...args: unknown[]) => void logged.push(args.map(String).join(" ")));
    }
    const responses: string[] = [];
    const created = await json("/api/push/subscriptions", { method: "POST", env: routeEnv(), body: { subscription: browserSubscription() } });
    responses.push(JSON.stringify(created.body));
    responses.push(JSON.stringify((await json("/api/push", { env: routeEnv() })).body));
    responses.push(JSON.stringify((await json(`/api/push/subscriptions/${created.body.subscription.id}/test`, { method: "POST", env: routeEnv() })).body));
    const { project } = await makeProject();
    await notify(pushEnv, { kind: "inbound", projectId: project.id, messageId: crypto.randomUUID(), threadId: crypto.randomUUID(), from: "a@b.example", subject: "S" });
    const rows = JSON.stringify(await all(env.DB, "SELECT * FROM push_subscriptions"));
    for (const text of [...responses, rows, ...logged]) {
      expect(text).not.toContain(privateD);
      expect(text).not.toContain(privateKeyJwk);
    }
  });
});
