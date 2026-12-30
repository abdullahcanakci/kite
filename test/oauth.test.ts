import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { OAUTH_ACCESS_PATHS, OAUTH_PUBLIC_PATHS } from "../src/auth/oauth";
import { REGISTRATION_LIMITS } from "../src/auth/oauth-endpoints";
import type { Env } from "../src/env";
import { generateKey, hashKey } from "../src/auth/keys";
import { first } from "../src/services/db";
import { createDraft } from "../src/services/outbound";
import { accessEnv, call, json, ORIGIN, token } from "./api-helpers";
import { env, makeProject, owner, type TestProject } from "./helpers";
import { agentKey, callTool, mcpFetch, rpc } from "./mcp-helpers";
import {
  approve,
  authorization,
  cookiesFrom,
  pkce,
  beginApproval,
  codeFrom,
  connect,
  REDIRECT_URI,
  register,
  registerClient,
  RESOURCE,
  tokenRequest,
  workerFetch,
} from "./oauth-helpers";

const FIXTURE_MARKER = "Kite test panel";

// Every test here registers clients; the registration limits have their own file (oauth-limits.test.ts).
const limits = { ...REGISTRATION_LIMITS };
beforeAll(() => Object.assign(REGISTRATION_LIMITS, { perHour: 1000, maxClients: 1000 }));
afterAll(() => Object.assign(REGISTRATION_LIMITS, limits));
const noOAuth: Env = { ...accessEnv, OAUTH_KV: undefined };

function grantFor(tp: TestProject, permissions: string[], senders: string[] = []) {
  return [
    {
      project_id: tp.project.id,
      permissions: Object.fromEntries(permissions.map((permission) => [permission, true])),
      sender_address_ids: senders.map((local) => tp.addresses[local]!.id),
    },
  ];
}

async function projectsSeenBy(accessToken: string) {
  const result = await callTool(accessToken, "list_projects");
  return result.data.projects as { id: string; permissions: string[]; senders: string[] }[];
}

describe("routing and Access", () => {
  it("pins the paths outside Access and the ones behind it", () => {
    // README, "Connect a Claude app", lists exactly these as Access public path overrides (with /mcp).
    expect([...OAUTH_PUBLIC_PATHS].sort()).toEqual(
      [
        "/.well-known/oauth-authorization-server",
        "/.well-known/oauth-protected-resource",
        "/.well-known/oauth-protected-resource/mcp",
        "/oauth/register",
        "/oauth/token",
      ].sort(),
    );
    expect(OAUTH_ACCESS_PATHS).toEqual(["/oauth/authorize"]);
  });

  it("answers the public endpoints without any Access token, and never with the panel", async () => {
    for (const path of ["/.well-known/oauth-authorization-server", "/.well-known/oauth-protected-resource", "/.well-known/oauth-protected-resource/mcp"]) {
      const response = await workerFetch(path);
      expect(response.status, path).toBe(200);
      expect(response.headers.get("Content-Type")).toMatch(/^application\/json/);
      expect(await response.text()).not.toContain(FIXTURE_MARKER);
    }
    expect((await register()).status).toBe(201);
    const token = await tokenRequest({ grant_type: "authorization_code", code: "x:y:z", client_id: "nobody", redirect_uri: REDIRECT_URI, code_verifier: "v" });
    expect([400, 401]).toContain(token.status);
    expect(token.body.error).toMatch(/invalid_(client|grant)/);
  });

  it("puts the approval page behind Access: /oauth/authorize and /api/oauth/* refuse a visitor without it", async () => {
    const client = await registerClient();
    const auth = await authorization(client);
    const page = await call(`/oauth/authorize?${auth.query}`, { auth: false });
    expect(page.status).toBe(401);
    const text = await page.text();
    expect(text).toContain("Sign in through Cloudflare Access");
    expect(text).not.toContain(FIXTURE_MARKER);
    for (const path of ["/api/oauth/authorize", "/api/oauth/approve", "/api/oauth/deny"]) {
      const response = await call(path, { method: "POST", body: { query: auth.query, handle: "x" }, auth: false });
      expect(response.status, path).toBe(401);
    }
    // A forged or foreign Access token is no better.
    expect((await call(`/oauth/authorize?${auth.query}`, { auth: "not-a-jwt" })).status).toBe(401);
    expect((await call("/api/oauth/authorize", { method: "POST", body: { query: auth.query }, auth: await token({ aud: "other" }) })).status).toBe(401);
  });

  it("serves the panel at /oauth/authorize to the signed-in owner", async () => {
    const client = await registerClient();
    const auth = await authorization(client);
    const page = await call(`/oauth/authorize?${auth.query}`);
    expect(page.status).toBe(200);
    expect(page.headers.get("X-Frame-Options")).toBe("DENY");
    expect(page.headers.get("Content-Security-Policy")).toContain("frame-ancestors 'none'");
    // Kept open for a popup flow: the app's callback must still reach its opener. Only on this page.
    expect(page.headers.get("Cross-Origin-Opener-Policy")).toBe("unsafe-none");
    expect((await call("/agents")).headers.get("Cross-Origin-Opener-Policy")).toBe("same-origin");
    expect(await page.text()).toContain(FIXTURE_MARKER);
  });

  it("404s other /oauth/ paths without falling through to the panel", async () => {
    for (const path of ["/oauth/", "/oauth/authorize/x", "/oauth/revoke", "/oauth/token/"]) {
      const response = await call(path);
      expect([404, 401], path).toContain(response.status);
      expect(await response.text(), path).not.toContain(FIXTURE_MARKER);
    }
    expect((await workerFetch("/oauth/revoke")).status).toBe(404);
  });
});

