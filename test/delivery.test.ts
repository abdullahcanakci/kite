import { createExecutionContext, createMessageBatch, getQueueResult } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { all, first, run } from "../src/services/db";
import { clearBounced, handleDeliveryBatch, listBounced, parseDeliveryEvent } from "../src/services/delivery";
import { getMessage, type MessageRow } from "../src/services/messages";
import { sendNow } from "../src/services/outbound";
import { appError, env, makeAgent, makeProject, owner, type TestProject } from "./helpers";

let nextProviderId = "";
beforeEach(() => {
  vi.spyOn(env.EMAIL, "send").mockImplementation(async () => ({ messageId: nextProviderId || `<${crypto.randomUUID()}@kite.example>` }));
});
afterEach(() => {
  nextProviderId = "";
  vi.restoreAllMocks();
});

type Kind = "delivered" | "deferred" | "bounced" | "failed" | "rejected" | "complained";

/** An event as docs/cloudflare-notes.md records Cloudflare's shape. */
function event(kind: Kind | string, fields: { messageId?: string; recipient?: string; sender?: string; subject?: string; domain?: string; eventId?: string; hard?: boolean; at?: string } = {}) {
  const payload: Record<string, unknown> = {
    eventId: fields.eventId ?? crypto.randomUUID(),
    messageId: fields.messageId,
    sender: fields.sender ?? "hello@kite.example",
    recipient: fields.recipient ?? "c@outside.example",
    subject: fields.subject ?? "Subject",
    terminal: kind !== "deferred",
    delivery: { status: kind, provider: "external_smtp", smtpStatusCode: kind === "delivered" ? "250" : "550", smtpEnhancedStatusCode: kind === "delivered" ? "2.0.0" : "5.1.1", smtpResponse: "250 OK" },
  };
  if (kind === "bounced") payload.bounce = { type: fields.hard === false ? "soft" : "hard", classification: "permanent_failure", reason: "550 5.1.1 User unknown" };
  if (kind === "deferred") payload.bounce = { type: "soft", reason: "451 try later" };
  if (kind === "failed") payload.failure = { reason: "Connection refused" };
  if (kind === "rejected") payload.rejection = { reason: "Recipient suppressed", party: "cloudflare", detail: "" };
  if (kind === "complained") payload.complaint = { type: "abuse" };
  return {
    type: `cf.email.sending.message.${kind}`,
    source: { type: "email.sending", zoneId: "zone-placeholder", domain: fields.domain ?? "kite.example" },
    payload,
    metadata: { eventSubscriptionId: "sub-placeholder", eventSchemaVersion: 1, eventTimestamp: fields.at ?? new Date().toISOString() },
  };
}

async function consume(...bodies: unknown[]) {
  const batch = createMessageBatch("kite-email-events", bodies.map((body, i) => ({ id: `m${i}`, timestamp: new Date(), attempts: 1, body })));
  const ctx = createExecutionContext();
  await handleDeliveryBatch(batch, env);
  return getQueueResult(batch, ctx);
}

async function sentMessage(tp: TestProject, to = ["c@outside.example"], subject = "Subject") {
  nextProviderId = `<${crypto.randomUUID()}@${tp.project.domain}>`;
  const { message } = await sendNow(env, owner(), { project_id: tp.project.id, from: `hello@${tp.project.domain}`, to, subject, text: "Body" });
  return message;
}

const statusOf = async (id: string) => (await first<MessageRow>(env.DB, "SELECT * FROM messages WHERE id = ?", id))!;
const events = (messageId: string) => all<{ event: string; recipient: string; code: string; reason: string }>(env.DB, "SELECT * FROM delivery_events WHERE message_id = ? ORDER BY occurred_at", messageId);
const ctxFor = (tp: TestProject, message: { provider_id: string | null }, extra: Parameters<typeof event>[1] = {}) => ({
  messageId: message.provider_id!,
  sender: `hello@${tp.project.domain}`,
  domain: tp.project.domain,
  ...extra,
});

