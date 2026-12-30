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

### Subaddressing (added 2026-12-30)

DOCUMENTED, "Subaddressing" on
`developers.cloudflare.com/email-routing/setup/email-routing-addresses/`:

- "Email Routing supports subaddressing, also known as plus addressing, as defined in RFC 5233."
- It is enabled in the dashboard at Compute > Email Service > Email Routing > Settings.
- Once enabled, `user+detail@example.com` is matched by the rule for `user@example.com`, and the
  `+detail` part "is preserved in `message.to`". A rule for `user+detail@example.com` itself takes
  precedence.

DOCUMENTED, the API reference (`api/email-routing/settings/methods/get/` and `.../edit/`) and
Cloudflare's published OpenAPI schema: the zone's settings have a boolean `support_subaddress`,
"Whether subaddressing (plus-addressing) is honored when matching incoming mail against routing
rules." `GET /zones/{zone}/email/routing` returns it and `PATCH` (or `PUT`) on the same path accepts
it. Kite's setup automation neither reads nor sets it: turning it on is a manual step.

Not documented:

- Whether it is on or off by default.
- What happens while it is off. Read literally, a plus address then matches no named rule: it goes
  to the catch-all if one is enabled, and is rejected otherwise (INFERRED).

None of this has been verified on a real account. Kite's own lookup (`routeFor` in
`src/services/projects.ts`) follows the same order whatever the setting: exact address, address
without the tag, catch-all. The setting only decides whether Cloudflare hands the message to Kite.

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

**Status, 2026-12-20:** the first real deployment ran the setup automation with an API token and the owner reported every step working, including delivery events for ordinary recipients and the catch-all rule. The list below is kept as the record of what was uncertain beforehand; none of it was inspected item by item.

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

## D1 behaviour that deleting messages relies on

Read on 2026-12-30 (d1/sql-api/foreign-keys, d1/platform/limits, workers/platform/limits). DOCUMENTED:

- D1 enforces foreign keys "by default", as with `PRAGMA foreign_keys = on`, and a query cannot turn
  that off. So `ON DELETE CASCADE` removes a message's `delivery_events`. The test runtime does the same.
- At most 100 bound parameters per query. Bulk delete passes its ids as one JSON parameter read with
  `json_each`.
- Subrequests to Cloudflare services (R2, D1): 1,000 per invocation on Free, apart from the 50 for
  other requests; D1 queries 1,000 on Free. (On 2026-12-20 this file read the 50 as covering D1 too.)
  A bulk delete of 100 makes about 100 R2 calls, to look for each message's cached images.

## Deploying (`scripts/deploy.mjs`)

Researched on 2026-12-20 for `npm run deploy`, against developers.cloudflare.com (the `index.md`
form of each page: workers/wrangler/configuration, workers/configuration/routing/custom-domains,
workers/wrangler/system-environment-variables, workers/configuration/cloudflare-access,
cloudflare-one/access-controls/applications/http-apps/self-hosted-public-app, queues/platform/pricing,
email-service, email-service/platform/pricing, email-service/get-started/send-emails,
workers/ci-cd/external-cicd/github-actions, fundamentals/api/reference/template), the installed
wrangler 4.176.0's `--help`, and its bundled source (`node_modules/wrangler/wrangler-dist/cli.js`).
Nothing here has run against a real account. Labels: **DOCUMENTED** (Cloudflare docs or `--help`),
**SOURCE** (wrangler 4.176.0's code, which can change in any release), **SEEN LOCALLY** (run here,
without an account), **INFERRED** (our reading).

### Config file

