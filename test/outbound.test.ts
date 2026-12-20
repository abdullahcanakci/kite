import { afterEach, beforeEach, describe, expect, it, type MockInstance, vi } from "vitest";
import { handleInbound } from "../src/email/inbound";
import { first, run } from "../src/services/db";
import { getMessage, type MessageRow } from "../src/services/messages";
import {
  approveDraft,
  createDraft,
  discardDraft,
  retryFailed,
  sendNow,
  updateDraft,
} from "../src/services/outbound";
import { deleteAddress, updateAddress } from "../src/services/projects";
import { createTemplate } from "../src/services/templates";
import { appError, env, makeAgent, makeProject, owner, type TestProject } from "./helpers";
import { fakeEmail, rawMessage } from "./mail";

let send: MockInstance<SendEmail["send"]>;
let counter = 0;

beforeEach(() => {
  send = vi.spyOn(env.EMAIL, "send").mockImplementation(async () => ({ messageId: `<sent-${++counter}@kite.example>` }));
});
afterEach(() => {
  vi.restoreAllMocks();
});

/** The builder object the last call passed to env.EMAIL.send. */
const sent = (call = -1): EmailMessageBuilder => send.mock.calls.at(call)![0] as EmailMessageBuilder;
const row = (id: string) => first<MessageRow>(env.DB, "SELECT * FROM messages WHERE id = ?", id) as Promise<MessageRow>;

const freeForm = (tp: TestProject, extra: Record<string, unknown> = {}) => ({
  project_id: tp.project.id,
  from: `hello@${tp.project.domain}`,
  to: ["customer@outside.example"],
  subject: "Your order",
  text: "It shipped.",
  ...extra,
});

async function withTemplate(tp: TestProject) {
  return createTemplate(env, owner(), tp.project.id, {
    name: "shipped",
    subject: "Order {{number}} shipped",
    html: "<p>Hello {{name}}, order {{number}} is on its way.</p>",
  });
}

