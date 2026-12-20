# MCP notes

How Kite serves `/mcp`, and what it relies on. Read from the sources below on 2026-12-20. The MCP
specification and its SDKs moved quickly in 2026: re-check before trusting a detail recorded here.

## Choice: the official SDK v2, without the `agents` package

`src/mcp/endpoint.ts` uses `createMcpHandler` and `McpServer` from `@modelcontextprotocol/server`
(v2, the stable line of the official TypeScript SDK). Per request it builds a fresh server for the
caller's Actor and keeps nothing afterwards: no Durable Object, no protocol session, no
server-initiated stream.

Why this and not the alternatives:

- **`@modelcontextprotocol/sdk` v1** has express, cors, cross-spawn and other Node server packages
  as hard dependencies (`npm view @modelcontextprotocol/sdk dependencies`, 1.32.3). Too much to audit
  for one endpoint.
- **`createMcpHandler` from `agents/mcp/server`** (Cloudflare's Agents SDK) is a Workers wrapper
  around the same `@modelcontextprotocol/server` v2. It is stateless and needs no Durable Object, but
  `agents` brings a long dependency and peer list. The wrapper adds Origin/Host checks, CORS and route
  matching; Kite does its own Origin check and routing in a few lines.
- **A hand-written JSON-RPC server** was the fallback. Rejected because the protocol now has two
  eras (below), and serving both correctly is what the SDK's classifier already does.

Dependency added: `@modelcontextprotocol/server` ^2.6.0. It pulls in `@modelcontextprotocol/core`,
`zod` and `@opentelemetry/api` (the API package only). Its JSON Schema validator for workerd
(`@cfworker/json-schema`) is bundled inside it. The Worker has no `nodejs_compat` flag. A local
`wrangler deploy --dry-run` (no upload) bundles it with no `node:` imports: the Worker went from
281 KiB (69 KiB gzip) to 1036 KiB (221 KiB gzip), well inside the Workers size limits. Most of the
growth is the SDK's protocol schemas.

Tool input schemas are plain JSON Schema wrapped with `fromJsonSchema`, so Kite's code does not
use zod directly.

## Two protocol eras on one endpoint

- **2026-07-28** (current spec): no `initialize`; every request carries
  `_meta["io.modelcontextprotocol/protocolVersion"]`, `clientCapabilities` and `clientInfo`, and the
  `MCP-Protocol-Version` and `Mcp-Method` headers must agree with the body (else 400, `-32020`).
  Servers must implement `server/discover`. GET and DELETE answer 405. No sessions.
- **2025 era** (2025-11-25, 2025-06-18, 2025-03-26, ...): `initialize`, then
  `notifications/initialized` (202, no body), then `tools/list` and `tools/call`. The SDK's stateless
  legacy path serves each request from a fresh server, so no session is needed. Legacy answers come
  as a single SSE event (`text/event-stream`); modern ones as JSON (`responseMode: "json"`).
- The SDK picks the path from the request: an `_meta` envelope means modern, anything else legacy.
  An unsupported `MCP-Protocol-Version` gets 400.
- Error mapping observed in tests: bad JSON 400 / `-32700`; unknown method `-32601`; unknown tool
  `-32602`; arguments that fail the input schema come back as a tool result with `isError: true`
  and the validator's message (the 2026-07-28 spec classes input validation as a tool error).

## Kite's own layer (`src/mcp/endpoint.ts`)

In order, before the SDK sees the request (any unexpected throw becomes a 500 with a `-32603` body
and is logged):

1. Anything but POST: 405 with `Allow: POST`.
2. An `Origin` header that is not the Worker's own origin: 403. The transport spec requires
   validating Origin; MCP clients are not browsers and send none.
3. `Authorization: Bearer <credential>` resolved by `agentFromRequest` (`src/auth/bearer.ts`).
   Missing, unknown, malformed or revoked: 401, `WWW-Authenticate: Bearer realm="kite"`, and a
   JSON-RPC error body (`-32001`). A Cloudflare Access token is ignored and never accepted.
4. `Mcp-Method: subscriptions/listen` (or `events/stream`): 404, `-32601`. The SDK serves listen
   streams even when nothing is ever published, which would only keep the Worker running; Kite
   pushes nothing, and declares `tools.listChanged: false`. The SDK rejects a body whose method
   disagrees with `Mcp-Method`, so the header check covers the body too.
5. The Actor goes to the server factory through `authInfo.extra`; the tools close over it.

`Cache-Control: no-store` and `X-Content-Type-Options: nosniff` are set on every answer.

The tool list is the same for every agent, and permissions are enforced when a tool is called, by
the services. Reasons: the services are the one place permissions live (filtering the list would
put a second copy of the rules in the MCP layer); clients may cache `tools/list`; and grants change
in the panel without the agent reconnecting. A call the agent is not allowed to make returns a tool
error that names the missing permission.

## Not verified

- Not exercised against a real MCP client (Claude Code, Claude apps) or a deployed Worker. Tests
  call the Worker's `fetch` in the Workers test runtime with hand-built requests in both eras.
- When OAuth is added, a 401 should also carry `resource_metadata="https://<host>/.well-known/oauth-protected-resource"`
  (RFC 9728), which the authorization spec requires for clients to discover the authorization
  server. Today there is no OAuth, so the challenge has only the realm. See `docs/mcp-oauth.md`.

## Sources

- https://developers.cloudflare.com/agents/model-context-protocol/apis/handler-api/ (createMcpHandler:
  stateless, no Durable Object, wraps `@modelcontextprotocol/server` v2; Origin validation)
- https://modelcontextprotocol.io/specification/2026-07-28/basic/transports/streamable-http.md
- https://modelcontextprotocol.io/specification/2026-07-28/basic/versioning.md
- https://modelcontextprotocol.io/specification/2026-07-28/server/discover.md
- https://modelcontextprotocol.io/specification/2026-07-28/server/tools.md
- https://modelcontextprotocol.io/specification/2025-11-25/basic/transports.md
- https://modelcontextprotocol.io/specification/2025-06-18/basic/lifecycle
- `@modelcontextprotocol/server` 2.6.0 README and type declarations (`createMcpHandler`,
  `McpRequestContext`, `fromJsonSchema`), read from the npm package.
