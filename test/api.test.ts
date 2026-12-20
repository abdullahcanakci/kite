import { generateKeyPair } from "jose";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Env } from "../src/env";
import { accessEnv, call, json, ORIGIN, OWNER_EMAIL, token } from "./api-helpers";
import { env, makeProject } from "./helpers";

afterEach(() => {
  vi.restoreAllMocks();
});

async function expectUnauthorized(response: Response) {
  expect(response.status).toBe(401);
  const body = (await response.json()) as { error: { code: string } };
  expect(body.error.code).toBe("unauthorized");
}

describe("Access on /api", () => {
  it("accepts a valid token and returns the owner's email", async () => {
    const { status, body } = await json("/api/me");
    expect(status).toBe(200);
    expect(body).toEqual({ email: OWNER_EMAIL });
  });

  it("refuses a request without a token", async () => {
    await expectUnauthorized(await call("/api/me", { auth: false }));
    await expectUnauthorized(await call("/api/projects", { auth: false }));
  });

  it("refuses a wrong audience, a wrong issuer, an expired token, a token without email, and a foreign key", async () => {
    const other = await generateKeyPair("RS256");
    const tokens = [
      await token({ aud: "another-application" }),
      await token({ iss: "https://another-team.cloudflareaccess.example" }),
      await token({ expiresIn: Math.floor(Date.now() / 1000) - 60 }),
      await token({ email: null }),
      await token({ key: other.privateKey }),
      "not-a-jwt",
    ];
    for (const auth of tokens) await expectUnauthorized(await call("/api/me", { auth }));
  });

  it("does not accept an agent key, in a bearer header or in place of the Access token", async () => {
    const { project } = await makeProject();
    const { key } = await (await import("../src/services/agents")).createAgent(env, { kind: "owner", email: OWNER_EMAIL }, {
      name: "bearer",
      grants: [{ project_id: project.id, permissions: { email_read: true } }],
    });
    await expectUnauthorized(await call("/api/messages", { auth: false, headers: { Authorization: `Bearer ${key}` } }));
    await expectUnauthorized(await call("/api/messages", { auth: key }));
  });

  it("refuses everything when Access is not configured and no dev owner is set", async () => {
    const bare: Env = { ...env, ACCESS_TEAM_DOMAIN: undefined, ACCESS_AUD: undefined, DEV_OWNER_EMAIL: undefined };
    await expectUnauthorized(await call("/api/me", { env: bare, origin: "http://localhost:8787" }));
  });

  it("lets DEV_OWNER_EMAIL in on localhost only, when Access is not configured", async () => {
    const dev: Env = { ...env, ACCESS_TEAM_DOMAIN: undefined, ACCESS_AUD: undefined, DEV_OWNER_EMAIL: "dev@kite.example" };
    for (const origin of ["http://localhost:8787", "http://127.0.0.1:8787"]) {
      const { status, body } = await json("/api/me", { env: dev, origin, auth: false });
      expect(status).toBe(200);
      expect(body).toEqual({ email: "dev@kite.example" });
    }
    await expectUnauthorized(await call("/api/me", { env: dev, origin: "https://kite.example", auth: false }));
    await expectUnauthorized(await call("/api/me", { env: dev, origin: "http://localhost.kite.example", auth: false }));
  });

  it("ignores DEV_OWNER_EMAIL once Access is configured", async () => {
    const both: Env = { ...accessEnv, DEV_OWNER_EMAIL: "dev@kite.example" };
    await expectUnauthorized(await call("/api/me", { env: both, origin: "http://localhost:8787", auth: false }));
  });
});

