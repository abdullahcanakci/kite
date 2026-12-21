# Kite panel (`ui/`)

The owner's web panel: React + TypeScript, built by Vite into static files in `ui/dist`. The Worker
will serve them next to `/api`. That wiring is not done yet. People sign in through Cloudflare
Access only. The panel has no login of its own; it asks `GET /api/me` and shows a sign-in screen
on a 401.

## Run it locally

From the repository root:

```sh
npm install --prefix ui --legacy-peer-deps   # once
cp .dev.vars.example .dev.vars                # leave ACCESS_* empty, set DEV_OWNER_EMAIL
npm run migrate:local
npm run dev                                   # wrangler dev, the API on http://localhost:8787
npm run ui:dev                                # the panel on http://localhost:5173
```

Open `http://localhost:5173`. Vite proxies `/api` to `wrangler dev`. The API refuses state-changing
requests whose `Origin` is not its own, so the proxy rewrites `Origin` to the Worker's origin. It
does that only when the request really comes from the dev server; any other site's `Origin` is
passed on unchanged and refused. `DEV_OWNER_EMAIL` works only on localhost.

Other scripts, from the root:

| Script | What it does |
| --- | --- |
| `npm run ui:test` | Vitest with jsdom and Testing Library |
| `npm run ui:typecheck` | `tsc -b`: the backend's API types, then the panel |
| `npm run ui:build` | Type-check, then build into `ui/dist` |

## API types

Screens import every API type from `src/api/types.ts` (re-exported by `ui/src/api/types.ts`) and
never redeclare them. Those types pull in service files that use Workers globals, and checking them
against the DOM library would fail. So `tsconfig.api.json` builds declarations for `../src` with
the Workers types into `ui/.api-types/`, which is not committed. The panel's `tsconfig.json`
references that project, so `tsc -b` resolves `../../../src/api/types` to those declarations. The
imports are `import type` (enforced by `verbatimModuleSyntax`), so no server code reaches the
bundle. You can check with `grep -c "SELECT " ui/dist/assets/*.js`, which should print 0.

## Structure

```
src/
  main.tsx, App.tsx    entry, QueryClient, routes
  api/                 client.ts (fetch wrapper, ApiRequestError), hooks.ts (TanStack Query), types.ts
  components/          Button, IconButton, Field, Chip, ProjectDot, ProjectPills, ColorPicker, Modal,
                       ConfirmDialog, Menu, EmptyState, Banner, Spinner/Skeleton, Toast, MessageFrame, Icons
  shell/               AppShell, Nav (rail / tab bar), PageHeader (back arrow), AuthGate, ErrorBoundary
  screens/             inbox/, sent/, drafts/, compose/ (New message, Reply, the shared composer), agents/,
                       templates/, projects/, device/ (This device: install, notifications), NotFound
  lib/                 formatting, colours, small hooks; pwa.ts (service worker, push subscription helpers)
public/                favicon, manifest.webmanifest, sw.js (hand-written, no build step), icons/ (the four
                       app icons, the only files served without Access: keep nothing else in it)
  styles/              tokens.css (the only place for design values), base, components, layout, screens
test/                  component and screen tests; utils.tsx has a fake /api and fixtures
```

## Design rules (approved by the owner)

- Desktop has an icon-only rail: Inbox, Sent, Agent drafts, then Templates, Agents, Projects. The
  active item is tinted, with count badges. A phone gets a bottom tab bar. It is one `<nav>`, and
  CSS switches the layout at 640px.
- There is no global project switcher. Each list has project filter pills with colour dots.
- Each screen has one filled button for its main action. Every other action is a text button.
- Controls are 34px tall on desktop and 42px on a phone (`--control-h` in `tokens.css`).
- Pages without a navigation entry get a back arrow (`PageHeader back=…`).
- The avatar at the bottom of the rail opens This device (`/device`). The phone's tab bar hides it
  and has no room for a seventh tab, so on a phone the same avatar sits at the top right of the
  Inbox header (`DeviceLink phone`).