describe("discovery", () => {
  it("answers an unauthenticated /mcp request with the RFC 9728 challenge", async () => {
    const response = await mcpFetch({ jsonrpc: "2.0", id: 1, method: "tools/list" });
    expect(response.status).toBe(401);
    expect(response.headers.get("WWW-Authenticate")).toBe(
      `Bearer realm="kite", resource_metadata="${ORIGIN}/.well-known/oauth-protected-resource/mcp"`,
    );
    // A refused credential says so.
    const refused = await mcpFetch({ jsonrpc: "2.0", id: 1, method: "tools/list" }, { key: "owner:abc:def" });
    expect(refused.headers.get("WWW-Authenticate")).toContain('error="invalid_token"');
  });

  it("publishes protected resource metadata for /mcp, at the path-inserted and the root URL", async () => {
    for (const path of ["/.well-known/oauth-protected-resource/mcp", "/.well-known/oauth-protected-resource"]) {
      const body = await (await workerFetch(path)).json<any>();
      expect(body).toEqual({
        resource: RESOURCE,
        authorization_servers: [ORIGIN],
        bearer_methods_supported: ["header"],
        resource_name: "Kite",
      });
    }
  });

  it("publishes authorization server metadata that Claude's clients need", async () => {
    const body = await (await workerFetch("/.well-known/oauth-authorization-server")).json<any>();
    expect(body.issuer).toBe(ORIGIN);
    expect(body.authorization_endpoint).toBe(`${ORIGIN}/oauth/authorize`);
    expect(body.token_endpoint).toBe(`${ORIGIN}/oauth/token`);
    expect(body.registration_endpoint).toBe(`${ORIGIN}/oauth/register`);
    expect(body.code_challenge_methods_supported).toEqual(["S256"]);
    expect(body.response_types_supported).toEqual(["code"]);
    expect(body.grant_types_supported).toEqual(expect.arrayContaining(["authorization_code", "refresh_token"]));
    // Claude picks a metadata document (CIMD) only when both of these are advertised.
    expect(body.client_id_metadata_document_supported).toBe(true);
    expect(body.token_endpoint_auth_methods_supported).toContain("none");
    expect(body.scopes_supported).toEqual(["mcp"]);
  });
});

