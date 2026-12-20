import { OAuthAuthorizationServer, type OAuthHelpers } from "@cloudflare/workers-oauth-provider";
import type { Env } from "../env";
import { sha256Hex } from "../lib/util";

/*
 * Kite as its own OAuth 2.1 authorization server, for Claude apps (docs/mcp-oauth.md). Built on
 * @cloudflare/workers-oauth-provider's authorization-server role: it serves the metadata, token,
 * revocation and registration endpoints and keeps clients, grants and tokens in OAUTH_KV. Kite
 * keeps the rest: the approval page (behind Access), the protected resource metadata, and /mcp,
 * where an OAuth token resolves to an agent row of kind 'oauth' on every request (src/auth/bearer.ts).
 */

/** Every OAuth path. Exact, as Access public path overrides are. */
export const OAUTH_PATHS = {
  authorize: "/oauth/authorize",
  token: "/oauth/token",
  register: "/oauth/register",
  authorizationServerMetadata: "/.well-known/oauth-authorization-server",
  resourceMetadata: "/.well-known/oauth-protected-resource/mcp",
  resourceMetadataRoot: "/.well-known/oauth-protected-resource",
} as const;

/**
 * Reached without Cloudflare Access: Claude's servers (and Claude Code) call these without a
 * browser session. The owner adds exactly these, plus /mcp, as public path overrides in the Access
 * application (README, "Connect a Claude app"). Nothing here reads mail or projects.
 */
export const OAUTH_PUBLIC_PATHS: readonly string[] = [
  OAUTH_PATHS.authorizationServerMetadata,
  OAUTH_PATHS.resourceMetadata,
  OAUTH_PATHS.resourceMetadataRoot,
  OAUTH_PATHS.token,
  OAUTH_PATHS.register,
];

/**
 * Behind Access, and checked by the Worker with `ownerFromRequest`: the page the owner approves on.
 * The browser lands here from the client; it is served by the panel, which asks /api/oauth/* (also
 * behind Access) for the request's details and for the decision.
 */
export const OAUTH_ACCESS_PATHS: readonly string[] = [OAUTH_PATHS.authorize];

/**
 * The provider's "user". Kite has one owner, and the owner's email must not travel in every token
 * (tokens are `<user>:<grant>:<secret>`) or sit in KV keys, so the user is a constant. Each grant
 * names its agent in its metadata and props.
 */
export const OAUTH_USER = "owner";

/** The one scope. What the token may do is the agent's grants, chosen on the approval page. */
export const OAUTH_SCOPE = "mcp";

/** Short-lived: an access token is a bearer credential. Revocation does not wait for it (bearer.ts). */
export const ACCESS_TOKEN_TTL = 60 * 60;
/** A new grant lives 30 days... */
export const REFRESH_TOKEN_TTL = 30 * 24 * 60 * 60;
/** ...and every refresh moves that to 30 days later: a connection lasts while it is used. */
export const REFRESH_TOKEN_IDLE_TTL = 30 * 24 * 60 * 60;
/** A registered client not used for this long is forgotten (renewed while it gets tokens). */
export const CLIENT_REGISTRATION_TTL = 30 * 24 * 60 * 60;

/** Grant metadata and token props both carry only the agent id. */
export interface OAuthGrantData {
  agentId: string;
}

const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]"]);

/**
 * The issuer for a request: its origin. Cloudflare routes only the Custom Domain to the Worker
 * (workers.dev and preview URLs are off), so the origin is the panel's; locally it is
 * http://localhost:<port>. Anything else (plain http on a real host) has no OAuth.
 */
export function issuerFor(request: Request): string | null {
  const url = new URL(request.url);
  if (url.protocol === "https:") return url.origin;
  if (url.protocol === "http:" && LOOPBACK.has(url.hostname)) return url.origin;
  return null;
}

export const resourceFor = (issuer: string): string => `${issuer}/mcp`;
export const resourceMetadataUrl = (issuer: string): string => `${issuer}${OAUTH_PATHS.resourceMetadata}`;

