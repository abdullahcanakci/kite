# Cloudflare API notes

What Kite relies on, as read from developers.cloudflare.com on 2026-12-20. Email Sending is in
beta: re-check `developers.cloudflare.com/email-service/` before trusting a shape recorded here.

## Sending (`send_email` binding)

```ts
env.EMAIL.send({
  from: "billing@example.com" | { email, name },   // name is required in the object form
  to, cc, bcc,                                      // string | {email,name} | array; max 50 combined
  subject, html, text, replyTo,
  headers: { "In-Reply-To": "<id@domain>", References: "<id@domain>", "X-Anything": "…" },
  attachments: [{ content, filename, type, disposition: "attachment" | "inline", contentId? }],
}): Promise<{ messageId: string }>
```

- Errors are `Error` with a `.code`: `E_SENDER_NOT_VERIFIED`, `E_SENDER_DOMAIN_NOT_AVAILABLE`,
  `E_SENDER_DOMAIN_NOT_CONFIGURED`, `E_EMAIL_SENDING_NOT_READY`, `E_RECIPIENT_NOT_ALLOWED`,
  `E_RECIPIENT_PLAN_RESTRICTED`, `E_RECIPIENT_SUPPRESSED`, `E_RATE_LIMIT_EXCEEDED`,
  `E_DAILY_LIMIT_EXCEEDED`, `E_VALIDATION_ERROR`, `E_CONTENT_TOO_LARGE`, `E_DELIVERY_FAILED`,
  `E_HEADER_*`, and others. A malformed argument throws a `TypeError` without a code.
- Headers are an allowlist: `In-Reply-To`, `References`, `List-*`, `Auto-Submitted`, any `X-*`.
  `Message-ID`, `Date`, `Return-Path`, `Content-Type` cannot be set. `From`, `To`, `Subject`,
  `Reply-To` must go through the fields. One disallowed header rejects the whole send.
- Limits: 25 MiB a message, 998-character subject, 32 attachments.
- Whether the returned `messageId` equals the `Message-ID` header or the id in delivery events is
  not documented. To verify on a real account.
- The sender must be on a domain onboarded for Email Sending. One unrestricted binding can send
  for several domains (inferred: the binding has no domain field).

## Delivery events

Published as event subscriptions to a Queue, one subscription per sending domain, all of which
can point at the same queue:

```
wrangler queues subscription create <QUEUE> --source email.sending --events <EVENTS> \
  --zone-id <ZONE_ID> --domain <SENDING_DOMAIN>
```

Event `type` is `cf.email.sending.message.<delivered|deferred|bounced|failed|rejected|complained>`.
One event per recipient. The only timestamp is `metadata.eventTimestamp`.

```json
{ "type": "cf.email.sending.message.bounced",
  "source": { "type": "email.sending", "zoneId": "…", "domain": "example.com" },
  "payload": { "eventId": "…", "messageId": "…", "sender": "noreply@example.com",
    "recipient": "user@example.net", "subject": "Welcome", "terminal": true,
    "delivery": { "status": "bounced", "provider": "external_smtp", "smtpStatusCode": "550",
      "smtpEnhancedStatusCode": "5.1.1", "smtpResponse": "550 5.1.1 User unknown" },
    "bounce": { "type": "hard", "classification": "permanent_failure", "reason": "550 5.1.1 User unknown" } },
  "metadata": { "eventSubscriptionId": "…", "eventSchemaVersion": 1, "eventTimestamp": "2026-06-01T02:48:57.132Z" } }
```

- `deferred`: `terminal: false`, `bounce.type: "soft"`. `failed`: `failure.reason`.
  `rejected`: `rejection: { reason, party, detail }`. `complained`: `complaint.type`.
- Open question: the docs say events are published for messages sent "to verified destination
  addresses". If that is literal, bounces for ordinary recipients would not arrive. To verify.

## Receiving (`email()` handler)