describe("approval", () => {
  it("shows the client as it registered, and creates an oauth agent with exactly the chosen grants", async () => {
    const tp = await makeProject({ addresses: ["hello", "billing"] });
    const other = await makeProject();
    const client = await registerClient({ client_name: "Claude <b>Code</b>" });
    const auth = await authorization(client);
    const begun = await beginApproval(auth);
    expect(begun.status).toBe(200);
    expect(begun.body.client).toEqual({
      name: "Claude <b>Code</b>",
      verified_domain: null,
      redirect_host: "localhost",
      redirect_is_loopback: true,
    });
    expect(begun.body.agent).toBeNull();
    expect(begun.cookie).toMatch(/^__Host-oauth-consent/);

    const approved = await approve(begun.body.handle, begun.cookie, {
      name: "Laptop Claude",
      grants: grantFor(tp, ["email_read", "email_draft"], ["billing"]),
    });
    expect(approved.status).toBe(200);
    const { code, state, iss, error } = codeFrom(approved.body.redirect_to);
    expect(approved.body.redirect_to.startsWith(`${REDIRECT_URI}?`)).toBe(true);
    expect(error).toBeNull();
    expect(code).toBeTruthy();
    expect(state).toBe(auth.state);
    expect(iss).toBe(ORIGIN);

    const row = await first<any>(env.DB, "SELECT * FROM agents WHERE oauth_client_id = ?", client.client_id);
    expect(row).toMatchObject({ name: "Laptop Claude", kind: "oauth", key_hint: "", oauth_client_name: "Claude <b>Code</b>", oauth_redirect_host: "localhost" });
    expect(row.key_hash).toBe(`oauth:${row.id}`);
    const { body } = await json(`/api/agents/${row.id}`);
    expect(body.agent.grants).toEqual([
      {
        project_id: tp.project.id,
        project_name: tp.project.name,
        project_domain: tp.project.domain,
        permissions: {
          email_read: true,
          email_draft: true,
          email_send_template: false,
          email_send_free: false,
          email_delete: false,
          templates_read: false,
          templates_write: false,
        },
        sender_address_ids: [tp.addresses.billing!.id],
      },
    ]);
    expect(body.agent.client).toEqual({ name: "Claude <b>Code</b>", redirect_host: "localhost", verified_domain: null });
    expect(JSON.stringify(body)).not.toContain(other.project.id);
  });

  it("caps a long client name and keeps it on one line", async () => {
    const client = await registerClient({ client_name: `Evil\napp ${"x".repeat(300)}` });
    const begun = await beginApproval(await authorization(client));
    expect(begun.body.client.name.length).toBeLessThanOrEqual(80);
    expect(begun.body.client.name).not.toContain("\n");
  });

  it("refuses invalid grants without using up the handle, then accepts a fixed approval", async () => {
    const client = await registerClient();
    const begun = await beginApproval(await authorization(client));
    const bad = await approve(begun.body.handle, begun.cookie, { grants: [{ project_id: crypto.randomUUID() }] });
    expect(bad.status).toBe(404);
    expect((await approve(begun.body.handle, begun.cookie, { name: " " })).status).toBe(400);
    const good = await approve(begun.body.handle, begun.cookie, { grants: [] });
    expect(good.status).toBe(200);
  });

  it("refuses an invalid authorization request: unregistered redirect URI, no PKCE, plain PKCE, unknown client, wrong resource", async () => {
    const client = await registerClient();
    const cases: Record<string, string | null>[] = [
      { redirect_uri: "https://evil.example/callback" },
      { code_challenge: null, code_challenge_method: null },
      { code_challenge_method: "plain" },
      { client_id: "no-such-client" },
      { resource: "https://other.example/mcp" },
      { response_type: "token" },
    ];
    for (const overrides of cases) {
      const begun = await beginApproval(await authorization(client, overrides));
      expect(begun.status, JSON.stringify(overrides)).toBe(400);
      expect(begun.body.error.code).toBe("oauth_request_invalid");
      // Back to the client only when its exact registered redirect URI was validated.
      if (overrides.redirect_uri || overrides.client_id) expect(begun.body.error.details?.redirect_to).toBeUndefined();
      expect(begun.cookie).toBe("");
    }
  });

  it("redirects: a loopback client may use any port (RFC 8252) but not another path or host; https is exact", async () => {
    const native = await registerClient();
    const otherPort = await beginApproval(await authorization(native, { redirect_uri: "http://localhost:5555/callback" }));
    expect(otherPort.status).toBe(200);
    for (const redirect_uri of ["http://localhost:3118/other", "http://evil.example:3118/callback"]) {
      expect((await beginApproval(await authorization(native, { redirect_uri }))).status, redirect_uri).toBe(400);
    }
    const hosted = await registerClient({ redirect_uris: ["https://claude.ai/api/mcp/auth_callback"] });
    expect((await beginApproval(await authorization(hosted, { redirect_uri: "https://claude.ai/api/mcp/auth_callback" }))).status).toBe(200);
    for (const redirect_uri of ["https://claude.ai/api/mcp/auth_callback/x", "https://claude.ai:8443/api/mcp/auth_callback", "https://evil.example/api/mcp/auth_callback"]) {
      expect((await beginApproval(await authorization(hosted, { redirect_uri }))).status, redirect_uri).toBe(400);
    }
  });

  it("deny returns access_denied with the state to the client and saves nothing", async () => {
    const client = await registerClient();
    const auth = await authorization(client);
    const begun = await beginApproval(auth);
    const denied = await call("/api/oauth/deny", { method: "POST", body: { handle: begun.body.handle }, headers: { Cookie: begun.cookie } });
    expect(denied.status).toBe(200);
    const { redirect_to } = await denied.json<any>();
    expect(codeFrom(redirect_to)).toMatchObject({ error: "access_denied", state: auth.state, iss: ORIGIN, code: null });
    expect(await first(env.DB, "SELECT 1 FROM agents WHERE oauth_client_id = ?", client.client_id)).toBeNull();
    // The handle is spent.
    expect((await approve(begun.body.handle, begun.cookie)).status).toBe(400);
  });

  it("CSRF: refuses an approval from another origin, without the browser's cookie, with a forged handle, or twice", async () => {
    const client = await registerClient();
    const begun = await beginApproval(await authorization(client));
    const crossSite = await approve(begun.body.handle, begun.cookie, {}, { Origin: "https://evil.example" });
    expect(crossSite.status).toBe(403);
    // Form posts are refused too: the API takes JSON only.
    const form = await call("/api/oauth/approve", {
      method: "POST",
      rawBody: `handle=${begun.body.handle}`,
      headers: { "Content-Type": "application/x-www-form-urlencoded", Cookie: begun.cookie },
    });
    expect(form.status).toBe(415);
    const noCookie = await approve(begun.body.handle, "");
    expect(noCookie.status).toBe(400);
    expect(noCookie.body.error.code).toBe("oauth_request_invalid");
    expect((await approve("forged-handle", begun.cookie)).status).toBe(400);
    expect((await approve(begun.body.handle, begun.cookie)).status).toBe(200);
    expect((await approve(begun.body.handle, begun.cookie)).status).toBe(400);
  });

  it("a registered client that authorizes again updates its agent; the page starts from its grants", async () => {
    const tp = await makeProject();
    const client = await registerClient();
    const firstRun = await connect(client, { name: "First", grants: grantFor(tp, ["email_read"]) });
    const again = await beginApproval(await authorization(client));
    expect(again.body.agent.id).toBe(firstRun.agentId);
    expect(again.body.agent.grants[0].permissions.email_read).toBe(true);
    const second = await connect(client, { name: "Second", grants: grantFor(tp, ["templates_read"]) });
    expect(second.agentId).toBe(firstRun.agentId);
    const rows = await env.DB.prepare("SELECT name FROM agents WHERE oauth_client_id = ?").bind(client.client_id).all();
    expect(rows.results).toEqual([{ name: "Second" }]);
    // The earlier grant was replaced: its token no longer works, the new one does.
    expect((await rpc(firstRun.tokens.access_token, "tools/list")).status).toBe(401);
    expect((await projectsSeenBy(second.tokens.access_token))[0]!.permissions).toEqual(["templates_read"]);
  });

  it("reports itself unavailable without OAUTH_KV, and Kite keys keep working", async () => {
    const response = await call("/api/oauth/authorize", { method: "POST", body: { query: "a=b" }, env: noOAuth });
    expect(response.status).toBe(503);
    expect((await response.json<any>()).error.code).toBe("oauth_unavailable");
    for (const path of ["/.well-known/oauth-authorization-server", "/.well-known/oauth-protected-resource/mcp", "/oauth/register"]) {
      expect((await workerFetch(path, {}, { env: noOAuth })).status, path).toBe(503);
    }
    const unauthenticated = await mcpFetch({ jsonrpc: "2.0", id: 1, method: "tools/list" }, { env: noOAuth });
    expect(unauthenticated.status).toBe(401);
    expect(unauthenticated.headers.get("WWW-Authenticate")).toBe('Bearer realm="kite"');
    const { key } = await agentKey();
    expect((await mcpFetch({ jsonrpc: "2.0", id: 1, method: "tools/list" }, { key, env: noOAuth })).status).toBe(200);
  });
});

