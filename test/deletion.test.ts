import { createExecutionContext, createMessageBatch, getQueueResult } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, type MockInstance, vi } from "vitest";
import type { Permission } from "../src/auth/actor";
import { actorFromKey } from "../src/auth/keys";
import { handleInbound } from "../src/email/inbound";
import { getAgent, updateAgent } from "../src/services/agents";
import { all, first, run } from "../src/services/db";
import { DELETE_MAX, deleteMessage, deleteMessages } from "../src/services/deletion";
import { handleDeliveryBatch } from "../src/services/delivery";
import { imageCachePrefix } from "../src/services/images";
import { bodyKey, countMessages, getMessage, listMessages, type MessageRow, type MessageStatus } from "../src/services/messages";
import { approveDraft, createDraft, discardDraft, resolveStuck, sendNow, updateDraft } from "../src/services/outbound";
import { call, json } from "./api-helpers";
import { appError, env, makeAgent, makeProject, owner, type TestProject } from "./helpers";
import { fakeEmail, rawMessage } from "./mail";
import { agentKey, callTool } from "./mcp-helpers";

const EVERYTHING_ELSE: Permission[] = ["email_read", "email_draft", "email_send_template", "email_send_free", "templates_read", "templates_write"];

let send: MockInstance<SendEmail["send"]>;
beforeEach(() => {
  send = vi.spyOn(env.EMAIL, "send").mockImplementation(async () => ({ messageId: `<${crypto.randomUUID()}@kite.example>` }));
});
afterEach(() => {
  vi.restoreAllMocks();
});

const row = (id: string) => first<MessageRow>(env.DB, "SELECT * FROM messages WHERE id = ?", id);
const stored = async (key: string) => (await env.MAIL.head(key)) !== null;
const eventsOf = (id: string) => all(env.DB, "SELECT id FROM delivery_events WHERE message_id = ?", id);

async function receive(tp: TestProject, options: Parameters<typeof rawMessage>[0] = {}): Promise<MessageRow> {
  const messageId = options.messageId ?? `<${crypto.randomUUID()}@outside.example>`;
  await handleInbound(fakeEmail(rawMessage({ ...options, messageId }), { to: `hello@${tp.project.domain}` }), env);
  return (await first<MessageRow>(env.DB, "SELECT * FROM messages WHERE project_id = ? AND header_message_id = ?", tp.project.id, messageId))!;
}

const mail = (tp: TestProject, extra: Record<string, unknown> = {}) => ({
  project_id: tp.project.id,
  from: `hello@${tp.project.domain}`,
  to: ["customer@outside.example"],
  subject: "Your order",
  text: "It shipped.",
  ...extra,
});
const draftOf = async (tp: TestProject, extra: Record<string, unknown> = {}) => (await createDraft(env, owner(), mail(tp, extra))).message;
const sentOf = async (tp: TestProject, extra: Record<string, unknown> = {}) => (await sendNow(env, owner(), mail(tp, extra))).message;
const setStatus = (id: string, status: MessageStatus) => run(env.DB, "UPDATE messages SET status = ? WHERE id = ?", status, id);

/** A delivery event for a sent message, through the queue consumer. */
async function deliverEvent(tp: TestProject, message: { provider_id: string | null; subject: string }, kind = "delivered", eventId: string = crypto.randomUUID()) {
  const body = {
    type: `cf.email.sending.message.${kind}`,
    source: { type: "email.sending", domain: tp.project.domain },
    payload: {
      eventId,
      messageId: message.provider_id,
      sender: `hello@${tp.project.domain}`,
      recipient: "customer@outside.example",
      subject: message.subject,
      ...(kind === "bounced" ? { bounce: { type: "hard", reason: "User unknown" } } : {}),
    },
    metadata: { eventTimestamp: new Date().toISOString() },
  };
  const batch = createMessageBatch("kite-email-events", [{ id: "m0", timestamp: new Date(), attempts: 1, body }]);
  const ctx = createExecutionContext();
  await handleDeliveryBatch(batch, env);
  return { eventId, result: await getQueueResult(batch, ctx) };
}

