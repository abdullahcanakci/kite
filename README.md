# Kite

A small self-hosted email hub that runs as one Cloudflare Worker. It receives mail for several
projects (one domain each), sends mail from them, keeps per-project templates, and exposes the same
operations to a web panel for its owner and to AI agents over MCP.

## Status

Backend in progress; not yet deployable. The services, the inbound email handler, the panel's HTTP
API and the MCP endpoint for agents exist with tests. The Worker serves the built panel behind
Access; the panel itself is still being written.

## Architecture

- **One Worker.** `email()` takes inbound mail from Cloudflare Email Routing; `fetch()` serves the
  API, the panel and `/mcp`.
- **Sending** goes through Cloudflare Email Sending (the `send_email` binding).
- **Storage.** D1 holds metadata (projects, addresses, templates, agents, message rows). R2 holds raw
  messages and bodies; bodies never go into D1.
- **People** sign in through Cloudflare Access and nothing else. The Worker verifies the Access JWT
  on every panel and API request and has no passwords or sessions of its own.
- **Agents** call `/mcp` with a key Kite issues. Keys are scoped per project (read mail, draft,
  send with templates, send free-form, read templates, write templates) and to the sender addresses
  the owner picks. Only a key's SHA-256 hash is stored, and keys can be rotated or revoked.
- **Drafts.** An agent without a send permission leaves drafts; mail goes out only when the owner
  approves it.
- The panel and the MCP tools call the same service functions, which do every permission check.

## HTTP API (`/api`)

The panel's API, for the owner only. JSON in and out, snake_case fields as the services use. Types
for every request and response body are in `src/api/types.ts`.

**Auth.** Every `/api` request must carry a valid Cloudflare Access token (`Cf-Access-Jwt-Assertion`,
which Access adds at the edge). The Worker verifies it itself against `ACCESS_TEAM_DOMAIN` and
`ACCESS_AUD`; agent keys do not work here. State-changing requests that carry an `Origin` must come
from the Worker's own origin, and a body must be `application/json`.

**Errors** are `{ "error": { "code", "message", "details"? } }` with the matching status. Anything
that sends (compose with `mode: "send"`, approve, retry) answers `{ message, warnings, sent }`: 200
when Cloudflare accepted it, 502 with `sent: false` and an `error` when it did not.

| Route | What it does |
| --- | --- |
| `GET /api/me` | `{ email }` of the signed-in owner |
| `GET /api/counts` | `{ drafts_pending }`: agents' drafts waiting for approval, all projects |
| `GET, POST /api/projects` | List, create |
| `GET, PATCH, DELETE /api/projects/:id` | Read (with addresses and the last DNS check), update name and colour, delete |
| `POST /api/projects/:id/dns-check` | Look the project's records up in public DNS, store the statuses: `{ project, dns }` |
| `GET /api/setup` | `{ available, missing }`: whether Cloudflare setup automation is configured (`missing` names variables, never values) |
| `GET /api/zones` | `{ available, zones }`: the account's zones for the domain picker, each with the `project_id` that uses it |
| `GET, POST /api/projects/:id/setup` | The last setup result; run setup (`{ steps?, confirm_catch_all? }`): `{ setup, project, dns }` |
| `POST /api/projects/:id/addresses`, `PATCH, DELETE /api/addresses/:id` | Addresses. With automation each has a routing rule; a catch-all needs `confirm_catch_all: true`; a rule Cloudflare will not remove makes the delete a 502 and keeps the address |
| `GET /api/templates?project_id=` | List templates |
| `POST /api/projects/:id/templates`, `GET, PATCH, DELETE /api/projects/:id/templates/:templateId` | Templates |
| `POST /api/projects/:id/templates/:templateId/render` | Preview with `{ variables, use_samples? }` |
| `POST /api/templates/preview` | Preview unsaved content: `{ project_id, subject, html?, text?, samples?, variables?, use_samples? }`; nothing is stored |
| `GET /api/messages` | List; filters `project_id`, `direction`, `status` (comma list), `author_kind` (`external`, `owner`, `agent`), `thread_id`, `q`, `limit`, `cursor` |
| `GET /api/messages/:id`, `GET /api/messages/:id/raw` | Read; download the `.eml` (always an attachment) |
| `POST /api/messages` | `{ mode: "send" \| "draft", ... }` |
| `PATCH /api/messages/:id` | Edit a draft |
| `POST /api/messages/:id/approve` | Send a draft; `{ version }` from the draft as shown, else 409 `draft_changed` |
| `POST /api/messages/:id/discard`, `.../retry`, `.../resolve` | Discard a draft, resend a failed one, settle one stuck in `sending` (`{ outcome }`) |
| `GET, POST /api/agents`, `GET, PATCH, DELETE /api/agents/:id` | Agents; the key is in the create response only |
| `POST /api/agents/:id/revoke`, `POST /api/agents/:id/rotate` | Revoke; issue a new key (shown once) |
| `GET /api/projects/:id/bounced`, `DELETE /api/projects/:id/bounced/:address` | Bounced addresses |