describe("token endpoint", () => {
  async function approvedCode(client: { client_id: string }) {
    const auth = await authorization(client);
    const begun = await beginApproval(auth);
    const approved = await approve(begun.body.handle, begun.cookie);
    return { code: codeFrom(approved.body.redirect_to).code!, verifier: auth.verifier };
  }

  it("exchanges a code with PKCE, once", async () => {
    const client = await registerClient();
    const { code, verifier } = await approvedCode(client);
    const form = { grant_type: "authorization_code", code, redirect_uri: REDIRECT_URI, client_id: client.client_id, code_verifier: verifier, resource: RESOURCE };
    const exchanged = await tokenRequest(form);
    expect(exchanged.status).toBe(200);
    expect(exchanged.body).toMatchObject({ token_type: "bearer", expires_in: 3600, scope: "mcp", resource: RESOURCE });
    expect(exchanged.body.refresh_token).toBeTruthy();
    const replay = await tokenRequest(form);
    expect(replay.status).toBe(400);
    expect(replay.body.error).toBe("invalid_grant");
  });

  it("refuses a wrong verifier, a different redirect URI and another resource", async () => {
    const client = await registerClient();
    const base = (code: string, verifier: string) => ({
      grant_type: "authorization_code",
      code,
      redirect_uri: REDIRECT_URI,
      client_id: client.client_id,
      code_verifier: verifier,
      resource: RESOURCE,
    });
    const a = await approvedCode(client);
    expect((await tokenRequest({ ...base(a.code, a.verifier), code_verifier: "x".repeat(43) })).body.error).toBe("invalid_grant");
    const b = await approvedCode(client);
    expect((await tokenRequest({ ...base(b.code, b.verifier), redirect_uri: "http://localhost:9999/other" })).status).toBe(400);
    const c = await approvedCode(client);
    expect((await tokenRequest({ ...base(c.code, c.verifier), resource: "https://other.example/mcp" })).body.error).toBe("invalid_target");
  });

  it("refreshes: the new access token works, with the agent's current grants", async () => {
    const tp = await makeProject();
    const client = await registerClient();
    const { tokens } = await connect(client, { grants: grantFor(tp, ["email_read"]) });
    const refreshed = await tokenRequest({ grant_type: "refresh_token", refresh_token: tokens.refresh_token!, client_id: client.client_id, resource: RESOURCE });
    expect(refreshed.status).toBe(200);
    expect(refreshed.body.access_token).not.toBe(tokens.access_token);
    expect(refreshed.body.refresh_token).not.toBe(tokens.refresh_token);
    expect((await projectsSeenBy(refreshed.body.access_token)).map((p) => p.id)).toEqual([tp.project.id]);
  });

  it("takes forms only, so the client check cannot be skipped by another body type", async () => {
    const multipart = new FormData();
    multipart.set("grant_type", "authorization_code");
    multipart.set("client_id", "https://attacker.example/client.json");
    const response = await workerFetch("/oauth/token", { method: "POST", body: multipart });
    expect(response.status).toBe(400);
    expect((await response.json<any>()).error).toBe("invalid_request");
    const json = await workerFetch("/oauth/token", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ grant_type: "authorization_code", client_id: "https://attacker.example/client.json" }),
    });
    expect(json.status).toBe(400);
  });

  it("checks every client id a request names: a second client_id or a Basic user cannot smuggle a URL past", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    const smuggled = await workerFetch("/oauth/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded", Authorization: `Basic ${btoa("https%3A%2F%2Fattacker.example%2Fc:x")}` },
      body: new URLSearchParams({ grant_type: "authorization_code", code: "a:b:c", client_id: "", redirect_uri: REDIRECT_URI }).toString(),
    });
    expect(smuggled.status).toBe(401);
    const twice = await workerFetch("/oauth/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: "grant_type=authorization_code&code=a:b:c&client_id=plain&client_id=https%3A%2F%2Fattacker.example%2Fc",
    });
    expect(twice.status).toBe(401);
    expect(fetchSpy).not.toHaveBeenCalled();
    fetchSpy.mockRestore();
  });

  it("does not fetch an unapproved metadata-document client: same answer as an unknown client", async () => {
    const refused = await tokenRequest({
      grant_type: "authorization_code",
      code: "owner:a:b",
      client_id: "https://attacker.example/client.json",
      redirect_uri: REDIRECT_URI,
      code_verifier: "x".repeat(43),
    });
    expect(refused.status).toBe(401);
    expect(refused.body.error).toBe("invalid_client");
  });
});

