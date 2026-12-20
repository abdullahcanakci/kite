# Kite

A small self-hosted email hub that runs as one Cloudflare Worker. It receives mail for several
projects (one domain each), sends mail from them, keeps per-project templates, and gives its owner a
web panel and AI agents the same operations over MCP.

**Status:** the backend, the panel and the deploy tooling are built and tested locally. Kite has
**not yet been run on a real Cloudflare account**. Your deploy may be the first, so read "First
deploy: things not yet verified" below before you start.

## Requirements

- A Cloudflare account, with the domain for Kite's own host (say `mail.example.com`) as an active
  zone on Cloudflare DNS. The host itself must not have a CNAME record: Cloudflare cannot create a
  Custom Domain on one. Any other existing record is replaced after wrangler asks. Each project's domain must also be a zone on Cloudflare DNS: Email Service
  requires it.
- Plan. Email Routing, Email Sending and Queues all work on Workers Free, but on Free, Email Sending
  sends only to verified destination addresses in your account. To send to anyone else you need
  **Workers Paid** (3,000 emails a month included). Free also limits a request to 50 subrequests,
  which is why one setup run handles at most 8 addresses.
- The Cloudflare products Kite uses: Workers (with static assets), D1, R2, Queues, Email Routing,
  Email Sending (beta), and Cloudflare Access (Zero Trust) for sign-in.
- Node.js 22 (22.19 or later) or 24, npm and git.

## Deploy your own

### 1. Clone and install

```sh
git clone <this repository's URL> kite
cd kite
npm install            # add --legacy-peer-deps if npm reports a peer dependency conflict
```

`npm install` at the root also installs the panel's dependencies (`ui/` has its own
`package.json`). A `postinstall` step runs `npm ci` in `ui/`, which follows `ui/package-lock.json`
exactly and never rewrites it, so updates refresh `ui/` too.

### 2. Cloudflare Access

Access is the only login. The Worker checks the Access token on every panel and API request, so
it needs the team domain and the application's AUD tag.

1. Zero Trust › Access controls › Applications › Add an application › **Self-hosted**. Add a
   public hostname: your Kite host, e.g. `mail.example.com`, with no path.
2. Add a policy: action **Allow**, include **Emails** = your email address.
3. Leave `/mcp` open for agents, which bring their own Kite key. Under **Destinations › Public path
   overrides › Manage public paths**, add `/mcp` for the host, then **Apply** and **Save** the
   application. A pattern has no implicit wildcard, so this opens exactly `/mcp`. Older dashboards
   have no overrides. There, add a second self-hosted application for `mail.example.com/mcp` with a
   **Bypass** policy that includes **Everyone**.
4. Copy the **Application Audience (AUD) Tag** from the application's **Additional settings** (64
   hex characters). Copy your **team domain** too, `<your-team>.cloudflareaccess.com`, from Zero
   Trust settings. Write the team domain without `https://`.

### 3. Settings: `.env`

```sh
cp .env.example .env
```

Fill in `KITE_HOSTNAME`, `ACCESS_TEAM_DOMAIN`, `ACCESS_AUD` and `CLOUDFLARE_ACCOUNT_ID` (dashboard
› Account home › Account ID). Each key is explained in `.env.example`. The optional names (Worker,
D1 database, R2 bucket, queue) have defaults; change them only before the first deploy. `.env`
is gitignored. Keep the `CLOUDFLARE_LOAD_DEV_VARS_FROM_DOT_ENV=false` line; the deploy refuses
to run without it. Without it, `wrangler dev` (when you have no `.dev.vars`) would load this file
into your local Worker, and a deploy token in it would act there as Kite's setup token.

### 4. Log wrangler in

```sh
npx wrangler login     # opens a browser; simplest
```

To use a token instead, create an account API token from the **Edit Cloudflare Workers** template
and add **D1: Edit** and **Queues: Edit** to it. Put it in your shell or in `.env` as
`CLOUDFLARE_API_TOKEN`; wrangler reads `.env` itself. This is the **deploy token**. It is not
Kite's setup token (step 7), and Kite never sees it. Whether the template's zone permissions are
enough to attach the Custom Domain is not verified; `wrangler login` avoids that question.

Then check everything without changing anything:

```sh
npm run deploy:check
```

It validates `.env`, your Node and wrangler versions, and that wrangler is logged in to the account
in `CLOUDFLARE_ACCOUNT_ID`. Then it prints exactly what `deploy` will do.

### 5. Deploy

```sh
npm run deploy
```

In order, stopping at the first failure with the command to retry (re-running `npm run deploy` is
always safe):

1. **Check.** Runs the step 4 check.
2. **Config.** Writes `wrangler.local.jsonc` (gitignored) from `wrangler.jsonc` and `.env`: your
   Worker name, your host as a Custom Domain, workers.dev and preview URLs off, the vars, and the
   resource names. Re-running it keeps the D1 id wrangler may have written into it. `npm run
   deploy:config` does this step alone.
