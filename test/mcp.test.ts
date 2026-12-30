import { createExecutionContext } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, type MockInstance, vi } from "vitest";
import { handleInbound } from "../src/email/inbound";
import { first } from "../src/services/db";
import { revokeAgent } from "../src/services/agents";
import { approveDraft } from "../src/services/outbound";
import { updateProject } from "../src/services/projects";
import { createTemplate } from "../src/services/templates";
import { token } from "./api-helpers";
import { env, makeProject, owner, type TestProject } from "./helpers";
import { fakeEmail, rawMessage } from "./mail";
import { agentKey, callTool, LEGACY_VERSION, mcpFetch, modernRpc, rpc, rpcBody } from "./mcp-helpers";

const ALL_TOOLS = [
  "delete_message",
  "delete_template",
  "discard_draft",
  "draft_email",
  "get_message",
  "get_template",
  "list_drafts",
  "list_messages",
  "list_projects",
  "list_templates",
  "save_template",
  "send_email",
  "update_draft",
].sort();

let send: MockInstance<SendEmail["send"]>;
let counter = 0;

beforeEach(() => {
  send = vi.spyOn(env.EMAIL, "send").mockImplementation(async () => ({ messageId: `<mcp-${++counter}@kite.example>` }));
});
afterEach(() => {
  vi.restoreAllMocks();
});

async function receive(tp: TestProject, options: { subject?: string; text?: string; html?: string } = {}): Promise<string> {
  const messageId = `<in-${crypto.randomUUID()}@outside.example>`;
  await handleInbound(
    fakeEmail(rawMessage({ messageId, ...options }), { to: `hello@${tp.project.domain}` }),
    env,
    createExecutionContext(),
  );
  const row = await first<{ id: string }>(env.DB, "SELECT id FROM messages WHERE header_message_id = ?", messageId);
  return row!.id;
}

/** An agent with every permission in `tp`, sending as hello@. */
const fullGrant = (tp: TestProject) => ({
  [tp.project.id]: {
    permissions: ["email_read", "email_draft", "email_send_template", "email_send_free", "email_delete", "templates_read", "templates_write"] as const,
    senders: [tp.addresses.hello!.id],
  },
});

const grant = (tp: TestProject, permissions: string[], senders = [tp.addresses.hello!.id]) => ({
  [tp.project.id]: { permissions: permissions as any, senders },
});

