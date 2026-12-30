import { afterEach, beforeEach, describe, expect, it, type MockInstance, vi } from "vitest";
import type {
  AgentKeyResponse,
  AgentResponse,
  DraftResponse,
  MessageListResponse,
  MessageResponse,
  ProjectDetailResponse,
  SendResponse,
  TemplateResponse,
} from "../src/api/types";
import { handleInbound } from "../src/email/inbound";
import { actorFromKey } from "../src/auth/keys";
import { run } from "../src/services/db";
import { createDraft } from "../src/services/outbound";
import { call, json } from "./api-helpers";
import { env, makeProject, type TestProject, uniqueDomain } from "./helpers";
import { fakeEmail, rawMessage } from "./mail";

let send: MockInstance<SendEmail["send"]>;
let counter = 0;

beforeEach(() => {
  send = vi.spyOn(env.EMAIL, "send").mockImplementation(async () => ({ messageId: `<api-${++counter}@kite.example>` }));
});
afterEach(() => {
  vi.restoreAllMocks();
});

const compose = (tp: TestProject, extra: Record<string, unknown> = {}) => ({
  project_id: tp.project.id,
  from: `hello@${tp.project.domain}`,
  to: ["customer@outside.example"],
  subject: "Your order",
  text: "It shipped.",
  ...extra,
});

describe("projects and addresses", () => {
  it("creates, lists, reads with addresses, updates and deletes", async () => {
    const domain = uniqueDomain("shop");
    const created = await json("/api/projects", { method: "POST", body: { name: "Shop", domain } });
    expect(created.status).toBe(201);
    const id = created.body.project.id as string;

    const address = await json(`/api/projects/${id}/addresses`, { method: "POST", body: { local_part: "hello" } });
    expect(address.status).toBe(201);
    expect(address.body.address).toMatchObject({ local_part: "hello", can_send: 1 });

    const list = await json("/api/projects");
    expect(list.body.projects.map((p: { id: string }) => p.id)).toContain(id);

    const detail = await json<ProjectDetailResponse>(`/api/projects/${id}`);
    expect(detail.body.project).toMatchObject({ id, domain, name: "Shop" });
    expect(detail.body.project.addresses.map((a) => a.local_part)).toEqual(["hello"]);

    const patched = await json(`/api/projects/${id}`, { method: "PATCH", body: { name: "Shop 2" } });
    expect(patched.body.project).toMatchObject({ name: "Shop 2", sending_status: "unknown" });
    // Only the DNS check sets a status.
    const refused = await json(`/api/projects/${id}`, { method: "PATCH", body: { sending_status: "working" } });
    expect(refused.status).toBe(400);

    expect(detail.body.project.notifications_muted).toBe(false);
    const muted = await json(`/api/projects/${id}`, { method: "PATCH", body: { notifications_muted: true } });
    expect(muted.body.project).toMatchObject({ name: "Shop 2", notifications_muted: true });
    expect((await json(`/api/projects/${id}`, { method: "PATCH", body: { notifications_muted: "no" } })).status).toBe(400);
    expect((await json<ProjectDetailResponse>(`/api/projects/${id}`)).body.project.notifications_muted).toBe(true);

    const addressId = address.body.address.id as string;
    const changed = await json(`/api/addresses/${addressId}`, { method: "PATCH", body: { can_send: false } });
    expect(changed.body.address.can_send).toBe(0);
    expect((await call(`/api/addresses/${addressId}`, { method: "DELETE" })).status).toBe(204);
    expect((await call(`/api/addresses/${addressId}`, { method: "DELETE" })).status).toBe(404);

    const deleted = await call(`/api/projects/${id}`, { method: "DELETE" });
    expect(deleted.status).toBe(204);
    expect(await deleted.text()).toBe("");
    expect((await call(`/api/projects/${id}`)).status).toBe(404);
  });
});

