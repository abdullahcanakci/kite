# Kite reference

Detail moved out of the README: how Kite is built, the panel's HTTP API, the DNS check, Cloudflare
setup automation, how the panel is served, and connecting agents. Cloudflare API shapes and their
sources are in `docs/cloudflare-notes.md`. Paths below are relative to the repository root.

## Architecture

- **One Worker.** `email()` takes inbound mail from Cloudflare Email Routing; `fetch()` serves the
  API, the panel and `/mcp`.
- **Inbound lookup.** A recipient belongs to the project with its domain, and there to its exact
  address, else the address without its tag (`user+tag@` is filed under `user@`, cut at the first
  `+`), else the catch-all; otherwise it is rejected. The full recipient is kept as `envelope_to`.
  Sending from a plus address is allowed only if it is itself an address of the project.
- **Sending** goes through Cloudflare Email Sending (the `send_email` binding).
- **Storage.** D1 holds metadata (projects, addresses, templates, agents, message rows). R2 holds raw
  messages and bodies; bodies never go into D1.
- **People** sign in through Cloudflare Access and nothing else. The Worker verifies the Access JWT
  on every panel and API request and has no passwords or sessions of its own.
- **Agents** call `/mcp` with a key Kite issues (headless agents), or with an OAuth access token
  Kite issues after the owner approves a Claude app in the browser (agents of kind `oauth`,
  `docs/mcp-oauth.md`). Either way the agent is scoped per project (read mail, draft, send with
  templates, send free-form, delete mail, read templates, write templates) and to the sender addresses the owner
  picks. Only a key's SHA-256 hash is stored; OAuth tokens live hashed in the `OAUTH_KV` namespace.
  Keys can be rotated or revoked; apps can be edited or disconnected.
- **Drafts.** An agent without a send permission leaves drafts; mail goes out only when the owner
  approves it.
