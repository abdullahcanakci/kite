import { createMcpHandler } from "@modelcontextprotocol/server";
import type { Actor } from "../auth/actor";
import { agentFromRequest } from "../auth/bearer";
import { issuerFor, oauthAvailable, resourceMetadataUrl } from "../auth/oauth";
import type { Env } from "../env";
import type { Defer } from "../services/push";
import { kiteMcpServer } from "./tools";

/** Larger than the biggest message Kite accepts (1 MiB of body) plus JSON overhead. */
const MAX_BODY_BYTES = 2 * 1024 * 1024;

interface Bound {
  env: Env;
  actor: Actor;
  /** `ctx.waitUntil`, for work after the response (a draft's push notification). */
  defer?: Defer;
}

/*
 * Stateless Streamable HTTP, served by the official SDK: every request builds a fresh server for
 * the caller's Actor and holds nothing afterwards. 2026-07-28 requests (with the per-request _meta
 * envelope) take the SDK's modern path; 2025-era requests (initialize, then tools/list, tools/call)
 * take its stateless legacy path. There is no server-initiated stream (see STREAMING_METHODS).
 */
const handler = createMcpHandler(
  (ctx) => {
    const bound = ctx.authInfo?.extra?.kite as Bound | undefined;
    // Unreachable: endpoint() authenticates first. Refuse rather than serve without an Actor.
    if (!bound) throw new Error("MCP request without an authenticated agent");
    return kiteMcpServer(bound.env, bound.actor, bound.defer);
  },
  {
    responseMode: "json",
    maxRequestBodySize: MAX_BODY_BYTES,
    onerror: (error) => console.error("MCP error", error),
  },
);

function rpcError(status: number, code: number, message: string, headers: Record<string, string> = {}): Response {
  return Response.json({ jsonrpc: "2.0", error: { code, message }, id: null }, { status, headers });
}

function withHeaders(response: Response): Response {
  const headers = new Headers(response.headers);
  headers.set("Cache-Control", "no-store");
  headers.set("X-Content-Type-Options", "nosniff");
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}

/**
 * /mcp, outside Access. Agents bring `Authorization: Bearer kite_...` or an OAuth access token Kite
 * issued; a Cloudflare Access token is ignored here and is never a substitute. Order: method,
 * Origin, credentials, then the body.
 */
export async function mcpEndpoint(request: Request, env: Env, ctx?: ExecutionContext): Promise<Response> {
  try {
    return withHeaders(await serve(request, env, ctx));
  } catch (error) {
    console.error("MCP endpoint failed", error);
    return withHeaders(rpcError(500, -32603, "Internal error"));
  }
}

/**
 * The 401 challenge (RFC 6750). With OAuth set up it names the protected resource metadata
 * (RFC 9728), which is how an MCP client finds the authorization server; `invalid_token` when a
 * credential was sent and refused.
 */
function challenge(request: Request, env: Env, presented: boolean): string {
  const parts = ['Bearer realm="kite"'];
  const issuer = issuerFor(request);
  if (oauthAvailable(env) && issuer) parts.push(`resource_metadata="${resourceMetadataUrl(issuer)}"`);
  if (presented) parts.push('error="invalid_token"');
  return parts.join(", ");
}

/*
 * Methods that hold a response open as a stream for server-pushed notifications. Kite pushes
 * nothing (every request gets a fresh server), so a stream would only keep the Worker running.
 * 2026-07-28 requests must name their method in Mcp-Method, and the SDK refuses a body that
 * disagrees with the header, so checking the header is enough.
 */
const STREAMING_METHODS = new Set(["subscriptions/listen", "events/stream"]);

async function serve(request: Request, env: Env, ctx?: ExecutionContext): Promise<Response> {
  if (request.method !== "POST") {
    // No server-initiated stream and no sessions, so GET and DELETE have nothing to do.
    return rpcError(405, -32000, "Method not allowed. Send JSON-RPC requests with POST.", { Allow: "POST" });
  }
  // The MCP transport requires refusing a foreign Origin (DNS rebinding, pages in a browser).
  // Agents are not browsers and send none.
  const origin = request.headers.get("Origin");
  if (origin !== null && origin !== new URL(request.url).origin) {
    return rpcError(403, -32000, "Cross-origin requests are not allowed");
  }
  const auth = await agentFromRequest(request, env);
  if (!auth.actor) {
    return rpcError(401, -32001, "Unauthorized: send a Kite agent key or an OAuth access token as Authorization: Bearer <token>", {
      "WWW-Authenticate": challenge(request, env, auth.presented),
    });
  }
  const actor = auth.actor;
  if (STREAMING_METHODS.has(request.headers.get("Mcp-Method") ?? "")) {
    return rpcError(404, -32601, "Method not found: Kite does not push notifications");
  }
  return handler.fetch(request, {
    authInfo: { token: "", clientId: actor.kind === "agent" ? actor.agentId : "owner", scopes: [], extra: { kite: { env, actor, defer: ctx ? (task: Promise<unknown>) => ctx.waitUntil(task) : undefined } } },
  });
}