describe("templates", () => {
  it("creates, lists by project, reads, renders, updates and deletes", async () => {
    const tp = await makeProject();
    const created = await json<TemplateResponse>(`/api/projects/${tp.project.id}/templates`, {
      method: "POST",
      body: { name: "welcome", subject: "Hi {{name}}", html: "<p>Hello {{name}}, plan {{plan}}</p>", samples: { name: "Ada", plan: "Pro" } },
    });
    expect(created.status).toBe(201);
    const template = created.body.template;
    expect(template.variables).toEqual(["name", "plan"]);

    const list = await json(`/api/templates?project_id=${tp.project.id}`);
    expect(list.body.templates.map((t: { id: string }) => t.id)).toEqual([template.id]);

    const path = `/api/projects/${tp.project.id}/templates/${template.id}`;
    expect((await json(path)).body.template.name).toBe("welcome");

    const missing = await json(`${path}/render`, { method: "POST", body: { variables: { name: "<b>" } } });
    expect(missing.status).toBe(422);
    expect(missing.body.error).toMatchObject({ code: "missing_variables", details: { missing: ["plan"] } });

    const rendered = await json(`${path}/render`, { method: "POST", body: { variables: { name: "<b>" }, use_samples: true } });
    expect(rendered.status).toBe(200);
    expect(rendered.body.rendered).toEqual({ subject: "Hi <b>", html: "<p>Hello &lt;b&gt;, plan Pro</p>", text: "Hello <b>, plan Pro" });

    const patched = await json(path, { method: "PATCH", body: { subject: "Welcome {{name}}" } });
    expect(patched.body.template.subject).toBe("Welcome {{name}}");
    expect((await call(path, { method: "DELETE" })).status).toBe(204);
    expect((await call(path)).status).toBe(404);
  });
});

describe("template preview and counts", () => {
  it("previews unsaved template content and stores nothing", async () => {
    const tp = await makeProject();
    const body = { project_id: tp.project.id, subject: "Hi {{name}}", html: "<p>{{name}}</p>", samples: { name: "<i>" } };
    const rendered = await json("/api/templates/preview", { method: "POST", body: { ...body, use_samples: true } });
    expect(rendered.status).toBe(200);
    expect(rendered.body.rendered).toEqual({ subject: "Hi <i>", html: "<p>&lt;i&gt;</p>", text: "<i>" });
    const missing = await json("/api/templates/preview", { method: "POST", body });
    expect(missing.status).toBe(422);
    expect(missing.body.error.code).toBe("missing_variables");
    expect((await json(`/api/templates?project_id=${tp.project.id}`)).body.templates).toEqual([]);
    expect((await call("/api/templates/preview", { method: "POST", body, auth: false })).status).toBe(401);
  });

  it("counts agents' pending drafts and filters messages by author_kind", async () => {
    const tp = await makeProject();
    const { key } = await createAgentKey(tp);
    const agentActor = (await actorFromKey(env, key))!;
    const before = (await json("/api/counts")).body.drafts_pending as number;
    await createDraft(env, agentActor, compose(tp, { subject: "By agent" }));
    await json("/api/messages", { method: "POST", body: { mode: "draft", ...compose(tp, { subject: "By owner" }) } });
    const counts = await json("/api/counts");
    expect(counts.status).toBe(200);
    expect(counts.body).toEqual({ drafts_pending: before + 1 });
    const agents = await json<MessageListResponse>(`/api/messages?project_id=${tp.project.id}&author_kind=agent`);
    expect(agents.body.messages.map((m) => m.subject)).toEqual(["By agent"]);
    expect((await json("/api/messages?author_kind=robot")).status).toBe(400);
    expect((await call("/api/counts", { auth: false })).status).toBe(401);
  });
});

async function createAgentKey(tp: TestProject): Promise<{ key: string }> {
  const created = await json<AgentKeyResponse>("/api/agents", {
    method: "POST",
    body: {
      name: "drafter",
      grants: [{ project_id: tp.project.id, permissions: { email_draft: true }, sender_address_ids: [tp.addresses.hello!.id] }],
    },
  });
  return { key: created.body.key };
}