- `routes: [{ pattern: "mail.example.com", custom_domain: true }]` makes the host a Custom Domain:
  Cloudflare creates the DNS record and a certificate, and the Worker is the origin. Needs an
  active zone in the account; the pattern is a bare host (no path, no wildcard: "Custom Domains do
  not support wildcard DNS records"); "You cannot create a Custom Domain on a hostname with an
  existing CNAME DNS record". DOCUMENTED.
- On deploy wrangler asks before taking over a host that already has a DNS record or belongs to
  another Worker, **but only when stdout is a terminal**; otherwise it sets
  `override_existing_dns_record` and `override_existing_origin` and takes it over silently. The
  changeset is sent with `replace_state=true`, so Custom Domains not in the config are removed from
  this Worker. SOURCE (`publishCustomDomains`). The deploy script therefore runs wrangler with the
  terminal attached.
- `workers_dev` defaults to `false` when the config has `routes`, else `true`. `preview_urls`: "If
  omitted, Wrangler does not change an existing setting." DOCUMENTED. Each deploy POSTs both
  values to the Worker's subdomain endpoint, so `false` turns off a workers.dev route that was on.
  SOURCE (`subdomainDeploy`). Kite sets both to `false` in the template and the generated config:
  the Access application guards the custom host only, not workers.dev or preview URLs (INFERRED from
  the Access docs, which protect a hostname or path).
- `vars`: "If you change your environment variables in the Cloudflare dashboard, Wrangler will
  override them the next time you deploy", unless `keep_vars = true`; `--keep-vars` says "secrets
  are never deleted by deployments". DOCUMENTED. Kite keeps the default (`keep_vars` unset): the
  generated config is the source of truth for vars, and the setup token is a secret, so a deploy
  never removes it. "Deploying a variable with the same name as an existing secret does not fail.
  The variable replaces the secret, and the secret is deleted." DOCUMENTED (workers/configuration/
  secrets). So no var may be named `CLOUDFLARE_API_TOKEN`: the generator refuses token-like var
  names, and a test checks it.
- Paths: `assets.directory` "must be a path relative to your Wrangler configuration file";
  `migrations_pattern` is relative to the config file. DOCUMENTED. The docs do not say it for `main`
  or `migrations_dir`. SEEN LOCALLY (wrangler 4.176.0): with the config copied into a subfolder,
  `deploy --dry-run` looked for `main` and `assets.directory`, and `d1 migrations list --local` for
  `migrations_dir`, under that subfolder; all three resolve relative to the config file. The
  generated `wrangler.local.jsonc` sits next to `wrangler.jsonc`, so the template's paths work
  unchanged (`deploy --dry-run --config wrangler.local.jsonc` read `ui/dist` and bundled
  `src/index.ts`).
- `--config <file>` (`-c`) selects the config file for every command, including `d1 migrations
  apply`, `queues` and `secret put`. DOCUMENTED (`--help`).
- The top-level `addresses` key lets wrangler manage Email Routing rules for the Worker on each
  deploy. DOCUMENTED. Kite does not use it (it creates rules through the API, per address); with
  the key absent wrangler does nothing to Email Routing. SOURCE (`applyEmailRoutingAddresses`
  returns when `addresses` is undefined). Using both would give the rules two managers that undo
  each other's changes.
- The docs show `send_email` with `"remote": true`; Kite's binding leaves it out, so `wrangler dev`
  keeps simulating sends locally (logged, written to a temp file) instead of possibly sending real
  mail. INFERRED: what `remote` changes in local dev is not checked here.

### Automatic provisioning

- DOCUMENTED: bindings without ids are created on deploy, "for the following resources: KV, R2, D1,
  ... and Queues", named after the Worker unless a name is given, and "their IDs will be written back
  to your configuration file". On by default in 4.176.0 (`--experimental-provision`, hidden, default
  `true`; SOURCE).
- **D1 with `database_name` and no `database_id`**: wrangler looks the name up and uses an existing
  database of that name; only if there is none does it create one with that name. A config with any
  `database_id` set skips provisioning. SOURCE (`D1Handler.isConnectedToExistingResource`,
  `isFullySpecified`). So the generated config drops the template's placeholder id, and a re-run
  finds the same database by name even if the id was never written back.