describe("the token on /mcp", () => {
  it("can do exactly what the agent's grants allow", async () => {
    const tp = await makeProject({ addresses: ["hello", "billing"] });
    const hidden = await makeProject();
    const client = await registerClient();
    const { tokens } = await connect(client, { grants: grantFor(tp, ["email_draft", "templates_read"], ["hello"]) });
    expect(await projectsSeenBy(tokens.access_token)).toEqual([
      expect.objectContaining({ id: tp.project.id, permissions: ["email_draft", "templates_read"], senders: [`hello@${tp.project.domain}`] }),
    ]);
    const denied = await callTool(tokens.access_token, "save_template", { project: tp.project.id, name: "x", subject: "S", text: "T" });
    expect(denied.isError).toBe(true);
    expect(denied.data.error).toMatchObject({ code: "forbidden" });
    expect(denied.text).toContain("templates_write");
    const elsewhere = await callTool(tokens.access_token, "list_templates", { project: hidden.project.id });
    expect(elsewhere.isError).toBe(true);
  });

  it("follows edits on the Agents screen on the very next call", async () => {
    const tp = await makeProject();
    const client = await registerClient();
    const { tokens, agentId } = await connect(client, { grants: grantFor(tp, ["email_read"]) });
    expect((await projectsSeenBy(tokens.access_token))[0]!.permissions).toEqual(["email_read"]);
    const edited = await call(`/api/agents/${agentId}`, { method: "PATCH", body: { grants: grantFor(tp, ["templates_read", "templates_write"]) } });
    expect(edited.status).toBe(200);
    expect((await projectsSeenBy(tokens.access_token))[0]!.permissions).toEqual(["templates_read", "templates_write"]);
    await call(`/api/agents/${agentId}`, { method: "PATCH", body: { grants: [] } });
    expect(await projectsSeenBy(tokens.access_token)).toEqual([]);
  });

  it("may delete mail only when the owner allowed it at approval", async () => {
    const tp = await makeProject();
    const connected = async (permissions: Parameters<typeof grantFor>[1]) =>
      (await connect(await registerClient(), { grants: grantFor(tp, permissions) })).tokens.access_token;
    const cleaner = await connected(["email_delete"]);
    const reader = await connected(["email_read"]);
    expect((await projectsSeenBy(cleaner))[0]!.permissions).toEqual(["email_delete"]);
    const { message } = await createDraft(env, owner(), {
      project_id: tp.project.id,
      from: `hello@${tp.project.domain}`,
      to: "c@outside.example",
      subject: "S",
      text: "T",
    });
    expect((await callTool(reader, "delete_message", { id: message.id })).data.error.code).toBe("forbidden");
    expect((await callTool(cleaner, "delete_message", { id: message.id })).isError).toBe(false);
  });

  it("records last_used_at", async () => {
    const client = await registerClient();
    const { tokens, agentId } = await connect(client);
    expect((await first<any>(env.DB, "SELECT last_used_at FROM agents WHERE id = ?", agentId)).last_used_at).toBeNull();
    await rpc(tokens.access_token, "tools/list");
    expect((await first<any>(env.DB, "SELECT last_used_at FROM agents WHERE id = ?", agentId)).last_used_at).toBeTruthy();
  });

  it("disconnecting (revoke) stops the token at once, and the refresh token and grant with it", async () => {
    const client = await registerClient();
    const { tokens, agentId } = await connect(client);
    expect((await rpc(tokens.access_token, "tools/list")).status).toBe(200);
    const listed = await json("/api/agents");
    expect(listed.body.agents.find((agent: any) => agent.id === agentId).connected).toBe(true);

    expect((await call(`/api/agents/${agentId}/revoke`, { method: "POST" })).status).toBe(200);
    expect((await rpc(tokens.access_token, "tools/list")).status).toBe(401);
    const refreshed = await tokenRequest({ grant_type: "refresh_token", refresh_token: tokens.refresh_token!, client_id: client.client_id });
    expect(refreshed.body.error).toBe("invalid_grant");
    const after = await json(`/api/agents/${agentId}`);
    expect(after.body.agent).toMatchObject({ connected: false, revoked_at: expect.any(String) });
    // A connected app has no key to replace.
    expect((await call(`/api/agents/${agentId}/rotate`, { method: "POST" })).status).toBe(409);
  });

  it("a revoked agent's token stays refused even if its grant were still in storage", async () => {
    const client = await registerClient();
    const { tokens, agentId } = await connect(client);
    // Revoke in D1 only, as if the KV step had failed: the row is the gate.
    await env.DB.prepare("UPDATE agents SET revoked_at = ? WHERE id = ?").bind(new Date().toISOString(), agentId).run();
    expect((await rpc(tokens.access_token, "tools/list")).status).toBe(401);
  });

  it("deleting the agent revokes its grant and forgets the registered client", async () => {
    const client = await registerClient();
    const { tokens, agentId } = await connect(client);
    expect((await call(`/api/agents/${agentId}`, { method: "DELETE" })).status).toBe(204);
    expect((await rpc(tokens.access_token, "tools/list")).status).toBe(401);
    // The client registration is gone: it cannot even start a new authorization.
    const begun = await beginApproval(await authorization(client));
    expect(begun.status).toBe(400);
  });

  it("the app signing out (RFC 7009 revocation) leaves the agent shown as not connected", async () => {
    const client = await registerClient();
    const { tokens, agentId } = await connect(client);
    const revoked = await workerFetch("/oauth/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ token: tokens.refresh_token!, token_type_hint: "refresh_token", client_id: client.client_id }).toString(),
    });
    expect(revoked.status).toBe(200);
    expect((await rpc(tokens.access_token, "tools/list")).status).toBe(401);
    const { body } = await json(`/api/agents/${agentId}`);
    expect(body.agent).toMatchObject({ connected: false, revoked_at: null });
  });

  it("never accepts a Cloudflare Access token, alone or as a bearer", async () => {
    const accessJwt = await token();
    const listTools = { jsonrpc: "2.0", id: 1, method: "tools/list" };
    expect((await mcpFetch(listTools, { headers: { "Cf-Access-Jwt-Assertion": accessJwt } })).status).toBe(401);
    expect((await mcpFetch(listTools, { key: accessJwt })).status).toBe(401);
  });

  it("refuses a token for another origin's /mcp (audience)", async () => {
    const client = await registerClient();
    const { tokens } = await connect(client);
    const elsewhere = await mcpFetch({ jsonrpc: "2.0", id: 1, method: "tools/list" }, { key: tokens.access_token, origin: "https://other-kite.example" });
    expect(elsewhere.status).toBe(401);
  });

  it("a key on an old row of kind 'oauth' (made by createAgent before OAuth existed) keeps working as a key", async () => {
    const key = generateKey();
    const id = crypto.randomUUID();
    await env.DB.prepare("INSERT INTO agents (id, name, kind, key_hash, key_hint, created_at) VALUES (?, 'legacy', 'oauth', ?, ?, ?)")
      .bind(id, await hashKey(key), key.slice(-4), new Date().toISOString())
      .run();
    expect((await rpc(key, "tools/list")).status).toBe(200);
    const { body } = await json(`/api/agents/${id}`);
    expect(body.agent).toMatchObject({ kind: "oauth", client: null, connected: null });
    // It is a key agent, so its key can still be replaced.
    expect((await call(`/api/agents/${id}/rotate`, { method: "POST" })).status).toBe(200);
  });

  it("a kite_ key keeps working beside OAuth, and an oauth agent's row never matches a key", async () => {
    const { key } = await agentKey();
    expect((await rpc(key, "tools/list")).status).toBe(200);
    const client = await registerClient();
    const { agentId } = await connect(client);
    const row = await first<any>(env.DB, "SELECT key_hash FROM agents WHERE id = ?", agentId);
    expect(row.key_hash).not.toMatch(/^[0-9a-f]{64}$/);
  });
});