describe("handleDeliveryBatch", () => {
  it("marks a message delivered and stores the event", async () => {
    const tp = await makeProject();
    const message = await sentMessage(tp);
    const result = await consume(event("delivered", ctxFor(tp, message, { at: "2026-12-20T10:00:00.000Z" })));
    expect(result.explicitAcks).toEqual(["m0"]);
    expect(result.retryMessages).toEqual([]);
    expect((await statusOf(message.id)).status).toBe("delivered");
    expect(await events(message.id)).toMatchObject([{ event: "delivered", recipient: "c@outside.example", code: "2.0.0" }]);
    expect((await getMessage(env, owner(), message.id)).delivery_events[0]?.occurred_at).toBe("2026-12-20T10:00:00.000Z");
  });

  it("matches a bare messageId against a bracketed provider id", async () => {
    const tp = await makeProject();
    const message = await sentMessage(tp);
    await consume(event("delivered", ctxFor(tp, message, { messageId: message.provider_id!.slice(1, -1) })));
    expect((await statusOf(message.id)).status).toBe("delivered");
  });

  it("marks a hard bounce on the message and lists the address", async () => {
    const tp = await makeProject();
    const message = await sentMessage(tp, ["gone@outside.example"]);
    await consume(event("bounced", ctxFor(tp, message, { recipient: "gone@outside.example" })));
    const row = await statusOf(message.id);
    expect(row.status).toBe("bounced");
    expect(row.error).toContain("550 5.1.1 User unknown");
    expect(await listBounced(env, owner(), tp.project.id)).toMatchObject([
      { address: "gone@outside.example", reason: "550 5.1.1 User unknown" },
    ]);
  });

  it("only records a soft bounce or deferral", async () => {
    const tp = await makeProject();
    const message = await sentMessage(tp);
    await consume(event("deferred", ctxFor(tp, message)), event("bounced", ctxFor(tp, message, { hard: false })));
    expect((await statusOf(message.id)).status).toBe("sent");
    expect((await events(message.id)).map((e) => e.event).sort()).toEqual(["bounced", "deferred"]);
    expect(await listBounced(env, owner(), tp.project.id)).toEqual([]);
  });

  it("marks failed and rejected as failed", async () => {
    const tp = await makeProject();
    const one = await sentMessage(tp);
    const two = await sentMessage(tp);
    await consume(event("failed", ctxFor(tp, one)), event("rejected", ctxFor(tp, two)));
    expect(await statusOf(one.id)).toMatchObject({ status: "failed", error: "c@outside.example: Connection refused" });
    expect(await statusOf(two.id)).toMatchObject({ status: "failed", error: "c@outside.example: Recipient suppressed" });
  });

  it("records a complaint and lists the address, keeping the status", async () => {
    const tp = await makeProject();
    const message = await sentMessage(tp);
    await consume(event("delivered", ctxFor(tp, message)), event("complained", ctxFor(tp, message)));
    expect((await statusOf(message.id)).status).toBe("delivered");
    expect(await listBounced(env, owner(), tp.project.id)).toMatchObject([{ address: "c@outside.example", reason: "complaint" }]);
  });

  it("never lets a delivery to one recipient hide a bounce to another, in either order", async () => {
    const tp = await makeProject();
    const to = ["ok@outside.example", "gone@outside.example"];
    const first = await sentMessage(tp, to);
    await consume(event("delivered", ctxFor(tp, first, { recipient: "ok@outside.example" })));
    await consume(event("bounced", ctxFor(tp, first, { recipient: "gone@outside.example" })));
    expect((await statusOf(first.id)).status).toBe("bounced");

    const second = await sentMessage(tp, to);
    await consume(event("bounced", ctxFor(tp, second, { recipient: "gone@outside.example" })));
    await consume(event("delivered", ctxFor(tp, second, { recipient: "ok@outside.example" })));
    const row = await statusOf(second.id);
    expect(row.status).toBe("bounced");
    expect(row.error).toContain("gone@outside.example");

    const third = await sentMessage(tp, to);
    await consume(event("failed", ctxFor(tp, third, { recipient: "ok@outside.example" })), event("bounced", ctxFor(tp, third, { recipient: "gone@outside.example" })));
    await consume(event("delivered", ctxFor(tp, third, { recipient: "ok@outside.example" })));
    expect((await statusOf(third.id)).status).toBe("bounced");
  });

  it("ignores a repeated event id", async () => {
    const tp = await makeProject();
    const message = await sentMessage(tp);
    const body = event("bounced", ctxFor(tp, message, { eventId: "evt-dup" }));
    await consume(body);
    const result = await consume(body, body);
    expect(result.explicitAcks.sort()).toEqual(["m0", "m1"]);
    expect(await events(message.id)).toHaveLength(1);
  });

  it("stores unknown and malformed events as 'other' without breaking the batch", async () => {
    const tp = await makeProject();
    const message = await sentMessage(tp);
    const result = await consume(
      { type: "cf.email.sending.message.opened", payload: { eventId: "evt-unknown", messageId: message.provider_id } },
      "not json at all",
      null,
      42,
      event("delivered", ctxFor(tp, message)),
    );
    expect(result.explicitAcks.sort()).toEqual(["m0", "m1", "m2", "m3", "m4"]);
    expect(result.retryMessages).toEqual([]);
    expect((await statusOf(message.id)).status).toBe("delivered");
    const stored = await all<{ event: string; message_id: string | null }>(env.DB, "SELECT event, message_id FROM delivery_events WHERE event = 'other'");
    expect(stored.length).toBeGreaterThanOrEqual(4);
    expect(stored).toContainEqual({ event: "other", message_id: message.id });
  });

  it("falls back to sender, recipient and subject within 24 hours when the id does not match", async () => {
    const tp = await makeProject();
    const message = await sentMessage(tp, ["c@outside.example"], "Fallback subject");
    await sentMessage(tp, ["someone-else@outside.example"], "Fallback subject");
    const sentAt = Date.parse((await statusOf(message.id)).sent_at!);
    await consume(event("bounced", ctxFor(tp, message, { messageId: "<unrelated@cloudflare.example>", subject: "Fallback subject", at: new Date(sentAt + 60_000).toISOString() })));
    expect((await statusOf(message.id)).status).toBe("bounced");

    // Too late: more than 24 hours after sending.
    const old = await sentMessage(tp, ["late@outside.example"], "Old");
    const oldAt = Date.parse((await statusOf(old.id)).sent_at!);
    await consume(event("bounced", ctxFor(tp, old, { messageId: "<x@y.example>", recipient: "late@outside.example", subject: "Old", at: new Date(oldAt + 25 * 3600_000).toISOString() })));
    expect((await statusOf(old.id)).status).toBe("sent");
  });

  it("keeps an event that matches no message, scoped to the sending domain's project", async () => {
    const tp = await makeProject();
    await consume(event("bounced", { messageId: "<nothing@x.example>", sender: `hello@${tp.project.domain}`, domain: tp.project.domain, recipient: "nobody@outside.example", eventId: "evt-orphan" }));
    const row = await first<{ message_id: string | null; project_id: string }>(env.DB, "SELECT message_id, project_id FROM delivery_events WHERE event_id = 'evt-orphan'");
    expect(row).toEqual({ message_id: null, project_id: tp.project.id });
    expect((await listBounced(env, owner(), tp.project.id)).map((b) => b.address)).toEqual(["nobody@outside.example"]);
  });

  it("retries only the message whose storage failed", async () => {
    const tp = await makeProject();
    const message = await sentMessage(tp);
    const prepare = env.DB.prepare.bind(env.DB);
    let failNext = true;
    vi.spyOn(env.DB, "prepare").mockImplementation((sql: string) => {
      if (sql.includes("INSERT INTO delivery_events") && failNext) {
        failNext = false;
        throw new Error("D1 is unavailable");
      }
      return prepare(sql);
    });
    const result = await consume(event("delivered", ctxFor(tp, message, { eventId: "evt-a" })), event("delivered", ctxFor(tp, message, { eventId: "evt-b" })));
    expect(result.retryMessages.map((m) => m.msgId)).toEqual(["m0"]);
    expect(result.explicitAcks).toEqual(["m1"]);
  });
});