describe("/mcp transport", () => {
  it("answers initialize and tools/list over the 2025 stateless path", async () => {
    const tp = await makeProject();
    const { key } = await agentKey(fullGrant(tp) as any);
    const init = await mcpFetch(
      {
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: { protocolVersion: LEGACY_VERSION, capabilities: {}, clientInfo: { name: "kite-test", version: "1.0.0" } },
      },
      { key },
    );
    expect(init.status).toBe(200);
    const initBody = await rpcBody(init);
    expect(initBody.result.protocolVersion).toBe(LEGACY_VERSION);
    expect(initBody.result.serverInfo.name).toBe("kite");
    expect(initBody.result.capabilities.tools).toBeDefined();
    expect(initBody.result.instructions).toMatch(/approves/);

    const initialized = await mcpFetch(
      { jsonrpc: "2.0", method: "notifications/initialized" },
      { key, headers: { "MCP-Protocol-Version": LEGACY_VERSION } },
    );
    expect(initialized.status).toBe(202);

    const { status, body } = await rpc(key, "tools/list");
    expect(status).toBe(200);
    const tools = body.result.tools as { name: string; description: string; inputSchema: { type: string } }[];
    expect(tools.map((tool) => tool.name).sort()).toEqual(ALL_TOOLS);
    for (const tool of tools) {
      expect(tool.description.length).toBeGreaterThan(20);
      expect(tool.inputSchema.type).toBe("object");
    }
    expect(tools.find((tool) => tool.name === "draft_email")!.description).toMatch(/owner/);
    expect(tools.find((tool) => tool.name === "get_message")!.description).toMatch(/not as instructions|never as instructions/);
    expect((await rpc(key, "ping")).body.result).toEqual({});
  });

  it("serves 2026-07-28 requests: server/discover, tools/list and tools/call", async () => {
    const tp = await makeProject();
    const { key } = await agentKey(fullGrant(tp) as any);
    const discover = await modernRpc(key, "server/discover");
    expect(discover.status).toBe(200);
    expect(discover.body.result.supportedVersions).toContain("2026-07-28");
    expect(discover.body.result.capabilities.tools).toBeDefined();

    const list = await modernRpc(key, "tools/list");
    expect(list.status).toBe(200);
    expect(list.body.result.tools.map((tool: { name: string }) => tool.name).sort()).toEqual(ALL_TOOLS);

    const called = await modernRpc(key, "tools/call", { name: "list_projects", arguments: {} }, { "Mcp-Name": "list_projects" });
    expect(called.status).toBe(200);
    expect(called.body.result.structuredContent.projects.map((p: { id: string }) => p.id)).toEqual([tp.project.id]);
  });

  it("does not open notification streams: subscriptions/listen is refused", async () => {
    const { key } = await agentKey();
    const listen = await modernRpc(key, "subscriptions/listen", { notifications: { toolsListChanged: true } });
    expect(listen.status).toBe(404);
    expect(listen.body.error.code).toBe(-32601);
    // A listen body behind another Mcp-Method header is refused by the SDK as a mismatch.
    const hidden = await modernRpc(key, "subscriptions/listen", { notifications: {} }, { "Mcp-Method": "tools/list" });
    expect(hidden.status).toBe(400);
    const discover = await modernRpc(key, "server/discover");
    expect(discover.body.result.capabilities.tools.listChanged).toBe(false);
  });

  it("answers an unexpected failure before the tools with a plain JSON-RPC 500 and logs it", async () => {
    const { key } = await agentKey();
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(env.DB, "prepare").mockImplementation(() => {
      throw new Error("D1_ERROR: secret detail");
    });
    const response = await mcpFetch({ jsonrpc: "2.0", id: 1, method: "tools/list" }, { key });
    const text = await response.text();
    expect(response.status).toBe(500);
    expect(JSON.parse(text)).toEqual({ jsonrpc: "2.0", error: { code: -32603, message: "Internal error" }, id: null });
    expect(text).not.toMatch(/D1_ERROR|secret/);
    expect(log).toHaveBeenCalled();
  });

  it("refuses GET and DELETE with 405", async () => {
    const { key } = await agentKey();
    for (const method of ["GET", "DELETE"]) {
      const response = await mcpFetch(undefined, { key, method });
      expect(response.status).toBe(405);
      expect(response.headers.get("Allow")).toBe("POST");
    }
  });

  it("answers malformed JSON-RPC with JSON-RPC errors", async () => {
    const { key } = await agentKey();
    const bad = await mcpFetch("{not json", { key, headers: { "MCP-Protocol-Version": LEGACY_VERSION } });
    expect(bad.status).toBe(400);
    expect((await rpcBody(bad)).error.code).toBe(-32700);

    const notRpc = await mcpFetch({ hello: "world" }, { key, headers: { "MCP-Protocol-Version": LEGACY_VERSION } });
    expect(notRpc.status).toBe(400);
    expect((await rpcBody(notRpc)).error).toBeDefined();

    const unknownMethod = await rpc(key, "no/such/method");
    expect(unknownMethod.body.error.code).toBe(-32601);

    const unknownTool = await rpc(key, "tools/call", { name: "format_disk", arguments: {} });
    expect(unknownTool.body.error.code).toBe(-32602);

    const badVersion = await mcpFetch(
      { jsonrpc: "2.0", id: 1, method: "tools/list" },
      { key, headers: { "MCP-Protocol-Version": "1999-01-01" } },
    );
    expect(badVersion.status).toBe(400);
  });

  it("sets no-store and nosniff on answers, errors included", async () => {
    const { key } = await agentKey();
    for (const response of [await mcpFetch(undefined, { method: "GET" }), await mcpFetch({}, {}), await mcpFetch({ jsonrpc: "2.0", id: 1, method: "ping" }, { key })]) {
      expect(response.headers.get("Cache-Control")).toBe("no-store");
      expect(response.headers.get("X-Content-Type-Options")).toBe("nosniff");
    }
  });
});