- **R2 with `bucket_name`**: uses the bucket if it exists, else creates it. SOURCE.
- **KV without `id`** (the `OAUTH_KV` binding, added 2026-12-20 for connected Claude apps):
  - There is no lookup by name: `KVHandler` has no `name`, and only `isFullySpecified() =
    !!binding.id`. SOURCE.
  - Instead, it **inherits** the namespace from the deployed Worker's current binding of the same
    name (`canInherit`, from the Worker's settings).
  - When there is nothing to inherit (the first deploy that has the binding, even on a Worker
    that already exists), it creates a namespace named `<worker>-<binding, lower case, - for _>`:
    `kite-oauth-kv`. `--experimental-auto-create` defaults to `true`, so there is no prompt. SOURCE
    (`runProvisioningFlow`, `autoProvisionedResourceName`).
  - Re-deploys keep using the same namespace without an id. The generator keeps a written-back id
    (32 hex characters) anyway.
  - If a namespace of that name already exists, wrangler stops with its "already exists" recovery
    message, and the owner sets that namespace's id on the binding in `wrangler.local.jsonc` (the generator keeps it). This happens when an
    earlier deploy created it but the upload failed. SOURCE (`explainResourceNameError`).
    INFERRED: rare.
  - SEEN LOCALLY: `wrangler deploy --dry-run` and the Vitest pool both accept the id-less binding,
    and local runs get a local namespace.
- **Write-back** happens only when wrangler is interactive and not in CI, and only in a run that
  provisioned something. SOURCE (`provisionBindings`). The script keeps a written-back D1 id when it
  regenerates the file, but does not depend on it.
- **Queues: only producers are provisioned** (`config.queues.producers`). Kite only consumes; a
  consumer whose queue does not exist makes the deploy fail with `Queue "<name>" does not exist. To
  create it, run: ...`. SOURCE (`ensureQueuesExistByConfig`). The docs' "Queues" is narrower than it
  reads. Hence the script's own step: `wrangler queues info <name>` (fails with that same "does not
  exist" message when missing; SOURCE, `getQueue`), then `wrangler queues create <name>`.
- `wrangler d1 migrations apply DB --remote` needs only the binding or name in the config: with no
  `database_id` it looks the database up by `database_name`. SOURCE (`getDatabaseByNameOrBinding`).
  It asks for confirmation, skipped when non-interactive; declining returns exit code 0 without
  applying. SOURCE. A failed migration is rolled back. DOCUMENTED (`--help`).

**Order: deploy, then migrate.** On a first deploy the database does not exist until the deploy
provisions it, so migrations cannot run first. Cost: for a few seconds the new Worker can run
against the old schema (or, on the first deploy, none); on a first deploy nothing routes mail or
traffic to it yet, and on an update the migrations are applied right after. If the migrate step
fails, re-run it alone (`npx wrangler d1 migrations apply DB --remote --config
wrangler.local.jsonc`) or the whole `npm run deploy`. INFERRED trade-off, our choice.

### Compatibility flag `global_fetch_strictly_public` (added 2026-12-20)

- Set in `wrangler.jsonc`. The OAuth library requires it before it fetches a Client ID Metadata
  Document, and does not advertise CIMD without it. DOCUMENTED (library README) and SOURCE
  (`Cloudflare.compatibilityFlags.global_fetch_strictly_public`).
- It makes `fetch()` go to the public internet even for hosts on the Worker's own zone, so a
  client-supplied URL cannot reach an origin behind it.
- Kite's own outbound fetches all go to public hosts: the Cloudflare API, DNS-over-HTTPS and the
  push services. INFERRED: unaffected. The full test suite passes with the flag on.

### Authentication

- Wrangler authenticates with `wrangler login` (OAuth in a browser; its default scopes include
  `workers_scripts:write`, `workers_routes:write`, `d1:write`, `queues:write`, `zone:read`,
  `ssl_certs:write`; SOURCE) or with `CLOUDFLARE_API_TOKEN` (+ `CLOUDFLARE_ACCOUNT_ID`) from the
  environment. DOCUMENTED.
- **Wrangler reads `.env` itself**: "Create an `.env` file in your project directory ... This is the
  recommended way to set these variables". DOCUMENTED. Before every command it loads `.env` and
  `.env.local` from the current directory into its own environment; values already in the shell
  win. SOURCE. So `CLOUDFLARE_ACCOUNT_ID` in Kite's `.env` reaches every wrangler command, and so would
  a `CLOUDFLARE_API_TOKEN` written there.
- **`wrangler dev` also loads `.env` into the local Worker** when there is no `.dev.vars`
  ("During local development, the values in `.env` files are also loaded into the `env` object",
  DOCUMENTED), unless `CLOUDFLARE_LOAD_DEV_VARS_FROM_DOT_ENV` is `false` (SOURCE). SEEN LOCALLY:
  without that line `wrangler dev` listed `KITE_HOSTNAME`, `ACCESS_*` and `CLOUDFLARE_ACCOUNT_ID`
  from `.env` as local secrets; with `CLOUDFLARE_LOAD_DEV_VARS_FROM_DOT_ENV=false` in `.env` itself it
  listed none. `.env.example` carries the line, `deploy:check` and `deploy:config` refuse a `.env`
  without it, and
  `vitest.config.ts` sets it in `process.env`, because `@cloudflare/vitest-plugin` loaded `.env` into
  the test Worker too (SEEN LOCALLY: a setup test failed with a `.env` present) and does not read the
  line from the file.
- `wrangler whoami --json` "Exits with a non-zero status if not authenticated" (DOCUMENTED,
  `--help`); prints only `{ loggedIn, authType, email, accounts: [{ id, name }], ... }`, with the
  banner off for `--json` (SOURCE). Never run here (it would contact Cloudflare); the check's
  logged-in, not-logged-in, wrong-account and unreadable-output paths are covered by tests with a
  fake runner.
- **Two different tokens.** The *deploy token* is wrangler's (`CLOUDFLARE_API_TOKEN` in your shell
  or `.env`, or none with `wrangler login`). *Kite's setup token* is a Worker secret named
  `CLOUDFLARE_API_TOKEN`, set with `wrangler secret put`, that the running Worker uses for domain
  setup ("Setup automation" above). Same name, different places and permissions; never reuse one as
  the other. The deploy token is never put in the generated config.
