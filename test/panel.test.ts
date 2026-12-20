import { describe, expect, it } from "vitest";
import { PANEL_CSP, PUBLIC_FILES, PWA_FILES } from "../src/panel";
import { accessEnv, call, ORIGIN, token } from "./api-helpers";
import { env } from "./helpers";
import { mcpFetch } from "./mcp-helpers";

/*
 * The ASSETS binding here is the real one Miniflare builds from wrangler.jsonc's `assets`, pointed
 * at test/fixtures/panel by vitest.config.ts, so these tests need no panel build.
 */

const FIXTURE_MARKER = "Kite test panel";

describe("panel", () => {
  it("without an Access token answers the 401 page and none of the panel", async () => {
    for (const path of ["/", "/templates/abc", "/assets/app-test1234.js", "/index.html"]) {
      const response = await call(path, { auth: false });
      expect(response.status).toBe(401);
      expect(response.headers.get("Content-Type")).toBe("text/html; charset=utf-8");
      expect(response.headers.get("Content-Security-Policy")).toBe(PANEL_CSP);
      expect(response.headers.get("Cache-Control")).toBe("no-store");
      const body = await response.text();
      expect(body).toContain("Sign in through Cloudflare Access");
      expect(body).not.toContain(FIXTURE_MARKER);
      expect(body).not.toContain("kite test panel");
      expect(body).not.toContain("<script");
    }
  });

  it("refuses a bad token, a token for another audience, and Access not being configured", async () => {
    const wrongAudience = await token({ aud: "another-app" });
    for (const auth of ["not-a-jwt", wrongAudience]) {
      const response = await call("/", { auth });
      expect(response.status).toBe(401);
      expect(await response.text()).not.toContain(FIXTURE_MARKER);
    }
    const unconfigured = { ...accessEnv, ACCESS_TEAM_DOMAIN: undefined, ACCESS_AUD: undefined };
    expect((await call("/", { env: unconfigured })).status).toBe(401);
  });

  it("serves index.html with the security headers and no-cache", async () => {
    const response = await call("/");
    expect(response.status).toBe(200);
    expect(await response.text()).toContain(FIXTURE_MARKER);
    expect(Object.fromEntries([...response.headers].filter(([name]) => !["content-length", "etag", "content-type"].includes(name)))).toMatchObject({
      "content-security-policy": PANEL_CSP,
      "x-content-type-options": "nosniff",
      "referrer-policy": "no-referrer",
      "x-frame-options": "DENY",
      "cross-origin-opener-policy": "same-origin",
      "cache-control": "no-cache",
    });
    expect(response.headers.get("Content-Type")).toMatch(/^text\/html/);
  });

  it("answers a deep link with index.html, for the panel's router", async () => {
    const response = await call("/templates/abc", { headers: { "Sec-Fetch-Mode": "navigate", Accept: "text/html" } });
    expect(response.status).toBe(200);
    expect(response.headers.get("Cache-Control")).toBe("no-cache");
    expect(await response.text()).toContain(FIXTURE_MARKER);
  });

  it("caches hashed files under /assets/ for good, but not an index.html fallback there", async () => {
    const script = await call("/assets/app-test1234.js");
    expect(script.status).toBe(200);
    expect(script.headers.get("Cache-Control")).toBe("public, max-age=31536000, immutable");
    expect(script.headers.get("Content-Security-Policy")).toBe(PANEL_CSP);
    expect(await script.text()).toContain("kite test panel");

    const missing = await call("/assets/app-missing.js");
    expect(missing.headers.get("Cache-Control")).toBe("no-cache");
    await missing.text();
  });

  it("serves the service worker, manifest and icons with their own types, no-cache and the security headers", async () => {
    const expected: [string, string, string | null][] = [
      ["/sw.js", "text/javascript; charset=utf-8", "kite test service worker"],
      ["/manifest.webmanifest", "application/manifest+json", "Kite test manifest"],
      ["/favicon.svg", "image/svg+xml", "<svg"],
      ["/icons/apple-touch-icon.png", "image/png", null],
      ["/icons/icon-192.png", "image/png", null],
      ["/icons/icon-512.png", "image/png", null],
    ];
    for (const [path, type, marker] of expected) {
      const response = await call(path);
      expect(response.status, path).toBe(200);
      expect(response.headers.get("Content-Type"), path).toBe(type);
      expect(response.headers.get("Cache-Control"), path).toBe("no-cache");
      expect(response.headers.get("Content-Security-Policy"), path).toBe(PANEL_CSP);
      expect(response.headers.get("X-Content-Type-Options"), path).toBe("nosniff");
      expect(response.headers.get("Service-Worker-Allowed"), path).toBeNull();
      const body = await response.text();
      if (marker) expect(body, path).toContain(marker);
      expect(body, path).not.toContain(FIXTURE_MARKER);
    }
  });

  it("answers 404, never index.html, for an installable-app file that is missing", async () => {
    // The fixture has no maskable icon: the SPA fallback would answer it with index.html.
    expect(PWA_FILES["/icons/icon-maskable-512.png"]).toBe("image/png");
    for (const method of ["GET", "HEAD"]) {
      const response = await call("/icons/icon-maskable-512.png", { method, headers: { Accept: "text/html", "Sec-Fetch-Mode": "navigate" } });
      expect(response.status).toBe(404);
      expect(response.headers.get("Content-Type")).toBe("text/plain; charset=utf-8");
      expect(await response.text()).not.toContain(FIXTURE_MARKER);
    }
  });

  it("serves exactly the four app icons without Access, and nothing else", async () => {
    expect([...PUBLIC_FILES].sort()).toEqual(["/icons/apple-touch-icon.png", "/icons/icon-192.png", "/icons/icon-512.png", "/icons/icon-maskable-512.png"]);
    for (const path of ["/icons/apple-touch-icon.png", "/icons/icon-192.png", "/icons/icon-512.png", "/icons/icon-192.png?v=2"]) {
      for (const method of ["GET", "HEAD"]) {
        const response = await call(path, { auth: false, method });
        expect(response.status, `${method} ${path}`).toBe(200);
        expect(response.headers.get("Content-Type"), path).toBe("image/png");
        expect(response.headers.get("Content-Security-Policy"), path).toBe(PANEL_CSP);
        expect(response.headers.get("X-Content-Type-Options"), path).toBe("nosniff");
        expect(await response.text(), path).not.toContain(FIXTURE_MARKER);
      }
    }
    // Missing from the fixture: a 404, never the SPA's index.html, even without Access.
    const missing = await call("/icons/icon-maskable-512.png", { auth: false, headers: { Accept: "text/html", "Sec-Fetch-Mode": "navigate" } });
    expect(missing.status).toBe(404);
    expect(await missing.text()).not.toContain(FIXTURE_MARKER);
    // Other methods are refused before anything else.
    expect((await call("/icons/icon-192.png", { auth: false, method: "POST", body: {} })).status).toBe(405);
  });

  it("keeps everything else behind Access: near misses of the public icons included", async () => {
    const paths = [
      ...Object.keys(PWA_FILES).filter((path) => !PUBLIC_FILES.has(path)),
      "/",
      "/index.html",
      "/icons",
      "/icons/",
      "/icons/anything.png",
      "/icons/icon-192.png/",
      "/icons/ICON-192.png",
      "/icons/icon-192.png.html",
      "/icons/icon-192.PNG",
      "//icons/icon-192.png",
      "/x/icons/icon-192.png",
      "/apple-touch-icon.png",
      "/sw.js?v=2",
      "/manifest.webmanifest/",
      "/assets/app-test1234.js",
    ];
    for (const path of paths) {
      const response = await call(path, { auth: false });
      expect(response.status, path).toBe(401);
      const body = await response.text();
      expect(body, path).toContain("Sign in through Cloudflare Access");
      expect(body, path).not.toContain("kite test service worker");
      expect(body, path).not.toContain("Kite test manifest");
    }
  });

  it("allows HEAD; answers 405 to other methods without serving anything", async () => {
    const head = await call("/", { method: "HEAD" });
    expect(head.status).toBe(200);
    expect(await head.text()).toBe("");
    for (const method of ["POST", "PUT", "DELETE", "PATCH"]) {
      const response = await call("/templates/abc", { method, body: {} });
      expect(response.status).toBe(405);
      expect(response.headers.get("Allow")).toBe("GET, HEAD");
      expect(await response.text()).not.toContain(FIXTURE_MARKER);
    }
    expect((await call("/", { method: "POST", auth: false })).status).toBe(405);
  });

  it("never falls through to the panel for /api or /mcp paths", async () => {
    const unknown = await call("/api/unknown");
    expect(unknown.status).toBe(404);
    expect(unknown.headers.get("Content-Type")).toMatch(/^application\/json/);
    expect(await unknown.json()).toEqual({ error: { code: "not_found", message: "No such API route" } });

    const unauthenticated = await call("/api/unknown", { auth: false });
    expect(unauthenticated.status).toBe(401);
    expect(await unauthenticated.json()).toMatchObject({ error: { code: "unauthorized" } });

    const mcpChild = await call("/mcp/anything");
    expect(mcpChild.status).toBe(404);
    expect(await mcpChild.text()).not.toContain(FIXTURE_MARKER);
  });

  it("leaves /mcp to its own endpoint, outside Access", async () => {
    const response = await mcpFetch({ jsonrpc: "2.0", id: 1, method: "tools/list" });
    expect(response.status).toBe(401);
    expect(response.headers.get("WWW-Authenticate")).toMatch(/^Bearer/);
    expect(response.headers.get("Content-Security-Policy")).not.toBe(PANEL_CSP);
    expect(await response.text()).not.toContain(FIXTURE_MARKER);
  });

  it("acts as DEV_OWNER_EMAIL on localhost only when Access is not configured", async () => {
    const dev = { ...accessEnv, ACCESS_TEAM_DOMAIN: undefined, ACCESS_AUD: undefined, DEV_OWNER_EMAIL: "dev@kite.example" };
    const local = await call("/templates", { auth: false, env: dev, origin: "http://localhost:8787" });
    expect(local.status).toBe(200);
    expect(await local.text()).toContain(FIXTURE_MARKER);
    expect((await call("/", { auth: false, env: dev, origin: ORIGIN })).status).toBe(401);
  });
});

describe("panel config", () => {
  /*
   * That the Worker runs before any file is served is decided by Cloudflare's asset router from
   * wrangler.jsonc. Tests call the Worker directly and never pass through that router (neither
   * SELF nor exports.default does, in @cloudflare/vitest-plugin 1.13), so the config is pinned here.
   * Without run_worker_first: true, panel files would be served with no Access check.
   */
  it("runs the Worker first for every request and serves the panel as a single-page app", () => {
    expect(JSON.parse(env.TEST_ASSETS_CONFIG)).toEqual({
      directory: "./ui/dist",
      binding: "ASSETS",
      not_found_handling: "single-page-application",
      run_worker_first: true,
    });
  });
});