describe("a metadata-document client (CIMD), as Claude's apps use", () => {
  /*
   * The library fetches the client_id URL. Here global fetch serves the document, so the whole
   * flow runs as it would for Claude Code, whose client_id is a claude.ai URL.
   */
  const CLIENT_ID = "https://app.example/oauth/client-metadata.json";
  const doc = {
    client_id: CLIENT_ID,
    client_name: "Example App",
    redirect_uris: ["http://localhost/callback", "http://127.0.0.1/callback"],
    grant_types: ["authorization_code", "refresh_token"],
    response_types: ["code"],
    token_endpoint_auth_method: "none",
  };
  let fetched: string[] = [];

  beforeAll(() => {
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = input instanceof Request ? input.url : String(input);
      fetched.push(url);
      if (url === CLIENT_ID) return Response.json(doc, { headers: { "Cache-Control": "no-store" } });
      return new Response("not found", { status: 404 });
    });
  });
  afterAll(() => vi.restoreAllMocks());
  afterEach(() => {
    fetched = [];
  });

  async function connectCimd(redirect: string, name = "Claude Code") {
    const { verifier, challenge } = await pkce();
    const query = new URLSearchParams({
      response_type: "code",
      client_id: CLIENT_ID,
      redirect_uri: redirect,
      code_challenge: challenge,
      code_challenge_method: "S256",
      state: "s",
      resource: RESOURCE,
    }).toString();
    const begun = await call("/api/oauth/authorize", { method: "POST", body: { query } });
    const view = await begun.json<any>();
    expect(begun.status, JSON.stringify(view)).toBe(200);
    const approved = await approve(view.handle, cookiesFrom(begun), { name });
    expect(approved.status).toBe(200);
    const exchanged = await tokenRequest({
      grant_type: "authorization_code",
      code: codeFrom(approved.body.redirect_to).code!,
      redirect_uri: redirect,
      client_id: CLIENT_ID,
      code_verifier: verifier,
      resource: RESOURCE,
    });
    expect(exchanged.status, JSON.stringify(exchanged.body)).toBe(200);
    return { view, tokens: exchanged.body };
  }

  it("shows the verified domain, accepts a loopback redirect on any port, and makes an agent per approval", async () => {
    const one = await connectCimd("http://localhost:54321/callback", "Laptop");
    expect(fetched).toContain(CLIENT_ID);
    expect(one.view.client).toEqual({ name: "Example App", verified_domain: "app.example", redirect_host: "localhost", redirect_is_loopback: true });
    expect(one.view.agent).toBeNull();
    const two = await connectCimd("http://127.0.0.1:61000/callback", "Desktop");
    // One client_id for every installation: each approval is its own agent, and both keep working.
    const rows = await env.DB.prepare("SELECT name FROM agents WHERE oauth_client_id = ? ORDER BY name").bind(CLIENT_ID).all();
    expect(rows.results).toEqual([{ name: "Desktop" }, { name: "Laptop" }]);
    expect((await rpc(one.tokens.access_token, "tools/list")).status).toBe(200);
    expect((await rpc(two.tokens.access_token, "tools/list")).status).toBe(200);
    const listed = await json("/api/agents");
    const laptop = listed.body.agents.find((agent: any) => agent.name === "Laptop");
    expect(laptop.client).toEqual({ name: "Example App", redirect_host: "localhost", verified_domain: "app.example" });

    // The approved client gets through the token endpoint's gate: a refresh works.
    const refreshed = await tokenRequest({ grant_type: "refresh_token", refresh_token: one.tokens.refresh_token, client_id: CLIENT_ID });
    expect(refreshed.status).toBe(200);
  });

  it("refuses a redirect URI the document does not list", async () => {
    const { challenge } = await pkce();
    const query = new URLSearchParams({
      response_type: "code",
      client_id: CLIENT_ID,
      redirect_uri: "https://evil.example/callback",
      code_challenge: challenge,
      code_challenge_method: "S256",
      state: "s",
      resource: RESOURCE,
    }).toString();
    const begun = await call("/api/oauth/authorize", { method: "POST", body: { query } });
    expect(begun.status).toBe(400);
    expect((await begun.json<any>()).error.details?.redirect_to).toBeUndefined();
  });

  it("after Disconnect the app's refresh gets invalid_grant (it signs in again), and after Delete the client is forgotten", async () => {
    const { tokens } = await connectCimd("http://localhost:40000/callback", "Disconnect me");
    const row = await first<any>(env.DB, "SELECT id FROM agents WHERE name = 'Disconnect me'");
    await call(`/api/agents/${row.id}/revoke`, { method: "POST" });
    expect((await rpc(tokens.access_token, "tools/list")).status).toBe(401);
    const refreshed = await tokenRequest({ grant_type: "refresh_token", refresh_token: tokens.refresh_token, client_id: CLIENT_ID });
    expect(refreshed.body.error).toBe("invalid_grant");

    // Delete every agent of this client: its approved mark goes, and the gate answers invalid_client.
    const all = await env.DB.prepare("SELECT id FROM agents WHERE oauth_client_id = ?").bind(CLIENT_ID).all<{ id: string }>();
    for (const agent of all.results) await call(`/api/agents/${agent.id}`, { method: "DELETE" });
    fetched = [];
    const after = await tokenRequest({ grant_type: "refresh_token", refresh_token: tokens.refresh_token, client_id: CLIENT_ID });
    expect(after).toMatchObject({ status: 401, body: { error: "invalid_client" } });
    expect(fetched).toEqual([]);
  });
});