- **Deleting** a message is permanent; see "Deleting messages".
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
| `GET, PATCH, DELETE /api/projects/:id` | Read (with addresses and the last DNS check), update `name`, `color` and `notifications_muted` (boolean; see "Push notifications"), delete |
| `POST /api/projects/:id/dns-check` | Look the project's records up in public DNS, store the statuses: `{ project, dns }` |
| `GET /api/setup` | `{ available, missing }`: whether Cloudflare setup automation is configured (`missing` names variables, never values) |
| `GET /api/zones` | `{ available, zones }`: the account's zones for the domain picker, each with the `project_id` that uses it |
| `GET, POST /api/projects/:id/setup` | The last setup result; run setup (`{ steps?, confirm_catch_all? }`): `{ setup, project, dns }` |
| `POST /api/projects/:id/addresses`, `PATCH, DELETE /api/addresses/:id` | Addresses. With automation each has a routing rule; a catch-all needs `confirm_catch_all: true`; a rule Cloudflare will not remove makes the delete a 502 and keeps the address |
| `GET /api/templates?project_id=` | List templates |
| `POST /api/projects/:id/templates`, `GET, PATCH, DELETE /api/projects/:id/templates/:templateId` | Templates |
| `POST /api/projects/:id/templates/:templateId/render` | Preview with `{ variables, use_samples? }` |
| `POST /api/templates/preview` | Preview unsaved content: `{ project_id, subject, html?, text?, samples?, variables?, use_samples? }`; nothing is stored |
| `GET /api/messages` | List; filters `project_id`, `direction`, `status` (comma list), `author_kind` (`external`, `owner`, `agent`), `thread_id`, `q`, `to`, `limit`, `cursor`. See "Finding messages" |
| `GET /api/messages/:id`, `GET /api/messages/:id/raw` | Read; download the `.eml` (always an attachment) |
| `GET /api/messages/:id/inline/:cid` | One embedded image of a received message, by Content-ID (URL-encoded, without `cid:` or brackets, at most 500 characters, no control characters). Parsed from the raw message on each request. PNG, JPEG, GIF or WebP by magic bytes, at most 5 MB; 415 `not_an_image` otherwise (SVG included), 413 `image_too_large`, 404 when the message has no such part. Image bytes, not JSON (see "Image responses") |
| `GET /api/messages/:id/remote-image?url=` | A remote image of the message, fetched by the Worker (see "Remote-image proxy"). 404 when the message does not use `url` as an image, 422 `image_refused`, 413 `image_too_large`, 415 `not_an_image`, 429 `image_limit`, 502 `image_fetch_failed`, 504 `image_timeout` |
| `GET, POST /api/projects/:id/image-senders`, `DELETE /api/projects/:id/image-senders/:address` | Senders whose remote images the panel loads without asking: `{ senders }`; add `{ address }` → 201 `{ sender }` (adding one twice changes nothing); remove (404 when not listed) |
| `POST /api/messages` | `{ mode: "send" \| "draft", ... }` |
| `PATCH /api/messages/:id` | Edit a draft |
| `DELETE /api/messages/:id` | Delete a message for good: 204; 409 while it is being sent. See "Deleting messages" |
| `POST /api/messages/delete` | Delete up to 100: `{ ids }` → 200 `{ deleted, results: [{ id, deleted, error? }] }` |
| `POST /api/messages/:id/approve` | Send a draft; `{ version }` from the draft as shown, else 409 `draft_changed` |
| `POST /api/messages/:id/discard`, `.../retry`, `.../resolve` | Discard a draft, resend a failed one, settle one stuck in `sending` (`{ outcome }`) |
| `GET, POST /api/agents`, `GET, PATCH, DELETE /api/agents/:id` | Agents; the key is in the create response only |
| `POST /api/agents/:id/revoke`, `POST /api/agents/:id/rotate` | Revoke (for a connected app: disconnect, which also revokes its OAuth grants); issue a new key (shown once; 409 for a connected app, which has no key) |
| `POST /api/oauth/authorize` | The approval page opening: `{ query }` (the `/oauth/authorize` query string) → `{ handle, client, agent }` and a `__Host-oauth-consent-…` cookie that binds the handle to this browser. 400 `oauth_request_invalid` (with `details.redirect_to` only when the client and its exact redirect URI were validated), 400 `oauth_client_unverifiable`, 503 `oauth_unavailable` without `OAUTH_KV` |
| `POST /api/oauth/approve` | `{ handle, name, grants }` → `{ redirect_to }` (the app's redirect URI with `code`, `state`, `iss`). Name and grants are checked first, then the handle is used up |
| `POST /api/oauth/deny` | `{ handle }` → `{ redirect_to }` with `error=access_denied` |
| `GET /api/projects/:id/bounced`, `DELETE /api/projects/:id/bounced/:address` | Bounced addresses |
| `GET /api/push` | `{ available, missing, public_key?, subscriptions }`: whether push is configured (`missing` names settings, never values), the VAPID public key for `PushManager.subscribe`, and every device |
| `POST /api/push/subscriptions` | Add or update this device: `{ subscription: PushSubscription.toJSON(), old_endpoint?, label?, events?, hide_details? }` → 201 `{ subscription }`. 400 for an endpoint off the push-service allowlist or bad keys; 409 `push_unavailable` without a key; 409 past 20 devices |
| `PATCH, DELETE /api/push/subscriptions/:id` | Change `label`, `events` (`inbound`, `drafts`, `delivery`: booleans) or `hide_details`; remove the device |
| `POST /api/push/subscriptions/:id/test` | Send a test notification to that device: `{ delivered, removed, error }` |

### Finding messages

`GET /api/messages` and the MCP tool `list_messages` take the same two recipient searches:

- `q` (`query` in MCP): text anywhere in the subject, the From and To addresses, the preview, or
  `envelope_to`, the address a received message was delivered to.
- `to`: one whole address, ignoring case. Matches `envelope_to` or an entry of the To list, so it also
  finds mail whose To header names someone else (Bcc). `user@` does not match `user+tag@`. Anything
  that is not one address is a 400 (a tool error in MCP).

In a URL, write the `+` of a plus address as `%2B`: a bare `+` means a space, and is refused in `to`.
With curl, `-G --data-urlencode "to=signup+run1@example.com"` does it. Every message in a list or read
alone has `envelope_to` (null for outbound).

### Deleting messages

`DELETE /api/messages/:id`, `POST /api/messages/delete` and the MCP tool `delete_message`
(`src/services/deletion.ts`). There is no trash and no undo.

- **Who.** The owner, any message. An agent, any message of a project where it has `email_delete`,
  which is off by default and enough by itself (it does not need or give `email_read`). An agent that
  can see a message but not delete it gets 403; one that can do neither gets the same 404 as for an
  id that does not exist.
- **What.** Any direction and status except `sending` (409 `conflict`; settle one that is stuck with
  `resolve` first). A deleted draft is never sent.
- **What goes.** The row and its delivery events in D1, then the raw message, the body and the cached
  remote images in R2. If R2 fails after the row is gone, the call still succeeds and the keys left
  behind are logged; deleting the project removes them.
- **Bulk** answers per id (`not_found`, `forbidden` or `conflict`), and one refusal does not stop the
  others. Only an invalid list is a 400. The MCP tool takes one id or a list, and a list of which
  nothing was deleted is a tool error.
- **What stays.** The rest of a conversation keeps its `thread_id` and `in_reply_to`, which may then
  name a message that is gone. A reply draft whose original was deleted can be edited and sent, but
  goes out without `In-Reply-To`. A bounced address stays on the bounce list.
- **No tombstones.** If Cloudflare delivers a message again after it was deleted, it is stored again.
  A delivery event that arrives after its message was deleted is stored without a message; as for any
  event whose id matches nothing, it is first matched by sender, recipient and subject, so it can
  attach to another message sent in the 24 hours before it that has all three in common.

### Images in messages

All three image routes are owner only: an agent gets 403 even with `email_read`, and MCP has no
tool for them. Message visibility still goes through `visibleRow`.

**Image responses.** `Content-Type` comes from the sniffed bytes, never from the sender or the
host. The other headers: `X-Content-Type-Options: nosniff`, `Content-Disposition: inline;
filename="image.<ext>"` (a fixed name), `Cache-Control: private, max-age=86400, immutable`,
`Cross-Origin-Resource-Policy: same-origin` and `Content-Security-Policy: default-src 'none';
sandbox`. Opened directly in a tab, the response is inert. A request that the browser marks as started by another
site (`Sec-Fetch-Site` other than `same-origin` or `none`) gets 403 `cross_origin`.

**Embedded images at ingest.** New mail records its embedded raster images in the body JSON as
`inline: [{ cid, type, size }]`. The panel then asks only for those parts. Mail received before
this has no `inline` field, and the panel asks for every `cid:` the HTML names.

**Remote-image proxy** (`src/services/images.ts`, rules in `src/lib/images.ts`):

1. `url` must be an absolute http(s) URL of at most 2048 characters. The Worker reads the
   message's stored HTML with HTMLRewriter and builds the list of image URLs it uses: `<img>` `src`
   and every `srcset` candidate, the `background` attribute, and `url(...)` in `style` attributes
   and `<style>` blocks, at most 500. `url` must be on that list, compared as `URL.href`. The
   panel's copy of these rules is in `ui/src/components/messageHtml.ts`, and
   `test/fixtures/image-urls.json` runs through both test suites.
2. Each request, and each redirect, must pass `refusedImageUrl`: http or https; no user name or
   password; default ports only; no IPv6 literal; no IPv4 literal in a private, loopback,
   link-local, CGNAT, IETF (192.0.0.0/24), documentation (192.0.2.0/24, 198.51.100.0/24,
   203.0.113.0/24), benchmarking, multicast or reserved range; no `localhost`,
   `.local`, `.internal`, `.home.arpa`, `.lan`, `.home`, `.corp`, `.intranet` or `.localdomain`
   name; no single-label name.
3. The request carries `User-Agent: Mozilla/5.0 (compatible; image-proxy)`, `Accept: image/*`
   and nothing else: no cookie, no Authorization, no Referer. Redirects are followed by hand
   (`redirect: "manual"`), at most 3. One 8-second timeout covers every hop and the body.
4. The body is read up to 5 MB and the read stops beyond that. It must be PNG, JPEG, GIF or WebP by
   magic bytes; the declared type is ignored.
5. Each image is stored in R2 at `cache/<project id>/<message id>/<sha256 of the URL>`. A cached
   image is served without fetching. The same objects count the limits: 40 images or 25 MB per
   message, after which new images get 429 `image_limit`. Requests that run at the same moment can
   each pass the check, so a message can exceed the limit by at most the panel's 4 parallel
   requests. Deleting a message deletes its cached images, and deleting a project its `cache/` prefix.

**Why R2 and not the Cache API.** The Cache API is per data centre and cannot be cleared by
project. R2 keeps the image wherever the owner opens the message, and deleting a project removes
its images. Proxied images count against the bucket like mail does.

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
npx wrangler secret put CLOUDFLARE_API_TOKEN --config wrangler.local.jsonc   # paste the token when asked
```

This is Kite's own token, not the one wrangler deploys with (`docs/cloudflare-notes.md`,
"Deploying"). `npm run deploy` sets the variables from `.env`: `CLOUDFLARE_ACCOUNT_ID`,
`KITE_WORKER_NAME` (a Worker cannot read its own name, and rules name it; default `kite`) and
`KITE_EVENTS_QUEUE` (default `kite-email-events`). For `wrangler dev`, put them in `.dev.vars`.

## Panel

The web panel lives in `ui/` (React, Vite). `npm run build` builds it into `ui/dist` (run
`npm install` at the root once first; it installs `ui/` too). The Worker serves those files itself through the `ASSETS`
binding, with `run_worker_first` set, so every request reaches the Worker before any file is served:

- `/api/*` is the API and `/mcp` the agent endpoint; neither ever falls back to the panel.
- Every other path is the panel: GET and HEAD only (otherwise 405). The Worker verifies the Access
  token as it does for `/api` and answers a plain 401 page without one. Unknown paths get
  `index.html`, since the panel routes in the browser.
- Panel responses carry a strict Content-Security-Policy (see `src/panel.ts` for why each part
  is there), `X-Frame-Options: DENY`, `nosniff`, `no-referrer` and COOP. `index.html` is `no-cache`;
  hashed files under `/assets/` are cached as immutable.

- The installable-app files have fixed names (`PWA_FILES` in `src/panel.ts`): `/sw.js`,
  `/manifest.webmanifest`, `/favicon.svg`, and `/icons/` with `apple-touch-icon.png`,
  `icon-192.png`, `icon-512.png` and `icon-maskable-512.png`. Each has its own content type and
  `no-cache`, and a missing one is a 404, never `index.html`.
- **Images in messages.** The panel's `img-src` stays `'self' data:`. Images reach the message
  frame only as `data:` URLs that the panel fetched from the image routes above
  (`ui/README.md`, "Rendering message HTML").
- The only paths served without the Access check are those four icons (`PUBLIC_FILES`): exact
  match, GET and HEAD, always `image/png`. They match the owner's Access public path override
  `/icons/*`. Anything else under `/icons/` still needs a valid Access token. Tests pin the list.

## Push notifications

`src/lib/webpush.ts` implements Web Push with WebCrypto alone: RFC 8291 message encryption
(`aes128gcm`, RFC 8188), RFC 8292 VAPID (an ES256 JWT, reused per push service for up to 11 hours,
since Apple asks for at most one new token an hour), and the RFC 8030 `TTL`, `Urgency` and `Topic`
headers. `src/services/push.ts` stores devices (`push_subscriptions`, migration 0005) and sends.

- **Configuration.** `VAPID_PRIVATE_KEY` (secret: a P-256 private JWK; the public key is derived
  from it) and `VAPID_SUBJECT` (var: `mailto:` or `https:`). Without both, everything reports
  `available: false` and nothing is sent.
- **Triggers**, all best-effort, after the response (`ctx.waitUntil`), never able to throw into the
  caller:
  - inbound mail: only the run that stored a new row, and of the rows one message makes in a project
    (one per envelope recipient) only the earliest;
  - an agent's draft (not the owner's), in `createDraft`;
  - a sent message's status first moving to `bounced` or `failed` from `sent` or `delivered`. A
    repeated event, or `failed` then `bounced`, does not notify again. Send failures at send time are
    shown to whoever sent and do not notify.
- **Muted projects.** `projects.notifications_muted` (migration 0009, default off; owner only, by
  `PATCH /api/projects/:id`) makes `notify` return before any push service is contacted, for all three
  triggers and every device. Only push changes: mail is stored and listed, drafts wait for approval and
  delivery events are recorded as usual. Every project the API returns has the flag, and so does
  `list_projects` in MCP, where it is read-only. A device's test notification belongs to no project and is still sent.
- **Sending.** At most 20 devices per event, in parallel, 5-second timeout each, no redirects, response
  body never read. 404 or 410 deletes the device; anything else increments `failure_count` and keeps
  `last_error` (`HTTP 429`, `Timed out`). TTL: a day for mail and bounces, three days for drafts.
  Topic: the first 32 base64url characters of SHA-256 of the event kind and thread (mail) or message
  id, so an undelivered notification is replaced by a newer one for the same thread.
- **Endpoints** accepted: `https:` on the default port, no credentials, host `fcm.googleapis.com`,
  `updates.push.services.mozilla.com`, or a subdomain of `push.apple.com` or `notify.windows.com`.
  `p256dh` must be a 65-byte uncompressed P-256 point, `auth` 16 bytes.
- **Payload** (`PushPayload`): `{ v: 1, title, body, tag, open?: { view: "inbox" | "drafts" | "sent", id } }`,
  extracted text only, cut to 80 and 140 characters, control and bidi-override characters removed.
  With `hide_details` it carries no sender, subject, recipient or agent name.
- **Service worker** (`ui/public/sw.js`, no build step): `push` always calls `showNotification`;
  `notificationclick` focuses an open panel window and asks it to navigate, or opens a window. The
  path is built only from `open.view` and a UUID, and is checked again by the panel; `/` otherwise.
  `pushsubscriptionchange` subscribes again and posts `old_endpoint` so the device keeps its
  settings. There is no `fetch` handler and no cache.
- **No MCP tool.** Agents cannot list, add or trigger anything here.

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

Tools: `list_projects`, `list_messages`, `get_message`, `delete_message`, `list_templates`, `get_template`,
`save_template`, `delete_template`, `draft_email`, `update_draft`, `discard_draft`, `list_drafts`,
`send_email`. Every agent sees the same list; what a call may do is decided by the agent's grants,
and a refused call is a tool error naming the missing permission. Drafts go out only when the owner
approves them in the panel. Projects are named by id or domain. Transport details and the protocol
versions served are in `docs/mcp-notes.md`.

### Claude apps (OAuth)

Claude apps connect with only the URL; see README, "Connect a Claude app", and `docs/mcp-oauth.md`.
The routes:

| Path | Access | What it is |
| --- | --- | --- |
| `/mcp` | public | MCP. A 401 carries `WWW-Authenticate: Bearer realm="kite", resource_metadata="https://<host>/.well-known/oauth-protected-resource/mcp"` (plus `error="invalid_token"` when a credential was refused) |
| `/.well-known/oauth-protected-resource/mcp`, `/.well-known/oauth-protected-resource` | public | RFC 9728 metadata naming `https://<host>/mcp` and the issuer `https://<host>` |
| `/.well-known/oauth-authorization-server` | public | RFC 8414 metadata (library) |
| `/oauth/token` | public | Code exchange, refresh, RFC 7009 revocation (library) |
| `/oauth/register` | public | RFC 7591 registration (library), behind Kite's limits |
| `/oauth/authorize` | Access | The approval page (the panel), which calls `/api/oauth/*` |

Any other `/oauth/…` path is a 404 and never the panel.
