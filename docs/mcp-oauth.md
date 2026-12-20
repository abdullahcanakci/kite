# OAuth for Claude apps: how it works

Claude apps (claude.ai custom connectors, Claude Desktop, Claude Code) connect to remote MCP servers
with OAuth, not with a pasted key. Kite is its own OAuth 2.1 authorization server for its `/mcp`.
The owner approves each app on a page behind Cloudflare Access, and the app then works like any
other agent. Written 2026-12-20. What Claude's clients require, and what is not verified, is in
`docs/mcp-notes.md`, "Authorization".

## Library

`@cloudflare/workers-oauth-provider` ^1.5.0 (the current release on 2026-12-20; no dependencies of
its own). Kite uses its authorization-server role, `OAuthAuthorizationServer`, and not the combined
`OAuthProvider`.

Why the library:

- It already implements the parts that are easy to get wrong:
  - PKCE (S256 only);
  - exact redirect URI matching, with RFC 8252 loopback ports;
  - RFC 8707 resource binding;
  - refresh token rotation;
  - RFC 7009 revocation;
  - RFC 7591 registration;
  - Client ID Metadata Documents;
  - RFC 9207 `iss`;
  - one-time consent handles bound to the browser.
- It stores tokens, codes and secrets only as hashes, and encrypts grant props.

Why not the combined `OAuthProvider`: Kite keeps `/mcp` as it was. Kite keys still go through
`src/auth/bearer.ts`. The 401 keeps its JSON-RPC body, and the tools do not change. Only one new
branch asks the library to validate a token.

## Pieces