3. **Panel.** Builds the panel into `ui/dist`.
4. **Queue.** Creates the delivery-events queue if it does not exist. Wrangler does not create a
   queue that a Worker only consumes.
5. **Deploy.** Runs `wrangler deploy --config wrangler.local.jsonc`. On the first deploy, wrangler
   creates the D1 database and the R2 bucket. Later deploys find them by name.
6. **Migrations.** Runs `wrangler d1 migrations apply DB --remote`. This comes after the deploy
   because the database exists only once the first deploy creates it.
7. **Next steps.** Prints the checks below and what to do next.

Wrangler may ask two things. It asks before taking over a DNS record that already exists for your
host, or a host another Worker uses. It also asks before applying migrations. Wrangler asks only
when it runs in a terminal. In CI it takes over the DNS record without asking (see
`docs/cloudflare-notes.md`, "Deploying").

`npm run deploy -- --dry-run` runs the local steps and wrangler's own `deploy --dry-run`, and prints
the commands that would talk to Cloudflare without running them.

### 6. Check it

A new Custom Domain can take a few minutes to get its certificate.

```sh
curl -sI https://mail.example.com/          # 302 to <your-team>.cloudflareaccess.com
curl -sI https://mail.example.com/api/me    # 302 to Access as well
curl -s -X POST https://mail.example.com/mcp -H 'content-type: application/json' -d '{}'
                                            # 401 with Kite's JSON error: /mcp wants an agent key
```

Then open the panel in a browser and sign in. In the dashboard, Workers & Pages › `kite` ›
Settings › Domains & Routes should list only your host, with workers.dev and Preview URLs off:
Access guards only your host.

### 7. Optional: Kite's setup token

With a token, Kite sets up each project's domain in Cloudflare itself (step 8). Without one, the
panel shows the manual steps. Create an **account API token** (Manage account › API tokens) for
the one account, with the permissions below. Labels: DOCUMENTED in Cloudflare's API reference, or
INFERRED. None of this has been tried on a real account yet (`docs/cloudflare-notes.md`).

| Permission (dashboard name) | Level | Used for | Source |
| --- | --- | --- | --- |
| Zone: Read | Zone | Find zones, the domain picker | DOCUMENTED |
| Zone Settings: Edit | Zone | Email Routing status, turning it on | DOCUMENTED |
| Email Routing Rules: Edit | Zone | Create, read and delete rules; the catch-all | DOCUMENTED |
| Email Routing Account Rules Read (exact name and level unconfirmed) | Unknown | Listing a zone's rules | Named in the API reference, absent from the permissions list: look for it in "Create token". Without it the rules step fails and creates nothing |
| Email Sending: Edit | Account | Onboarding the domain, its DNS status | DOCUMENTED |
| Queues: Edit | Account | Finding the queue, the event subscription | DOCUMENTED |

Scope the zone permissions to **All zones** of the account, or to specific zones if you would
rather edit the token per project. No DNS permission is needed, because Kite never edits DNS
records. Store the token as a Worker secret:

```sh
npx wrangler secret put CLOUDFLARE_API_TOKEN --config wrangler.local.jsonc   # paste when asked
```

**Blast radius.** Anyone holding this token can change Email Routing and Email Sending on every
zone it covers and manage the account's queues. Kite never logs it, returns it or stores it in D1.
Deploys never remove secrets. To revoke it, delete the token in the dashboard. Kite then reports
setup as failed until you set a new one.

### 8. Add your first project

