import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { handleInbound } from "../src/email/inbound";
import { run } from "../src/services/db";
import { countMessages, getMessage, getRawMessage, listMessages, type MessageSummary } from "../src/services/messages";
import { createDraft, sendNow } from "../src/services/outbound";
import { appError, env, makeAgent, makeProject, owner, type TestProject } from "./helpers";
import { fakeEmail, rawMessage } from "./mail";

beforeEach(() => {
  vi.spyOn(env.EMAIL, "send").mockImplementation(async () => ({ messageId: `<${crypto.randomUUID()}@kite.example>` }));
});
afterEach(() => {
  vi.restoreAllMocks();
});

async function receive(
  tp: TestProject,
  options: Parameters<typeof rawMessage>[0] = {},
  envelopeTo = `hello@${tp.project.domain}`,
): Promise<MessageSummary> {
  const messageId = options.messageId ?? `<${crypto.randomUUID()}@outside.example>`;
  await handleInbound(fakeEmail(rawMessage({ ...options, messageId }), { to: envelopeTo }), env);
  const page = await listMessages(env, owner(), { project_id: tp.project.id, direction: "in", limit: 200 });
  return page.messages.find((message) => message.header_message_id === messageId)!;
}

/** Pins created_at, so ordering tests do not depend on inserts landing in different milliseconds. */
const at = (message: MessageSummary, time: string) => run(env.DB, "UPDATE messages SET created_at = ? WHERE id = ?", time, message.id);

const draftOf = (tp: TestProject, actor: Parameters<typeof createDraft>[1], subject = "Draft") =>
  createDraft(env, actor, { project_id: tp.project.id, from: `hello@${tp.project.domain}`, to: ["c@outside.example"], subject, text: "Body" });