- Deploy token permissions. The "Edit Cloudflare Workers" template is Workers Routes Write (zone),
  Workers Scripts Write, Workers KV Storage Write, Workers Tail Read, Workers R2 Storage Write,
  Account Settings Read (account), User Details Read, User Memberships Read (user). DOCUMENTED. It has
  no D1 or Queues permission, so add **D1: Edit** and **Queues: Edit** (INFERRED from the resources
  Kite uses). Whether the template's zone permissions are enough to create a Custom Domain (DNS
  record, certificate) is not documented: to verify. A 403 while checking resources only makes
  wrangler skip provisioning with a warning, and the deploy fails later (SOURCE). `wrangler login`
  avoids all of this and is what the README recommends.

### Plans and products

- Email Routing and Email Sending are on Workers Free and Paid; "On the Workers Free plan, Email
  Sending sends only to verified destination addresses in your account. Sending to any other
  recipient requires the Workers Paid plan." Paid includes 3,000 emails a month, then $0.35 per
  1,000. Email Sending is in beta. DOCUMENTED. "You must be using Cloudflare DNS to use Email
  Service." DOCUMENTED.
- Queues are on Workers Free (10,000 operations a day, 24 h retention) and Paid. DOCUMENTED.
- Workers Free allows 50 subrequests per request (Paid 10,000), which limits setup automation
  ("Setup automation" above). DOCUMENTED.