export function oauthAvailable(env: Env): boolean {
  return !!env.OAUTH_KV;
}

const servers = new Map<string, OAuthAuthorizationServer<Env>>();

/** The authorization server for one issuer, built once per isolate. */
export function authorizationServer(issuer: string): OAuthAuthorizationServer<Env> {
  let server = servers.get(issuer);
  if (!server) {
    if (servers.size >= 8) servers.clear();
    server = new OAuthAuthorizationServer<Env>({
      issuer,
      resources: [resourceFor(issuer)],
      authorizeEndpoint: OAUTH_PATHS.authorize,
      tokenEndpoint: OAUTH_PATHS.token,
      clientRegistrationEndpoint: OAUTH_PATHS.register,
      scopesSupported: [OAUTH_SCOPE],
      accessTokenTTL: ACCESS_TOKEN_TTL,
      refreshTokenTTL: REFRESH_TOKEN_TTL,
      refreshTokenIdleTTL: REFRESH_TOKEN_IDLE_TTL,
      clientRegistrationTTL: CLIENT_REGISTRATION_TTL,
      // Claude's apps use a Client ID Metadata Document when the server offers it (README notes in
      // docs/mcp-notes.md). Needs the global_fetch_strictly_public compatibility flag.
      clientIdMetadataDocumentEnabled: true,
      onError: ({ code, status, internal }) => {
        // The reason only, never a token, code or body.
        console.warn("OAuth error", status, code, internal.category, internal.reason);
      },
    });
    servers.set(issuer, server);
  }
  return server;
}

/**
 * Helpers for the grant and client records in OAUTH_KV: listing, revoking, deleting. None of these
 * depend on the issuer (they read and write KV only), so the service layer, which has no request,
 * uses a fixed one.
 */
export function oauthStore(env: Env): OAuthHelpers {
  return authorizationServer("http://localhost").getOAuthApi(env);
}

/** Every grant the owner made, with its agent id. One KV list per thousand grants. */
export async function listGrants(env: Env): Promise<{ id: string; clientId: string; agentId: string | null }[]> {
  const store = oauthStore(env);
  const grants: { id: string; clientId: string; agentId: string | null }[] = [];
  let cursor: string | undefined;
  do {
    const page = await store.listUserGrants(OAUTH_USER, cursor ? { cursor } : undefined);
    for (const grant of page.items) {
      const agentId = typeof grant.metadata?.agentId === "string" ? (grant.metadata.agentId as string) : null;
      grants.push({ id: grant.id, clientId: grant.clientId, agentId });
    }
    cursor = page.cursor;
  } while (cursor);
  return grants;
}

/** Revokes every grant (and so every token) of one agent. */
export async function revokeAgentGrants(env: Env, agentId: string): Promise<void> {
  if (!oauthAvailable(env)) return;
  const store = oauthStore(env);
  for (const grant of await listGrants(env)) {
    if (grant.agentId === agentId) await store.revokeGrant(grant.id, OAUTH_USER);
  }
}

/** A client_id that names a Client ID Metadata Document: an https URL with a path. */
export function isMetadataDocumentClient(clientId: string): boolean {
  try {
    const url = new URL(clientId);
    return url.protocol === "https:" && url.pathname.length > 1;
  } catch {
    return false;
  }
}

/*
 * Metadata-document clients the owner has approved. The token endpoint is public, and for a client
 * it does not know the library fetches the client_id URL; so before handing it a token request,
 * Kite checks the client_id against this list (in KV, so the token endpoint never touches D1).
 */
const approvedKey = async (clientId: string) => `kite:approved-client:${await sha256Hex(clientId)}`;

export async function markClientApproved(env: Env, clientId: string): Promise<void> {
  await env.OAUTH_KV!.put(await approvedKey(clientId), "1");
}

export async function forgetApprovedClient(env: Env, clientId: string): Promise<void> {
  await env.OAUTH_KV!.delete(await approvedKey(clientId));
}

export async function isClientApproved(env: Env, clientId: string): Promise<boolean> {
  return (await env.OAUTH_KV!.get(await approvedKey(clientId))) !== null;
}