describe("listMessages", () => {
  it("returns metadata and previews only, newest first, with storage keys hidden", async () => {
    const tp = await makeProject();
    await at(await receive(tp, { subject: "First", text: "one" }), "2026-12-20T10:00:00.000Z");
    await at(await receive(tp, { subject: "Second", text: "two" }), "2026-12-20T10:00:01.000Z");
    const { messages, next_cursor } = await listMessages(env, owner(), { project_id: tp.project.id });
    expect(messages.map((message) => message.subject)).toEqual(["Second", "First"]);
    expect(next_cursor).toBeNull();
    const message = messages[0] as unknown as Record<string, unknown>;
    expect(message).not.toHaveProperty("body");
    expect(message).not.toHaveProperty("raw_key");
    expect(message).not.toHaveProperty("body_key");
    expect(message.has_raw).toBe(true);
    expect(message.to_addrs).toEqual(["hello@project.example"]); // the header To, as rawMessage writes it
  });

  it("filters by direction, status, thread and text, escaping LIKE wildcards", async () => {
    const tp = await makeProject();
    const root = await receive(tp, { subject: "Invoice 100% paid", text: "thanks" });
    await receive(tp, { subject: "Invoice 1000 paid_late", text: "other", inReplyTo: root.header_message_id! });
    await sendNow(env, owner(), { project_id: tp.project.id, from: `hello@${tp.project.domain}`, to: ["buyer@outside.example"], subject: "Shipped", text: "Box" });
    await draftOf(tp, owner());

    const list = (filter: Parameters<typeof listMessages>[2]) =>
      listMessages(env, owner(), { project_id: tp.project.id, ...filter }).then((page) => page.messages.map((m) => m.subject).sort());
    expect(await list({ direction: "out" })).toEqual(["Draft", "Shipped"]);
    expect(await list({ status: "draft" })).toEqual(["Draft"]);
    expect(await list({ status: ["sent", "draft"] })).toEqual(["Draft", "Shipped"]);
    expect(await list({ thread_id: root.thread_id })).toEqual(["Invoice 100% paid", "Invoice 1000 paid_late"]);
    expect(await list({ q: "100%" })).toEqual(["Invoice 100% paid"]);
    expect(await list({ q: "paid_" })).toEqual(["Invoice 1000 paid_late"]);
    expect(await list({ q: "buyer@" })).toEqual(["Shipped"]);
    expect(await list({ q: "THANKS" })).toEqual(["Invoice 100% paid"]);
    expect(await list({ q: "x".repeat(300) })).toEqual([]);
    expect((await appError(listMessages(env, owner(), { status: "bogus" as never }))).status).toBe(400);
  });

  it("finds mail by recipient: q in part of envelope_to, to as one whole address", async () => {
    const tp = await makeProject();
    const at = (local: string) => `${local}@${tp.project.domain}`;
    // As with Bcc: the To header names someone else, so only the envelope has the plus address.
    const hidden = await receive(tp, { subject: "Hidden", to: "list@outside.example" }, at("hello+run1"));
    await receive(tp, { subject: "Other tag", to: at("hello+run12") }, at("hello+run12"));
    await receive(tp, { subject: "Header only", to: `someone@outside.example, ${at("hello+header")}` });
    await sendNow(env, owner(), { project_id: tp.project.id, from: at("hello"), to: ["buyer@outside.example"], subject: "Shipped", text: "Box" });
    expect(hidden.envelope_to).toBe(at("hello+run1"));

    const list = (filter: Parameters<typeof listMessages>[2]) =>
      listMessages(env, owner(), { project_id: tp.project.id, ...filter }).then((page) => page.messages.map((m) => m.subject).sort());
    expect(await list({ q: "HELLO+run1@" })).toEqual(["Hidden"]);
    expect(await list({ q: "+run1" })).toEqual(["Hidden", "Other tag"]);
    expect(await list({ q: "buyer@" })).toEqual(["Shipped"]); // outbound: envelope_to is null

    expect(await list({ to: at("hello+run1") })).toEqual(["Hidden"]);
    expect(await list({ to: ` ${at("Hello+RUN1").toUpperCase()} ` })).toEqual(["Hidden"]);
    expect(await list({ to: at("hello+header") })).toEqual(["Header only"]);
    expect(await list({ to: at("hello") })).toEqual(["Header only"]); // delivered to hello@; no tagged mail
    expect(await list({ to: at("hello+run") })).toEqual([]);
    expect(await list({ to: "buyer@outside.example" })).toEqual(["Shipped"]);
    expect(await list({ to: "buyer@outside.example", direction: "in" })).toEqual([]);
  });

  it("refuses a to that is not one address, and tolerates an unreadable to_addrs", async () => {
    const tp = await makeProject();
    for (const to of ["", "hello", "hello run1@project.example", `${"x".repeat(320)}@project.example`]) {
      expect((await appError(listMessages(env, owner(), { to }))).status).toBe(400);
    }
    const message = await receive(tp);
    await run(env.DB, "UPDATE messages SET to_addrs = 'not json' WHERE id = ?", message.id);
    const page = await listMessages(env, owner(), { project_id: tp.project.id, to: `hello@${tp.project.domain}` });
    expect(page.messages.map((m) => m.id)).toEqual([message.id]);
    // No envelope match, so the unreadable To list itself is looked at.
    expect((await listMessages(env, owner(), { project_id: tp.project.id, to: "someone@outside.example" })).messages).toEqual([]);
  });

  it("keeps an agent's scope when filtering by recipient", async () => {
    const readable = await makeProject();
    const hidden = await makeProject();
    const drafts = await makeProject();
    const to = "shared@outside.example";
    for (const tp of [readable, hidden, drafts]) await receive(tp, { subject: tp.project.id, to });
    const agentActor = await makeAgent({
      [readable.project.id]: { permissions: ["email_read"] },
      [drafts.project.id]: { permissions: ["email_draft"], senders: [drafts.addresses.hello!.id] },
    });
    expect((await listMessages(env, agentActor, { to })).messages.map((m) => m.subject)).toEqual([readable.project.id]);
    expect((await listMessages(env, agentActor, { q: `hello@${drafts.project.domain}` })).messages).toEqual([]);
    expect((await appError(listMessages(env, agentActor, { project_id: hidden.project.id, to }))).status).toBe(404);
  });

  it("pages with a cursor and caps the limit", async () => {
    const tp = await makeProject();
    for (let i = 0; i < 5; i++) await at(await receive(tp, { subject: `M${i}` }), `2026-12-20T10:00:0${i}.000Z`);
    const seen: string[] = [];
    let cursor: string | undefined;
    do {
      const page = await listMessages(env, owner(), { project_id: tp.project.id, limit: 2, cursor });
      expect(page.messages.length).toBeLessThanOrEqual(2);
      seen.push(...page.messages.map((message) => message.subject));
      cursor = page.next_cursor ?? undefined;
    } while (cursor);
    expect(seen).toEqual(["M4", "M3", "M2", "M1", "M0"]);
    expect((await appError(listMessages(env, owner(), { cursor: "garbage" }))).status).toBe(400);
    expect((await listMessages(env, owner(), { project_id: tp.project.id, limit: 100000 })).messages).toHaveLength(5);
  });

  it("shows an agent only projects it can read, plus its own drafts where it can only draft", async () => {
    const readable = await makeProject();
    const draftOnly = await makeProject();
    const hidden = await makeProject();
    await receive(readable, { subject: "Readable mail" });
    await receive(draftOnly, { subject: "Not for the drafter" });
    await receive(hidden, { subject: "Hidden mail" });
    const agentActor = await makeAgent({
      [readable.project.id]: { permissions: ["email_read"] },
      [draftOnly.project.id]: { permissions: ["email_draft"], senders: [draftOnly.addresses.hello!.id] },
    });
    const otherAgent = await makeAgent({ [draftOnly.project.id]: { permissions: ["email_draft"], senders: [draftOnly.addresses.hello!.id] } });
    await draftOf(draftOnly, agentActor, "My draft");
    await draftOf(draftOnly, otherAgent, "Their draft");
    await draftOf(draftOnly, owner(), "Owner draft");

    const all = (await listMessages(env, agentActor, { limit: 200 })).messages.map((m) => m.subject).sort();
    expect(all).toEqual(["My draft", "Readable mail"]);
    expect((await listMessages(env, agentActor, { project_id: draftOnly.project.id })).messages.map((m) => m.subject)).toEqual(["My draft"]);
    expect((await appError(listMessages(env, agentActor, { project_id: hidden.project.id }))).status).toBe(404);
    expect((await listMessages(env, await makeAgent({}), {})).messages).toEqual([]);
  });
});

