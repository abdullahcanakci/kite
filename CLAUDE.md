# Kite

A small self-hosted email hub on Cloudflare, built as one Worker. It receives mail for several
projects (one domain each) through Email Routing, sends through Email Sending, keeps templates,
and exposes the same operations to a web panel and to agents over MCP. One owner.

This repository is public and is developed mainly by coding agents. This file is the contract for
anyone, human or agent, changing it.

## Before you change anything

- Read `README.md`, then `docs/cloudflare-notes.md` for the Cloudflare API shapes Kite relies on.
- The schema in `migrations/` is the source of truth for data.
- Run `npm test` and `npm run typecheck` before and after. Both must pass before work is done.
- `npm install` needs `--legacy-peer-deps` on some npm versions.

## Rules that must hold

- **Access is the only login for people.** The Worker verifies the Cloudflare Access token on
  every panel and API request (`src/auth/access.ts`). No passwords, sessions or user table.
- **Agents use credentials Kite issues:** keys, or OAuth tokens after the owner approves a Claude
  app in the browser (`docs/mcp-oauth.md`). `/mcp` and the public OAuth endpoints (metadata, token,
  registration) are outside Access; the approval page `/oauth/authorize` is behind it. Keys are
  stored only as SHA-256 hashes and shown once; OAuth tokens only as hashes in `OAUTH_KV`. On
  every `/mcp` request the agent row is read fresh, whichever credential was used.
- **Every service function takes an `Actor`** (`src/auth/actor.ts`) and checks it. The HTTP API
  and the MCP tools are thin: they parse input, call a service, shape output. No operation exists
  in only one of them, and no permission check lives in a route.
- **Permissions are per project:** email (read, draft, send with templates, send free-form,
  delete), templates (read, write), and the sender addresses the agent may use.
- **A draft goes out only when the owner approves it.** An agent sends directly only with a send
  permission.
- **Message HTML is hostile.** It is rendered only inside a sandboxed iframe without scripts or
  same origin. It is never inserted into the panel's DOM, and lists, previews and MCP results use
  extracted text.
- **Message bodies live in R2, not D1.** D1 holds metadata and a short text preview.
- **The email handler is idempotent** on `Message-ID` plus envelope recipient.
- **Template values are escaped** when substituted into HTML, and subjects are kept to one line.

## Never

- Deploy, log in to Cloudflare, or create Cloudflare resources. Local only, unless the owner
  asks in so many words.
- Commit real domains, email addresses, account, zone or database ids, Access team names or
  audience tags, keys, or absolute local paths. Use `*.example` and placeholders. Tests generate
  their own keys.
- Commit `.dev.vars`, `.env`, `wrangler.local.jsonc` or any Wrangler config that has real ids written into it.
- Add a dependency without a reason stated in the change. The dependency list is meant to stay
  short enough to audit.
- Weaken a test to make it pass. Fix the code, or say plainly why the test was wrong.

## Layout

```
migrations/        D1 schema
src/
  index.ts         entry: fetch, email, queue
  env.ts           bindings and variables
  auth/            Access verification, actors and permissions, agent keys
  services/        all logic and permission checks
  email/           inbound handler, sending
  api/             HTTP routes for the panel
  mcp/             /mcp endpoint and MCP tools (thin, over services)
  lib/             small pure helpers
ui/                the panel: React + TypeScript + Vite, built to static files the Worker serves
test/              Vitest, running inside the Workers runtime
scripts/           deploy tooling (plain Node, no dependencies), tested with node:test
docs/              notes for developers
```

## Panel (`ui/`)

- React with TypeScript, built by Vite, served by the Worker as static assets next to `/api`.
- Function components and hooks only. Types for API data are imported from the backend, never
  redeclared.
- Plain CSS with design tokens in one file. No component library and no CSS framework.
- One filled button per screen for the main action; every other action is a text button.
  Controls are 34px tall on desktop and 42px on phone. Pages without a navigation entry get a
  back arrow.
- A router and a data-fetching helper are the only expected runtime dependencies beyond React.

## How to work

- Keep changes small and in the style of the surrounding code: small functions, clear names,
  comments only where the reason is not obvious.
- Add tests with the change. Services are tested directly with an `Actor`; routes get a few
  end-to-end tests.
- When something in Cloudflare's behaviour is uncertain, look it up and record it in
  `docs/cloudflare-notes.md` with the date. Do not guess API shapes.
- Report honestly: what was done, what was not, and anything you are unsure about.