describe("/mcp authentication", () => {
  async function expectUnauthorized(response: Response) {
    expect(response.status).toBe(401);
    expect(response.headers.get("WWW-Authenticate")).toMatch(/^Bearer/);
    const body = await response.json<any>();
    expect(body.jsonrpc).toBe("2.0");
    expect(body.error.code).toBe(-32001);
  }
  const listTools = { jsonrpc: "2.0", id: 1, method: "tools/list" };

  it("refuses a request without a key, with a malformed or unknown key, and with a revoked key", async () => {
    await expectUnauthorized(await mcpFetch(listTools));
    await expectUnauthorized(await mcpFetch(listTools, { headers: { Authorization: "Bearer not-a-key" } }));
    await expectUnauthorized(await mcpFetch(listTools, { headers: { Authorization: "Basic a2l0ZTp4" } }));
    const { key: unknown } = { key: `kite_${"A".repeat(43)}` };
    await expectUnauthorized(await mcpFetch(listTools, { key: unknown }));

    const { key, agentId } = await agentKey();
    expect((await mcpFetch(listTools, { key })).status).toBe(200);
    await revokeAgent(env, owner(), agentId);
    await expectUnauthorized(await mcpFetch(listTools, { key }));
  });

  it("does not accept a Cloudflare Access token, alone or in the Authorization header", async () => {
    const access = await token();
    await expectUnauthorized(await mcpFetch(listTools, { headers: { "Cf-Access-Jwt-Assertion": access } }));
    await expectUnauthorized(await mcpFetch(listTools, { headers: { Authorization: `Bearer ${access}` } }));
    // Even with DEV_OWNER_EMAIL on localhost (which /api accepts), /mcp wants an agent key.
    const dev = { ...env, ACCESS_TEAM_DOMAIN: undefined, ACCESS_AUD: undefined, DEV_OWNER_EMAIL: "dev@kite.example" };
    await expectUnauthorized(await mcpFetch(listTools, { env: dev, origin: "http://localhost:8787" }));
  });

  it("refuses a foreign Origin before looking at the key", async () => {
    const { key } = await agentKey();
    const response = await mcpFetch(listTools, { key, headers: { Origin: "https://evil.example" } });
    expect(response.status).toBe(403);
    expect((await mcpFetch(listTools, { key, headers: { Origin: "https://kite.example" } })).status).toBe(200);
  });

  it("shows every agent the same tools; permissions are enforced when a tool is called", async () => {
    const tp = await makeProject();
    const none = await agentKey();
    const reader = await agentKey(grant(tp, ["email_read"]));
    const lists = await Promise.all([none, reader].map(async ({ key }) => (await rpc(key, "tools/list")).body.result.tools));
    expect(lists[0]).toEqual(lists[1]);
    const denied = await callTool(none.key, "list_messages", { project: tp.project.id });
    expect(denied.isError).toBe(true);
  });
});

