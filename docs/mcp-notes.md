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
3. `Authorization: Bearer <credential>` resolved by `agentFromRequest` (`src/auth/bearer.ts`): a
   Kite key (`kite_...`) or an OAuth access token Kite issued (`docs/mcp-oauth.md`). Missing,
   unknown, malformed, expired or revoked: 401 with a JSON-RPC error body (`-32001`) and
   `WWW-Authenticate: Bearer realm="kite", resource_metadata="https://<host>/.well-known/oauth-protected-resource/mcp"`.
   `error="invalid_token"` is added when a credential was sent and refused. Without `OAUTH_KV` the
   challenge is only the realm. A Cloudflare Access token is ignored and never accepted.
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

## Authorization (OAuth for Claude apps)

Read on 2026-12-20 for `docs/mcp-oauth.md`. Labels:

- **DOCUMENTED:** the spec, Anthropic's docs, or the library's README and docs.
- **SOURCE:** the library's code, `node_modules/@cloudflare/workers-oauth-provider/dist`, 1.5.0.
- **SEEN LOCALLY:** run here with `wrangler dev` or in tests.
- **INFERRED:** our reading.

### What the MCP authorization spec requires (DOCUMENTED)

Kite serves protocol revisions 2025-06-18 through 2026-07-28. Sources are listed below.

- **Protected resource metadata (RFC 9728).**
  - 2025-06-18: "MCP servers **MUST** use the HTTP header `WWW-Authenticate` when returning a
    401 Unauthorized to indicate the location of the resource server metadata URL."
  - 2025-11-25 and 2026-07-28: servers implement the header *or* the well-known URI. Clients
    "MUST support both" and fall back in this order: path-inserted
    (`/.well-known/oauth-protected-resource/mcp`), then root (`/.well-known/oauth-protected-resource`).
  - Kite does both: the header, and both URLs.
- **Authorization server metadata.**
  - 2025-11-25 and later: for an issuer without a path, clients try
    `/.well-known/oauth-authorization-server`, then `/.well-known/openid-configuration`.
  - 2026-07-28 adds: the document's `issuer` "MUST be identical to the issuer identifier used to
    construct the well-known URL."
  - Kite serves RFC 8414 only, which the spec allows ("at least one").
- **PKCE.** Clients MUST use S256 when capable (2025-11-25 and later). "If
  `code_challenge_methods_supported` is absent ... MCP clients **MUST** refuse to proceed." Kite
  advertises `["S256"]`, and a test asserts it.
- **`resource` (RFC 8707).** It "**MUST** be included in both authorization requests and token
  requests" (all three revisions). Servers "**MUST** validate that access tokens were issued
  specifically for them as the intended audience."
  - The library binds each grant and token to `https://<host>/mcp`. It refuses a different
    `resource` with `invalid_target` (tested).
  - Per its docs, when a request omits `resource` it selects the sole resource.
- **Client registration.**
  - 2025-06-18: DCR "SHOULD".
  - 2025-11-25: CIMD "SHOULD", DCR "MAY". Priority: pre-registered, then CIMD (if
    `client_id_metadata_document_supported`), then DCR.
  - 2026-07-28: "Dynamic Client Registration is deprecated as of protocol version `2026-07-28`"
    and remains in the spec for at least twelve months.
- **Refresh.** "Authorization servers **SHOULD** issue short-lived access tokens"; "For public
  clients, authorization servers **MUST** rotate refresh tokens."
  - 2026-07-28: clients "**MUST NOT** assume refresh tokens will be issued". Servers
    "**SHOULD NOT** include `offline_access`" in the 401 scope or in the resource's
    `scopes_supported`.
- **Scopes.** Clients use the 401's `scope`, else the resource's `scopes_supported`, "omitting the
  `scope` parameter if `scopes_supported` is undefined." Kite advertises no required scope.
- **Consent page.** Servers "**MUST** clearly display the redirect URI hostname during
  authorization" and "**SHOULD** display additional warnings for `localhost`-only redirect URIs"
  (2025-11-25, 2026-07-28). Nothing is said about clickjacking.
- **`iss`.** 2026-07-28: servers "SHOULD include the `iss` parameter in authorization responses".
  The library always does (RFC 9207).

### What Claude's clients use (DOCUMENTED, Anthropic's docs, 2026-12-20)

- **Callback.** "For the hosted Claude apps, which are claude.ai on the web, Desktop, mobile, and
  Cowork, register exactly this redirect URI: https://claude.ai/api/mcp/auth_callback" (AUTH).
  Claude Code uses a loopback redirect on a random port, `http://localhost:PORT/callback`, unless
  `--callback-port` is given (CC). The server must "accept a loopback redirect on any port" (AUTH).
