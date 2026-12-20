import { afterEach, beforeEach, describe, expect, it, type MockInstance, vi } from "vitest";
import { first, run } from "../src/services/db";
import type { MessageRow } from "../src/services/messages";
import { approveDraft, createDraft, resolveStuck, retryFailed, sendNow, updateDraft } from "../src/services/outbound";
import { previewTemplate, createTemplate } from "../src/services/templates";
import { getProjectDetail } from "../src/services/projects";
import { agent, appError, env, makeAgent, makeProject, owner, type TestProject } from "./helpers";

let send: MockInstance<SendEmail["send"]>;
let counter = 0;

beforeEach(() => {
  send = vi.spyOn(env.EMAIL, "send").mockImplementation(async () => ({ messageId: `<r-${++counter}@kite.example>` }));
});
afterEach(() => {
  vi.restoreAllMocks();
});

const row = (id: string) => first<MessageRow>(env.DB, "SELECT * FROM messages WHERE id = ?", id) as Promise<MessageRow>;
const minutesAgo = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();

const freeForm = (tp: TestProject, extra: Record<string, unknown> = {}) => ({
  project_id: tp.project.id,
  from: `hello@${tp.project.domain}`,
  to: ["customer@outside.example"],
  subject: "Your order",
  text: "It shipped.",
  ...extra,
});

/** A message left in 'sending', as if the Worker had stopped mid-send `minutes` ago. */
async function stuck(tp: TestProject, minutes: number): Promise<string> {
  const { message } = await sendNow(env, owner(), freeForm(tp));
  await run(
    env.DB,
    "UPDATE messages SET status = 'sending', provider_id = NULL, sent_at = NULL, sending_at = ? WHERE id = ?",
    minutesAgo(minutes), message.id,
  );
  return message.id;
}

describe("sending_at", () => {
  it("is set by a direct send, an approval and a retry", async () => {
    const tp = await makeProject();
    const { message } = await sendNow(env, owner(), freeForm(tp));
    expect(message.sending_at).not.toBeNull();

    const draft = (await createDraft(env, owner(), freeForm(tp))).message;
    expect(draft.sending_at).toBeNull();
    expect((await approveDraft(env, owner(), draft.id)).message.sending_at).not.toBeNull();

    send.mockRejectedValueOnce(Object.assign(new Error("x"), { code: "E_RATE_LIMIT_EXCEEDED" }));
    const failed = (await sendNow(env, owner(), freeForm(tp))).message;
    await run(env.DB, "UPDATE messages SET sending_at = ? WHERE id = ?", minutesAgo(60), failed.id);
    const retried = (await retryFailed(env, owner(), failed.id)).message;
    expect(Date.parse(retried.sending_at!)).toBeGreaterThan(Date.now() - 60_000);
  });
});

describe("resolveStuck", () => {
  it("refuses a message that started sending less than 10 minutes ago", async () => {
    const tp = await makeProject();
    const id = await stuck(tp, 2);
    const error = await appError(resolveStuck(env, owner(), id, "failed"));
    expect(error.status).toBe(409);
    expect((await row(id)).status).toBe("sending");
  });

  it("uses the time of the move to sending, not the creation time", async () => {
    const tp = await makeProject();
    const id = await stuck(tp, 1);
    await run(env.DB, "UPDATE messages SET created_at = ? WHERE id = ?", minutesAgo(600), id);
    expect((await appError(resolveStuck(env, owner(), id, "sent"))).status).toBe(409);
  });

  it("marks an old one failed, which makes it retryable", async () => {
    const tp = await makeProject();
    const id = await stuck(tp, 11);
    const { message } = await resolveStuck(env, owner(), id, "failed");
    expect(message).toMatchObject({ status: "failed", provider_id: null });
    expect(message.error).toMatch(/owner/);
    const retried = await retryFailed(env, owner(), id);
    expect(retried.message.status).toBe("sent");
  });

  it("marks an old one sent and records the time", async () => {
    const tp = await makeProject();
    const id = await stuck(tp, 30);
    const { message } = await resolveStuck(env, owner(), id, "sent");
    expect(message.status).toBe("sent");
    expect(message.sent_at).not.toBeNull();
    expect((await appError(retryFailed(env, owner(), id))).status).toBe(409);
  });

  it("will not mark failed a message Cloudflare accepted", async () => {
    const tp = await makeProject();
    const id = await stuck(tp, 30);
    await run(env.DB, "UPDATE messages SET provider_id = '<accepted@kite.example>' WHERE id = ?", id);
    expect((await appError(resolveStuck(env, owner(), id, "failed"))).status).toBe(409);
    expect((await row(id)).status).toBe("sending");
  });

  it("is owner only, accepts only sent or failed, and only for sending messages", async () => {
    const tp = await makeProject();
    const id = await stuck(tp, 30);
    const sender = await makeAgent({ [tp.project.id]: { permissions: ["email_read", "email_send_free"] } });
    expect((await appError(resolveStuck(env, sender, id, "sent"))).status).toBe(403);
    expect((await appError(resolveStuck(env, owner(), id, "delivered" as "sent"))).status).toBe(400);
    const { message } = await sendNow(env, owner(), freeForm(tp));
    expect((await appError(resolveStuck(env, owner(), message.id, "failed"))).status).toBe(409);
  });
});