```ts
message.from; message.to;          // envelope addresses
message.headers; message.raw;      // raw is a single-use stream
message.rawSize;
message.setReject(reason);         // permanent rejection
await message.forward(rcptTo);     // destination must be a verified address
```

- Runs once per envelope recipient. A thrown error makes the sender retry, and a retry can re-run
  recipients that already succeeded: deduplicate on `Message-ID` plus recipient.
- 25 MiB inbound. 200 routing rules a domain.
- Do not trust `headers.get("authentication-results")` for authentication decisions.

## DNS records (the DNS check)

Read on 2026-12-20. The Email Routing pages Kite's task pointed at now redirect into the Email Service
docs: `developers.cloudflare.com/email-routing/setup/email-routing-dns-records/` lands on
**[domains]** = `https://developers.cloudflare.com/email-service/configuration/domains/`, and
`/email-routing/postmaster/` on **[postmaster]** =
`https://developers.cloudflare.com/email-service/reference/postmaster/`.

What `src/services/dns.ts` checks, and where each record comes from:

| Key | Lookup | Documented value | Source | Kite's rule |
| --- | --- | --- | --- | --- |
| `receiving_mx` | `MX <domain>` | `route1/route2/route3.mx.cloudflare.net`, "Priority: Assigned automatically by Cloudflare" | [domains] Routing records | every MX host ends in `.mx.cloudflare.net` |
| `receiving_spf` | `TXT <domain>` | `v=spf1 include:_spf.mx.cloudflare.net ~all` | [domains] Routing records; [postmaster] "MX and SPF records" | exactly one `v=spf1` record, with the term `include:_spf.mx.cloudflare.net` |
| `receiving_dkim` | `TXT cf2024-1._domainkey.<domain>` | `v=DKIM1; h=sha256; k=rsa; p=<key>` ("selector provided by Cloudflare") | [domains] Routing records; [postmaster] "DKIM signature" | a `v=DKIM1` record with a non-empty `p=` |
| `sending_mx` | `MX cf-bounce.<domain>` | `route1/route2/route3.mx.cloudflare.net` | [domains] Sending records | as `receiving_mx` |
| `sending_spf` | `TXT cf-bounce.<domain>` | `v=spf1 include:_spf.mx.cloudflare.net ~all` | [domains] Sending records | as `receiving_spf` |
| `sending_dkim` | `TXT cf-bounce._domainkey.<domain>` | `v=DKIM1; h=sha256; k=rsa; p=<key>` ("selector managed by Cloudflare") | [domains] Sending records; [postmaster] | as `receiving_dkim` |
| `sending_dmarc` | `TXT _dmarc.<domain>` | `v=DMARC1; p=reject;`, added "only if the domain has no DMARC record"; not locked, the owner may change or delete it | [domains] Sending records | exactly one `v=DMARC1` record; any policy |