describe("getMessage", () => {
  it("returns the body and, for outbound, the delivery events", async () => {
    const tp = await makeProject();
    const inbound = await receive(tp, { subject: "Hi", text: "Hello body", html: "<p>Hello <script>x</script></p>" });
    const detail = await getMessage(env, owner(), inbound.id);
    expect(detail.body?.text.trim()).toBe("Hello body");
    expect(detail.body?.html).toContain("<script>"); // stored as-is; the panel renders it sandboxed
    expect(detail.delivery_events).toEqual([]);

    const { message } = await sendNow(env, owner(), { project_id: tp.project.id, from: `hello@${tp.project.domain}`, to: ["c@outside.example"], subject: "S", text: "T" });
    await run(
      env.DB,
      `INSERT INTO delivery_events (id, event_id, message_id, project_id, event, recipient, occurred_at, payload)
       VALUES ('e1', 'evt-1', ?, ?, 'delivered', 'c@outside.example', '2026-12-20T10:00:00.000Z', '{}')`,
      message.id, tp.project.id,
    );
    const out = await getMessage(env, owner(), message.id);
    expect(out.delivery_events).toEqual([
      { id: "e1", event: "delivered", recipient: "c@outside.example", reason: null, code: null, occurred_at: "2026-12-20T10:00:00.000Z" },
    ]);
  });

  it("answers 404, not 403, for mail of a project the agent has no grant for", async () => {
    const tp = await makeProject();
    const other = await makeProject();
    const message = await receive(tp);
    const outsider = await makeAgent({ [other.project.id]: { permissions: ["email_read"] } });
    expect((await appError(getMessage(env, outsider, message.id))).status).toBe(404);
    expect((await appError(getRawMessage(env, outsider, message.id))).status).toBe(404);
    const noRead = await makeAgent({ [tp.project.id]: { permissions: ["templates_read"] } });
    expect((await appError(getMessage(env, noRead, message.id))).status).toBe(404);
    expect((await appError(getMessage(env, owner(), "no-such-id"))).status).toBe(404);
  });

  it("lets a draft-only agent read its own drafts but not received mail or others' drafts", async () => {
    const tp = await makeProject();
    const inbound = await receive(tp);
    const drafter = await makeAgent({ [tp.project.id]: { permissions: ["email_draft"], senders: [tp.addresses.hello!.id] } });
    const own = await draftOf(tp, drafter);
    const owners = await draftOf(tp, owner());
    expect((await getMessage(env, drafter, own.message.id)).body?.text).toBe("Body");
    expect((await appError(getMessage(env, drafter, owners.message.id))).status).toBe(404);
    expect((await appError(getMessage(env, drafter, inbound.id))).status).toBe(404);
  });
});