describe("sendNow", () => {
  it("lets the owner send free-form; the row records the provider id and the sent time", async () => {
    const tp = await makeProject();
    const { message, warnings } = await sendNow(env, owner(), freeForm(tp, { to: ["Customer@Outside.example", "customer@outside.example"] }));
    expect(warnings).toEqual([]);
    expect(message).toMatchObject({
      direction: "out",
      status: "sent",
      author_kind: "owner",
      author_name: "owner@kite.example",
      from_addr: `hello@${tp.project.domain}`,
      to_addrs: ["customer@outside.example"],
      subject: "Your order",
      preview: "It shipped.",
      provider_id: `<sent-${counter}@kite.example>`,
      header_message_id: `<sent-${counter}@kite.example>`,
    });
    expect(message.thread_id).toBe(message.id);
    expect(message.sent_at).not.toBeNull();
    expect(send).toHaveBeenCalledTimes(1);
    expect(sent()).toEqual({
      from: `hello@${tp.project.domain}`,
      to: ["customer@outside.example"],
      subject: "Your order",
      text: "It shipped.",
    });
    const detail = await getMessage(env, owner(), message.id);
    expect(detail.body).toEqual({ subject: "Your order", text: "It shipped.", html: "" });
  });

  it("derives the text part when only html is given", async () => {
    const tp = await makeProject();
    await sendNow(env, owner(), freeForm(tp, { text: undefined, html: "<p>Line one</p><p>Line &amp; two</p>" }));
    expect(sent().text).toBe("Line one\nLine & two");
    expect(sent().html).toBe("<p>Line one</p><p>Line &amp; two</p>");
  });

  it("validates recipients, subject, body and size", async () => {
    const tp = await makeProject();
    expect((await appError(sendNow(env, owner(), freeForm(tp, { to: [] })))).status).toBe(400);
    expect((await appError(sendNow(env, owner(), freeForm(tp, { to: ["not an address"] })))).status).toBe(400);
    expect((await appError(sendNow(env, owner(), freeForm(tp, { to: ["a@x.example\r\nBcc: v@x.example"] })))).status).toBe(400);
    const many = Array.from({ length: 51 }, (_, i) => `r${i}@outside.example`);
    expect((await appError(sendNow(env, owner(), freeForm(tp, { to: many })))).status).toBe(400);
    expect((await appError(sendNow(env, owner(), freeForm(tp, { subject: "" })))).status).toBe(400);
    expect((await appError(sendNow(env, owner(), freeForm(tp, { subject: "x".repeat(999) })))).status).toBe(400);
    expect((await appError(sendNow(env, owner(), freeForm(tp, { text: "", html: "" })))).status).toBe(400);
    expect((await appError(sendNow(env, owner(), freeForm(tp, { text: "x".repeat(1024 * 1024 + 1) })))).status).toBe(413);
    expect((await appError(sendNow(env, owner(), freeForm(tp, { variables: { a: "b" } })))).status).toBe(400);
    expect(send).not.toHaveBeenCalled();
  });

  it("keeps a free-form subject on one line", async () => {
    const tp = await makeProject();
    await sendNow(env, owner(), freeForm(tp, { subject: "Hello\r\nBcc: victim@outside.example" }));
    expect(sent().subject).toBe("Hello Bcc: victim@outside.example");
    expect(sent().headers).toBeUndefined();
  });

  it("requires a from address of the project that can send", async () => {
    const tp = await makeProject({ addresses: ["hello", { local_part: "noreply", can_send: false }, "*"] });
    const other = await makeProject();
    for (const from of [`noreply@${tp.project.domain}`, `nobody@${tp.project.domain}`, `hello@${other.project.domain}`, `*@${tp.project.domain}`]) {
      const error = await appError(sendNow(env, owner(), freeForm(tp, { from })));
      expect(error.status).toBe(400);
    }
    expect(send).not.toHaveBeenCalled();
  });

  it("refuses an agent that holds only draft permission", async () => {
    const tp = await makeProject();
    const drafter = await makeAgent({ [tp.project.id]: { permissions: ["email_draft", "templates_read"], senders: [tp.addresses.hello!.id] } });
    expect((await appError(sendNow(env, drafter, freeForm(tp)))).status).toBe(403);
    const template = await withTemplate(tp);
    const error = await appError(
      sendNow(env, drafter, { project_id: tp.project.id, from: `hello@${tp.project.domain}`, to: ["c@outside.example"], template_id: template.id, variables: { name: "A", number: 1 } }),
    );
    expect(error.status).toBe(403);
    expect(send).not.toHaveBeenCalled();
  });

  it("lets an agent with email_send_free send free-form, but not with a template", async () => {
    const tp = await makeProject();
    const template = await withTemplate(tp);
    const sender = await makeAgent({ [tp.project.id]: { permissions: ["email_send_free", "templates_read"], senders: [tp.addresses.hello!.id] } }, "free-sender");
    const { message } = await sendNow(env, sender, freeForm(tp));
    expect(message).toMatchObject({ status: "sent", author_kind: "agent", author_agent_id: sender.agentId, author_name: "free-sender" });
    const error = await appError(
      sendNow(env, sender, { project_id: tp.project.id, from: `hello@${tp.project.domain}`, to: ["c@outside.example"], template_name: template.name, variables: { name: "A", number: 1 } }),
    );
    expect(error.status).toBe(403);
  });

  it("lets an agent with email_send_template send with a template only, and needs templates_read", async () => {
    const tp = await makeProject();
    const template = await withTemplate(tp);
    const input = { project_id: tp.project.id, from: `hello@${tp.project.domain}`, to: ["c@outside.example"], template_name: "shipped", variables: { name: "A", number: 7 } };
    const noRead = await makeAgent({ [tp.project.id]: { permissions: ["email_send_template"], senders: [tp.addresses.hello!.id] } });
    expect((await appError(sendNow(env, noRead, input))).status).toBe(403);
    const agentActor = await makeAgent({ [tp.project.id]: { permissions: ["email_send_template", "templates_read"], senders: [tp.addresses.hello!.id] } });
    const { message } = await sendNow(env, agentActor, input);
    expect(message).toMatchObject({ status: "sent", template_id: template.id, template_name: "shipped", subject: "Order 7 shipped" });
    expect((await appError(sendNow(env, agentActor, freeForm(tp)))).status).toBe(403);
  });

  it("refuses an agent a sender it was not granted, or one from another project", async () => {
    const tp = await makeProject();
    const other = await makeProject();
    const agentActor = await makeAgent({
      [tp.project.id]: { permissions: ["email_send_free"], senders: [tp.addresses.hello!.id] },
      [other.project.id]: { permissions: ["email_send_free"], senders: [other.addresses.billing!.id] },
    });
    expect((await appError(sendNow(env, agentActor, freeForm(tp, { from: `billing@${tp.project.domain}` })))).status).toBe(403);
    // Granted in the other project, but used in this one.
    expect((await appError(sendNow(env, agentActor, freeForm(tp, { from: `billing@${other.project.domain}` })))).status).toBe(400);
    expect(send).not.toHaveBeenCalled();
  });

  it("answers an agent without a grant with 403 before looking anything up", async () => {
    const tp = await makeProject();
    const stranger = await makeAgent({});
    expect((await appError(sendNow(env, stranger, freeForm(tp)))).status).toBe(403);
    expect((await appError(sendNow(env, stranger, freeForm(tp, { project_id: "no-such-project" })))).status).toBe(403);
  });

  it("escapes template values in html and keeps CR/LF in values out of the subject and headers", async () => {
    const tp = await makeProject();
    const template = await withTemplate(tp);
    await sendNow(env, owner(), {
      project_id: tp.project.id,
      from: `hello@${tp.project.domain}`,
      to: ["c@outside.example"],
      template_id: template.id,
      variables: { name: `<script>alert(1)</script>`, number: "1\r\nBcc: victim@outside.example" },
    });
    const mail = sent();
    expect(mail.html).toContain("Hello &lt;script&gt;alert(1)&lt;/script&gt;");
    expect(mail.html).not.toContain("<script>");
    expect(mail.subject).toBe("Order 1 Bcc: victim@outside.example shipped");
    expect(mail.subject).not.toMatch(/[\r\n]/);
    expect(mail.headers).toBeUndefined();
    expect(mail.text).toContain("Hello <script>alert(1)</script>");
  });

  it("does not allow subject, text or html next to a template, and uses its default sender", async () => {
    const tp = await makeProject();
    const template = await createTemplate(env, owner(), tp.project.id, {
      name: "welcome",
      subject: "Welcome",
      text: "Hi {{name}}",
      default_sender: `billing@${tp.project.domain}`,
    });
    const base = { project_id: tp.project.id, to: ["c@outside.example"], template_id: template.id, variables: { name: "A" } };
    expect((await appError(sendNow(env, owner(), { ...base, subject: "x" }))).status).toBe(400);
    expect((await appError(sendNow(env, owner(), { ...base, template_name: "welcome" }))).status).toBe(400);
    expect((await appError(sendNow(env, owner(), { ...base, variables: {} }))).code).toBe("missing_variables");
    const { message } = await sendNow(env, owner(), base);
    expect(message.from_addr).toBe(`billing@${tp.project.domain}`);
    expect(sent().text).toBe("Hi A");
  });

  it("keeps a failed send as 'failed' with the error, and the owner can retry it", async () => {
    const tp = await makeProject();
    send.mockImplementationOnce(async () => {
      throw Object.assign(new Error("internal detail"), { code: "E_RATE_LIMIT_EXCEEDED" });
    });
    const { message } = await sendNow(env, owner(), freeForm(tp));
    expect(message.status).toBe("failed");
    expect(message.error).toContain("E_RATE_LIMIT_EXCEEDED");
    expect(message.error).not.toContain("internal detail");
    expect(message.provider_id).toBeNull();
    expect((await getMessage(env, owner(), message.id)).body?.text).toBe("It shipped.");

    const agentActor = await makeAgent({ [tp.project.id]: { permissions: ["email_read", "email_send_free"] } });
    expect((await appError(retryFailed(env, agentActor, message.id))).status).toBe(403);

    const retried = await retryFailed(env, owner(), message.id);
    expect(retried.message).toMatchObject({ status: "sent", error: null });
    expect(send).toHaveBeenCalledTimes(2);
    expect((await appError(retryFailed(env, owner(), message.id))).status).toBe(409);
    expect(send).toHaveBeenCalledTimes(2);
  });

  it("does not retry a message Cloudflare accepted and later reported as failed", async () => {
    const tp = await makeProject();
    const { message } = await sendNow(env, owner(), freeForm(tp));
    await run(env.DB, "UPDATE messages SET status = 'failed' WHERE id = ?", message.id);
    expect((await appError(retryFailed(env, owner(), message.id))).status).toBe(409);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("warns, without blocking, when a recipient bounced before", async () => {
    const tp = await makeProject();
    await run(
      env.DB,
      "INSERT INTO bounced_addresses (project_id, address, reason, last_bounced_at) VALUES (?, ?, ?, ?)",
      tp.project.id, "gone@outside.example", "550 5.1.1 User unknown", new Date().toISOString(),
    );
    const { message, warnings } = await sendNow(env, owner(), freeForm(tp, { to: ["gone@outside.example", "ok@outside.example"] }));
    expect(message.status).toBe("sent");
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("gone@outside.example");
    const draft = await createDraft(env, owner(), freeForm(tp, { to: ["gone@outside.example"] }));
    expect(draft.warnings).toHaveLength(1);
  });
});

describe("replies", () => {
  async function inbound(tp: TestProject, messageId: string, subject = "Question") {
    await handleInbound(fakeEmail(rawMessage({ messageId, subject }), { to: `hello@${tp.project.domain}` }), env);
    return (await first<MessageRow>(env.DB, "SELECT * FROM messages WHERE header_message_id = ?", messageId))!;
  }

  it("sets threading headers, reuses the thread and defaults the subject", async () => {
    const tp = await makeProject();
    const original = await inbound(tp, "<q1@outside.example>");
    const { message } = await sendNow(env, owner(), freeForm(tp, { subject: undefined, in_reply_to: original.id }));
    expect(message).toMatchObject({ subject: "Re: Question", in_reply_to: original.id, thread_id: original.thread_id });
    expect(sent().headers).toEqual({ "In-Reply-To": "<q1@outside.example>", References: "<q1@outside.example>" });

    const again = await inbound(tp, "<q2@outside.example>", "RE: Already a reply");
    await sendNow(env, owner(), freeForm(tp, { subject: undefined, in_reply_to: again.id }));
    expect(sent().subject).toBe("RE: Already a reply");
  });

  it("threads an inbound answer to a message Kite sent", async () => {
    const tp = await makeProject();
    const { message } = await sendNow(env, owner(), freeForm(tp));
    await handleInbound(
      fakeEmail(rawMessage({ messageId: "<answer@outside.example>", inReplyTo: message.header_message_id! }), { to: `hello@${tp.project.domain}` }),
      env,
    );
    const answer = (await first<MessageRow>(env.DB, "SELECT * FROM messages WHERE header_message_id = '<answer@outside.example>'"))!;
    expect(answer).toMatchObject({ in_reply_to: message.id, thread_id: message.thread_id });
  });

  it("sets no headers when the original has no usable Message-ID", async () => {
    const tp = await makeProject();
    await handleInbound(fakeEmail(rawMessage({ messageId: null }), { to: `hello@${tp.project.domain}` }), env);
    const original = (await first<MessageRow>(env.DB, "SELECT * FROM messages WHERE project_id = ?", tp.project.id))!;
    await sendNow(env, owner(), freeForm(tp, { in_reply_to: original.id }));
    expect(sent().headers).toBeUndefined();
  });

  it("refuses a reply to a message of another project or one the agent cannot read", async () => {
    const tp = await makeProject();
    const other = await makeProject();
    const foreign = await inbound(other, "<foreign@outside.example>");
    expect((await appError(sendNow(env, owner(), freeForm(tp, { in_reply_to: foreign.id })))).status).toBe(400);
    const own = await inbound(tp, "<own@outside.example>");
    const agentActor = await makeAgent({ [tp.project.id]: { permissions: ["email_send_free"], senders: [tp.addresses.hello!.id] } });
    expect((await appError(sendNow(env, agentActor, freeForm(tp, { in_reply_to: own.id })))).status).toBe(404);
    expect((await appError(sendNow(env, agentActor, freeForm(tp, { in_reply_to: foreign.id })))).status).toBe(404);
  });
});

describe("drafts", () => {
  async function setup() {
    const tp = await makeProject();
    const drafter = await makeAgent(
      { [tp.project.id]: { permissions: ["email_draft", "templates_read"], senders: [tp.addresses.hello!.id] } },
      "drafter",
    );
    return { tp, drafter };
  }

  it("an agent with draft permission creates a draft that sends nothing", async () => {
    const { tp, drafter } = await setup();
    const { message } = await createDraft(env, drafter, freeForm(tp));
    expect(message).toMatchObject({ status: "draft", author_kind: "agent", author_agent_id: drafter.agentId, author_name: "drafter", sent_at: null });
    expect(send).not.toHaveBeenCalled();
  });

  it("needs email_draft, and templates_read with a template", async () => {
    const tp = await makeProject();
    const template = await withTemplate(tp);
    const reader = await makeAgent({ [tp.project.id]: { permissions: ["email_read"], senders: [tp.addresses.hello!.id] } });
    expect((await appError(createDraft(env, reader, freeForm(tp)))).status).toBe(403);
    const noTemplates = await makeAgent({ [tp.project.id]: { permissions: ["email_draft"], senders: [tp.addresses.hello!.id] } });
    const input = { project_id: tp.project.id, from: `hello@${tp.project.domain}`, to: ["c@outside.example"], template_id: template.id, variables: { name: "A", number: 1 } };
    expect((await appError(createDraft(env, noTemplates, input))).status).toBe(403);
    expect((await createDraft(env, noTemplates, freeForm(tp))).message.status).toBe("draft");
  });

  it("is sent exactly once, even when approved twice", async () => {
    const { tp, drafter } = await setup();
    const { message } = await createDraft(env, drafter, freeForm(tp));
    const [first, second] = await Promise.allSettled([approveDraft(env, owner(), message.id), approveDraft(env, owner(), message.id)]);
    const results = [first, second];
    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    expect(send).toHaveBeenCalledTimes(1);
    const after = await row(message.id);
    expect(after.status).toBe("sent");
    expect(after.approved_at).not.toBeNull();
    expect((await appError(approveDraft(env, owner(), message.id))).status).toBe(409);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("cannot be approved by an agent, even one with send permission", async () => {
    const { tp, drafter } = await setup();
    const { message } = await createDraft(env, drafter, freeForm(tp));
    const sender = await makeAgent({ [tp.project.id]: { permissions: ["email_read", "email_draft", "email_send_free", "email_send_template"], senders: [tp.addresses.hello!.id] } });
    expect((await appError(approveDraft(env, drafter, message.id))).status).toBe(403);
    expect((await appError(approveDraft(env, sender, message.id))).status).toBe(403);
    expect(send).not.toHaveBeenCalled();
    expect((await row(message.id)).status).toBe("draft");
  });

  it("sends the stored body on approval: what the owner saw goes out", async () => {
    const { tp, drafter } = await setup();
    const template = await withTemplate(tp);
    const { message } = await createDraft(env, drafter, {
      project_id: tp.project.id, from: `hello@${tp.project.domain}`, to: ["c@outside.example"], template_id: template.id, variables: { name: "Ada", number: 3 },
    });
    expect((await getMessage(env, owner(), message.id)).body).toMatchObject({ variables: { name: "Ada", number: 3 } });
    // The template changes after drafting; the approved draft keeps its rendered body.
    await run(env.DB, "UPDATE templates SET html = 'changed' WHERE id = ?", template.id);
    await approveDraft(env, owner(), message.id);
    expect(sent()).toMatchObject({ subject: "Order 3 shipped", html: "<p>Hello Ada, order 3 is on its way.</p>" });
  });

  it("stays a draft when its sender can no longer send", async () => {
    const { tp, drafter } = await setup();
    const { message } = await createDraft(env, drafter, freeForm(tp));
    await updateAddress(env, owner(), tp.addresses.hello!.id, { can_send: false });
    expect((await appError(approveDraft(env, owner(), message.id))).status).toBe(409);
    expect((await row(message.id)).status).toBe("draft");
    expect(send).not.toHaveBeenCalled();
    await updateAddress(env, owner(), tp.addresses.hello!.id, { can_send: true });
    await deleteAddress(env, owner(), tp.addresses.hello!.id);
    expect((await appError(approveDraft(env, owner(), message.id))).status).toBe(409);
  });

  it("can be edited by its agent and by the owner, but not by another agent or once sent", async () => {
    const { tp, drafter } = await setup();
    const { message } = await createDraft(env, drafter, freeForm(tp));
    const edited = await updateDraft(env, drafter, message.id, { subject: "Changed", text: "New body" });
    expect(edited.message).toMatchObject({ subject: "Changed", preview: "New body", to_addrs: ["customer@outside.example"] });
    expect((await getMessage(env, drafter, message.id)).body).toMatchObject({ subject: "Changed", text: "New body" });

    const recipients = await updateDraft(env, owner(), message.id, { to: ["other@outside.example"] });
    expect(recipients.message).toMatchObject({ subject: "Changed", to_addrs: ["other@outside.example"] });
    expect((await getMessage(env, owner(), message.id)).body?.text).toBe("New body");

    const otherAgent = await makeAgent({ [tp.project.id]: { permissions: ["email_read", "email_draft"], senders: [tp.addresses.hello!.id] } });
    expect((await appError(updateDraft(env, otherAgent, message.id, { subject: "Mine" }))).status).toBe(403);
    expect((await appError(discardDraft(env, otherAgent, message.id))).status).toBe(403);

    await approveDraft(env, owner(), message.id);
    expect((await appError(updateDraft(env, owner(), message.id, { subject: "Too late" }))).status).toBe(409);
    expect((await appError(discardDraft(env, owner(), message.id))).status).toBe(409);
  });

  it("refuses a draft from a sender the agent was not granted", async () => {
    const { tp, drafter } = await setup();
    expect((await appError(createDraft(env, drafter, freeForm(tp, { from: `billing@${tp.project.domain}` })))).status).toBe(403);
    const { message } = await createDraft(env, drafter, freeForm(tp));
    expect((await appError(updateDraft(env, drafter, message.id, { from: `billing@${tp.project.domain}` }))).status).toBe(403);
  });

  it("replaces the body object on edit and removes the old one", async () => {
    const { tp, drafter } = await setup();
    const { message } = await createDraft(env, drafter, freeForm(tp));
    const before = (await row(message.id)).body_key!;
    await updateDraft(env, drafter, message.id, { subject: "New", text: "New body" });
    const after = (await row(message.id)).body_key!;
    expect(after).not.toBe(before);
    expect(after).toMatch(new RegExp(`^body/${tp.project.id}/[0-9a-f-]{36}\\.json$`));
    expect(await env.MAIL.get(before)).toBeNull();
    expect((await getMessage(env, owner(), message.id)).body?.text).toBe("New body");
  });

  it("sends one consistent version when an approval races an edit", async () => {
    const { tp, drafter } = await setup();
    const { message } = await createDraft(env, drafter, freeForm(tp, { subject: "Old subject", text: "Old body" }));
    // The owner approves while the agent's edit is writing its body to R2.
    const put = env.MAIL.put.bind(env.MAIL);
    let approved: Promise<unknown> | null = null;
    const spy = vi.spyOn(env.MAIL, "put").mockImplementation(async (...args: Parameters<R2Bucket["put"]>) => {
      if (!approved) {
        approved = approveDraft(env, owner(), message.id);
        await approved;
      }
      return put(...args);
    });
    let editError;
    try {
      editError = await appError(updateDraft(env, drafter, message.id, { to: ["new@outside.example"], subject: "New subject", text: "New body" }));
    } finally {
      spy.mockRestore();
    }
    expect(editError.status).toBe(409);
    expect(send).toHaveBeenCalledTimes(1);
    expect(sent()).toMatchObject({ to: ["customer@outside.example"], subject: "Old subject", text: "Old body" });
    const stored = await getMessage(env, owner(), message.id);
    expect(stored).toMatchObject({ status: "sent", subject: "Old subject", to_addrs: ["customer@outside.example"] });
    expect(stored.body?.text).toBe("Old body");
    expect((await env.MAIL.list({ prefix: `body/${tp.project.id}/` })).objects).toHaveLength(1);
  });

  it("re-renders a template draft when only variables change", async () => {
    const { tp, drafter } = await setup();
    const template = await withTemplate(tp);
    const { message } = await createDraft(env, drafter, {
      project_id: tp.project.id, from: `hello@${tp.project.domain}`, to: ["c@outside.example"], template_id: template.id, variables: { name: "Ada", number: 1 },
    });
    const { message: updated } = await updateDraft(env, drafter, message.id, { variables: { name: "Bob", number: 2 } });
    expect(updated.subject).toBe("Order 2 shipped");
    expect((await getMessage(env, owner(), message.id)).body?.html).toContain("Hello Bob");
  });

  it("can be discarded by its agent or the owner, and is then not sendable", async () => {
    const { tp, drafter } = await setup();
    const one = await createDraft(env, drafter, freeForm(tp));
    expect((await discardDraft(env, drafter, one.message.id)).message.status).toBe("discarded");
    expect((await appError(approveDraft(env, owner(), one.message.id))).status).toBe(409);
    const two = await createDraft(env, drafter, freeForm(tp));
    expect((await discardDraft(env, owner(), two.message.id)).message.status).toBe("discarded");
    expect(send).not.toHaveBeenCalled();
  });

  it("is hidden from an agent with no grant in the project", async () => {
    const { tp, drafter } = await setup();
    const { message } = await createDraft(env, drafter, freeForm(tp));
    const stranger = await makeAgent({});
    expect((await appError(updateDraft(env, stranger, message.id, { subject: "x" }))).status).toBe(404);
    expect((await appError(discardDraft(env, stranger, message.id))).status).toBe(404);
  });
});