describe("approveDraft with expected_version", () => {
  it("sends when the version matches", async () => {
    const tp = await makeProject();
    const { message } = await createDraft(env, owner(), freeForm(tp));
    expect(message.version).toBeTruthy();
    const approved = await approveDraft(env, owner(), message.id, { expected_version: message.version! });
    expect(approved.message.status).toBe("sent");
  });

  it("refuses with draft_changed and sends nothing after an edit", async () => {
    const tp = await makeProject();
    const { message } = await createDraft(env, owner(), freeForm(tp));
    const edited = await updateDraft(env, owner(), message.id, { subject: "Your order", text: "Changed." });
    expect(edited.message.version).not.toBe(message.version);
    const error = await appError(approveDraft(env, owner(), message.id, { expected_version: message.version! }));
    expect(error).toMatchObject({ status: 409, code: "draft_changed" });
    expect(send).not.toHaveBeenCalled();
    expect((await row(message.id)).status).toBe("draft");
    // The version shown after the edit works.
    await approveDraft(env, owner(), message.id, { expected_version: edited.message.version! });
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("refuses an edit that lands between the read and the claim", async () => {
    const tp = await makeProject();
    const { message } = await createDraft(env, owner(), freeForm(tp));
    // Simulate the race: the row's body changes after approveDraft compared versions.
    const originalRun = env.DB.prepare.bind(env.DB);
    const spy = vi.spyOn(env.DB, "prepare").mockImplementation((sql: string) => {
      if (sql.includes("SET status = 'sending', approved_at")) {
        spy.mockRestore();
        return {
          bind: (...args: unknown[]) => ({
            run: async () => {
              await env.DB.prepare("UPDATE messages SET body_key = 'body/x/edited.json' WHERE id = ?").bind(message.id).run();
              return originalRun(sql).bind(...args).run();
            },
          }),
        } as unknown as D1PreparedStatement;
      }
      return originalRun(sql);
    });
    const error = await appError(approveDraft(env, owner(), message.id, { expected_version: message.version! }));
    expect(error.code).toBe("draft_changed");
    expect(send).not.toHaveBeenCalled();
  });

  it("keeps the old behaviour without a version", async () => {
    const tp = await makeProject();
    const { message } = await createDraft(env, owner(), freeForm(tp));
    await updateDraft(env, owner(), message.id, { subject: "Your order", text: "Changed." });
    expect((await approveDraft(env, owner(), message.id)).message.status).toBe("sent");
  });
});

describe("getProjectDetail", () => {
  it("includes addresses; an agent without a grant gets 404", async () => {
    const tp = await makeProject();
    const detail = await getProjectDetail(env, owner(), tp.project.id);
    expect(detail.addresses.map((address) => address.local_part)).toEqual(["billing", "hello"]);
    expect((await appError(getProjectDetail(env, agent(), tp.project.id))).status).toBe(404);
  });
});

describe("previewTemplate", () => {
  it("renders with given values, fills from samples only when asked, and checks templates_read", async () => {
    const tp = await makeProject();
    const template = await createTemplate(env, owner(), tp.project.id, {
      name: "welcome",
      subject: "Hi {{name}}",
      html: "<p>{{name}} / {{plan}}</p>",
      samples: { name: "Ada", plan: "Pro" },
    });
    const given = await previewTemplate(env, owner(), tp.project.id, template.id, { variables: { name: "<b>", plan: "Free" } });
    expect(given.html).toBe("<p>&lt;b&gt; / Free</p>");
    expect((await appError(previewTemplate(env, owner(), tp.project.id, template.id, { variables: { name: "X" } }))).status).toBe(422);
    const sampled = await previewTemplate(env, owner(), tp.project.id, template.id, { variables: { name: "X" }, use_samples: true });
    expect(sampled.subject).toBe("Hi X");
    expect(sampled.html).toBe("<p>X / Pro</p>");
    expect((await appError(previewTemplate(env, agent(), tp.project.id, template.id))).status).toBe(403);
  });
});