describe("parseDeliveryEvent", () => {
  it("reads the documented fields and prefers the enhanced status code", async () => {
    const parsed = await parseDeliveryEvent(event("bounced", { messageId: "<id@kite.example>", recipient: "User@Outside.example", eventId: "e-1", at: "2026-06-01T02:48:57.132Z" }));
    expect(parsed).toMatchObject({
      eventId: "e-1",
      event: "bounced",
      messageId: "<id@kite.example>",
      recipient: "user@outside.example",
      code: "5.1.1",
      reason: "550 5.1.1 User unknown",
      hardBounce: true,
      occurredAt: "2026-06-01T02:48:57.132Z",
      domain: "kite.example",
    });
  });

  it("synthesizes a stable event id when Cloudflare gives none", async () => {
    const body = { type: "something" };
    const a = await parseDeliveryEvent(body);
    const b = await parseDeliveryEvent({ type: "something" });
    expect(a.eventId).toBe(b.eventId);
    expect(a.event).toBe("other");
  });
});

describe("bounced addresses", () => {
  it("can be listed and cleared only by the owner", async () => {
    const tp = await makeProject();
    await run(env.DB, "INSERT INTO bounced_addresses (project_id, address, reason, last_bounced_at) VALUES (?, 'gone@outside.example', 'x', ?)", tp.project.id, new Date().toISOString());
    const reader = await makeAgent({ [tp.project.id]: { permissions: ["email_read"] } });
    expect(await listBounced(env, owner(), tp.project.id)).toHaveLength(1);
    expect((await appError(listBounced(env, reader, tp.project.id))).status).toBe(403);
    expect((await appError(clearBounced(env, reader, tp.project.id, "gone@outside.example"))).status).toBe(403);
    await clearBounced(env, owner(), tp.project.id, "Gone@Outside.example");
    expect(await listBounced(env, owner(), tp.project.id)).toEqual([]);
    expect((await appError(clearBounced(env, owner(), tp.project.id, "gone@outside.example"))).status).toBe(404);
  });
});