describe("messages", () => {
  it("lists with filters, reads one, and pages with a cursor", async () => {
    const tp = await makeProject();
    for (const subject of ["One", "Two", "Three"]) {
      await json("/api/messages", { method: "POST", body: { mode: "draft", ...compose(tp, { subject }) } });
    }
    await json("/api/messages", { method: "POST", body: { mode: "send", ...compose(tp, { subject: "Sent one" }) } });

    const drafts = await json<MessageListResponse>(`/api/messages?project_id=${tp.project.id}&status=draft,failed&limit=2`);
    expect(drafts.status).toBe(200);
    expect(drafts.body.messages).toHaveLength(2);
    expect(drafts.body.messages.every((m) => m.status === "draft")).toBe(true);
    const rest = await json<MessageListResponse>(
      `/api/messages?project_id=${tp.project.id}&status=draft,failed&limit=2&cursor=${encodeURIComponent(drafts.body.next_cursor!)}`,
    );
    expect(rest.body.messages).toHaveLength(1);
    expect(rest.body.next_cursor).toBeNull();

    const search = await json<MessageListResponse>(`/api/messages?project_id=${tp.project.id}&q=sent%20one&direction=out`);
    expect(search.body.messages.map((m) => m.subject)).toEqual(["Sent one"]);

    const one = await json<MessageResponse>(`/api/messages/${search.body.messages[0]!.id}`);
    expect(one.body.message.body).toMatchObject({ subject: "Sent one", text: "It shipped." });

    expect((await json(`/api/messages?status=nope`)).status).toBe(400);
    expect((await json(`/api/messages?limit=abc`)).status).toBe(400);
    expect((await json(`/api/messages/no-such-message`)).status).toBe(404);
  });

  it("filters by recipient with to; a plus must be encoded, and an empty or unencoded one is refused", async () => {
    const tp = await makeProject();
    const at = (tag: string) => `hello+${tag}@${tp.project.domain}`;
    for (const tag of ["one", "two"]) {
      await handleInbound(fakeEmail(rawMessage({ subject: tag, to: "list@outside.example" }), { to: at(tag) }), env);
    }
    const found = await json<MessageListResponse>(`/api/messages?project_id=${tp.project.id}&to=${encodeURIComponent(at("one"))}`);
    expect(found.body.messages.map((m) => [m.subject, m.envelope_to])).toEqual([["one", at("one")]]);
    expect((await json(`/api/messages?project_id=${tp.project.id}&to=${at("one")}`)).status).toBe(400);
    expect((await json(`/api/messages?project_id=${tp.project.id}&to=`)).status).toBe(400);
  });

  it("downloads a received message as an attachment, never inline", async () => {
    const tp = await makeProject();
    await handleInbound(fakeEmail(rawMessage({ subject: "<script>x</script>" }), { to: `hello@${tp.project.domain}` }), env, {
      waitUntil() {},
      passThroughOnException() {},
    } as unknown as ExecutionContext);
    const list = await json<MessageListResponse>(`/api/messages?project_id=${tp.project.id}&direction=in`);
    const id = list.body.messages[0]!.id;
    const response = await call(`/api/messages/${id}/raw`);
    expect(response.status).toBe(200);
    expect(response.headers.get("Content-Type")).toBe("message/rfc822");
    expect(response.headers.get("Content-Disposition")).toBe(`attachment; filename="message-${id}.eml"`);
    expect(response.headers.get("X-Content-Type-Options")).toBe("nosniff");
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(await response.text()).toContain("Subject: <script>x</script>");
  });

  it("sends: 200 with sent: true", async () => {
    const tp = await makeProject();
    const { status, body } = await json<SendResponse>("/api/messages", { method: "POST", body: { mode: "send", ...compose(tp) } });
    expect(status).toBe(200);
    expect(body.sent).toBe(true);
    expect(body.message.status).toBe("sent");
    expect(body.warnings).toEqual([]);
    expect(body.error).toBeUndefined();
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("a refused send is a 502 with sent: false and an error, and can be retried", async () => {
    const tp = await makeProject();
    send.mockRejectedValueOnce(Object.assign(new Error("refused"), { code: "E_SENDER_NOT_VERIFIED" }));
    const failed = await json<SendResponse>("/api/messages", { method: "POST", body: { mode: "send", ...compose(tp) } });
    expect(failed.status).toBe(502);
    expect(failed.body.sent).toBe(false);
    expect(failed.body.message.status).toBe("failed");
    expect(failed.body.error).toEqual({ code: "send_failed", message: expect.stringContaining("E_SENDER_NOT_VERIFIED") });

    const retried = await json<SendResponse>(`/api/messages/${failed.body.message.id}/retry`, { method: "POST" });
    expect(retried.status).toBe(200);
    expect(retried.body).toMatchObject({ sent: true, message: { status: "sent" } });
  });

  it("rejects an unknown mode", async () => {
    const tp = await makeProject();
    expect((await json("/api/messages", { method: "POST", body: { ...compose(tp) } })).status).toBe(400);
    expect((await json("/api/messages", { method: "POST", body: { mode: "later", ...compose(tp) } })).status).toBe(400);
  });

  it("drafts: create, edit, approve with the shown version; stale or missing version refused", async () => {
    const tp = await makeProject();
    const draft = await json<DraftResponse>("/api/messages", { method: "POST", body: { mode: "draft", ...compose(tp) } });
    expect(draft.status).toBe(201);
    const { id, version } = draft.body.message;
    expect(version).toBeTruthy();

    const edited = await json<DraftResponse>(`/api/messages/${id}`, { method: "PATCH", body: { subject: "Edited", text: "New text." } });
    expect(edited.status).toBe(200);
    expect(edited.body.message.version).not.toBe(version);

    const noVersion = await json(`/api/messages/${id}/approve`, { method: "POST" });
    expect(noVersion.status).toBe(400);
    const stale = await json(`/api/messages/${id}/approve`, { method: "POST", body: { version } });
    expect(stale.status).toBe(409);
    expect(stale.body.error.code).toBe("draft_changed");
    expect(send).not.toHaveBeenCalled();

    const approved = await json<SendResponse>(`/api/messages/${id}/approve`, { method: "POST", body: { version: edited.body.message.version } });
    expect(approved.status).toBe(200);
    expect(approved.body).toMatchObject({ sent: true, message: { status: "sent", subject: "Edited" } });
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("an approval Cloudflare refuses is a 502 with sent: false", async () => {
    const tp = await makeProject();
    const draft = await json<DraftResponse>("/api/messages", { method: "POST", body: { mode: "draft", ...compose(tp) } });
    send.mockRejectedValueOnce(new Error("network"));
    const approved = await json<SendResponse>(`/api/messages/${draft.body.message.id}/approve`, {
      method: "POST",
      body: { version: draft.body.message.version },
    });
    expect(approved.status).toBe(502);
    expect(approved.body.sent).toBe(false);
    expect(approved.body.error?.code).toBe("send_failed");
  });

  it("discards a draft", async () => {
    const tp = await makeProject();
    const draft = await json<DraftResponse>("/api/messages", { method: "POST", body: { mode: "draft", ...compose(tp) } });
    const discarded = await json<DraftResponse>(`/api/messages/${draft.body.message.id}/discard`, { method: "POST" });
    expect(discarded.status).toBe(200);
    expect(discarded.body.message.status).toBe("discarded");
  });

  it("resolves a message stuck in sending", async () => {
    const tp = await makeProject();
    const sent = await json<SendResponse>("/api/messages", { method: "POST", body: { mode: "send", ...compose(tp) } });
    const id = sent.body.message.id;
    await run(
      env.DB,
      "UPDATE messages SET status = 'sending', provider_id = NULL, sending_at = ? WHERE id = ?",
      new Date(Date.now() - 3600_000).toISOString(), id,
    );
    expect((await json(`/api/messages/${id}/resolve`, { method: "POST", body: { outcome: "maybe" } })).status).toBe(400);
    const resolved = await json(`/api/messages/${id}/resolve`, { method: "POST", body: { outcome: "failed" } });
    expect(resolved.status).toBe(200);
    expect(resolved.body.message.status).toBe("failed");
  });
});

describe("agents", () => {
  it("shows the key only on create and rotate", async () => {
    const tp = await makeProject();
    const created = await json<AgentKeyResponse>("/api/agents", {
      method: "POST",
      body: { name: "helper", grants: [{ project_id: tp.project.id, permissions: { email_read: true }, sender_address_ids: [] }] },
    });
    expect(created.status).toBe(201);
    const key = created.body.key;
    expect(key).toMatch(/^kite_/);
    const id = created.body.agent.id;

    const reads = [
      await call("/api/agents"),
      await call(`/api/agents/${id}`),
      await call(`/api/agents/${id}`, { method: "PATCH", body: { name: "helper 2" } }),
    ];
    for (const response of reads) {
      expect(response.status).toBe(200);
      const text = await response.text();
      expect(text).not.toContain(key);
      expect(text).not.toContain('"key"');
      expect(text).not.toContain("key_hash");
    }

    const rotated = await json<AgentKeyResponse>(`/api/agents/${id}/rotate`, { method: "POST" });
    expect(rotated.status).toBe(200);
    expect(rotated.body.key).toMatch(/^kite_/);
    expect(rotated.body.key).not.toBe(key);
    expect(await actorFromKey(env, key)).toBeNull();

    const revoked = await json<AgentResponse>(`/api/agents/${id}/revoke`, { method: "POST" });
    expect(revoked.body.agent.revoked_at).not.toBeNull();
    expect(await actorFromKey(env, rotated.body.key)).toBeNull();
    expect((await call(`/api/agents/${id}/rotate`, { method: "POST" })).status).toBe(409);

    expect((await call(`/api/agents/${id}`, { method: "DELETE" })).status).toBe(204);
    expect((await call(`/api/agents/${id}`)).status).toBe(404);
  });
});

describe("bounces", () => {
  it("lists and clears bounced addresses", async () => {
    const tp = await makeProject();
    await run(
      env.DB,
      "INSERT INTO bounced_addresses (project_id, address, reason, last_bounced_at) VALUES (?, ?, ?, ?)",
      tp.project.id, "gone@outside.example", "mailbox unavailable", new Date().toISOString(),
    );
    const list = await json(`/api/projects/${tp.project.id}/bounced`);
    expect(list.body.bounced).toEqual([expect.objectContaining({ address: "gone@outside.example" })]);
    const path = `/api/projects/${tp.project.id}/bounced/${encodeURIComponent("gone@outside.example")}`;
    expect((await call(path, { method: "DELETE" })).status).toBe(204);
    expect((await call(path, { method: "DELETE" })).status).toBe(404);
  });
});