- So Kite runs on Workers Free for receiving and for sending to your own verified addresses;
  sending to anyone else needs Workers Paid. INFERRED from the above.
- The `send_email` binding needs nothing at deploy time; a sender's domain must be onboarded for
  Email Sending before a send succeeds. DOCUMENTED (get-started: onboard the domain, then add the
  binding). No account-level switch is documented besides onboarding a domain. The `email()` handler
  needs nothing at deploy time either: a routing rule on a zone with Email Routing on is what sends
  mail to it (INFERRED from the Email Workers docs and "Setup automation" above).

### Cloudflare Access

- A self-hosted application for the host, with an Allow policy, protects it. To leave `/mcp` open,
  current dashboards have **Public path overrides** on the application's Destinations: "Use a
  public path override to make a path such as `/health` public without creating a second Access
  application with a Bypass policy." "A pattern does not include an implicit wildcard." Matching
  requests "skip Access authentication and all Access policy checks". DOCUMENTED. The older way, a
  second application for `<host>/mcp` with a Bypass policy for Everyone, is also documented.
- AUD tag: Zero Trust › Access controls › Applications › Edit › Additional settings › "Application
  Audience (AUD) Tag". "The AUD tag will never change unless you delete or recreate the Access
  application." DOCUMENTED.
- Workers also have Worker-level Access ("Protect one Worker", across all its hosts). DOCUMENTED.
  Kite's docs use the host-based application, which is what the Worker verifies against.

### To verify on the first deploy