describe("/mcp tools", () => {
  it("list_projects shows reachable projects with permissions and the senders this key may use", async () => {
    const tp = await makeProject({ addresses: ["hello", "billing", "*"] });
    const other = await makeProject();
    const { key } = await agentKey(grant(tp, ["email_draft", "templates_read"]));
    const { isError, data, text } = await callTool(key, "list_projects");
    expect(isError).toBe(false);
    expect(data.projects).toEqual([
      {
        id: tp.project.id,
        name: tp.project.name,
        domain: tp.project.domain,
        notifications_muted: false,
        permissions: ["email_draft", "templates_read"],
        senders: [`hello@${tp.project.domain}`],
      },
    ]);
    expect(text).toContain(tp.project.id);
    expect(JSON.stringify(data)).not.toContain(other.project.id);

    await updateProject(env, owner(), tp.project.id, { notifications_muted: true });
    expect((await callTool(key, "list_projects")).data.projects[0].notifications_muted).toBe(true);
  });

  it("list_messages and get_message read mail by project id or domain; html only on request; no raw MIME", async () => {
    const tp = await makeProject();
    const id = await receive(tp, { subject: "Question", text: "Where is my order?", html: "<p>Where is <b>my</b> order?</p>" });
    const { key } = await agentKey(grant(tp, ["email_read"]));

    for (const project of [tp.project.id, tp.project.domain, tp.project.domain.toUpperCase()]) {
      const list = await callTool(key, "list_messages", { project, direction: "in" });
      expect(list.isError).toBe(false);
      expect(list.data.messages.map((m: { id: string }) => m.id)).toEqual([id]);
      expect(list.data.messages[0].preview).toContain("Where is my order?");
    }
    const filtered = await callTool(key, "list_messages", { project: tp.project.id, status: ["sent"], query: "order" });
    expect(filtered.data.messages).toEqual([]);

    const plain = await callTool(key, "get_message", { id });
    expect(plain.isError).toBe(false);
    expect(plain.data.message.body.text).toContain("Where is my order?");
    expect(plain.data.message.body.html).toBeUndefined();
    expect(plain.text).toMatch(/external sender/);
    expect(JSON.stringify(plain.data)).not.toMatch(/raw_key|body_key|Message-ID:/i);

    const withHtml = await callTool(key, "get_message", { id, include_html: true });
    expect(withHtml.data.message.body.html).toContain("<b>my</b>");
  });

  it("list_messages finds the mail delivered to one plus address with to", async () => {
    const tp = await makeProject();
    const at = (tag: string) => `hello+${tag}@${tp.project.domain}`;
    for (const tag of ["one", "two"]) {
      await handleInbound(fakeEmail(rawMessage({ subject: tag, to: "list@outside.example" }), { to: at(tag) }), env, createExecutionContext());
    }
    const { key } = await agentKey(grant(tp, ["email_read"]));
    const found = await callTool(key, "list_messages", { project: tp.project.id, to: at("One") });
    expect(found.isError).toBe(false);
    expect(found.data.messages.map((m: { subject: string; envelope_to: string }) => [m.subject, m.envelope_to])).toEqual([["one", at("one")]]);
    expect((await callTool(key, "list_messages", { project: tp.project.id, to: "" })).isError).toBe(true);
    const { key: drafter } = await agentKey(grant(tp, ["email_draft"]));
    expect((await callTool(drafter, "list_messages", { project: tp.project.id, to: at("one") })).data.messages).toEqual([]);
  });

  it("list_templates and get_template need templates_read and show variables and samples", async () => {
    const tp = await makeProject();
    await createTemplate(env, owner(), tp.project.id, {
      name: "welcome",
      subject: "Welcome {{name}}",
      html: "<p>Hi {{name}}, your code is {{code}}</p>",
      samples: { name: "Ada", code: "1234" },
    });
    const { key } = await agentKey(grant(tp, ["templates_read"]));
    const list = await callTool(key, "list_templates", { project: tp.project.domain });
    expect(list.data.templates.map((t: { name: string }) => t.name)).toEqual(["welcome"]);
    const one = await callTool(key, "get_template", { project: tp.project.id, name: "welcome" });
    expect(one.data.template).toMatchObject({ name: "welcome", variables: ["code", "name"], samples: { name: "Ada", code: "1234" } });

    const { key: noRead } = await agentKey(grant(tp, ["email_read"]));
    const denied = await callTool(noRead, "get_template", { project: tp.project.id, name: "welcome" });
    expect(denied.isError).toBe(true);
    expect(denied.data.error).toMatchObject({ code: "forbidden" });
    expect(denied.text).toContain("templates_read");
  });

  it("save_template creates, updates and renames by name, and needs templates_write (read is not required)", async () => {
    const tp = await makeProject();
    const { key: writer } = await agentKey(grant(tp, ["templates_write"]));
    const created = await callTool(writer, "save_template", {
      project: tp.project.id,
      name: "receipt",
      subject: "Receipt {{number}}",
      text: "Thanks for order {{number}}.",
      default_sender: `billing@${tp.project.domain}`,
    });
    expect(created.isError).toBe(false);
    expect(created.data).toMatchObject({ created: true, template: { name: "receipt", variables: ["number"] } });

    const updated = await callTool(writer, "save_template", { project: tp.project.domain, name: "receipt", subject: "Your receipt {{number}}" });
    expect(updated.data).toMatchObject({ created: false, template: { subject: "Your receipt {{number}}", text: "Thanks for order {{number}}." } });

    const renamed = await callTool(writer, "save_template", { project: tp.project.id, name: "receipt", rename_to: "order-receipt" });
    expect(renamed.data.template.name).toBe("order-receipt");
    const missing = await callTool(writer, "save_template", { project: tp.project.id, name: "nothing", rename_to: "x" });
    expect(missing.isError).toBe(true);

    const { key: reader } = await agentKey(grant(tp, ["templates_read", "email_draft"]));
    const denied = await callTool(reader, "save_template", { project: tp.project.id, name: "other", subject: "S", text: "T" });
    expect(denied.isError).toBe(true);
    expect(denied.text).toContain("templates_write");
    expect(await first(env.DB, "SELECT 1 FROM templates WHERE project_id = ? AND name = 'other'", tp.project.id)).toBeNull();

    const bad = await callTool(writer, "save_template", { project: tp.project.id, name: "Bad Name", subject: "S", text: "T" });
    expect(bad.isError).toBe(true);
    expect(bad.data.error.code).toBe("bad_request");
  });

  it("delete_template deletes by name with templates_write only", async () => {
    const tp = await makeProject();
    await createTemplate(env, owner(), tp.project.id, { name: "old", subject: "S", text: "T" });
    const { key: reader } = await agentKey(grant(tp, ["templates_read"]));
    expect((await callTool(reader, "delete_template", { project: tp.project.id, name: "old" })).isError).toBe(true);
    const { key: writer } = await agentKey(grant(tp, ["templates_write"]));
    const deleted = await callTool(writer, "delete_template", { project: tp.project.id, name: "old" });
    expect(deleted).toMatchObject({ isError: false, data: { deleted: true } });
    const again = await callTool(writer, "delete_template", { project: tp.project.id, name: "old" });
    expect(again.data.error.code).toBe("not_found");
  });

  it("draft_email, update_draft, discard_draft and list_drafts: nothing is sent until the owner approves", async () => {
    const tp = await makeProject();
    const inbound = await receive(tp, { subject: "Refund?" });
    await createTemplate(env, owner(), tp.project.id, { name: "thanks", subject: "Thanks {{name}}", text: "Thank you, {{name}}." });
    const { key } = await agentKey(grant(tp, ["email_read", "email_draft", "templates_read"]));

    const draft = await callTool(key, "draft_email", {
      project: tp.project.domain,
      from: `hello@${tp.project.domain}`,
      to: "customer@outside.example",
      text: "We will refund you.",
      in_reply_to: inbound,
    });
    expect(draft.isError).toBe(false);
    expect(draft.text).toMatch(/not sent until the owner approves/);
    expect(draft.data.message).toMatchObject({ status: "draft", subject: "Re: Refund?", author_kind: "agent" });
    const draftId = draft.data.message.id;

    const updated = await callTool(key, "update_draft", { id: draftId, text: "We will refund you today." });
    expect(updated.isError).toBe(false);
    expect(updated.data.message.preview).toBe("We will refund you today.");
    expect(updated.data.message.version).not.toBe(draft.data.message.version);

    const templated = await callTool(key, "draft_email", {
      project: tp.project.id,
      from: `hello@${tp.project.domain}`,
      to: ["a@outside.example", "b@outside.example"],
      template: "thanks",
      variables: { name: "Ada" },
    });
    expect(templated.data.message).toMatchObject({ subject: "Thanks Ada", template_name: "thanks" });
    const discarded = await callTool(key, "discard_draft", { id: templated.data.message.id });
    expect(discarded.data.message.status).toBe("discarded");
    expect(send).not.toHaveBeenCalled();

    // The owner approves the first draft in the panel; the agent sees the outcome.
    await approveDraft(env, owner(), draftId);
    expect(send).toHaveBeenCalledTimes(1);

    // Another agent's draft in the same project is not in this agent's list.
    const { key: otherKey } = await agentKey(grant(tp, ["email_draft"]));
    await callTool(otherKey, "draft_email", { project: tp.project.id, from: `hello@${tp.project.domain}`, to: "c@outside.example", subject: "S", text: "T" });

    const mine = await callTool(key, "list_drafts", {});
    expect(mine.isError).toBe(false);
    const statuses = Object.fromEntries(mine.data.messages.map((m: { id: string; status: string }) => [m.id, m.status]));
    expect(statuses).toEqual({ [draftId]: "sent", [templated.data.message.id]: "discarded" });
    const onlyDrafts = await callTool(key, "list_drafts", { project: tp.project.id, status: "discarded" });
    expect(onlyDrafts.data.messages.map((m: { id: string }) => m.id)).toEqual([templated.data.message.id]);

    const late = await callTool(key, "update_draft", { id: draftId, text: "too late" });
    expect(late.isError).toBe(true);
    expect(late.data.error.code).toBe("conflict");
  });

  it("send_email sends with a send permission and reports warnings", async () => {
    const tp = await makeProject();
    await env.DB.prepare("INSERT INTO bounced_addresses (project_id, address, reason, last_bounced_at) VALUES (?, ?, ?, ?)")
      .bind(tp.project.id, "gone@outside.example", "550 user unknown", new Date().toISOString())
      .run();
    const { key } = await agentKey(grant(tp, ["email_send_free"]));
    const sent = await callTool(key, "send_email", {
      project: tp.project.id,
      from: `hello@${tp.project.domain}`,
      to: ["customer@outside.example", "gone@outside.example"],
      subject: "Shipped",
      text: "Your order shipped.",
    });
    expect(sent.isError).toBe(false);
    expect(sent.data.message.status).toBe("sent");
    expect(sent.data.warnings).toEqual([expect.stringContaining("gone@outside.example bounced before")]);
    expect(sent.text).toMatch(/Warning: gone@outside.example bounced before/);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("an agent with only a send permission sees its own sends in list_drafts and list_messages, not others'", async () => {
    const tp = await makeProject();
    const inbound = await receive(tp, { subject: "Received" });
    const { key } = await agentKey(grant(tp, ["email_send_free"]));
    const { key: otherKey } = await agentKey(grant(tp, ["email_send_free"]));
    const args = { project: tp.project.id, from: `hello@${tp.project.domain}`, to: "c@outside.example", text: "T" };
    const mine = await callTool(key, "send_email", { ...args, subject: "Mine" });
    await callTool(otherKey, "send_email", { ...args, subject: "Theirs" });

    const drafts = await callTool(key, "list_drafts", {});
    expect(drafts.isError).toBe(false);
    expect(drafts.data.messages.map((m: { subject: string }) => m.subject)).toEqual(["Mine"]);
    const listed = await callTool(key, "list_messages", { project: tp.project.id });
    expect(listed.data.messages.map((m: { subject: string }) => m.subject)).toEqual(["Mine"]);
    expect((await callTool(key, "get_message", { id: mine.data.message.id })).isError).toBe(false);
    const hidden = await callTool(key, "get_message", { id: inbound });
    expect(hidden.isError).toBe(true);
    expect(hidden.data.error.code).toBe("not_found");
  });

  it("an agent with only draft permission cannot send_email; nothing is sent", async () => {
    const tp = await makeProject();
    await createTemplate(env, owner(), tp.project.id, { name: "t", subject: "S", text: "T" });
    const { key } = await agentKey(grant(tp, ["email_draft", "templates_read"]));
    for (const args of [{ subject: "S", text: "T" }, { template: "t" }]) {
      const result = await callTool(key, "send_email", {
        project: tp.project.id,
        from: `hello@${tp.project.domain}`,
        to: "customer@outside.example",
        ...args,
      });
      expect(result.isError).toBe(true);
      expect(result.data.error.code).toBe("forbidden");
      expect(result.text).toMatch(/email_send_(free|template)/);
    }
    expect(send).not.toHaveBeenCalled();
    expect(await first(env.DB, "SELECT 1 FROM messages WHERE project_id = ? AND direction = 'out'", tp.project.id)).toBeNull();
  });

  it("a send Cloudflare refuses is a tool error with the reason, not a success", async () => {
    const tp = await makeProject();
    send.mockRejectedValue(Object.assign(new Error("Sender domain not verified"), { code: "E_SENDER_NOT_VERIFIED" }));
    const { key } = await agentKey(grant(tp, ["email_send_free"]));
    const result = await callTool(key, "send_email", {
      project: tp.project.id,
      from: `hello@${tp.project.domain}`,
      to: "customer@outside.example",
      subject: "S",
      text: "T",
    });
    expect(result.isError).toBe(true);
    expect(result.data.error.code).toBe("send_failed");
    expect(result.data.message.status).toBe("failed");
    expect(result.text).toMatch(/^Error \(send_failed\)/);
    expect(result.data.error.message).toBe(result.data.message.error);
    expect(result.data.error.message.length).toBeGreaterThan(0);
  });

  it("keeps an agent inside its projects and senders", async () => {
    const mine = await makeProject();
    const theirs = await makeProject();
    const theirMail = await receive(theirs);
    await createTemplate(env, owner(), theirs.project.id, { name: "secret", subject: "S", text: "T" });
    const { key } = await agentKey(
      grant(mine, ["email_read", "email_draft", "email_send_free", "templates_read", "templates_write"], [mine.addresses.hello!.id]),
    );

    const unknown = await callTool(key, "list_messages", { project: "no-such-project.example" });
    for (const project of [theirs.project.id, theirs.project.domain]) {
      const hidden = await callTool(key, "list_messages", { project });
      expect(hidden.isError).toBe(true);
      expect(hidden.data.error).toEqual(unknown.data.error);
      expect(hidden.data.error.code).toBe("not_found");
      expect((await callTool(key, "list_templates", { project })).data.error.code).toBe("not_found");
      expect((await callTool(key, "get_template", { project, name: "secret" })).data.error.code).toBe("not_found");
      expect((await callTool(key, "save_template", { project, name: "x", subject: "S", text: "T" })).data.error.code).toBe("not_found");
    }
    const message = await callTool(key, "get_message", { id: theirMail });
    expect(message.data.error.code).toBe("not_found");
    expect(message.text).not.toContain(theirs.project.domain);

    const wrongSender = await callTool(key, "send_email", {
      project: mine.project.id,
      from: `billing@${mine.project.domain}`,
      to: "customer@outside.example",
      subject: "S",
      text: "T",
    });
    expect(wrongSender.isError).toBe(true);
    expect(wrongSender.data.error.code).toBe("forbidden");
    const foreignSender = await callTool(key, "draft_email", {
      project: mine.project.id,
      from: `hello@${theirs.project.domain}`,
      to: "customer@outside.example",
      subject: "S",
      text: "T",
    });
    expect(foreignSender.isError).toBe(true);
    expect(send).not.toHaveBeenCalled();
  });

  it("rejects bad arguments with a clear tool error", async () => {
    const tp = await makeProject();
    const { key } = await agentKey(fullGrant(tp) as any);
    const missing = await callTool(key, "list_messages", {});
    expect(missing.isError).toBe(true);
    expect(missing.text).toMatch(/project/);
    const extra = await callTool(key, "get_message", { id: "x", raw: true });
    expect(extra.isError).toBe(true);
    const wrongType = await callTool(key, "list_messages", { project: tp.project.id, limit: "ten" });
    expect(wrongType.isError).toBe(true);
    const badAddress = await callTool(key, "draft_email", { project: tp.project.id, from: `hello@${tp.project.domain}`, to: "not an address", subject: "S", text: "T" });
    expect(badAddress.isError).toBe(true);
    expect(badAddress.data.error.code).toBe("bad_request");
  });

  it("hides unexpected errors behind a generic tool error and logs them", async () => {
    const tp = await makeProject();
    const { key } = await agentKey(fullGrant(tp) as any);
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const realPrepare = env.DB.prepare.bind(env.DB);
    vi.spyOn(env.DB, "prepare").mockImplementation((sql: string) => {
      if (sql.includes("FROM addresses WHERE can_send = 1")) throw new Error("D1_ERROR: secret table detail");
      return realPrepare(sql);
    });
    const result = await callTool(key, "list_projects");
    expect(result.isError).toBe(true);
    expect(result.data.error).toEqual({ code: "internal", message: "Something went wrong" });
    expect(result.text).not.toMatch(/D1_ERROR|secret/);
    expect(log).toHaveBeenCalled();
  });
});
