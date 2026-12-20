import { api } from "./api/app";
import { isOAuthEndpoint, oauthEndpoint } from "./auth/oauth-endpoints";
import { handleInbound } from "./email/inbound";
import type { Env } from "./env";
import { mcpEndpoint } from "./mcp/endpoint";
import { servePanel } from "./panel";
import { handleDeliveryBatch } from "./services/delivery";

const notFound = () => Response.json({ error: { code: "not_found", message: "Not found" } }, { status: 404 });

export default {
  /**
   * Routes by path. The Worker runs first for every request (`assets.run_worker_first`), so this is
   * the only way in. /api checks Access inside its app. /mcp and the public OAuth endpoints
   * (OAUTH_PUBLIC_PATHS: metadata, token, registration) stay outside Access: agents bring Kite keys
   * or OAuth tokens, not Access tokens. Everything else is the panel, which checks Access before any
   * file is served; that includes /oauth/authorize, the approval page. /api, /mcp, /oauth/* and the
   * OAuth metadata paths never fall through to the panel, except /oauth/authorize.
   */
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const { pathname } = new URL(request.url);
    if (pathname === "/api" || pathname.startsWith("/api/")) return api.fetch(request, env, ctx);
    if (pathname === "/mcp") return mcpEndpoint(request, env, ctx);
    if (pathname.startsWith("/mcp/")) return notFound();
    if (isOAuthEndpoint(pathname)) return oauthEndpoint(request, env, ctx);
    return servePanel(request, env);
  },

  async email(message: ForwardableEmailMessage, env: Env, ctx: ExecutionContext): Promise<void> {
    await handleInbound(message, env, ctx);
  },

  async queue(batch: MessageBatch<unknown>, env: Env, ctx: ExecutionContext): Promise<void> {
    await handleDeliveryBatch(batch, env, ctx);
  },
} satisfies ExportedHandler<Env>;