**Status, 2026-12-20:** the first real deployment succeeded with `wrangler login` by following the README, and the panel, Access with the `/mcp` public path, sending and MCP work there (owner's report). Item 3, deploying with an API token, has not been tried. The list is kept as the record of what was uncertain beforehand.

In rough order of likelihood to fail:

1. The Custom Domain attaches and gets a certificate (a few minutes); a host with an existing
   CNAME is refused (DOCUMENTED), so check the host has none first.
2. `workers_dev: false` and `preview_urls: false` leave no workers.dev or preview address on the
   Worker (SOURCE says the deploy turns them off; check the Worker's Domains & Routes).
3. A deploy token from the "Edit Cloudflare Workers" template plus D1 and Queues can provision and
   attach the Custom Domain (or use `wrangler login`).
4. `wrangler queues info` reports a missing queue with "does not exist", which the script matches
   to decide to create it.
5. Provisioning creates the D1 database and R2 bucket with the configured names, and re-runs find
   them by name.
6. `d1 migrations apply DB --remote` works by name with no `database_id` in the config.
7. With `/mcp` as a public path override, `POST /mcp` reaches the Worker (401 JSON from Kite) while
   `/` and `/api/me` redirect to Access.
8. Then the lists under "Setup automation" and "Static assets" in this file.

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
- `cid:` images are not in the panel's `img-src`. The panel resolves them itself: it fetches each
  part from `/api` and passes it into the frame as a `data:` URL ("Images in mail" below).

### To verify on a real deploy

**Status, 2026-12-20:** the panel is live behind Access on the first real deployment and the owner reported message rendering working across browsers. The three checks below were not run one by one.

- A navigation request (open a deep link in a fresh browser session) to the panel reaches the
  Worker: without an Access session Cloudflare Access sends you to sign in; with a request that gets
  past Access but carries no valid `Cf-Access-Jwt-Assertion`, the Worker's 401 page appears, never the
  panel shell. Check also that panel responses carry the CSP header (it comes only from the Worker).
- `GET /assets/<hashed file>` without a valid token is a 401.
- In Firefox and Safari: a message with inline styles and a data: image renders inside the panel's
  sandboxed srcdoc frame under the panel's CSP.


## Images in mail

Read on 2026-12-21 from developers.cloudflare.com (Fetch, HTTP headers).

- **`CF-Worker` header.** "`CF-Worker` is added to all Worker subrequests sent via `fetch()`. It is
  set to the name of the zone which owns the Worker making the subrequest." DOCUMENTED. So every
  image host the remote-image proxy contacts learns the zone Kite runs on, though not the owner's
  IP address. Nothing in the Worker can remove the header, so the proxy is not anonymous. The
  README, ui/README.md and the note next to "Show images" say so.
- **Redirects.** `redirect: "manual"` "returns the redirect response without following it".
  "Workers enables `error` by default for compatibility dates on or after `2026-12-22`."
  DOCUMENTED. Kite's date is 2026-12-15, and the proxy passes `redirect: "manual"` explicitly, so
  a later date change does not alter it.
- **Outbound IP protections.** A deployed Worker's `fetch()` is refused for private, loopback or
  link-local IP literals (403, error 1003). It is also refused for hostnames that resolve to
  `0.0.0.0/8`, `10.0.0.0/8`, `127.0.0.0/8`, `169.254.0.0/16`, `172.16.0.0/12`, `192.168.0.0/16`,
  `::1`, `fc00::/7` or `fe80::/10` (530, error 1016), and for hostnames that resolve to Cloudflare's
  own addresses (409, error 1024). "Public IP literals remain allowed." Local `workerd` has none of
  these protections. DOCUMENTED. Kite checks URLs itself anyway (`refusedImageUrl` in
  `src/lib/images.ts`): that is the only protection under local `wrangler dev`. Kite's checks
  cannot see what a hostname resolves to; Cloudflare's protections cover that.
- **Workers fetch has no cookie jar** and adds no Referer. INFERRED from the Fetch docs, which
  describe no cookie handling. The proxy sets only `User-Agent` and `Accept`.

### To verify on a real deploy

- Embedded images are parsed from the raw `.eml` on every request (the browser caches each image
  for a day). How much CPU that costs for a large message, and whether it fits Workers Free's CPU
  limit, has not been measured.
- The remote-image proxy against real image hosts behind Cloudflare: check that the 1024
  protection does not refuse ordinary CDNs.
- In Firefox and Safari: embedded and remote images appear in the message frame as `data:` URLs,
  under the panel's CSP.

## Installable panel

Read on 2026-12-20. Labels: DOCUMENTED (a spec, a vendor's docs or the source), SEEN (checked
locally), INFERRED (neither).

- **Install without a fetch handler.** Chrome "removed the requirement to have a service worker that
  implements the fetch() method for installation from the menu, since version 108 on mobile and 112
  on Desktop" (developer.chrome.com/blog/update-install-criteria). The current criteria for the
  install prompt list HTTPS and a manifest with `short_name` or `name`, 192 and 512 px icons,
  `start_url`, `display` (`standalone` and others), and no `prefer_related_applications`; no service
  worker (web.dev/articles/install-criteria). DOCUMENTED. The 2023 post also said the automatic
  prompt "still requires the presence of a fetch() handler". SEEN on 2026-12-20, local `wrangler
  dev`, Chrome 159 driven by Playwright: `beforeinstallprompt` fired with Kite's service worker, which
  has no fetch handler. `Page.getInstallabilityErrors` returned none, and the manifest parsed with no
  errors. So Kite's service worker has no fetch handler and caches nothing.
- **Manifest fetch.** HTML/the manifest spec fetch it with the `<link>`'s CORS settings credentials
  mode (w3.org/TR/appmanifest, "obtaining a manifest"). `crossorigin="use-credentials"` sends
  cookies (MDN `<link>`, `crossorigin`). Kite uses it, so the same-origin request carries the
  `CF_Authorization` cookie. DOCUMENTED. Chromium's default without the attribute is no cookies.
  INFERRED from widespread reports, not checked, and irrelevant with the attribute.
- **Manifest icons.** "To fetch a manifest image resource": a new request with destination
  `image` and the manifest's document as client (w3.org/TR/appmanifest). A new request's credentials
  mode is `same-origin` by default (Fetch), so a same-origin icon carries the cookie. DOCUMENTED for
  the spec. INFERRED for Chrome on Android and desktop.
- **Android WebAPK.** Chrome sends the icon's bytes to the minting server (`image_data` in
  `components/webapk/webapk.proto`: "Actual bytes of the image"), so the server need not fetch an
  icon behind Access. DOCUMENTED (Chromium source). INFERRED that the bytes are always sent.
- **iOS `apple-touch-icon`.** How Safari fetches it for Add to Home Screen, and with which cookies,
  is not documented. A related WebKit report (bug 247947) has Safari showing a letter icon when the
  favicon request got a 401 behind HTTP basic auth. INFERRED: the Home Screen icon may fall back to a
  generic one. That is cosmetic: nothing is exposed and installation still works.
- **Service worker script.** Its fetch is same-origin, so it carries the cookie. Its redirect mode
  is "error" (w3.org ServiceWorker, Update algorithm: "Set request's redirect mode to error").
  DOCUMENTED. So after the Access session ends, an update check gets Access's redirect, fails, and
  the installed worker keeps running unchanged. The push event needs no fetch.
- **Decision (2026-12-20).** Icon fetching behind Access is UNKNOWN for iOS and the Android install
  flow, so the four icon PNGs are public. Each is an exact path in `PUBLIC_FILES` (`src/panel.ts`),
  GET/HEAD only and always `image/png`, with a 404 rather than `index.html` when one is missing.
  They all live in `/icons/`, which holds nothing else, so the owner adds one Access **Public path
  override**, `/icons/*`. The docs: "Use /health for an exact path or /assets/* to match paths under
  /assets/"; "A pattern does not include an implicit wildcard"; matching requests "skip Access
  authentication and all Access policy checks"
  (developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/self-hosted-public-app/,
  DOCUMENTED). The Worker's own list is exact, so any other path under `/icons/` arrives without a
  token and gets the 401 page. Whether Access adds `Cf-Access-Jwt-Assertion` to a public-path
  request is not documented. The public icons do not depend on it.
- The manifest stays behind Access, linked with `crossorigin="use-credentials"`. MDN (relayed by
  the lead, not read by me): "If the manifest requires credentials to fetch, the crossorigin
  attribute must be set to use-credentials, even if the manifest file is in the same origin." The
  service worker and favicon stay behind Access too.
- **Access cookie.** `CF_Authorization` on the application domain, SameSite "Admin choice (Default:
  None)". Same-origin requests send it in any SameSite mode (developers.cloudflare.com,
  authorization-cookie). DOCUMENTED.