describe("deleteMessage by the owner", () => {
  it("removes a received message: the row, the raw and body objects and its cached images, and nothing of another message", async () => {
    const tp = await makeProject();
    const gone = await receive(tp);
    const kept = await receive(tp);
    for (const message of [gone, kept]) await env.MAIL.put(`${imageCachePrefix(tp.project.id, message.id)}abc`, "image");

    await deleteMessage(env, owner(), gone.id);
    expect(await row(gone.id)).toBeNull();
    expect(await stored(gone.raw_key!)).toBe(false);
    expect(await stored(gone.body_key!)).toBe(false);
    expect((await env.MAIL.list({ prefix: imageCachePrefix(tp.project.id, gone.id) })).objects).toEqual([]);

    expect((await getMessage(env, owner(), kept.id)).body).not.toBeNull();
    expect(await stored(kept.raw_key!)).toBe(true);
    expect((await env.MAIL.list({ prefix: imageCachePrefix(tp.project.id, kept.id) })).objects).toHaveLength(1);
  });

  it("removes a sent message with its delivery events", async () => {
    const tp = await makeProject();
    const message = await sentOf(tp);
    await deliverEvent(tp, message);
    expect(await eventsOf(message.id)).toHaveLength(1);
    await deleteMessage(env, owner(), message.id);
    expect(await row(message.id)).toBeNull();
    expect(await all(env.DB, "SELECT id FROM delivery_events WHERE project_id = ?", tp.project.id)).toEqual([]);
  });

  it("deletes in every status except sending", async () => {
    const tp = await makeProject();
    for (const status of ["draft", "sent", "delivered", "bounced", "failed", "discarded"] as const) {
      const message = await draftOf(tp);
      const key = (await row(message.id))!.body_key!;
      await setStatus(message.id, status);
      await deleteMessage(env, owner(), message.id);
      expect(await row(message.id), status).toBeNull();
      expect(await stored(key), status).toBe(false);
    }

    const sending = await draftOf(tp);
    await setStatus(sending.id, "sending");
    const refused = await appError(deleteMessage(env, owner(), sending.id));
    expect(refused).toMatchObject({ status: 409, code: "conflict" });
    expect(refused.message).toMatch(/being sent/);
    expect((await getMessage(env, owner(), sending.id)).body).not.toBeNull();
  });

  it("refuses while a send is really in flight, and the send completes", async () => {
    const tp = await makeProject();
    const draft = await draftOf(tp);
    let status = 0;
    send.mockImplementationOnce(async () => {
      status = (await appError(deleteMessage(env, owner(), draft.id))).status;
      return { messageId: "<in-flight@kite.example>" };
    });
    expect((await approveDraft(env, owner(), draft.id)).message.status).toBe("sent");
    expect(status).toBe(409);
  });

  it("refuses a message that a send claims between the check and the delete", async () => {
    const tp = await makeProject();
    const draft = await draftOf(tp);
    const prepare = env.DB.prepare.bind(env.DB);
    let claimed = false;
    vi.spyOn(env.DB, "prepare").mockImplementation((sql) => {
      if (!sql.startsWith("DELETE FROM messages") || claimed) return prepare(sql);
      claimed = true;
      const statement = prepare(sql);
      return {
        bind: (...args: unknown[]) => ({
          all: async () => {
            await prepare("UPDATE messages SET status = 'sending' WHERE id = ?").bind(draft.id).run();
            return statement.bind(...args).all();
          },
        }),
      } as unknown as D1PreparedStatement;
    });
    expect((await appError(deleteMessage(env, owner(), draft.id))).status).toBe(409);
    expect(claimed).toBe(true);
    expect((await getMessage(env, owner(), draft.id)).body).not.toBeNull();
  });

  it("removes the current body of an edited draft", async () => {
    const tp = await makeProject();
    const draft = await draftOf(tp);
    await updateDraft(env, owner(), draft.id, { subject: "New", text: "New text" });
    const key = (await row(draft.id))!.body_key!;
    expect(key).not.toBe(bodyKey(tp.project.id, draft.id));
    await deleteMessage(env, owner(), draft.id);
    expect(await stored(key)).toBe(false);
    expect((await env.MAIL.list({ prefix: `body/${tp.project.id}/` })).objects).toEqual([]);
  });

  it("is a 404 for an unknown id and the second time", async () => {
    const tp = await makeProject();
    const message = await receive(tp);
    expect((await appError(deleteMessage(env, owner(), crypto.randomUUID()))).status).toBe(404);
    expect((await appError(deleteMessage(env, owner(), ""))).status).toBe(404);
    await deleteMessage(env, owner(), message.id);
    expect((await appError(deleteMessage(env, owner(), message.id))).status).toBe(404);
  });

  it("succeeds and logs when R2 fails after the row is gone", async () => {
    const tp = await makeProject();
    const message = await receive(tp);
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(env.MAIL, "delete").mockRejectedValue(new Error("R2 is down"));
    await deleteMessage(env, owner(), message.id);
    expect(await row(message.id)).toBeNull();
    expect(log).toHaveBeenCalledWith(expect.stringContaining(message.raw_key!), expect.any(Error));
  });

  it("takes a pending draft off the count", async () => {
    const tp = await makeProject();
    const drafter = await makeAgent({ [tp.project.id]: { permissions: ["email_draft"], senders: [tp.addresses.hello!.id] } });
    const before = (await countMessages(env, owner())).drafts_pending;
    const { message } = await createDraft(env, drafter, mail(tp));
    expect((await countMessages(env, owner())).drafts_pending).toBe(before + 1);
    await deleteMessage(env, owner(), message.id);
    expect((await countMessages(env, owner())).drafts_pending).toBe(before);
  });
});

