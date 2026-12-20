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
 * - img-src data:: inline images in mail. No remote images: that keeps tracking pixels out too.
 * - frame-src 'self': a srcdoc navigation is not fetched, so per the specs frame-src is not
 *   consulted for it, and frame-ancestors allows local URLs such as about:srcdoc. Chromium 159
 *   renders the sandboxed srcdoc frame under this policy; Firefox and Safari are still to be checked.
 * - 'self' inside the inherited copy means the panel's origin, so a message frame could load the
 *   panel's own static files. Harmless: they are public to the owner anyway, and the frame's own
 *   meta policy (default-src 'none') forbids it regardless.
 * - script-src 'self' and no 'unsafe-inline': nothing in the frame can run, nothing in the panel needs to.
 */
export const PANEL_CSP = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data:",
  "connect-src 'self'",
  "frame-src 'self'",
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
 * request (`run_worker_first` in wrangler.jsonc), so no file is served without this check.
 */
export async function servePanel(request: Request, env: Env): Promise<Response> {
  if (request.method !== "GET" && request.method !== "HEAD") {
    return withHeaders(new Response("Method not allowed\n", { status: 405, headers: { Allow: "GET, HEAD", "Content-Type": "text/plain; charset=utf-8" } }), "no-store");
  }
  try {
    await ownerFromRequest(request, env);
  } catch {
    // No reason given: whoever is asking has not signed in.
    const body = request.method === "HEAD" ? null : UNAUTHORIZED_PAGE;
    return withHeaders(new Response(body, { status: 401, headers: { "Content-Type": "text/html; charset=utf-8" } }), "no-store");
  }
  const response = await env.ASSETS.fetch(request);
  const { pathname } = new URL(request.url);
  // A missing /assets/ file falls back to index.html (single-page-application); never cache that for good.
  const hashed = pathname.startsWith("/assets/") && response.ok && !(response.headers.get("Content-Type") ?? "").startsWith("text/html");
  return withHeaders(response, hashed ? IMMUTABLE : "no-cache");
}