In the panel, add a project and pick its domain. Kite stores it, and with the setup token it runs
these steps, each reporting done, skipped, failed (with Cloudflare's message) or needs action:
find the zone, turn Email Routing on, add one routing rule per address that sends to this Worker,
onboard the domain for Email Sending, and subscribe its delivery events to the queue. Every step
reads before it writes, so you can run it again. Details are in `docs/reference.md`, "Cloudflare
setup automation".

When a step fails, or without a token, do that step by hand for the domain:

- **Email Routing:** in the domain's Email Routing settings, turn it on. Then add a routing rule
  for each address with the action "Send to a Worker" and your Worker (`kite`). Kite changes
  nothing when the domain already has MX records that are not Cloudflare's.
- **Email Sending:** Compute › Email Service › Email Sending › **Onboard Domain**, then pick the
  domain.
- **Delivery events:** one subscription per sending domain (the zone id is on the domain's
  overview page):

  ```sh
  npx wrangler queues subscription create kite-email-events --source email.sending \
    --events message.delivered,message.deferred,message.bounced,message.failed,message.rejected,message.complained \
    --zone-id <ZONE_ID> --domain example.com --config wrangler.local.jsonc
  ```

Then run the project's DNS check in the panel and send a test message to one of its addresses.
A message arriving is the only proof that receiving works. An address's "Also send a copy to" forwards each
message on, which Cloudflare allows only to a verified destination address in your account.

### 9. Connect an agent

On the Agents screen, create an agent. Pick its projects, permissions and sender addresses, then
copy the key, which is shown only once. Agents call `https://mail.example.com/mcp` with
`Authorization: Bearer <key>`. Keep the key in an environment variable. Setup for Claude Code and
the tool list are in `docs/reference.md`, "Connect an agent".

### 10. Update

```sh
git pull
npm install
npm run deploy
```

`npm run deploy` regenerates `wrangler.local.jsonc`, rebuilds the panel, deploys, and applies any
new migrations.

## Local development

Copy `.dev.vars.example` to `.dev.vars` (never committed). To skip Access on your machine, leave
`ACCESS_TEAM_DOMAIN` and `ACCESS_AUD` empty and set `DEV_OWNER_EMAIL`. Requests to `localhost` or
`127.0.0.1` then act as that owner, and any other host is refused. Then run:

```sh
npm run migrate:local
npm run dev            # builds the panel first if there is no build yet
npm run ui:dev         # optional: live-reloading panel that sends /api to the Worker
```

`wrangler.jsonc` is the shared template. It has a placeholder D1 id and nothing account-specific.
Never deploy it directly; deploy `wrangler.local.jsonc`.

## Tests

The backend tests run inside the Workers runtime (Miniflare) with `@cloudflare/vitest-plugin`.
The deploy script's tests are plain `node:test`, with a fake command runner. None of them needs a
Cloudflare account or touches remote resources.

```sh
npm test               # Vitest (backend), then node --test scripts/deploy.test.mjs
npm run typecheck      # tsc --noEmit
npm run ui:test        # panel tests (jsdom)
npm run ui:typecheck
npm run ui:build
```

## Layout

| Path | Contents |
| --- | --- |
| `wrangler.jsonc` | Worker config template: D1 `DB`, R2 `MAIL`, `send_email` `EMAIL`, the panel's assets `ASSETS`, the events queue |
| `.env.example` | Deploy settings; copy to `.env` |
| `scripts/deploy.mjs` | `deploy:check`, `deploy:config`, `deploy` |
| `migrations/` | D1 schema |
| `src/` | The Worker: `index.ts` entry, `auth/`, `api/` (panel HTTP API), `mcp/`, `email/`, `services/` (all logic and permission checks), `lib/` |
| `ui/` | The panel: React, TypeScript, Vite |
| `test/` | Backend tests |
| `docs/reference.md` | Architecture, HTTP API, DNS check, setup automation, panel serving, MCP |
| `docs/cloudflare-notes.md` | Cloudflare behaviour Kite relies on, with sources and what is unverified |
| `docs/mcp-notes.md`, `docs/mcp-oauth.md` | MCP transport notes; the planned OAuth flow |

## Security notes

- **Behind Access:** the panel, every static file and `/api/*`. The Worker also verifies the Access
  token itself (`src/auth/access.ts`). A request that gets past Access without a valid token still
  gets a 401.
- **Not behind Access:** `/mcp`, which needs a Kite agent key. Keys are stored only as SHA-256
  hashes, scoped per project and sender address, and can be revoked. Inbound mail reaches the
  Worker through Email Routing, not HTTP.
- **workers.dev and preview URLs are off.** Access guards only your host, so the generated config
  turns both off.
- **Message HTML is hostile.** It is rendered only in a sandboxed iframe without scripts or same
  origin, under the panel's Content-Security-Policy, and never inserted into the panel's DOM.
- **Tokens.** The deploy token (or your `wrangler login`) can deploy Workers and change D1, R2 and
  Queues in the account; keep it out of the repository. Kite's setup token is a Worker secret; see
  step 7 for what it can do. Never put either in a committed file.
- **`DEV_OWNER_EMAIL`** works only for `localhost` requests, and `npm run deploy` never sets it.

## Known gaps

- Never run on a real Cloudflare account. Email Sending is in beta.
- OAuth approval for Claude apps is designed (`docs/mcp-oauth.md`) but not built. Agents use keys.
- Not built yet: unread and replied state, sending and downloading attachments, Cc and Bcc,
  forwarding.

## First deploy: things not yet verified

Drawn from `docs/cloudflare-notes.md`, most likely to fail first:

1. The Custom Domain attaches and gets its certificate. A host with an existing CNAME record is
   refused. workers.dev and preview addresses end up off.
2. A deploy token (template plus D1 and Queues) is enough. If not, use `wrangler login`.
3. The queue step reads "does not exist" from `wrangler queues info` to decide to create the queue.
4. Wrangler creates the D1 database and R2 bucket with your names, finds them by name on re-runs,
   and applies migrations with no database id in the config.
5. With the `/mcp` public path override, `POST /mcp` reaches Kite while `/` and `/api/me` go to
   Access. A deep link opened in a fresh browser reaches the Worker, never the bare panel.
6. Setup automation: the event subscription with source `email.sending` (the least certain call),
   turning Email Routing on, the routing-rule list permission, the Worker rule action, and the
   catch-all.
7. Email: what `send()` returns as `messageId`, and whether delivery events arrive for ordinary
   recipients or only verified addresses.
8. Whether a Worker can call `api.cloudflare.com` at all, for setup automation.

## Licence

MIT. See `LICENSE`.