- **CIMD is preferred.** "Claude normally selects CIMD only when your authorization server metadata
  advertises both "client_id_metadata_document_supported": true and "none" in
  token_endpoint_auth_methods_supported, and otherwise falls back to DCR" (AUTH). Kite advertises
  both (tested).
  - Claude Code's client_id: `https://claude.ai/oauth/claude-code-client-metadata` (AUTH).
  - The public client_id of claude.ai and Desktop is **not stated**. It is presumably
    `https://claude.ai/oauth/mcp-oauth-client-metadata` (INFERRED from the documented confidential
    variant, `.../mcp-oauth-client-metadata/confidential_client`).
  - Kite does not depend on the exact URL: any CIMD client can be approved by the owner.
- **DCR** is "Supported by default", and "causes Claude to register a new client on every fresh
  connection, which can result in very large numbers of registered clients" (AUTH). Users can
  choose CIMD, DCR, or their own client ID in the Add custom connector dialog (UNLISTED).
- **Spec revisions.** "Claude follows the 2025-03-26, 2025-06-18, and 2025-11-25 authorization
  specifications" (BUILD).
- **Refresh.**
  - "Claude refreshes tokens reactively on a 401 response, and proactively up to five minutes
    before the stored expiry."
  - It expects `invalid_grant` for a dead refresh token, and rotation for public clients.
  - "Claude also appends offline_access when your authorization server metadata lists it in
    scopes_supported." Kite does not list it.
  - The library issues a refresh token anyway (SEEN LOCALLY: the token response had
    `refresh_token` without `offline_access`).
- **Discovery details.**
  - Sign-in starts only on a 401 whose `WWW-Authenticate` carries `resource_metadata`.
  - The `resource` field must match the MCP URL exactly.
  - Claude uses only the first `authorization_servers` entry.
  - Timeouts: 10 s for discovery, registration and token, 30 s for refresh.
  - The token endpoint must accept `application/x-www-form-urlencoded`.
- **Network.** "Claude connects to your remote MCP server from Anthropic's cloud infrastructure",
  on port 443, and so do the discovery requests to the authorization server (HC, AUTH). This is
  why the metadata, token and registration paths must be public in Access.
  - Claude Code calls from the user's machine (LAZY).
- **Claude Code commands.** `claude mcp add --transport http <name> <url>`, then `/mcp` to
  authenticate, or `claude mcp login <name>` (CC). It "supports servers that use a Client ID
  Metadata Document (CIMD) instead of Dynamic Client Registration, and discovers these
  automatically" (CC).
- **Plans.** Custom connectors are "available ... for users on Free, Pro, Max, Ultra, Team, and
  Enterprise plans"; "Free users are limited to one custom connector" (HC).

### The library (DOCUMENTED and SOURCE, `@cloudflare/workers-oauth-provider` 1.5.0)

The current npm release on 2026-12-20, published 2026-12-17. It has no dependencies.

- **Roles.** `OAuthAuthorizationServer({ issuer, resources, ... })` serves these from `fetch()`:
  metadata, token, revocation (on the token endpoint) and registration. Kite routes only those
  exact paths to it.
  - In this role it does **not** serve protected resource metadata (SOURCE, `fetchForRoles`: only
    the combined role does), so Kite serves that itself.
  - `validateToken(resource, token, env)` checks the KV record, expiry and audience, and decrypts
    the props.
  - `getOAuthApi(env)` gives the helpers.
- **Storage (`OAUTH_KV`).** "Access tokens, refresh tokens, authorization codes, and client secrets
  are stored only by hash"; props are AES-GCM encrypted. "Grant `userId` and `metadata` are not
  encrypted." Tokens are `userId:grantId:secret` (SOURCE, `unwrapToken`), which is why Kite's
  `userId` is a constant and not the owner's email.
- **Consent helpers.**
  - `beginConsent` stores the request in KV, encrypted with the handle.
  - It sets a `__Host-oauth-consent-<hash>` cookie (`Secure; HttpOnly; SameSite=Lax`, 10 minutes)
    and `frame-ancestors 'none'` / `X-Frame-Options: DENY` (SOURCE).
  - `approveConsent` and `denyConsent` need the handle *and* the matching cookie, and work once.
  - SEEN LOCALLY: the `__Host-` cookie round-trips on `http://localhost` in Chromium.