describe("deleteMessage by an agent", () => {
  it("needs email_delete: every other permission is not enough, even for its own mail", async () => {
    const tp = await makeProject();
    const strong = await makeAgent({ [tp.project.id]: { permissions: EVERYTHING_ELSE, senders: [tp.addresses.hello!.id] } });
    const received = await receive(tp);
    const { message: own } = await createDraft(env, strong, mail(tp));
    for (const id of [received.id, own.id]) {
      const refused = await appError(deleteMessage(env, strong, id));
      expect(refused.status).toBe(403);
      expect(refused.message).toContain("email_delete");
      expect(await row(id)).not.toBeNull();
    }
  });

  it("email_delete alone is enough, and does not let the agent read", async () => {
    const tp = await makeProject();
    const cleaner = await makeAgent({ [tp.project.id]: { permissions: ["email_delete"] } });
    const received = await receive(tp);
    const sent = await sentOf(tp);
    expect((await appError(getMessage(env, cleaner, received.id))).status).toBe(404);
    expect((await listMessages(env, cleaner)).messages).toEqual([]);
    await deleteMessage(env, cleaner, received.id);
    await deleteMessage(env, cleaner, sent.id);
    expect(await row(received.id)).toBeNull();
    expect(await row(sent.id)).toBeNull();
  });

  it("cannot tell a message it has no reach to from a missing one, whatever its status", async () => {
    const a = await makeProject();
    const b = await makeProject();
    const c = await makeProject();
    // In b the agent has a grant, but one that shows it nothing.
    const cleaner = await makeAgent({
      [a.project.id]: { permissions: ["email_read", "email_delete"] },
      [b.project.id]: { permissions: ["templates_read"] },
    });
    const missing = await appError(deleteMessage(env, cleaner, crypto.randomUUID()));
    expect(missing.status).toBe(404);
    for (const tp of [b, c]) {
      const received = await receive(tp);
      const sending = await draftOf(tp);
      await setStatus(sending.id, "sending");
      for (const id of [received.id, sending.id]) {
        const hidden = await appError(deleteMessage(env, cleaner, id));
        expect([hidden.status, hidden.code, hidden.message]).toEqual([missing.status, missing.code, missing.message]);
        const bulk = await deleteMessages(env, cleaner, [id]);
        expect(bulk.results).toEqual([{ id, deleted: false, error: { code: missing.code, message: missing.message } }]);
        expect(await row(id)).not.toBeNull();
      }
    }
  });
});

