import { ownerFromRequest } from "./auth/access";
import type { Env } from "./env";

/*
 * The panel's policy. A srcdoc iframe inherits a copy of its parent's CSP (HTML: an about:srcdoc
 * document's policy container is a clone of its parent's; CSP3 §7.8), sandboxed or not, and the
 * panel shows hostile message HTML in exactly such a frame. The frame also carries its own, stricter
 * meta policy (ui/src/components/messageHtml.ts); both apply, so this one only has to allow what
 * the frame needs and must not be the reason it breaks:
 * - style-src 'unsafe-inline': message HTML is styled with <style> and style="" almost always.
 *   Nothing narrower works for content we do not know in advance. The panel itself has no inline
 *   styles in markup (React sets styles through the CSSOM, which CSP does not govern).
 * - img-src data:: images in mail. The panel fetches embedded images, and remote ones the owner
 *   chose to show, through /api and passes them into the frame as data: URLs. No remote origin is
 *   allowed and none is needed: the frame never fetches, which keeps tracking pixels out.
 * - frame-src 'self': a srcdoc navigation is not fetched, so per the specs frame-src is not
 *   consulted for it, and frame-ancestors allows local URLs such as about:srcdoc. Chromium 159
 *   renders the sandboxed srcdoc frame under this policy; Firefox and Safari are still to be checked.
 * - 'self' inside the inherited copy means the panel's origin, so a message frame could load the
 *   panel's own static files. Harmless: they are public to the owner anyway, and the frame's own
 *   meta policy (default-src 'none') forbids it regardless.
 * - script-src 'self' and no 'unsafe-inline': nothing in the frame can run, nothing in the panel needs to.
 * - worker-src and manifest-src: the service worker (/sw.js) and the manifest are same-origin files.
 *   default-src 'self' already covers both; they are spelled out so a later change to default-src
 *   cannot widen or break them unnoticed.
 */
export const PANEL_CSP = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data:",
  "connect-src 'self'",
  "frame-src 'self'",
  "worker-src 'self'",
  "manifest-src 'self'",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'self'",
  "frame-ancestors 'none'",
].join("; ");

const SECURITY_HEADERS: Record<string, string> = {
  "Content-Security-Policy": PANEL_CSP,
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
  "X-Frame-Options": "DENY",
  "Cross-Origin-Opener-Policy": "same-origin",
};

/*
 * The installable-app files: fixed, unhashed names (Vite copies them from ui/public). Each gets its
 * own content type and no-cache, and a missing one is a 404, never index.html: a service worker or
 * manifest answered with the panel's HTML would fail in confusing ways.
 *
 * The manifest (linked with crossorigin="use-credentials"), the service worker and the favicon stay
 * behind Access. Whether every platform fetches app icons with Access's cookie is unknown (iOS Add
 * to Home Screen, Android install), so the four icon PNGs, and nothing else, are public: they are
 * the logo, not data. The owner adds the matching Access public path override, /icons/*, a folder
 * that holds only these files (docs/cloudflare-notes.md, "Installable panel").
 */
export const PWA_FILES: Record<string, string> = {
  "/sw.js": "text/javascript; charset=utf-8",
  "/manifest.webmanifest": "application/manifest+json",
  "/favicon.svg": "image/svg+xml",
  "/icons/apple-touch-icon.png": "image/png",
  "/icons/icon-192.png": "image/png",
  "/icons/icon-512.png": "image/png",
  "/icons/icon-maskable-512.png": "image/png",
};

/**
 * Served without the Access check: exact paths only (no prefix, no trailing slash, case as
 * written), GET and HEAD only, always as image/png. Requests here arrive without an Access token
 * (a public path override skips Access), so nothing about them depends on one.
 */
export const PUBLIC_FILES: ReadonlySet<string> = new Set([
  "/icons/apple-touch-icon.png",
  "/icons/icon-192.png",
  "/icons/icon-512.png",
  "/icons/icon-maskable-512.png",
]);

/**
 * The OAuth approval page (docs/mcp-oauth.md). A Claude app may open it in a popup and expect its own
 * callback page, at the end of the redirect, to reach the window that opened it. COOP same-origin on
 * this page would cut that link for good, so here, and only here, the opener is kept. Framing is
 * still refused (frame-ancestors 'none', X-Frame-Options), and the page holds no secret an opener
 * could read: it is cross-origin to the app.
 */
export const OAUTH_APPROVAL_PATH = "/oauth/authorize";

/** Vite puts content-hashed files under /assets/; anything there can be cached for good. */
const IMMUTABLE = "public, max-age=31536000, immutable";

const UNAUTHORIZED_PAGE = `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Kite</title></head>
<body><h1>Sign in through Cloudflare Access</h1><p>This page is only available after signing in.</p></body>
</html>
`;

function withHeaders(response: Response, cacheControl: string): Response {
  const headers = new Headers(response.headers);
  for (const [name, value] of Object.entries(SECURITY_HEADERS)) headers.set(name, value);
  headers.set("Cache-Control", cacheControl);
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}

/**
 * The built panel (ui/dist), behind the same Access check as /api. The Worker runs first for every
 * request (`run_worker_first` in wrangler.jsonc), so no file is served without this check, except the
 * four app icons in PUBLIC_FILES.
 */
export async function servePanel(request: Request, env: Env): Promise<Response> {
  if (request.method !== "GET" && request.method !== "HEAD") {
    return withHeaders(new Response("Method not allowed\n", { status: 405, headers: { Allow: "GET, HEAD", "Content-Type": "text/plain; charset=utf-8" } }), "no-store");
  }
  const { pathname } = new URL(request.url);
  try {
    if (!PUBLIC_FILES.has(pathname)) await ownerFromRequest(request, env);
  } catch {
    // No reason given: whoever is asking has not signed in.
    const body = request.method === "HEAD" ? null : UNAUTHORIZED_PAGE;
    return withHeaders(new Response(body, { status: 401, headers: { "Content-Type": "text/html; charset=utf-8" } }), "no-store");
  }
  const response = await env.ASSETS.fetch(request);
  const pwaType = PWA_FILES[pathname];
  if (pwaType) {
    const html = (response.headers.get("Content-Type") ?? "").startsWith("text/html");
    // 304: the browser's copy is current (no-cache revalidates with If-None-Match).
    if ((!response.ok && response.status !== 304) || html) {
      await response.body?.cancel();
      return withHeaders(new Response(request.method === "HEAD" ? null : "Not found\n", { status: 404, headers: { "Content-Type": "text/plain; charset=utf-8" } }), "no-store");
    }
    const typed = withHeaders(response, "no-cache");
    typed.headers.set("Content-Type", pwaType);
    return typed;
  }
  // A missing /assets/ file falls back to index.html (single-page-application); never cache that for good.
  const hashed = pathname.startsWith("/assets/") && response.ok && !(response.headers.get("Content-Type") ?? "").startsWith("text/html");
  const served = withHeaders(response, hashed ? IMMUTABLE : "no-cache");
  if (pathname === OAUTH_APPROVAL_PATH) served.headers.set("Cross-Origin-Opener-Policy", "unsafe-none");
  return served;
}
