# OAuth for Claude apps (design note, not built)

Claude apps connect to remote MCP servers with OAuth, not with a pasted key. This note says how Kite
would add that with `@cloudflare/workers-oauth-provider` without changing the tools. Written
2026-12-20 from the package's README and docs (version 1.5.0 on npm). Nothing here is implemented
and the dependency is not added.

## Where it plugs in

`src/auth/bearer.ts` turns the bearer credential into an `Actor`. Today it knows Kite keys
(`kite_...`). OAuth adds a second credential (where exactly is open question 6): an OAuth access token resolves to an agent row of kind
`oauth` (the `agents.kind` column already allows it), and from there to the same `Actor` with the
same grants. `src/mcp/endpoint.ts` and `src/mcp/tools.ts` do not change; permissions stay in the
services and are edited on the Agents screen like any other agent's.

## With the library

The package offers a combined `OAuthProvider` for a Worker that is both the authorization server
and its only resource:

- `apiRoute: "/mcp"` and an `apiHandler`: requests there get the token checked by the library and
  reach the handler with `ctx.props` (what the approval stored) and `ctx.auth`.
- `defaultHandler`: everything else. Kite's router (`/api`, the panel, `/authorize`) sits here, so
  the existing `fetch` becomes the default handler.
- `authorizeEndpoint: "/authorize"`, `tokenEndpoint: "/oauth/token"`, optionally
  `clientRegistrationEndpoint: "/oauth/register"` (Dynamic Client Registration; the 2026-07-28 spec
  prefers Client ID Metadata Documents, `clientIdMetadataDocumentEnabled: true`).
- `resourceMetadata: { resource: "https://<host>/mcp", authorization_servers: ["https://<host>"] }`:
  the library publishes the RFC 9728 metadata and answers unauthenticated `/mcp` requests with the
  401 challenge that points at it.
- PKCE with S256 is required for public clients.
- Kite keys alongside OAuth tokens: the docs' pattern ("Alongside your own tokens") is to recognise
  the other credential by shape and validate it yourself; with the combined `OAuthProvider` that is
  `resolveExternalToken`, which runs only after the provider's own lookup fails and never for a
  token in the provider's own format. The docs warn that accepting a credential the authorization
  server did not issue is outside the MCP authorization profile; Kite keys are Kite's own, not an
  upstream API's, so they are not token passthrough, but the README should say that keys are a
  non-OAuth path.

Storage: a KV namespace bound as `OAUTH_KV` (and the `global_fetch_strictly_public` compatibility
flag if Client ID Metadata Documents are accepted). The library stores tokens, codes and client
secrets only as hashes, and encrypts `props` with key material wrapped by the token. Creating that
namespace is a Cloudflare resource: it needs the owner's word.

## The approval page and Access

- `/authorize` is the only OAuth path behind Access. The Access application's path list would add
  it next to the panel and `/api`, and the Worker verifies the Access token there with
  `ownerFromRequest`, as on every panel request.
- `/oauth/token`, `/oauth/register`, `/.well-known/oauth-authorization-server` and
  `/.well-known/oauth-protected-resource` stay outside Access, like `/mcp`: Claude's servers call
  them without a browser.
- GET `/authorize`: `env.OAUTH_PROVIDER.parseAuthRequest(request)`, then `describeConsent` and
  `beginConsent`, which keep the request server-side and give the form a one-time handle. The page
  shows the client name and redirect host (escaped: they come from the client) and lets the owner
  choose projects, permissions and senders, the same controls as the Agents screen.
- POST `/authorize`: on approve, `approveConsent(request, handle, ...)`, create (or reuse) an agent
  row of kind `oauth` with the chosen grants, then `completeAuthorization({ request, userId:
  <owner>, scope, props: { agentId } })` and redirect. On decline, `denyConsent(request, handle)`,
  which redirects to the client with `access_denied`. The POST is behind Access too, and the
  panel's same-origin check applies.
- The `/mcp` handler reads `ctx.props.agentId`, loads the agent (refusing it if revoked) and builds
  the Actor with `loadGrants`. Revoking the agent in the panel also calls `revokeGrant(grantId,
  userId)` so its tokens stop at once.

## Open questions

1. One agent row per approval, or per client? Re-approving the same Claude app could update the
   existing row instead of adding another. Note `completeAuthorization`'s `revokeExistingGrants`:
   by default it revokes the owner's earlier grants for the same client and resource (one grant per
   client), except for Client ID Metadata Document clients, where it defaults to false because one
   client_id is shared by every installation. Kite's agent rows should follow the same rule.
2. Scopes: the library advertises `scopesSupported`/`requiredScopes`. Kite's real permissions are
   per project, so OAuth scopes would be coarse (`mcp`), with the grant chosen on the approval page.
3. Token lifetime: library defaults are `accessTokenTTL` 1 hour and `refreshTokenTTL` 30 days.
   Revoking an agent in Kite should call `revokeGrant`; access tokens already issued stay valid until
   revocation reaches them or they expire, so Kite's own check of the agent row (revoked_at) on every
   request matters.
4. Combined `OAuthProvider` in this Worker, or the split authorization/resource-server shape the
   README now recommends? Combined fits a single-owner Worker; split would need a second Worker.
5. How the `kind` column, `key_hash` (NOT NULL, UNIQUE) and the "shown once" key fit an OAuth agent
   that has no Kite key: a random unusable hash, or a schema change making the key optional.
6. Which layer checks `/mcp` credentials. (a) The provider guards `apiRoute: "/mcp"` and Kite keys
   come in through `resolveExternalToken` (an internal lookup miss first, per Kite-key request).
   (b) Kite keeps its own endpoint and adds an OAuth branch to `src/auth/bearer.ts` that asks the
   provider to validate the token (`OAuthAuthorizationServer.validateToken`) and reads `agentId`
   from the props, adding the `resource_metadata` challenge to Kite's 401 itself. (b) changes less
   of today's code; (a) gets the challenge and metadata from the library. Either way the tools do
   not change.