## DNS checks

Kite checks a project's DNS by looking the records up itself, in public DNS, through Cloudflare's
DNS-over-HTTPS resolver (`cloudflare-dns.com`). It needs no Cloudflare API token and no binding: the
records Email Routing and Email Sending add are public. It looks up only names under the project's own
domain: the apex MX and SPF and the `cf2024-1._domainkey` key (receiving), the `cf-bounce` MX and SPF
and the `cf-bounce._domainkey` key (sending), and `_dmarc`. The result sets the project's receiving
and sending status, which nothing else changes. A lookup that fails is "unknown" and leaves the stored
status as it was. DNS cannot show whether Email Routing's rules deliver to this Worker, whether the
domain is onboarded for Email Sending, or whether a DKIM key is the right one; a test message proves
receiving. Details and sources: `docs/cloudflare-notes.md`, "DNS records". The check is owner-only,
so there is no MCP tool for it.

## Cloudflare setup automation

Optional. With an API token stored as a Worker secret, Kite sets a project's domain up in Cloudflare
itself when you add the project: the panel then picks the domain from your zones and shows each
step's result. Without the token, every part of it reports "not available" and the panel shows the
manual steps instead, exactly as before. The code is `src/services/setup.ts` and
`src/services/routing.ts`, over a small client with a fixed host (`src/lib/cloudflare.ts`).

**What a run does.** Each step reads first and writes only what is missing, so running it again
changes nothing. Each step reports `done`, `skipped`, `failed` (with Cloudflare's message, token
removed), `needs_action` (with what to do) or `unavailable`.

1. **Zone.** Finds the active zone named exactly the project's domain in `CLOUDFLARE_ACCOUNT_ID`
   and stores its id. A domain that is not a zone of its own is `needs_action`.
2. **Email Routing.** Turns it on when it is off. If the domain already has MX records that are
   not Cloudflare's (mail goes elsewhere today), Kite changes nothing and says so.
3. **Routing rules.** One rule per address (`to` the address, action: the Worker named
   `KITE_WORKER_NAME`), named `Kite: <address>`, its id stored on the address. Rules follow
   addresses as you add and remove them. A rule that already handles an address and is not Kite's
   is left alone and reported. The catch-all address maps to the zone's catch-all rule, which Kite
   points at itself only with your confirmation (`confirm_catch_all: true`) and only when it is not
   already on for something else; removing the address turns it off again. Rules are written only
   after setup found the zone and turned Email Routing on. At most 8 addresses are tried per run
   (on the Free plan a request may make 50 subrequests, D1 queries included); run again for more.
4. **Email Sending.** Onboards the domain (or adopts it if it already is) and reads Cloudflare's
   DNS status for it.
5. **Delivery events.** Finds the queue `KITE_EVENTS_QUEUE` and makes sure one event subscription
   sends this domain's sending events to it.

After a run that found the zone, the DNS check runs too, so the stored receiving and sending
statuses stay owned by it.

**What Kite never does:** delete or overwrite DNS records, touch a routing rule it did not create,
disable Email Routing, or remove Email Sending. Deleting a project removes only the rules Kite
created for it (if Cloudflare refuses, nothing is deleted and you can try again). The token is never
logged, returned, stored, or included in an error message. Only the owner can run setup; there is no
MCP tool, and agents have no path to it.

**Token permissions.** Create an account API token (Cloudflare dashboard, Manage account › API
tokens) for the one account, with these permissions. Labels: DOCUMENTED in Cloudflare's API
reference, or INFERRED (see `docs/cloudflare-notes.md`; none of this has been tried on a real
account yet):

| Permission (dashboard name) | Level | Used for | Source |
| --- | --- | --- | --- |
| Zone: Read | Zone | Find zones, the domain picker | DOCUMENTED |
| Zone Settings: Edit | Zone | Email Routing status, turning it on | DOCUMENTED |
| Email Routing Rules: Edit | Zone | Create, read and delete rules; the catch-all | DOCUMENTED |
| Email Routing Account Rules Read (exact name and level unconfirmed) | Unknown | Listing a zone's rules, to find rules Kite did not create | The API reference names it for the list call, but it is absent from Cloudflare's permissions list: verify in the "Create token" screen. Without it the rules step fails and creates nothing |
| Email Sending: Edit | Account | Onboarding the domain, its DNS status | DOCUMENTED |
| Queues: Edit | Account | Finding the queue, the event subscription | DOCUMENTED |

Scope the zone permissions to **All zones** of the account so new projects need no token change, or
to specific zones if you prefer to edit the token per project. No DNS permission is needed: Kite
never edits DNS records.

```sh
wrangler secret put CLOUDFLARE_API_TOKEN     # paste the token when asked
```

Set `CLOUDFLARE_ACCOUNT_ID` (32 hex characters) as a variable, and `KITE_WORKER_NAME` if the
Worker is not deployed as `kite` (a Worker cannot read its own name, and rules name it).
`KITE_EVENTS_QUEUE` defaults to `kite-email-events`, the queue in `wrangler.jsonc`.

