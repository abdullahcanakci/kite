import { api } from "./api/app";
import { handleInbound } from "./email/inbound";
import type { Env } from "./env";
import { mcpEndpoint } from "./mcp/endpoint";
import { servePanel } from "./panel";
import { handleDeliveryBatch } from "./services/delivery";

const notFound = () => Response.json({ error: { code: "not_found", message: "Not found" } }, { status: 404 });

export default {
  /**
   * Routes by path. The Worker runs first for every request (`assets.run_worker_first`), so this is
   * the only way in. /api checks Access inside its app; /mcp (and the OAuth endpoints, when they are
   * added) stays outside Access, as agents bring Kite keys, not Access tokens; everything else is
   * the panel, which checks Access before any file is served. /api and /mcp never fall through to
   * the panel.
   */
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const { pathname } = new URL(request.url);
    if (pathname === "/api" || pathname.startsWith("/api/")) return api.fetch(request, env, ctx);
    if (pathname === "/mcp") return mcpEndpoint(request, env, ctx);
    if (pathname.startsWith("/mcp/")) return notFound();
    // Later: /oauth/* (outside Access, see docs/mcp-oauth.md), routed above the panel.
    return servePanel(request, env);
  },

  async email(message: ForwardableEmailMessage, env: Env, ctx: ExecutionContext): Promise<void> {
    await handleInbound(message, env, ctx);
  },

  async queue(batch: MessageBatch<unknown>, env: Env, ctx: ExecutionContext): Promise<void> {
    await handleDeliveryBatch(batch, env, ctx);
  },
} satisfies ExportedHandler<Env>;