- Add, edit and confirm happen in modals on desktop. On a phone a modal is a full-screen sheet.
- Templates are HTML-first, with a Plain text switch and a rendered preview.
- Agent permissions are set per project in expandable rows (`screens/agents/permissions.tsx`).
- Fonts: the mockups name Inter, Space Grotesk and JetBrains Mono. They come first in the font
  stacks but are not loaded, because nothing comes from a third-party CDN. Self-hosting them is
  still to be decided.

## Rendering message HTML

Message and template HTML is hostile. It is rendered only by `components/MessageFrame.tsx`, after
`components/messageHtml.ts` rewrites it. It is never put into the panel's own DOM, and
`dangerouslySetInnerHTML` is never used (a test scans `src/` for it). Lists and previews show the
API's extracted text, which React escapes.

**The iframe.** `sandbox="allow-popups allow-popups-to-escape-sandbox"`, kept in one constant,
`FRAME_SANDBOX`.
- Links must work as in a mail client. With no scripts in the frame, a popup can only come from a
  real click on a link.
- The escape flag lets the new tab load the linked site as a normal page.
- `allow-scripts` and `allow-same-origin` are never added. Together they would let a message run
  code as the panel and call the API. A test fails if either appears.
- `allow-forms`, any `allow-top-navigation*`, `allow-modals` and `allow-downloads` stay off too.

**The CSP, first in the frame's head.** `default-src 'none'; style-src 'unsafe-inline'; img-src
data: cid:; form-action 'none'; base-uri 'none'`, plus `<meta name="referrer" content="no-referrer">`.
Nothing can be fetched, nothing submitted, and no base URL set.

**The rewrite.** It runs in an inert `DOMParser` document, where no script runs and nothing
loads. The sandbox and the CSP already stop most of this; the rewrite is defence in depth, and it
keeps the "remote images blocked" count honest.
- **Links.** On `<a>` and `<area>`, only `http:`, `https:` and `mailto:` keep their `href`.
  Control characters are ignored when reading the scheme, so `java\tscript:` does not slip
  through. They get `target="_blank" rel="noopener noreferrer"`. Every other scheme, relative
  links and `#fragments` lose the `href`: a srcdoc document resolves relative links against the
  panel's own address, so a click would load the panel inside the frame. SVG links are treated the
  same, `xlink:href` included.
- **Removed outright.**
  - Every `<base>`, so relative links cannot be redirected; Kite adds none of its own.
  - Every `<meta>`. A meta refresh is not stopped by the CSP and could navigate the frame to a
    remote page, which would load remote content and act as a tracking beacon.
  - `<script>`, `<noscript>`, `<iframe>`, `<frame>`, `<object>`, `<embed>`, `<applet>`,
    `<portal>`, and `<link>` (remote stylesheets).
  - Every `on*` attribute.
  - `<form>` is unwrapped (its text and controls stay, there is nothing to submit), and
    `formaction` is removed.
  - A `<frameset>` document ends up with an empty body rather than crashing the reading pane.
- **Remote content is blocked and counted.** Kite keeps `data:` and `cid:` and removes the rest
  (images the owner chose to show come back as `data:`, see "Images" below):
  - `<img>` `src` and `srcset`
  - `<picture>`/`<source>` and `<track>`
  - `<video>`/`<audio>` `src` and `poster`
  - SVG `<image>`/`<use>`/`<feImage>` `href` and `xlink:href`
  - the `background` attribute
  - `url(...)` and `@import` in `style` attributes and `<style>` blocks
- **Known gap.** The CSS cleanup is a pattern match, so CSS escapes inside `url(` could get past
  it. The CSP still blocks the fetch.

**Images.** The frame cannot fetch an image. It has an opaque origin, so it cannot send Access's
cookie, and its CSP allows only `data:` images. It must never get `allow-same-origin`. So the
panel fetches each image with its own credentialed `fetch`, turns it into a `data:` URL, and the
rewrite puts that in place of the reference. The frame's CSP and sandbox stay the same whether
images are shown or not.
- `collectImages` (`messageHtml.ts`) lists what the message shows, in document order, from the
  same inert parse after active content is dropped:
  - for an `<img>`, its `src` if loadable, else its first loadable `srcset` candidate;
  - the `background` attribute;
  - `url(...)` in `style` attributes and `<style>` blocks.