## Panel

The web panel lives in `ui/` (React, Vite). `npm run build` builds it into `ui/dist` (run
`npm --prefix ui install` once first). The Worker serves those files itself through the `ASSETS`
binding, with `run_worker_first` set, so every request reaches the Worker before any file is served:

- `/api/*` is the API and `/mcp` the agent endpoint; neither ever falls back to the panel.
- Every other path is the panel: GET and HEAD only (otherwise 405). The Worker verifies the Access
  token as it does for `/api` and answers a plain 401 page without one. Unknown paths get
  `index.html`, since the panel routes in the browser.
- Panel responses carry a strict Content-Security-Policy (see `src/panel.ts` for why each part
  is there), `X-Frame-Options: DENY`, `nosniff`, `no-referrer` and COOP. `index.html` is `no-cache`;
  hashed files under `/assets/` are cached as immutable.

## Connect an agent (`/mcp`)

Agents use MCP over Streamable HTTP at `https://<your-host>/mcp`, outside Cloudflare Access. Create
an agent on the Agents screen, pick its projects, permissions and sender addresses, and copy the key
(shown once). Every request carries it:

```
Authorization: Bearer <your Kite key>
```

Keep the key in an environment variable, never in a file you commit. With Claude Code, in a
project's `.mcp.json` (Claude Code expands `${KITE_KEY}` from the environment when it starts):

```json
{
  "mcpServers": {
    "kite": {
      "type": "http",
      "url": "https://<your-host>/mcp",
      "headers": { "Authorization": "Bearer ${KITE_KEY}" }
    }
  }
}
```

or from the command line. Here the shell expands the variable, so the key ends up in your own
Claude Code settings (not in the project):

```sh
claude mcp add --transport http kite https://<your-host>/mcp --header "Authorization: Bearer ${KITE_KEY}"
```

Tools: `list_projects`, `list_messages`, `get_message`, `list_templates`, `get_template`,
`save_template`, `delete_template`, `draft_email`, `update_draft`, `discard_draft`, `list_drafts`,
`send_email`. Every agent sees the same list; what a call may do is decided by the agent's grants,
and a refused call is a tool error naming the missing permission. Drafts go out only when the owner
approves them in the panel. Projects are named by id or domain. Transport details and the protocol
versions served are in `docs/mcp-notes.md`; OAuth for Claude apps is planned (`docs/mcp-oauth.md`).

## Running locally

Copy `.dev.vars.example` to `.dev.vars` (never committed). To skip Access on your machine, leave
`ACCESS_TEAM_DOMAIN` and `ACCESS_AUD` empty and set `DEV_OWNER_EMAIL`: requests to `localhost` or
`127.0.0.1` then act as that owner, and any other host is refused. Then `npm run migrate:local` and
`npm run dev`. Wrangler refuses to start without `ui/dist`, so `npm run dev` builds the panel first
when there is no build yet; after panel changes, run `npm run build` again, or run `npm run ui:dev` alongside it for a live
reload server that sends `/api` to the Worker.

## Running the tests

Requires a current Node.js LTS. The tests run inside the Workers runtime (Miniflare) with
`@cloudflare/vitest-plugin`. They need no Cloudflare account and touch no remote resources.

```sh
npm install            # add --legacy-peer-deps if npm reports a peer dependency conflict
npm test               # vitest; every test file starts from a fresh D1 with migrations applied
npm run typecheck      # tsc --noEmit
```

For `wrangler dev`, copy `.dev.vars.example` to `.dev.vars` and fill it in. `wrangler.jsonc`
carries a placeholder D1 database id; the real one is supplied at deploy time.

## Layout

| Path | Contents |
| --- | --- |
| `wrangler.jsonc` | Worker config: D1 `DB`, R2 `MAIL`, `send_email` `EMAIL`, the panel's assets `ASSETS` |
| `migrations/` | D1 schema |
| `src/index.ts` | Worker entry point and routing |
| `src/panel.ts` | Serves the built panel behind Access, with its security headers |
| `src/env.ts` | Bindings and variables |
| `src/auth/` | Access JWT verification (`access.ts`), the `Actor` and permission checks (`actor.ts`), agent keys (`keys.ts`), the bearer credential on `/mcp` (`bearer.ts`) |
| `src/api/` | The panel's HTTP API (`app.ts`, Hono) and its request/response types (`types.ts`) |
| `src/mcp/` | The `/mcp` endpoint (`endpoint.ts`: method, Origin and key checks) and the MCP tools (`tools.ts`, thin over services) |
| `src/email/` | Inbound handler (`inbound.ts`) and the one place that sends (`mailer.ts`) |
| `src/services/` | All logic and permission checks: projects and addresses, templates, agents, messages, sending, delivery events; D1 helpers in `db.ts` |
| `src/lib/` | Small shared helpers: ids, errors, address and HTML utilities |
| `test/` | Vitest tests and helpers; `apply-migrations.ts` loads the schema before each file; `api-helpers.ts` signs Access tokens with a key generated per run; `fixtures/panel` stands in for `ui/dist` |