| Where | What |
| --- | --- |
| `src/auth/oauth.ts` | Paths, lifetimes, the authorization server (built once per issuer), grant listing and revocation |
| `src/auth/oauth-endpoints.ts` | The public endpoints: protected resource metadata (Kite's own), and the library's metadata, token and registration endpoints, behind Kite's limits |
| `src/services/connect.ts` | The approval: begin, approve, deny. Called by `/api/oauth/*` |
| `src/services/agents.ts` | `saveOAuthAgent`, and revoke and delete for oauth agents |
| `src/auth/bearer.ts`, `src/auth/keys.ts` | `/mcp`: an OAuth token resolves to its agent row on every request |
| `ui/src/screens/agents/ConnectScreen.tsx` | The approval page |
| `migrations/0006_oauth_agents.sql` | `oauth_client_id`, `oauth_client_name`, `oauth_redirect_host` on `agents` |
| `OAUTH_KV` | The library's KV namespace: clients, grants, tokens, consent transactions |

The issuer is the request's origin, `https://<host>`. Cloudflare routes only the Custom Domain to
the Worker, and workers.dev and preview URLs are off. Locally it is `http://localhost:<port>`.
Plain `http` on any other host gets no OAuth. The single resource is `https://<host>/mcp`. A token
issued for one origin is refused at another.

## The flow

1. **Discovery.** The client sends a request to `/mcp` without a token. The answer is a 401 with
   `WWW-Authenticate: Bearer realm="kite", resource_metadata="https://<host>/.well-known/oauth-protected-resource/mcp"`.
   - That metadata names `https://<host>/mcp` as the resource and `https://<host>` as the
     authorization server.
   - It is also served at `/.well-known/oauth-protected-resource`, for clients that fall back to
     the root URL.
   - `/.well-known/oauth-authorization-server` lists the endpoints, `S256`, auth method `none`,
     `client_id_metadata_document_supported: true` and the registration endpoint.
2. **Client.** A Claude app uses its Client ID Metadata Document (CIMD), because Kite advertises
   support. Its `client_id` is an https URL on claude.ai. A client without CIMD registers at
   `/oauth/register` instead (DCR).
3. **Authorize.** The client sends the owner's browser to `/oauth/authorize?...`.
   - That path is behind Access, so Access signs the owner in first. The Worker serves it as the
     panel, after its own `ownerFromRequest` check.
   - The page posts its query string to `POST /api/oauth/authorize`, which is behind Access, takes
     JSON only, and checks the origin.
   - There `parseAuthRequest` validates the request: the client, the exact registered redirect
     URI, `response_type=code`, PKCE S256 and the resource. For a CIMD client this is when its
     document is fetched, and only the signed-in owner's request can cause that fetch.
   - `describeConsent` gives the app's name, its verified domain (CIMD only), the redirect host,
     and whether it is loopback.
   - `beginConsent` returns a one-time handle and a `__Host-` cookie that binds the handle to this
     browser.
4. **Approve.** The owner names the connection and picks projects, permissions and senders, with
   the same editor as the Agents screen. Then they click Allow connection.
   - `POST /api/oauth/approve` first checks the name and grants. A mistake leaves the handle
     usable.
   - Then `approveConsent` uses up the handle. It works once, in that browser, for ten minutes.
   - Kite saves the agent row, calls `completeAuthorization` with the request from storage (never
     from the page), and returns `redirect_to`.
   - The page navigates there with `location.assign`. It does not post a form, because the
     panel's CSP has `form-action 'self'`, which may also govern a form's cross-origin redirect.
     Not tested (INFERRED).
   - Deny calls `denyConsent`, and the app gets `error=access_denied` with its `state` and `iss`.
5. **Tokens.** The client exchanges the code at `/oauth/token` with its PKCE verifier. It gets:
   - an access token for 1 hour;
   - a refresh token, rotated on each use. The grant lives 30 days from its last refresh.
6. **Calls.** On `/mcp`, a bearer that does not start with `kite_` is validated by the library: its
   record in KV, its expiry, and the audience `https://<host>/mcp`. Its props give an agent id.
   - Kite then loads that row on every request. It must be of kind `oauth`, not revoked, and
     belong to the client the token was issued to. The grants are read fresh.
   - An edit on the Agents screen applies to the next call, and Disconnect applies at once,
     whatever the token's remaining lifetime.
   - `last_used_at` is written as for keys, at most once a minute.

## Access split

| Path | Access | Enforced by the Worker |
| --- | --- | --- |
| `/.well-known/oauth-authorization-server` | public | answered by `oauthEndpoint`, never the panel |
| `/.well-known/oauth-protected-resource`, `/.well-known/oauth-protected-resource/mcp` | public | same |
| `/oauth/token`, `/oauth/register` | public | same |
| `/mcp` | public | as before |
| `/oauth/authorize` | Access | served by `servePanel`, which checks the Access token |
| `/api/oauth/*` | Access | the API's Access check, origin check and JSON-only rule |
| other `/oauth/…` | (Access) | 404, never the panel |

`OAUTH_PUBLIC_PATHS` and `OAUTH_ACCESS_PATHS` in `src/auth/oauth.ts` hold the list, and
`test/oauth.test.ts` pins it. The deploy script prints the same list after a deploy
(`ACCESS_PUBLIC_PATHS`, pinned in `scripts/deploy.test.mjs`). The owner adds the public paths as
public path overrides in the Access application (README, "Connect a Claude app").

## Identity: approvals, agents, grants

- The provider's "user" is the constant `owner`. Tokens look like `<user>:<grant>:<secret>`, and
  grant keys and metadata are stored in plaintext. The owner's email would travel in every token,
  so it is not used.
- Grant metadata and props are both `{ agentId }`. Revocation finds an agent's grants with
  `listUserGrants("owner")` and that metadata.

**Open question 1 (one agent per approval or per client): answered.**

- **Registered (DCR) client:** one live agent per `client_id`. When the same client authorizes
  again, its agent is updated. The page starts from the agent's current grants and says so. The
  library's default `revokeExistingGrants` replaces the old grant, so the old tokens stop.
  Claude re-registers on every fresh connection (Anthropic's docs), so in practice each connection
  is its own client and its own agent.
- **CIMD client:** the `client_id` URL is shared by every installation of the app, such as every
  Claude Code on every machine. Each approval therefore creates its own agent. The library keeps
  the earlier grants too: `revokeExistingGrants` defaults to false for CIMD.
- A revoked agent is never reused. Connecting again adds a new agent.

**Open question 5 (`key_hash` NOT NULL UNIQUE without a key): answered without a schema change.**

- An oauth agent stores `key_hash = 'oauth:<agent id>'`, which can never equal a SHA-256 hex
  digest, so no key matches it, and `key_hint = ''`.
- A connected app is a row with `oauth_client_id` set, not merely one of kind `oauth`. Before this
  change `createAgent` accepted `kind: 'oauth'` and gave such rows a real key. Any such row in a
  live database stays a key agent: its key works, and it can be rotated (tested).
- `rotateAgentKey` refuses a connected app (409).
- `createAgent` now refuses `kind: 'oauth'`. New oauth agents come only from an approval.

**Open question 6 (which layer checks `/mcp`): answered, (b).** Kite keeps its endpoint.
`src/auth/bearer.ts` gained an OAuth branch that calls `OAuthAuthorizationServer.validateToken`,
and Kite adds `resource_metadata` to its own 401. Kite keys never touch the provider. The library's
warning about `resolveExternalToken` and non-OAuth credentials does not apply, because keys are
checked before and apart from OAuth. They are a non-OAuth path: README and `docs/reference.md` say
so.

The other questions from the design note:

- **2. Scopes:** one scope, `mcp`. Kite's real permissions are per project and chosen on the page.
  The resource advertises no required scope, so clients ask for none.
- **3. Lifetimes:**
  - access token 1 hour;
  - refresh grant 30 days, sliding: `refreshTokenIdleTTL` is 30 days, so an app in use stays
    connected and an idle one expires;
  - unused registered clients after 30 days (renewed while used).
  - All are constants in `src/auth/oauth.ts`. Revocation never waits for any of them.
- **4. Combined or split:** split roles, in the one Worker. Only the authorization-server role
  comes from the library; Kite hosts the resource itself.

## Revocation, both ways

- **Kite to provider.** Disconnect (`revokeAgent`) and Delete (`deleteAgent`) on an oauth agent:
  1. They write the row first. The row is what `/mcp` checks, so the token fails from the next
     request, even if the KV step fails.
  2. Then they revoke every grant of that agent in KV, with its access and refresh tokens.
  3. Delete also forgets the client when nothing else needs it:
     - a registered client's record, when no other live agent uses it;
     - a CIMD client's approved mark, when no other agent row names it.
  - Disconnect keeps a CIMD client's mark on purpose. The app's next refresh then reaches the
    library and gets `invalid_grant`, which is what Claude expects before signing in again
    (Anthropic's docs). Without the mark it would get `invalid_client` from Kite's gate (tested).
- **Provider to Kite.** A grant can disappear without Kite acting: the app signs out with RFC 7009
  revocation, the grant expires, or a client is evicted.
  - Its tokens fail by themselves.
  - The Agents screen shows the agent as **Not connected** (`connected: false`), computed from
    the grants in KV on each list.
  - The row is not revoked automatically, so its name stays on mail it wrote, and the owner can
    delete it.

## Abuse limits (the public endpoints)

- **Registration (`/oauth/register`):**
  - The body is capped at 4 KiB (the library allows 1 MiB).
  - About 10 registrations per rolling hour, then 429 with `Retry-After`.
  - About 50 stored clients. At the cap, clients older than an hour with no grant are evicted,
    oldest first. Only if none can go is the registration refused.
  - The counts are read from KV before each registration, so a burst of parallel registrations can
    overshoot both numbers a little.
  - The hourly limit is global. Someone who keeps registering can hold DCR at 429 for as long as
    they keep it up. Claude's apps use CIMD, which does not register and is not affected.
  - Unused clients expire after 30 days.
- **Token endpoint (`/oauth/token`):**
  - The body is capped at 16 KiB.
  - Forms only. The library refuses other body types too; Kite refuses them first, so its check
    cannot be skipped.
  - Every client id the request names (form `client_id`, HTTP Basic user, client assertion
    issuer) that is an https URL (CIMD) must be one the owner approved: a KV mark set at approval.
    Otherwise the library would fetch any URL anyone names. The answer is the same
    `invalid_client` as for an unknown client.
- **Data:** neither endpoint reads D1. Registration counts clients and grants in KV. Neither can
  tell an outsider which agents or projects exist.
- **CIMD fetches** are made only under the `global_fetch_strictly_public` compatibility flag, with
  the library's 5 KB and 10 s limits.

## Consent page safety

- The app's name and redirect host are rendered by React as text, never as HTML, and come capped
  from the API: a name is one line and at most 80 characters.
- No client logo or remote image is loaded; `img-src` allows only `'self' data:` anyway.
- The redirect host is shown prominently. A loopback host gets a warning. A CIMD client's domain is
  shown as "Published by".
- The page is the panel: `frame-ancestors 'none'` and `X-Frame-Options: DENY`. Only here,
  `Cross-Origin-Opener-Policy` is `unsafe-none` instead of `same-origin`, so that an app which
  opened the page in a popup can still hear from its own callback page (`src/panel.ts`,
  `OAUTH_APPROVAL_PATH`). Whether Claude's apps need this is not verified.
- The approval POST needs:
  - the Access token;
  - the same origin, if an `Origin` header is sent;
  - a JSON body;
  - the one-time handle, together with its binding cookie.
- `test/oauth.test.ts` covers forged handles, a missing cookie, a foreign origin, form posts and
  replay.
