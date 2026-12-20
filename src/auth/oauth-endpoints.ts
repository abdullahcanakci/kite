import type { Env } from "../env";
import {
  authorizationServer,
  isClientApproved,
  isMetadataDocumentClient,
  issuerFor,
  listGrants,
  OAUTH_PATHS,
  oauthAvailable,
  oauthStore,
  resourceFor,
} from "./oauth";

/*
 * The OAuth endpoints outside Access (OAUTH_PUBLIC_PATHS): metadata, token, registration. They
 * answer without any Access token and read nothing from D1: clients, grants and tokens are in
 * OAUTH_KV, and nothing here can tell an outsider which agents or projects exist.
 */

/** A registration request is a small JSON document; Claude's is well under 1 KiB. */
export const MAX_REGISTRATION_BYTES = 4 * 1024;
/** Token and revocation requests are short forms (a client assertion is the largest part). */
export const MAX_TOKEN_REQUEST_BYTES = 16 * 1024;
export const REGISTRATION_LIMITS = {
  /** Registered clients kept at most. Clients that never got a grant are evicted first. */
  maxClients: 50,
  /** New registrations per rolling hour. */
  perHour: 10,
};
/** A client this old without a grant has had its chance to be approved; it may be evicted. */
const EVICT_AFTER_SECONDS = 60 * 60;