- A `cid:` reference gets the key `cid:<Content-ID>`, percent-decoded and without brackets (see
  `cidKey`). Control characters or more than 500 characters make it unusable. The Content-ID is only
  ever a lookup key and, URL-encoded, part of the API path. The rewrite writes only `data:` URLs
  the panel built from a whitelisted type and base64, so a hostile Content-ID cannot end up in an
  attribute or in CSS.
- A remote reference counts only as an absolute http(s) URL, keyed by `URL.href`. Relative and
  protocol-relative URLs would resolve against the panel's address in a srcdoc, so they are never
  loaded. The Worker applies the same rule and accepts only URLs it finds that way in the stored
  message. `test/fixtures/image-urls.json` keeps the two in step.
- **Embedded images** load without a click (`messageImages.ts`): up to 40 per message, 4 at a
  time. With the body's `inline` record (new mail), only parts the message has are asked for.
- **Remote images** load only when the owner clicks "Show images", for that message view only (the
  choice is not kept), or for a sender on the project's always-show list. Next to the button:
  "Loading images tells the sender that you opened this message, when, and the domain Kite runs on."
  The domain is the `CF-Worker` header Cloudflare adds to every request a Worker makes
  (docs/cloudflare-notes.md, "Images in mail"). It cannot be removed, so the proxy hides the
  owner's device, IP address and cookies but is not anonymous.
- Each group (embedded, remote) goes into the frame once all of its images have settled, so the
  frame reloads once per group, not once per image. At most 15 MB of images go into one frame. A
  failed image shows its alt text in a dashed box (`data-kite-missing`). Width and height
  attributes are kept, so layout does not jump. Loaded images are kept for the last 5 messages
  opened.
- Each new document gets a new iframe (a React `key`), never a changed `srcdoc` on the frame
  already there. In Chromium 159, when cached images arrived a few milliseconds after the first
  document, a frame whose `srcdoc` was changed stayed blank or showed the old document. A fresh
  frame showed the new document every time (seen in local `wrangler dev`, 2026-12-21).
- Received, draft and sent messages use `StoredMessageFrame`. Template and compose previews use
  `MessageFrame` without `images`: remote images stay blocked there, and there is no "Show images"
  button. The proxy works only for a stored message's own URLs, and a preview has no stored
  message.

**Base styles.** The srcdoc gets a small stylesheet: a 16px body margin, the system font at 14px,
`overflow-wrap:anywhere`, and `max-width:100%` on images and tables. There is no viewport meta:
browsers ignore it inside an iframe.

**The "twice as wide" frame.** Checked on 2026-12-20 in headed desktop Chrome 159 driven by
Playwright on a screen with `devicePixelRatio` 2. A 400px sandboxed srcdoc frame has `innerWidth`
400 in a normal window. After Playwright's `setViewportSize`, which emulates the viewport and forces
`devicePixelRatio` 1, the same frame reports 800. Every out-of-process frame is affected: any
sandboxed frame, or a cross-origin frame with no sandbox. Same-origin frames are not. So the
doubling comes from viewport emulation, not from Kite's srcdoc, and real browsers are not
affected. To check frame layout in automated screenshots, use a context without a viewport
override.

**Height.** The frame cannot report its content height, because it has no scripts and no same
origin. In the reading pane it fills the available height; in cards and previews it is a fixed
420px. Either way it scrolls inside.

## Adding a screen

1. Add the API call to `api/client.ts` and a hook to `api/hooks.ts`. Use the types from
   `api/types.ts`. Invalidate the right `keys` in each mutation.
2. Create `screens/<area>/<Screen>.tsx`. For a list with a detail, use the `split` layout:
   `data-detail-open` switches list and detail on a phone. Use `PageHeader` for the title row.
3. Handle the loading state (`Skeleton`/`SkeletonRows`), the error state (`Banner` with "Try
   again"), and the empty state (`EmptyState`).
4. Add the route in `App.tsx`. If the screen has a navigation entry, add it to `shell/Nav.tsx`.
5. Add a screen test in `test/` with `mockApi` and `renderApp` from `test/utils.tsx`.