- **iOS Home Screen apps** keep their storage apart from Safari, so the installed app signs in
  through Access once on its own. INFERRED; listed as unverified in the README.

## Web Push

Read on 2026-12-20: RFC 8030, 8188, 8291 and 8292 (rfc-editor.org); Apple's "Sending web push
notifications in web apps and browsers"; WebKit's "Web Push for Web Apps on iOS and iPadOS"; and
Chromium's `push_messaging_constants.cc` via search.

- **Encryption** matches the RFC 8291 Section 5 example byte for byte (`test/webpush.test.ts`). The
  example's request says `Content-Length: 145`, but its body decodes to 144 octets (86 header + 41
  text + 1 delimiter + 16 tag). The test checks the bytes.
- **Apple**: web push on iOS and iPadOS 16.4 or later, "Home Screen web apps" only. Permission
  is asked "in response to direct user interaction"; Apple says to call the subscribe method
  "immediately from the gesture's event handler". "If your network infrastructure limits which URLs
  your server can access, allow access for `https://*.push.apple.com`." "Don't refresh your JWT more
  frequently than once per hour." It rejects a TTL that "isn't a positive number" (`BadTtl`), and a
  JWT whose "subject claim isn't a URL or `mailto:`". It answers 410 for an expired device token and
  404 for an invalid path. DOCUMENTED. Kite: subscribe straight from the tap, TTL at least 1, the JWT
  reused per push service until an hour before its 12-hour expiry (per isolate, so other isolates may
  sign their own), and `VAPID_SUBJECT` required.