describe("deleteMessages", () => {
  it("reports each id on its own; a refused one does not keep the others", async () => {
    const a = await makeProject();
    const b = await makeProject();
    const actor = await makeAgent({
      [a.project.id]: { permissions: ["email_delete"] },
      [b.project.id]: { permissions: ["email_read"] },
    });
    const one = await receive(a);
    const two = await sentOf(a);
    const sending = await draftOf(a);
    await setStatus(sending.id, "sending");
    const readOnly = await receive(b);
    const unknown = crypto.randomUUID();

    const { deleted, results } = await deleteMessages(env, actor, [one.id, unknown, sending.id, readOnly.id, two.id, one.id]);
    expect(deleted).toBe(2);
    expect(results.map((result) => [result.id, result.deleted, result.error?.code])).toEqual([
      [one.id, true, undefined],
      [unknown, false, "not_found"],
      [sending.id, false, "conflict"],
      [readOnly.id, false, "forbidden"],
      [two.id, true, undefined],
    ]);
    expect(await row(one.id)).toBeNull();
    expect(await row(two.id)).toBeNull();
    expect(await stored(one.raw_key!)).toBe(false);
    expect(await row(sending.id)).not.toBeNull();
    expect(await row(readOnly.id)).not.toBeNull();
  });

  it("validates the list and takes a full page of DELETE_MAX", async () => {
    const tp = await makeProject();
    for (const ids of [undefined, "x", [], [1], [""], Array.from({ length: DELETE_MAX + 1 }, () => crypto.randomUUID())]) {
      expect((await appError(deleteMessages(env, owner(), ids))).status).toBe(400);
    }
    const message = await receive(tp);
    const ids = [...Array.from({ length: DELETE_MAX - 1 }, () => crypto.randomUUID()), message.id];
    expect((await deleteMessages(env, owner(), ids)).deleted).toBe(1);
  });
});

