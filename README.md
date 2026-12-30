# Kite

A small self-hosted email hub that runs as one Cloudflare Worker. It receives mail for several
projects (one domain each), sends mail from them, keeps per-project templates, and gives its owner a
web panel and AI agents the same operations over MCP.

**Status:** deployed and in use. The first deployment (December 2026, by the author, following
this README) runs on a real Cloudflare account: the panel behind Cloudflare Access, receiving and
sending with delivery events, the setup automation with an API token, and agents over MCP.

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
   To connect Claude apps by URL, add the OAuth paths as well; see "Connect a Claude app" below.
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
7. **Push key.** Runs `wrangler secret list`. If the Worker has no `VAPID_PRIVATE_KEY`, it makes a
   P-256 key pair on your machine and stores it with `wrangler secret put`, on stdin, never shown.
   It never replaces an existing key, because a new key would cut off every subscribed device. If the
   list cannot be read, or setting the secret fails, it changes nothing and prints `npm run
   deploy:vapid` to retry. The deploy itself is not undone or stopped. `npm run deploy:vapid` does
   this step alone.
8. **Next steps.** Prints the checks below and what to do next.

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

**Plus addresses** (`signup+anything@example.com`), for example to give each test run its own
recipient: Kite files them under `signup@` when that address exists and keeps the full recipient, so
you can find the message by it.

- Without a catch-all, turn on subaddressing for the domain in the Cloudflare dashboard: Compute ›
  Email Service › Email Routing › Settings. Kite's setup does not do this for you.
- With a catch-all, they reach Kite either way.

This has not been tried on a real account yet; see `docs/cloudflare-notes.md`, "Subaddressing".

### 9. Connect an agent

A Claude app (claude.ai, Claude Desktop, Claude Code) connects by URL with no key: see "Connect a
Claude app" below. For anything else, create a headless agent on the Agents screen. Pick its
projects, permissions and sender addresses, then copy the key, which is shown only once. Agents call
`https://mail.example.com/mcp` with `Authorization: Bearer <key>`. Keep the key in an environment
variable. Setup for Claude Code with a key, and the tool list, are in `docs/reference.md`, "Connect
an agent".

### Connect a Claude app

Kite is its own OAuth authorization server. The app finds it from Kite's MCP address, sends your
browser to Kite's approval page (behind Access), and you pick the projects, permissions and sender
addresses there. The app then shows on the Agents screen as "Approved in browser", where you can
edit it or disconnect it. Existing `kite_` keys work as before.

**Once, in Access.** Claude's servers call these without a browser, so add each as a public path
override in the Access application (Destinations › Public path overrides › Manage public paths),
exactly as written, next to `/mcp`:

```
/mcp
/oauth/token
/oauth/register
/.well-known/oauth-authorization-server
/.well-known/oauth-protected-resource
/.well-known/oauth-protected-resource/mcp
```

Do not add `/oauth/authorize`: that is where you approve, and it must stay behind Access. The
Worker enforces the same split itself. The deploy creates a KV namespace,
`<worker>-oauth-kv`, for clients, grants and tokens. There is no new secret.

**claude.ai and Claude Desktop:** in Claude's connector settings, choose **Add custom connector**,
paste `https://mail.example.com/mcp`, and leave the OAuth client choice at its default. Connect,
then approve in the browser window that opens.

**Claude Code:**

```sh
claude mcp add --transport http kite https://mail.example.com/mcp
```

Then run `/mcp` in Claude Code, choose `kite`, and approve in the browser.

Each approval can be changed later on the Agents screen, and takes effect on the app's next
request. Disconnect stops it at once.

### 10. Update

```sh
git pull
npm install
npm run deploy
```

`npm run deploy` regenerates `wrangler.local.jsonc`, rebuilds the panel, deploys, and applies any
new migrations.

## The installed app and push notifications