- **Hosts.** Chromium's production endpoint is `https://fcm.googleapis.com/fcm/send/`, and
  `jmt17.google.com` is its staging endpoint (`push_messaging_constants.cc`). DOCUMENTED via search
  result, not opened. Mozilla uses `updates.push.services.mozilla.com` and Edge uses
  `*.notify.windows.com` (e.g. `wns2-*.notify.windows.com`): INFERRED from common subscriptions, not
  read in their docs today.
- **SEEN locally** (2026-12-20, `wrangler dev` with a throwaway key, Chrome 159 under Playwright,
  real FCM):
  - On a clean profile, "Turn on notifications" subscribed in about 2 seconds. The endpoint was on
    `fcm.googleapis.com`, and the panel registered it (201).
  - "Send a test notification" got a 2xx from FCM. The notification reached Chromium, and `sw.js`
    decrypted and showed it. That covers encryption, VAPID and FCM end to end.
  - Inbound mail posted to the local email handler twice (the same Message-ID) produced one
    notification. It showed the sender, `Northwind: <subject>`, and the path `/inbox/<id>`. With
    "Hide details" on, the next one said "Kite / New mail in Northwind".
  - An earlier run on a profile that had already been used is unexplained. The first tap made no
    subscription and no error within 6 seconds. A test push there got a 2xx from FCM but never
    arrived, and the browser later reported no subscription. Not reproduced on a clean profile.
  - Push events dispatched over CDP showed `/` for a hostile `open`, and the generic notification for
    a non-JSON body.
  - Not checked: tapping a notification. Automation cannot click an OS notification.
- **Deploying the key.** Read from wrangler 4.176's source (`wrangler-dist/cli.js`): `wrangler secret
  list` prints JSON by default (`format` default `"json"`, no banner), and fails with "Worker ... not
  found" before the first deploy. `wrangler secret put` reads the value from stdin when stdin is not a
  TTY and trims trailing whitespace. If the Worker does not exist, it offers to create a draft
  Worker. DOCUMENTED (source). So `scripts/deploy.mjs` lists secrets after the deploy and writes only
  when the list was read and has no `VAPID_PRIVATE_KEY`. Not run against a real account.

### Only real devices can verify (2026-12-20)

Push and the installed app on the owner's devices. Nothing here can be checked locally or in
tests:

- **Install on iOS** (Safari › Share › Add to Home Screen): the Home Screen icon comes from
  `/icons/apple-touch-icon.png` once the `/icons/*` public path override is in place, and the app
  opens standalone at `/`.
- **Install on Android** (Chrome's install prompt or menu): the icon and the maskable icon appear,
  and the app opens standalone.
- **Push on each platform**: Android Chrome, desktop Chrome/Edge, Firefox, macOS Safari, and the
  iOS/iPadOS 16.4+ Home Screen app. Check that a notification arrives for new mail, an agent draft
  and a bounce, that "Hide details" hides the sender and subject on the lock screen, and that
  tapping it opens the message in the app.
- **Access login inside the installed app**: the first launch goes through Access, including a
  one-time PIN read from Mail while the app is in the background on iOS. The iOS Home Screen app
  keeps its own sign-in, separate from Safari's.
- **Session expiry inside the installed app**: once the Access session ends, the app shows "Sign
  in again", and that leads through Access and back to the panel.
- **`pushsubscriptionchange`** re-registering a device on its own, through Access.
- **Layout**: on iOS the bottom tab bar clears the home indicator (`viewport-fit` is left at its
  default, so iOS keeps content out of the unsafe area).