describe("after a message is deleted", () => {
  it("stores it again when Cloudflare delivers it again (accepted: there are no tombstones)", async () => {
    const tp = await makeProject();
    const messageId = `<${crypto.randomUUID()}@outside.example>`;
    const before = await receive(tp, { messageId });
    await deleteMessage(env, owner(), before.id);
    const after = await receive(tp, { messageId });
    expect(after.id).not.toBe(before.id);
    expect((await getMessage(env, owner(), after.id)).body).not.toBeNull();
  });

  it("keeps the rest of a thread grouped when its first message goes, and new answers join it", async () => {
    const tp = await makeProject();
    const root = await receive(tp, { subject: "Question" });
    const answer = await sentOf(tp, { subject: "Re: Question", in_reply_to: root.id });
    await deleteMessage(env, owner(), root.id);

    expect(await getMessage(env, owner(), answer.id)).toMatchObject({ thread_id: root.id, in_reply_to: root.id });
    const next = await receive(tp, { subject: "Re: Question", inReplyTo: answer.header_message_id! });
    expect(next.thread_id).toBe(root.id);
    const thread = await listMessages(env, owner(), { thread_id: root.id });
    expect(thread.messages.map((message) => message.id).sort()).toEqual([answer.id, next.id].sort());
    // An answer that names only the deleted message starts a thread of its own.
    const stray = await receive(tp, { inReplyTo: root.header_message_id! });
    expect(stray).toMatchObject({ in_reply_to: null, thread_id: stray.id });
  });

  it("lets a reply draft whose original is gone be read, edited in its thread, and sent without thread headers", async () => {
    const tp = await makeProject();
    const drafter = await makeAgent({ [tp.project.id]: { permissions: ["email_read", "email_draft"], senders: [tp.addresses.hello!.id] } });
    const root = await receive(tp, { subject: "Question" });
    const { message: draft } = await createDraft(env, drafter, mail(tp, { in_reply_to: root.id }));
    await deleteMessage(env, owner(), root.id);

    expect((await getMessage(env, owner(), draft.id)).body).not.toBeNull();
    // The panel sends the stored in_reply_to back with every edit; an agent usually leaves it out.
    await updateDraft(env, owner(), draft.id, { subject: "Re: Question", text: "By the owner", in_reply_to: root.id });
    const { message: edited } = await updateDraft(env, drafter, draft.id, { subject: "Re: Question", text: "By the agent" });
    expect(edited).toMatchObject({ in_reply_to: root.id, thread_id: root.id });
    // Any other missing target is still refused.
    expect((await appError(updateDraft(env, drafter, draft.id, { in_reply_to: crypto.randomUUID() }))).status).toBe(404);

    const { message: sent } = await approveDraft(env, owner(), draft.id, { expected_version: edited.version! });
    expect(sent.status).toBe("sent");
    const outgoing = send.mock.calls.at(-1)![0] as EmailMessageBuilder;
    expect(outgoing).toMatchObject({ subject: "Re: Question", text: "By the agent" });
    expect(outgoing.headers).toBeUndefined();
  });

  it("a deleted draft cannot be approved, edited or discarded, and nothing is sent", async () => {
    const tp = await makeProject();
    const draft = await draftOf(tp);
    await deleteMessage(env, owner(), draft.id);
    for (const attempt of [
      approveDraft(env, owner(), draft.id, { expected_version: draft.version! }),
      updateDraft(env, owner(), draft.id, { text: "x" }),
      discardDraft(env, owner(), draft.id),
      resolveStuck(env, owner(), draft.id, "sent"),
    ]) {
      expect((await appError(attempt)).status).toBe(404);
    }
    expect(send).not.toHaveBeenCalled();
  });

  it("an approval that loses the race to a delete is a 404 and sends nothing, with or without a version", async () => {
    const tp = await makeProject();
    for (const versioned of [true, false]) {
      const draft = await draftOf(tp);
      const prepare = env.DB.prepare.bind(env.DB);
      let raced = false;
      const spy = vi.spyOn(env.DB, "prepare").mockImplementation((sql) => {
        const statement = prepare(sql);
        if (raced || !sql.startsWith("UPDATE messages SET status = 'sending'")) return statement;
        raced = true;
        return {
          bind: (...args: unknown[]) => ({
            run: async () => {
              await deleteMessage(env, owner(), draft.id);
              return statement.bind(...args).run();
            },
          }),
        } as unknown as D1PreparedStatement;
      });
      const failed = await appError(approveDraft(env, owner(), draft.id, versioned ? { expected_version: draft.version! } : {}));
      spy.mockRestore();
      expect(raced).toBe(true);
      expect(failed.status).toBe(404);
    }
    expect(send).not.toHaveBeenCalled();
  });

  it("a send reports success even when the message is deleted right after it went out", async () => {
    const tp = await makeProject();
    const prepare = env.DB.prepare.bind(env.DB);
    let deleted = false;
    vi.spyOn(env.DB, "prepare").mockImplementation((sql) => {
      const statement = prepare(sql);
      if (deleted || !sql.startsWith("UPDATE messages SET status = 'sent'")) return statement;
      deleted = true;
      return {
        bind: (...args: unknown[]) => ({
          first: async () => {
            const settled = await statement.bind(...args).first<MessageRow>();
            await deleteMessage(env, owner(), settled!.id);
            return settled;
          },
        }),
      } as unknown as D1PreparedStatement;
    });
    const { message } = await sendNow(env, owner(), mail(tp));
    expect(deleted).toBe(true);
    expect(message.status).toBe("sent");
    expect(await row(message.id)).toBeNull();
  });

  it("acks a late delivery event for a deleted sent message and still lists the bounced address", async () => {
    const tp = await makeProject();
    const message = await sentOf(tp);
    const first = await deliverEvent(tp, message);
    await deleteMessage(env, owner(), message.id);

    const late = await deliverEvent(tp, message, "bounced");
    const repeated = await deliverEvent(tp, message, "delivered", first.eventId);
    for (const { result } of [late, repeated]) {
      expect(result.explicitAcks).toEqual(["m0"]);
      expect(result.retryMessages).toEqual([]);
    }
    const events = await all<{ message_id: string | null }>(env.DB, "SELECT message_id FROM delivery_events WHERE project_id = ?", tp.project.id);
    expect(events.map((event) => event.message_id)).toEqual([null, null]);
    expect(await all(env.DB, "SELECT address FROM bounced_addresses WHERE project_id = ?", tp.project.id)).toEqual([{ address: "customer@outside.example" }]);
    expect(await row(message.id)).toBeNull();
  });
});