- **MX hosts.** [domains] lists `route1`–`route3.mx.cloudflare.net`; [postmaster] says Email Routing
  "announces multiple MX servers under the `*.mx.cloudflare.net` zone" and shows other host names
  (`amir.mx.cloudflare.net` and others). So Kite accepts any host under `.mx.cloudflare.net` and
  calls anything else "wrong" ([domains]: "Email Routing requires Cloudflare MX records ... Cannot use
  Email Routing with external mail servers").
- **The DKIM selectors are fixed names** ([domains]: "Email Routing uses its own DKIM selector
  (`cf2024-1._domainkey`) ... distinct from the sending DKIM selector (`cf-bounce._domainkey`)"). The
  key differs per domain, so Kite checks only that a key is published, not that it is the right one.
- **More than one SPF record is "wrong"** ([domains] troubleshooting: "Ensure only one SPF record
  exists"). Two DMARC records are "wrong" too: RFC 7489 6.6.3 says a receiver then applies no policy.
- **Which records gate the status.** Receiving is "working" when the apex MX and SPF are ok; sending
  when the `cf-bounce` MX, SPF and DKIM are ok. Any of those missing or wrong is "broken". DMARC and the
  routing DKIM key are shown with their own status but do not change the project's status: DMARC is
  the owner's policy (Cloudflare leaves an existing one alone, and it can be edited or deleted), and
  the routing DKIM key signs forwarded mail, which receiving into Kite does not depend on. That split
  is Kite's choice, not Cloudflare's.
- **Cannot be checked from DNS:** whether Email Routing is enabled and its rules deliver to this
  Worker; whether the domain is onboarded and verified for Email Sending (both live in Cloudflare's
  settings, which need an API token Kite does not use); whether a published DKIM key is the right one;
  SPF terms nested in another include. Receiving is proven by a test message arriving.
- Propagation: [domains] says to "Wait 5-15 minutes for DNS propagation" after onboarding. The
  resolver also caches answers up to their TTL.

### DNS-over-HTTPS (JSON)

Read from `https://developers.cloudflare.com/1.1.1.1/encryption/dns-over-https/make-api-requests/dns-json/`
on 2026-12-20.

- `GET https://cloudflare-dns.com/dns-query?name=<name>&type=<type>` with `Accept: application/dns-json`.
  `type` is a name or number (default `A`).
- Response: `Status` (the DNS RCODE), `Answer[]` with `name`, `type` (number), `TTL`, `data`. An
  invalid request gets HTTP 400 with `{ "error": "..." }`. The page cautions that the JSON format has no
  RFC and "might be different between providers" and may change.
- Kite treats Status 0 (NOERROR) and 3 (NXDOMAIN) as answers, keeps only `Answer` rows of the asked type
  (15 MX, 16 TXT; a CNAME on the way is its own row), and treats any other Status, a non-200, bad JSON
  or a timeout (3 s, one retry on a network error or a 5xx) as a failed lookup: that record is
  "unknown", never "missing".
- **Observed, not documented** (curl against the resolver, 2026-12-20, for `example.com`):
  - TXT `data` comes wrapped in double quotes (`"\"v=spf1 -all\""`). Not seen here but expected from
    the DNS format: a value over 255 bytes (a DKIM key) comes as several quoted strings, which Kite
    joins without spaces (RFC 7208 3.3). Tests cover it with made-up data.
  - Names in `Answer` may or may not carry a trailing dot (the docs' example has one; the live answer
    did not).
  - A name with no records of the type answered `Status: 0` with no `Answer` field at all.
  - `example.com` publishes a null MX, `0 .` (RFC 7505), which Kite reports as "wrong".

## Setup automation (REST API)

Used by `src/services/setup.ts` and `src/services/routing.ts` through `src/lib/cloudflare.ts`
(base `https://api.cloudflare.com/client/v4`, Bearer token, envelope `{ success, errors[], result,
result_info }`). Re-checked on 2026-12-20 against the API reference pages, the Email Service domains and
event-subscriptions pages and the Workers and API limits pages
(`developers.cloudflare.com/api/<path>/index.md`, which carry a future-dated `version:
"2027-04-01.air"` header) and against wrangler 4.176.0's bundled source. Nothing here has been
called on a real account. Labels: **DOCUMENTED** (Cloudflare docs or API reference), **SOURCE**
(wrangler's code, not docs), **INFERRED** (our reading).

| Step | Calls | Label |
| --- | --- | --- |
| Zones | `GET /zones?name=&account.id=` and paginated `GET /zones?account.id=&page=&per_page=50`; `result[]` id, name, status; `result_info.total_pages` | DOCUMENTED |
| Routing status | `GET /zones/{zone}/email/routing`: `enabled`, `status` (`ready`, `unconfigured`, `misconfigured`, `misconfigured/locked`, `unlocked`) | DOCUMENTED |
| Turn routing on | `POST /zones/{zone}/email/routing/dns` `{ name }`: "Add and lock the necessary MX and SPF records" | DOCUMENTED. Wrangler calls `/email/routing/enable` instead (SOURCE); Kite uses the documented path |
| Foreign MX | Error `2008` "Non-Cloudflare MX records exist" | DOCUMENTED on the Email Service domains page only; the API reference documents only a 403. Kite decides `needs_action` from public DNS before asking; any refusal of the enable call is `failed` with Cloudflare's message (2008 only selects the hint) |
| List rules | `GET /zones/{zone}/email/routing/rules?page=&per_page=50` | DOCUMENTED (`api/email-routing/rules/methods/list-account/`); permission named `Email Routing Account Rules Read`, absent from the permissions page. Used only to look for existing rules before creating one; stored rules are read by id |
| Create / get / delete rule | `POST /zones/{zone}/email/routing/rules`, `GET`/`DELETE .../rules/{id}`; body `{ name, enabled, matchers: [{ type: "literal", field: "to", value }], actions: [{ type: "worker", value: [script] }] }`; id is `id` (`tag` deprecated) | DOCUMENTED |
| Worker action value | The Worker's script name | SOURCE (wrangler `ruleShapeForTarget`) and an example in the plan-account-rules reference (`value: ["my-worker"]`); not stated in the field docs |
| Catch-all | `GET`/`PUT /zones/{zone}/email/routing/rules/catch_all`, matchers `[{ type: "all" }]`; cannot be created or deleted | DOCUMENTED (`api/email-routing/rules/catch-all/methods/get/` and `.../update/`; the `.../subresources/catch_alls/...` paths are 404). The reset body `{ enabled: false, actions: [{ type: "drop" }], matchers: [{ type: "all" }], name: "" }` is wrangler's (SOURCE) |
| Sending domain | `GET`/`POST /zones/{zone}/email/sending/subdomains` (`{ name }`; id is `tag`), `GET .../{tag}`, `GET .../{tag}/dns/status` (`status`: `ready`, `unconfigured`, `unlocked`, `misconfigured`; `errors[].code` such as `mx.foreign`) | DOCUMENTED. That create adds the DNS records is INFERRED; the apex as `name` is SOURCE |
| Queue id | `GET /accounts/{account}/queues?name=`: `queue_id`, `queue_name` | DOCUMENTED |
| Event subscription | `GET`/`POST /accounts/{account}/event_subscriptions/subscriptions` (list filters by `queue_id`), `GET .../{id}`; `destination: { type: "queues.queue", queue_id }` | DOCUMENTED |
| `email.sending` source | `{ type: "email.sending", zone_id, domain }` | SOURCE only (wrangler 4.176.0); not in the reference's source union |
| Event names | `message.delivered`, `.deferred`, `.bounced`, `.failed`, `.rejected`, `.complained` | DOCUMENTED names; that `events` takes this short form is INFERRED |

Limits that shape the code (DOCUMENTED, Workers limits and API limits pages, 2026-12-20): a Worker on
the Free plan may make 50 subrequests per request (10,000 on Paid), and D1 queries count as
subrequests as well as fetches. Setup therefore tries at most 8 addresses' rules per run and skips
D1 writes that change nothing. The API allows 1200 requests per 5 minutes per token.

### To verify on a real account

- First: the event subscription body with `source.type: "email.sending"` is accepted (the least
  certain call; a failure is a `failed` step whose hint gives the dashboard and wrangler alternative),
  that `events` takes the short names, and whether events arrive for ordinary recipients (see
  "Delivery events").
- Turning Email Routing on through `POST .../email/routing/dns` works with a token that has Zone
  Settings: Edit, and a domain with foreign MX is refused with code `2008` and no change.
- Listing rules: which permission it really needs (`Email Routing Account Rules Read` is not on the
  permissions page). Without it the rules step fails and creates nothing.
- A rule created with `actions: [{ type: "worker", value: ["<script name>"] }]` delivers to the Worker
  (compare with one `GET` of a rule made in the dashboard).
- The catch-all `PUT` with a worker action, and the reset body, behave as wrangler assumes.
- `POST .../email/sending/subdomains` with the zone apex as `name` onboards the apex and adds its
  records; the id comes back as `tag`.
- Whether a Worker can call `api.cloudflare.com` at all (nothing found against it; error 1024 is for
  Cloudflare-owned IPs in general).

## Local development and tests

- `wrangler dev`: POST a raw message (with a `Message-ID`) to
  `http://localhost:8787/cdn-cgi/local/email?from=…&to=…` to run the `email()` handler.
- Locally `send_email` sends nothing: it logs the message and writes it to a temp file.
- Tests use `@cloudflare/vitest-plugin`. There is no helper to invoke `email()`; call the handler
  with a constructed message (`test/mail.ts` fakes `ForwardableEmailMessage`). Queues:
  `createMessageBatch` and `getQueueResult`.
- Observed in the test runtime on 2026-12-20 (local simulator only, not production behaviour):
  - `env.EMAIL.send({...})` returns `{ messageId: "<random@sender-domain>" }`, shaped like a
    Message-ID header. Kite stores it as `provider_id` and, when it has that shape, as
    `header_message_id` so replies thread. Whether production returns the same shape is unverified.
  - The simulator accepted a `Message-ID` header, so it does not enforce the header allowlist.
    Tests cannot catch a disallowed header; Kite only ever sets `In-Reply-To` and `References`.
  - It validates recipients (a send with none throws a `TypeError`).
  - `vi.spyOn(env.EMAIL, "send")` works for observing or replacing sends.
- API tests call `worker.fetch(request, { ...env, ACCESS_TEAM_DOMAIN, ACCESS_AUD, ACCESS_JWKS }, ctx)`
  (`test/api-helpers.ts`): the spread keeps the real D1, R2 and `send_email` bindings, and the
  Access variables point at an RSA key pair generated in the test. Nothing is set in
  `vitest.config.ts`, so each test can choose its own variables (2026-12-20).
- D1 refuses a `LIKE` pattern past a small length ("LIKE or GLOB pattern too complex", seen with a
  300-character pattern on 2026-12-20). Text search uses `instr(lower(col), lower(?))` instead.

## Keeping ids out of this repository

- `account_id` can come from `CLOUDFLARE_ACCOUNT_ID`.
- D1 `database_id`: Wrangler's automatic provisioning lets a binding omit the id, but on deploy it
  creates the resource and writes the id back into the config file. Do not commit that change.

## Static assets (the panel)

Read from developers.cloudflare.com/workers/static-assets/ (binding, routing/worker-script,
routing/single-page-application, routing/advanced/html-handling, headers) on 2026-12-20, with
Wrangler 4.176 and `@cloudflare/vitest-plugin` 1.13.

```jsonc
"assets": { "directory": "./ui/dist", "binding": "ASSETS",
            "not_found_handling": "single-page-application", "run_worker_first": true }
```

- **Documented:** `run_worker_first: true` "will unconditionally invoke your Worker script"
  (static-assets/binding). The single-page-application page says that with a compatibility date of
  2025-04-01 or later (ours is later) *navigation requests* (`Sec-Fetch-Mode: navigate`) do not
  invoke the Worker when `not_found_handling` is set, and then: "If you wish to run the Worker script
  ahead of serving static assets (e.g. to log requests, or perform some authentication checks), you
  can additionally configure the `assets.run_worker_first` setting. This will retain your
  `assets.not_found_handling` behavior when no other asset matches, while still allowing you to
  control access to your application with your Worker script." Its routing flowchart checks the
  `run_worker_first` match first; the navigation check comes later, only for requests that matched
  no `run_worker_first` path.
- **Seen locally** (`wrangler dev`, Wrangler 4.176): a request with `Sec-Fetch-Mode: navigate` for
  a deep link reached the Worker and came back with the Worker's headers; without Access it got
  the 401 page.
- **Inferred:** that production routing matches the flowchart and local Wrangler. See "To verify on a
  real deploy" below.
- `env.ASSETS.fetch(request)` applies `html_handling` and `not_found_handling`. Only the pathname
  matters (any hostname works). With `single-page-application`, a path that matches no file gets
  `/index.html` with 200 (documented). **Seen locally, not documented:** this did not depend on
  `Sec-Fetch-Mode` or `Accept`; a missing `/assets/x.js` also gets index.html; HEAD answers 200
  with no body and POST answers 405; `/index.html` answered 200 locally, although the html_handling
  page lists a 307 to `/` for it in production. The Worker passes the request through as it is, so
  either answer is fine.
- Default asset headers (documented): `Cache-Control: public, max-age=0, must-revalidate` and
  `ETag`. `_headers` rules "are not applied to responses generated by your Worker code"; whether
  that covers `ASSETS.fetch` responses is not stated, so Kite keeps no `_headers` file. It copies
  each response and sets its security and cache headers in `src/panel.ts`, which the tests check.
- Seen locally, not documented: `wrangler dev` and `wrangler deploy` (`--dry-run` too) stop with an error when the assets directory
  does not exist, which is why `npm run dev` builds the panel first when `ui/dist` is missing.
- Tests (read from the plugin's source, 1.13): the vitest plugin builds the ASSETS binding from
  wrangler.jsonc, without checking that the directory exists. `miniflare.assets.directory` in `vitest.config.ts` overrides only the
  directory (it is merged over the config's `assets`), so tests serve `test/fixtures/panel` with the
  same SPA and worker-first settings. Neither `SELF` nor `exports.default.fetch` passes through the
  asset router (both answered 401 with `run_worker_first` true or false), so a test pins the parsed
  `assets` config instead (`TEST_ASSETS_CONFIG`).

### CSP and the message iframe

Read from the HTML standard and CSP3 on 2026-12-20; checked in Chromium 159, not in Firefox or Safari.

- An `about:srcdoc` document's policy container is "a clone of" its parent's (HTML, "determining
  navigation params policy container"). There is no exception for sandboxed frames, so the
  panel's CSP applies inside the message frame on top of the frame's own meta policy. In Chromium,
  removing `'unsafe-inline'` from the panel's `style-src` turned the message's `<style>` and
  `style=""` off.
- In the specs a srcdoc navigation is not fetched, so `frame-src` is never consulted for it.
  Chromium agrees: it rendered the frame under `frame-src 'none'`, `'self'` and with no frame-src.
  The panel uses `frame-src 'self'`. `about:` is left out: whether it is a valid source for
  srcdoc is unsettled. `frame-ancestors` returns "Allowed" for local URLs (CSP3 6.4.2.1), so the
  panel's `frame-ancestors 'none'` does not block its own srcdoc frame.
- 'self' in the inherited copy refers to the panel's origin (CSP3 self-origin). The frame's own meta
  policy (`default-src 'none'`) forbids loading anything from it anyway.
- `cid:` images are not in the panel's `img-src`: the panel does not resolve them.

### To verify on a real deploy

- A navigation request (open a deep link in a fresh browser session) to the panel reaches the
  Worker: without an Access session Cloudflare Access sends you to sign in; with a request that gets
  past Access but carries no valid `Cf-Access-Jwt-Assertion`, the Worker's 401 page appears, never the
  panel shell. Check also that panel responses carry the CSP header (it comes only from the Worker).
- `GET /assets/<hashed file>` without a valid token is a 401.
- In Firefox and Safari: a message with inline styles and a data: image renders inside the panel's
  sandboxed srcdoc frame under the panel's CSP.