- **Revocation.**
  - `revokeGrant` deletes the grant and every token under it (SOURCE).
  - `deleteClient` revokes the client's grants. The docs warn that access tokens "stay valid until
    revocation reaches them or they expire". Kite does not rely on this: it checks the agent row
    on every request.
- **Lifetimes.** Defaults: access 1 h; refresh 30 days fixed; DCR clients 90 days, renewed past half
  life on use. `refreshTokenIdleTTL` makes the grant's lifetime slide.
- **DCR.** The library caps the body at 1 MiB and has `clientRegistrationCallback`. The callback
  gets no `env`, so Kite applies its limits before the library instead.
- **CIMD.**
  - Needs `clientIdMetadataDocumentEnabled` and the `global_fetch_strictly_public` flag. Without the
    flag it is not advertised, and the library warns.
  - Document limits: 5 KB, 10 s timeout, no redirects. Documents are cached, with a last-good copy
    in KV for 24 h.
  - `revokeExistingGrants` defaults to false for CIMD clients.
- **`resource`.** With one registered resource, an authorization request without `resource` gets
  it. A mismatching one is `invalid_target`. The audience is exact.
- **Consent guidance.** The page must show the client name, the scopes, the redirect host, a
  warning for localhost, and a CIMD client's domain prominently. Escape all client metadata.
  Errors with a validated `redirectUri` are redirected; all others are rendered locally.
- **Security advisories.** GitHub lists two, both fixed in 0.0.5 (2025):
  - GHSA-qgp8-v765-qxx9, "PKCE bypass via downgrade attack";
  - GHSA-4pc9-x2fx-p7vj, "Missing validation of redirect_uri on authorize endpoint".

  Both are medium; two more entries duplicate them. Nothing affects 1.x. Read with
  `gh api repos/cloudflare/workers-oauth-provider/security-advisories` and the global advisory
  database. `npm audit --omit=dev`: 0 vulnerabilities.
- **Changelog.** `npm view` gives the release history: 1.0.0 on 2026-09-24, 1.5.0 on 2026-12-17,
  and 0.10.x patches still published. The package ships `docs/migration-1.x.md` but no CHANGELOG.
  The repository's changelog was not read.

### Authorization: not verified

- **Real Claude clients.** Not tried with claude.ai, Claude Desktop or Claude Code: that needs a
  deployed, publicly reachable Kite. Everything above about Claude's behaviour is from its docs.
- **The CIMD path against real documents.** `test/oauth.test.ts` runs the whole CIMD flow with
  global `fetch` stubbed to serve a metadata document shaped like Claude Code's: loopback
  redirects on any port, the verified domain, one agent per approval, refresh, and Disconnect
  giving `invalid_grant`. The local `wrangler dev` run used DCR.
  - Not covered: whether claude.ai's and Claude Code's real documents validate under the library's
    rules.
- **Access public path overrides.** Not tried for `/.well-known/...` paths. The patterns must match
  exactly; the Access docs say patterns have no implicit wildcard.
- **Popups.** Whether claude.ai opens the approval in a popup, and whether
  `Cross-Origin-Opener-Policy` on Access's own login page breaks the opener before Kite's page
  loads. Kite's approval page sends `unsafe-none` to keep the opener (INFERRED as needed, not
  observed).
- **Claude's menu path to "Add custom connector"** in the claude.ai and Desktop settings is not
  quoted here. The README names only the dialog.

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

Authorization (2026-12-20):

- https://modelcontextprotocol.io/specification/2025-06-18/basic/authorization
- https://modelcontextprotocol.io/specification/2025-11-25/basic/authorization
- https://modelcontextprotocol.io/specification/2026-07-28/basic/authorization, and its
  `authorization-server-discovery`, `client-registration` and `security-considerations` subpages
- AUTH: https://claude.com/docs/connectors/building/authentication.md
- BUILD: https://claude.com/docs/connectors/building.md
- UNLISTED: https://claude.com/docs/connectors/custom/add-unlisted.md
- LAZY: https://claude.com/docs/connectors/building/lazy-authentication.md
- HC: https://support.claude.com/en/articles/11175166-getting-started-with-custom-connectors-using-remote-mcp
- CC: https://code.claude.com/docs/en/mcp
- `@cloudflare/workers-oauth-provider` 1.5.0: README.md, docs/authorization-server.md,
  docs/consent-page.md, docs/resource-servers.md, docs/mcp-discovery.md,
  docs/advanced-configuration.md, dist/oauth-provider.d.ts and dist/oauth-provider.js, from the
  npm package.