The panel can be installed as an app (Chrome, Edge and Android: the Install button on the panel's
This device page, or the browser's menu; iPhone and iPad: Safari › Share › Add to Home Screen). It
can also send push notifications to your devices for three things:

- new inbound mail
- an agent's draft waiting for your approval
- an outbound message that bounced or failed

**Turning push on.** `npm run deploy` creates the push key the first time (step 5, item 7). The contact
address the push services see is `VAPID_SUBJECT` in `.env`, a `mailto:` address or an `https://`
URL. It defaults to `https://<KITE_HOSTNAME>`. Without the key, the panel says push is not set up
and sends nothing. Then, on each device: click the avatar (bottom of the rail on a computer, top
right of the Inbox on a phone) › **This device** › **Turn on notifications**.

**Cloudflare Access: make the app icons public.** Not every platform is known to send Access's
cookie when it fetches an installed app's icons (iOS Add to Home Screen, Android install). Without
it the icon would be Access's login page, so you'd see a blank or generic icon. The four icon PNGs
are the logo, not data, so Kite serves them without sign-in. Add the matching override in Access:
Zero Trust › Access controls › Applications › your Kite application › Edit › Destinations › Public
path overrides › Manage public paths. Add the pattern `/icons/*` for your host, then select Apply,
then Save.

`/icons/` holds only `apple-touch-icon.png`, `icon-192.png`, `icon-512.png` and
`icon-maskable-512.png`. The Worker serves exactly those four files without the Access check, and
any other path under `/icons/` still needs sign-in. Everything else stays behind Access: the
manifest (linked with `crossorigin="use-credentials"`), the service worker, and the panel itself.

**What the lock screen shows.** By default:

| Event | Title | Body |
| --- | --- | --- |
| New mail | Sender | `<project>: <subject>` |
| Agent draft | `Draft from <agent>` | `<project>: <subject>` |
| Bounce or failure | `Message bounced` or `Message failed` | `<project>: to <recipient>: <subject>` |

Each device has **Hide details on the lock screen**. With it on, a notification says only "New mail
in <project>", "Draft waiting in <project>", or "A message bounced in <project>". Notifications use
extracted text only, cut to a short line, never message HTML. Tapping one opens that message in
Kite. Each device can also choose which of the three events it gets.

**Muting a project.** For a project whose mail is read by automation, such as a staging domain, turn on
**Mute notifications** on the Projects screen and save. Its mail, drafts and bounces then notify no
device. Nothing else changes: mail still arrives, and drafts still wait for your approval.

**Push keeps arriving after your Access session ends.** A device that turned notifications on keeps
getting them until it is removed. Signing out of Access does not stop them. Every device is listed
on the This device page with a **Remove** button. A device the push service reports gone is removed
automatically. Removing a device on the device itself also unsubscribes the browser.

**iPhone and iPad.** Notifications need iOS or iPadOS 16.4 or later, and only work in the app
added to the Home Screen, not in a Safari tab. Open Kite from the Home Screen icon, then turn
notifications on there. The Home Screen app keeps its own sign-in, separate from Safari's, so it
signs in through Access once on its own.

**Session ended inside the installed app.** An installed app has no reload button. When Kite stops
answering, or Access asks you to sign in again, the panel shows **Sign in again**, which reloads
the page through Access. Access sessions last 24 hours unless the application sets otherwise. A
longer session duration on the Kite application means signing in less often in the installed app;
how long is your choice.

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
| `docs/mcp-notes.md`, `docs/mcp-oauth.md` | MCP transport and authorization notes; how OAuth for Claude apps works |

## Security notes

- **Behind Access:** the panel, every static file except the four app icons in `/icons/`,
  `/api/*`, and the OAuth approval page `/oauth/authorize`. The Worker also verifies the Access
  token itself (`src/auth/access.ts`). A request that gets past Access without a valid token still
  gets a 401.
- **Not behind Access:** the four app icon PNGs (exact paths, see "The installed app and push
  notifications"), `/mcp`, which needs a Kite agent key or an OAuth access token Kite issued, and
  the OAuth metadata, token and registration endpoints (see "Connect a Claude app"). Keys are
  stored only as SHA-256 hashes; OAuth tokens and codes only as hashes in KV. Both are scoped per
  project and sender address, through the agent they belong to, and can be revoked. Client
  registration is size- and rate-limited and capped. Inbound mail reaches the Worker through Email
  Routing, not HTTP.
- **workers.dev and preview URLs are off.** Access guards only your host, so the generated config
  turns both off.
- **Message HTML is hostile.** It is rendered only in a sandboxed iframe without scripts or same
  origin, under the panel's Content-Security-Policy, and never inserted into the panel's DOM.
- **Images in mail.** The message frame never fetches anything itself. The panel fetches images
  through `/api` and passes them into the frame as `data:` URLs.
  - **Embedded images** (`cid:` parts of the message) show automatically. They come from the stored
    message, so nobody is contacted. Only PNG, JPEG, GIF and WebP up to 5 MB are served, recognised
    by their bytes. SVG is never served.
  - **Remote images** load only after you click "Show images" on that message, or automatically
    for a sender you added with "Always show images from …". That list is per project, empty by
    default, and you review it on the project page.
  - **What the sender learns** when remote images load: that the message was opened, and when.
    The image host sees a request from Cloudflare, not your device: no IP address of yours, no
    cookies and no referrer. Cloudflare adds a `CF-Worker` header to every request a Worker makes,
    naming the zone Kite runs on, so the host also learns that domain. The fetch is not
    anonymous. The note next to "Show images" says this.
  - **The proxy's limits.** It fetches only URLs the stored message itself uses as images, so it
    cannot be used to fetch arbitrary addresses. It allows http and https on default ports only,
    with no credentials in the URL. It refuses private, loopback, link-local and similar IP
    addresses and local host names. It follows at most 3 redirects, checking each one, and gives
    up after 8 seconds. Images are capped at 5 MB each and 40 (25 MB) per message, and must be PNG,
    JPEG, GIF or WebP by their bytes. Fetched images are kept in R2 under `cache/`, so opening the
    message again fetches nothing; they are deleted with their message or project.
  - **Agents never get image bytes.** MCP results stay text.
- **Tokens.** The deploy token (or your `wrangler login`) can deploy Workers and change D1, R2 and
  Queues in the account; keep it out of the repository. Kite's setup token is a Worker secret; see
  step 7 for what it can do. Never put either in a committed file.
- **`DEV_OWNER_EMAIL`** works only for `localhost` requests, and `npm run deploy` never sets it.
- **Push notifications** go to devices outside Access, so only the owner can add a device (through
  `/api`). Agents have no MCP tool for push. Kite sends only to the known push services' hosts over
  https, and never follows a redirect. The push key is a Worker secret that is never logged,
  returned or stored in D1. See "The installed app and push notifications".

## Known gaps

- Never run on a real Cloudflare account. Email Sending is in beta.
- Connecting Claude apps by OAuth has not been tried with the real Claude clients yet; see
  `docs/mcp-notes.md`, "Authorization: not verified".
- Not built yet: unread and replied state, sending and downloading attachments, Cc and Bcc,
  forwarding.

## Licence

MIT. See `LICENSE`.