describe("the email_delete permission", () => {
  it("is off unless given, and round-trips through create, update and the key", async () => {
    const tp = await makeProject();
    const { key, agentId } = await agentKey({ [tp.project.id]: { permissions: ["email_read"] } });
    const flag = async () => (await getAgent(env, owner(), agentId)).grants[0]!.permissions.email_delete;
    const allowed = async () => {
      const actor = await actorFromKey(env, key);
      return actor?.kind === "agent" && actor.grants.get(tp.project.id)!.permissions.has("email_delete");
    };
    expect([await flag(), await allowed()]).toEqual([false, false]);
    await updateAgent(env, owner(), agentId, { grants: [{ project_id: tp.project.id, permissions: { email_delete: true } }] });
    expect([await flag(), await allowed()]).toEqual([true, true]);
    await updateAgent(env, owner(), agentId, { grants: [{ project_id: tp.project.id, permissions: { email_read: true } }] });
    expect([await flag(), await allowed()]).toEqual([false, false]);
  });

  it("defaults to 0 in the database, so grants from before the migration stay without it", async () => {
    const tp = await makeProject();
    const { agentId } = await agentKey();
    await run(env.DB, "INSERT INTO agent_grants (agent_id, project_id, email_read) VALUES (?, ?, 1)", agentId, tp.project.id);
    expect(await first(env.DB, "SELECT email_read, email_delete FROM agent_grants WHERE agent_id = ?", agentId)).toEqual({ email_read: 1, email_delete: 0 });
  });
});

describe("the API routes", () => {
  it("DELETE /api/messages/:id answers 204, then 404; 409 while sending; 401 without Access", async () => {
    const tp = await makeProject();
    const message = await receive(tp);
    expect((await call(`/api/messages/${message.id}`, { method: "DELETE", auth: false })).status).toBe(401);
    const deleted = await call(`/api/messages/${message.id}`, { method: "DELETE" });
    expect(deleted.status).toBe(204);
    expect(await deleted.text()).toBe("");
    expect((await call(`/api/messages/${message.id}`)).status).toBe(404);
    expect((await json(`/api/messages/${message.id}`, { method: "DELETE" })).body.error.code).toBe("not_found");

    const sending = await draftOf(tp);
    await setStatus(sending.id, "sending");
    expect((await call(`/api/messages/${sending.id}`, { method: "DELETE" })).status).toBe(409);
  });

  it("POST /api/messages/delete reports per id, and refuses a bad list", async () => {
    const tp = await makeProject();
    const message = await receive(tp);
    const { status, body } = await json("/api/messages/delete", { method: "POST", body: { ids: [message.id, "nope"] } });
    expect(status).toBe(200);
    expect(body).toEqual({
      deleted: 1,
      results: [
        { id: message.id, deleted: true },
        { id: "nope", deleted: false, error: { code: "not_found", message: "Message not found" } },
      ],
    });
    expect((await call("/api/messages/delete", { method: "POST", body: {} })).status).toBe(400);
  });
});

describe("delete_message over MCP", () => {
  it("deletes one message or a list with email_delete only", async () => {
    const tp = await makeProject();
    const { key } = await agentKey({ [tp.project.id]: { permissions: ["email_delete"] } });
    const [one, two, three] = [await receive(tp), await receive(tp), await receive(tp)];
    const single = await callTool(key, "delete_message", { id: one.id });
    expect(single.isError).toBe(false);
    expect(single.data).toEqual({ deleted: 1, results: [{ id: one.id, deleted: true }] });

    const list = await callTool(key, "delete_message", { id: [two.id, one.id, three.id] });
    expect(list.isError).toBe(false);
    expect(list.text).toContain("Deleted 2 of 3");
    expect(list.data.results[1]).toMatchObject({ id: one.id, deleted: false, error: { code: "not_found" } });
    for (const message of [one, two, three]) expect(await row(message.id)).toBeNull();
  });

  it("is a tool error naming the permission without it, for one id and for a list", async () => {
    const tp = await makeProject();
    const { key } = await agentKey({ [tp.project.id]: { permissions: EVERYTHING_ELSE } });
    const message = await receive(tp);
    for (const id of [message.id, [message.id]]) {
      const refused = await callTool(key, "delete_message", { id });
      expect(refused.isError).toBe(true);
      expect(refused.text).toContain("email_delete");
    }
    expect(await row(message.id)).not.toBeNull();
    for (const id of [undefined, [], Array.from({ length: DELETE_MAX + 1 }, () => "x")]) {
      expect((await callTool(key, "delete_message", { id })).isError).toBe(true);
    }
  });
});