describe("getRawMessage", () => {
  it("returns the stored .eml to the owner and to agents with email_read", async () => {
    const tp = await makeProject();
    const message = await receive(tp, { subject: "Raw please" });
    const raw = await getRawMessage(env, owner(), message.id);
    expect(await new Response(raw.raw).text()).toContain("Subject: Raw please");
    const reader = await makeAgent({ [tp.project.id]: { permissions: ["email_read"] } });
    expect(await new Response((await getRawMessage(env, reader, message.id)).raw).text()).toContain("Raw please");
  });

  it("has no raw for outbound messages, and a draft-only agent gets none", async () => {
    const tp = await makeProject();
    const drafter = await makeAgent({ [tp.project.id]: { permissions: ["email_draft"], senders: [tp.addresses.hello!.id] } });
    const { message } = await draftOf(tp, drafter);
    expect((await appError(getRawMessage(env, owner(), message.id))).status).toBe(404);
    expect((await appError(getRawMessage(env, drafter, message.id))).status).toBe(404);
  });
});

describe("an agent's own mail", () => {
  it("an agent with only a send permission lists and reads its own sends there, and nothing else", async () => {
    const tp = await makeProject();
    const inbound = await receive(tp, { subject: "Received" });
    const sender = await makeAgent({ [tp.project.id]: { permissions: ["email_send_free"], senders: [tp.addresses.hello!.id] } });
    const other = await makeAgent({ [tp.project.id]: { permissions: ["email_send_free"], senders: [tp.addresses.hello!.id] } });
    const compose = { project_id: tp.project.id, from: `hello@${tp.project.domain}`, to: ["c@outside.example"], text: "T" };
    const mine = await sendNow(env, sender, { ...compose, subject: "Mine" });
    const theirs = await sendNow(env, other, { ...compose, subject: "Theirs" });
    const owners = await sendNow(env, owner(), { ...compose, subject: "Owner's" });

    expect((await listMessages(env, sender, {})).messages.map((m) => m.subject)).toEqual(["Mine"]);
    expect((await listMessages(env, sender, { project_id: tp.project.id })).messages.map((m) => m.subject)).toEqual(["Mine"]);
    expect((await getMessage(env, sender, mine.message.id)).body?.text).toBe("T");
    for (const id of [theirs.message.id, owners.message.id, inbound.id]) {
      expect((await appError(getMessage(env, sender, id))).status).toBe(404);
    }
    expect((await appError(getRawMessage(env, sender, mine.message.id))).status).toBe(404);

    // A template-only sender is covered too; a grant without any email permission is not.
    const templateSender = await makeAgent({ [tp.project.id]: { permissions: ["email_send_template"] } });
    expect((await listMessages(env, templateSender, { project_id: tp.project.id })).messages).toEqual([]);
    await run(env.DB, "UPDATE messages SET author_agent_id = ? WHERE id = ?", templateSender.agentId, theirs.message.id);
    expect((await getMessage(env, templateSender, theirs.message.id)).id).toBe(theirs.message.id);
    const reader = await makeAgent({ [tp.project.id]: { permissions: ["templates_read"] } });
    await run(env.DB, "UPDATE messages SET author_agent_id = ? WHERE id = ?", reader.agentId, owners.message.id);
    expect((await appError(getMessage(env, reader, owners.message.id))).status).toBe(404);
    expect((await appError(listMessages(env, reader, { project_id: tp.project.id }))).status).toBe(404);
  });
});

describe("author_kind filter and counts", () => {
  it("filters by author_kind and counts agents' pending drafts across projects", async () => {
    const a = await makeProject();
    const b = await makeProject();
    await receive(a, { subject: "In" });
    const drafterA = await makeAgent({ [a.project.id]: { permissions: ["email_draft"], senders: [a.addresses.hello!.id] } });
    const drafterB = await makeAgent({ [b.project.id]: { permissions: ["email_draft"], senders: [b.addresses.hello!.id] } });
    const before = (await countMessages(env, owner())).drafts_pending;
    await draftOf(a, drafterA, "Agent A");
    const discarded = await draftOf(b, drafterB, "Agent B");
    await draftOf(b, drafterB, "Agent B2");
    await draftOf(a, owner(), "Owner draft");
    await run(env.DB, "UPDATE messages SET status = 'discarded' WHERE id = ?", discarded.message.id);

    expect((await countMessages(env, owner())).drafts_pending).toBe(before + 2);
    expect((await appError(countMessages(env, drafterA))).status).toBe(403);

    const subjects = async (filter: Parameters<typeof listMessages>[2]) =>
      (await listMessages(env, owner(), { project_id: a.project.id, ...filter })).messages.map((m) => m.subject);
    expect(await subjects({ author_kind: "agent" })).toEqual(["Agent A"]);
    expect(await subjects({ author_kind: "owner" })).toEqual(["Owner draft"]);
    expect(await subjects({ author_kind: "external" })).toEqual(["In"]);
    expect((await appError(listMessages(env, owner(), { author_kind: "robot" as never }))).status).toBe(400);
  });
});