function oauthError(status: number, error: string, description: string, headers: Record<string, string> = {}): Response {
  return Response.json(
    { error, error_description: description },
    { status, headers: { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff", ...headers } },
  );
}

const unavailable = () => oauthError(503, "temporarily_unavailable", "OAuth is not set up on this Kite (no OAUTH_KV binding)");

/** True for a path this module answers. /oauth/authorize is not one: it is the panel, behind Access. */
export function isOAuthEndpoint(pathname: string): boolean {
  return (
    pathname === OAUTH_PATHS.authorizationServerMetadata ||
    pathname === OAUTH_PATHS.resourceMetadata ||
    pathname === OAUTH_PATHS.resourceMetadataRoot ||
    pathname === OAUTH_PATHS.token ||
    pathname === OAUTH_PATHS.register ||
    (pathname.startsWith("/oauth/") && pathname !== OAUTH_PATHS.authorize)
  );
}

export async function oauthEndpoint(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
  const { pathname } = new URL(request.url);
  if (
    pathname !== OAUTH_PATHS.authorizationServerMetadata &&
    pathname !== OAUTH_PATHS.resourceMetadata &&
    pathname !== OAUTH_PATHS.resourceMetadataRoot &&
    pathname !== OAUTH_PATHS.token &&
    pathname !== OAUTH_PATHS.register
  ) {
    return oauthError(404, "not_found", "No such OAuth endpoint");
  }
  const issuer = issuerFor(request);
  if (!oauthAvailable(env) || !issuer) return unavailable();
  try {
    if (pathname === OAUTH_PATHS.resourceMetadata || pathname === OAUTH_PATHS.resourceMetadataRoot) {
      return protectedResourceMetadata(request, issuer);
    }
    const server = authorizationServer(issuer);
    if (pathname === OAUTH_PATHS.register && request.method === "POST") {
      const limited = await limitRegistration(request, env);
      if (limited instanceof Response) return limited;
      return await server.fetch(limited, env, ctx);
    }
    if (pathname === OAUTH_PATHS.token && request.method === "POST") {
      const checked = await checkTokenRequest(request, env);
      if (checked instanceof Response) return checked;
      return await server.fetch(checked, env, ctx);
    }
    return await server.fetch(request, env, ctx);
  } catch (error) {
    console.error("OAuth endpoint failed", error);
    return oauthError(500, "server_error", "Something went wrong");
  }
}

/*
 * RFC 9728 metadata for /mcp, which the 401 challenge on /mcp points at. Served at the path-inserted
 * URL and, for clients that fall back to it, at the root (MCP 2025-11-25 discovery order). Both
 * name /mcp as the resource: Claude requires the resource to match the MCP URL exactly.
 */
function protectedResourceMetadata(request: Request, issuer: string): Response {
  const cors = { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Methods": "GET, HEAD, OPTIONS" };
  if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });
  if (request.method !== "GET" && request.method !== "HEAD") {
    return new Response(null, { status: 405, headers: { ...cors, Allow: "GET, HEAD, OPTIONS" } });
  }
  const body = {
    resource: resourceFor(issuer),
    authorization_servers: [issuer],
    bearer_methods_supported: ["header"],
    resource_name: "Kite",
  };
  const response = Response.json(body, { headers: { ...cors, "Cache-Control": "public, max-age=300", "X-Content-Type-Options": "nosniff" } });
  return request.method === "HEAD" ? new Response(null, { headers: response.headers }) : response;
}

/** Reads at most `limit` bytes of a body; null when it is longer. */
async function readLimited(request: Request, limit: number): Promise<string | null> {
  const declared = Number(request.headers.get("Content-Length") ?? "0");
  if (Number.isFinite(declared) && declared > limit) {
    await request.body?.cancel();
    return null;
  }
  if (!request.body) return "";
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > limit) {
      await reader.cancel();
      return null;
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(bytes);
}

const withBody = (request: Request, body: string) => new Request(request.url, { method: request.method, headers: request.headers, body });

/**
 * Dynamic Client Registration is public (RFC 7591), so it is held to a small body, a rate per
 * hour and a cap on stored clients. At the cap, clients older than an hour that never got a grant
 * are evicted, oldest first, so a flood of registrations cannot lock the owner out for good; only
 * if none can go is the registration refused. Clients that metadata documents identify (CIMD) are
 * not stored and do not count.
 */
async function limitRegistration(request: Request, env: Env): Promise<Request | Response> {
  const body = await readLimited(request, MAX_REGISTRATION_BYTES);
  if (body === null) return oauthError(413, "invalid_client_metadata", `Client metadata must be under ${MAX_REGISTRATION_BYTES} bytes`);

  const store = oauthStore(env);
  const clients: { clientId: string; registeredAt: number }[] = [];
  let cursor: string | undefined;
  do {
    const page = await store.listClients(cursor ? { cursor } : undefined);
    for (const client of page.items) clients.push({ clientId: client.clientId, registeredAt: client.registrationDate ?? 0 });
    cursor = page.cursor;
  } while (cursor);

  const nowSeconds = Math.floor(Date.now() / 1000);
  const lastHour = clients.filter((client) => client.registeredAt > nowSeconds - 60 * 60).length;
  if (lastHour >= REGISTRATION_LIMITS.perHour) {
    return oauthError(429, "temporarily_unavailable", "Too many client registrations; try again later", { "Retry-After": "3600" });
  }
  if (clients.length >= REGISTRATION_LIMITS.maxClients) {
    const granted = new Set((await listGrants(env)).map((grant) => grant.clientId));
    const evictable = clients
      .filter((client) => !granted.has(client.clientId) && client.registeredAt < nowSeconds - EVICT_AFTER_SECONDS)
      .sort((a, b) => a.registeredAt - b.registeredAt);
    const excess = clients.length - REGISTRATION_LIMITS.maxClients + 1;
    if (evictable.length < excess) {
      return oauthError(429, "temporarily_unavailable", "Too many registered clients; try again later", { "Retry-After": "3600" });
    }
    for (const client of evictable.slice(0, excess)) await store.deleteClient(client.clientId);
  }
  return withBody(request, body);
}

/**
 * Every client id a token request could be read as naming: form client_id values, the HTTP Basic
 * user, a client assertion's issuer. All are checked, so no combination slips past the gate.
 */
function clientIdsOf(request: Request, form: URLSearchParams): string[] {
  const ids = form.getAll("client_id").filter(Boolean);
  const basic = /^Basic\s+(\S+)$/i.exec(request.headers.get("Authorization") ?? "");
  if (basic) {
    try {
      const user = atob(basic[1]!).split(":")[0] ?? "";
      ids.push(decodeURIComponent(user.replace(/\+/g, " ")));
    } catch {
      // Not valid Basic credentials; the library refuses them.
    }
  }
  for (const assertion of form.getAll("client_assertion")) {
    try {
      const payload = assertion.split(".")[1] ?? "";
      const json = JSON.parse(atob(payload.replace(/-/g, "+").replace(/_/g, "/")));
      if (typeof json.iss === "string") ids.push(json.iss);
    } catch {
      // Not a JWT; the library refuses it.
    }
  }
  return ids;
}

/**
 * Token and revocation requests. The body is capped, and a metadata-document client_id (an https
 * URL) must be one the owner approved: otherwise the library would fetch that URL, and anyone
 * could make Kite fetch any URL. The answer is the same invalid_client the library gives for an
 * unknown client.
 */
async function checkTokenRequest(request: Request, env: Env): Promise<Request | Response> {
  const body = await readLimited(request, MAX_TOKEN_REQUEST_BYTES);
  if (body === null) return oauthError(413, "invalid_request", "Request too large");
  // The token endpoint takes forms only (OAuth 2.1; the library refuses anything else too). Refused
  // here as well, so the check below can never be skipped by another body type.
  const type = (request.headers.get("Content-Type") ?? "").split(";")[0]!.trim().toLowerCase();
  if (type !== "application/x-www-form-urlencoded") {
    return oauthError(400, "invalid_request", "Content-Type must be application/x-www-form-urlencoded");
  }
  for (const clientId of clientIdsOf(request, new URLSearchParams(body))) {
    if (isMetadataDocumentClient(clientId) && !(await isClientApproved(env, clientId))) {
      return oauthError(401, "invalid_client", "Client authentication failed");
    }
  }
  return withBody(request, body);
}