describe("API plumbing", () => {
  it("guards bare /api too: 401 without a token, 404 JSON with one", async () => {
    await expectUnauthorized(await call("/api", { auth: false }));
    const { status, body } = await json("/api");
    expect(status).toBe(404);
    expect(body.error.code).toBe("not_found");
  });

  it("sets no-store and nosniff on every response, errors included", async () => {
    for (const response of [await call("/api/me"), await call("/api/me", { auth: false }), await call("/api/nothing-here")]) {
      expect(response.headers.get("Cache-Control")).toBe("no-store");
      expect(response.headers.get("X-Content-Type-Options")).toBe("nosniff");
    }
  });

  it("answers an unknown /api route with 404 JSON; paths outside /api belong to the panel", async () => {
    const unknown = await json("/api/nothing-here");
    expect(unknown.status).toBe(404);
    expect(unknown.body.error.code).toBe("not_found");
    // Only /api and /api/... are the API; "/apis/..." is a panel path (index.html, see panel.test.ts).
    const outside = await call("/apis/projects");
    expect(outside.status).toBe(200);
    expect(outside.headers.get("Content-Type")).toMatch(/^text\/html/);
    expect(await outside.text()).not.toContain('"error"');
  });

  it("refuses a cross-site state-changing request, but allows same-origin and no Origin", async () => {
    const input = { name: "Shop", domain: `shop-${crypto.randomUUID().slice(0, 8)}.example` };
    const cross = await json("/api/projects", { method: "POST", body: input, headers: { Origin: "https://evil.example" } });
    expect(cross.status).toBe(403);
    expect(cross.body.error.code).toBe("cross_origin");
    const nullOrigin = await json("/api/projects", { method: "POST", body: input, headers: { Origin: "null" } });
    expect(nullOrigin.status).toBe(403);
    const same = await json("/api/projects", { method: "POST", body: input, headers: { Origin: ORIGIN } });
    expect(same.status).toBe(201);
    // A GET from elsewhere is not refused by this check (it changes nothing; CORS keeps the response from the page).
    expect((await call("/api/me", { headers: { Origin: "https://evil.example" } })).status).toBe(200);
  });

  it("requires JSON for a body", async () => {
    const form = await json("/api/projects", {
      method: "POST",
      rawBody: "name=Shop&domain=shop.example",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
    });
    expect(form.status).toBe(415);
    const plain = await json("/api/projects", { method: "POST", rawBody: '{"domain":"x.example"}', headers: { "Content-Type": "text/plain" } });
    expect(plain.status).toBe(415);
    const charset = await json("/api/projects", {
      method: "POST",
      rawBody: JSON.stringify({ domain: `cs-${crypto.randomUUID().slice(0, 8)}.example` }),
      headers: { "Content-Type": "application/json; charset=utf-8" },
    });
    expect(charset.status).toBe(201);
  });

  it("answers bad JSON and non-object JSON with 400", async () => {
    for (const rawBody of ["{not json", "null", "[1,2]", '"text"', "42"]) {
      const { status, body } = await json("/api/projects", { method: "POST", rawBody, headers: { "Content-Type": "application/json" } });
      expect(status).toBe(400);
      expect(body.error.code).toBe("invalid_json");
    }
  });

  it("shapes service errors as { error: { code, message, details } } with their status", async () => {
    const missing = await json("/api/projects/no-such-project");
    expect(missing.status).toBe(404);
    expect(missing.body).toEqual({ error: { code: "not_found", message: "Project not found" } });
    const bad = await json("/api/projects", { method: "POST", body: { domain: "not a domain" } });
    expect(bad.status).toBe(400);
    expect(bad.body.error).toEqual({ code: "bad_request", message: "Not a domain name" });
  });

  it("hides unexpected errors behind a plain 500 and logs them", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(env.DB, "prepare").mockImplementation(() => {
      throw new Error("D1_ERROR: secret table detail at line 42");
    });
    const response = await call("/api/projects");
    const text = await response.text();
    expect(response.status).toBe(500);
    expect(JSON.parse(text)).toEqual({ error: { code: "internal", message: "Something went wrong" } });
    expect(text).not.toMatch(/D1_ERROR|secret|stack|at line|\.ts/);
    expect(log).toHaveBeenCalled();
  });

  it("never puts a stack trace in an error body", async () => {
    const responses = [
      await call("/api/me", { auth: false }),
      await call("/api/projects/x"),
      await call("/api/projects", { method: "POST", rawBody: "{", headers: { "Content-Type": "application/json" } }),
      await call("/api/messages?cursor=@@@"),
    ];
    for (const response of responses) {
      const text = await response.text();
      expect(response.status).toBeGreaterThanOrEqual(400);
      expect(text).not.toMatch(/\bat \S+ \(|\.ts:\d+|stack/i);
    }
  });
});
