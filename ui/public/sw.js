/*
 * Kite's service worker. Hand-written, no build step, no imports.
 *
 * It does three things: shows a notification for every push, opens the right panel page when one is
 * tapped, and re-registers a subscription the browser replaced. It has no fetch handler and keeps no
 * cache, so every page, file and API call still goes over the network through Cloudflare Access.
 * Chromium no longer needs a fetch handler to install an app (docs/cloudflare-notes.md).
 */

const VIEWS = new Set(["inbox", "drafts", "sent"]);
const ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The page to open: built only from a known view name and a Kite id, never a URL from the payload. */
function pathFor(open) {
  if (open && typeof open === "object" && VIEWS.has(open.view) && typeof open.id === "string" && ID.test(open.id)) {
    return `/${open.view}/${open.id}`;
  }
  return "/";
}

function text(value, max) {
  return typeof value === "string" ? value.slice(0, max) : "";
}

// A new version takes over without waiting for every Kite tab to close. Nothing is cached, so
// there is nothing to migrate.
self.addEventListener("install", () => self.skipWaiting());

self.addEventListener("push", (event) => {
  let data = null;
  try {
    data = event.data ? event.data.json() : null;
  } catch {
    data = null;
  }
  // Always show something: browsers penalise a push that shows no notification.
  const title = text(data && data.title, 100) || "Kite";
  const body = text(data && data.body, 200) || "Something new in Kite";
  const tag = text(data && data.tag, 120) || "kite";
  event.waitUntil(
    self.registration.showNotification(title, {
      body,
      tag,
      renotify: true,
      icon: "/icons/icon-192.png",
      data: { path: pathFor(data && data.open) },
    }),
  );
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const stored = event.notification.data && event.notification.data.path;
  // Checked again: the path must be one pathFor could have made.
  const path = typeof stored === "string" && (stored === "/" || /^\/(inbox|drafts|sent)\/[0-9a-f-]{36}$/i.test(stored)) ? stored : "/";
  event.waitUntil(
    (async () => {
      const windows = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
      const open = windows.find((client) => new URL(client.url).origin === self.location.origin);
      if (open) {
        // The panel's router navigates (ui/src/lib/pwa.ts); the page is not reloaded.
        open.postMessage({ type: "kite:navigate", path });
        await open.focus();
        return;
      }
      await self.clients.openWindow(path);
    })(),
  );
});

/*
 * The browser replaced the subscription (expiry, key rotation). Subscribe again with the same server
 * key and tell Kite, which moves the device's settings over to the new endpoint. This goes through
 * Access like any API call; if the session has ended it fails, and the panel's device page offers to
 * reconnect next time it is opened.
 */
self.addEventListener("pushsubscriptionchange", (event) => {
  event.waitUntil(
    (async () => {
      const old = event.oldSubscription || null;
      let subscription = event.newSubscription || null;
      if (!subscription) {
        let key = old && old.options ? old.options.applicationServerKey : null;
        if (!key) {
          const status = await fetch("/api/push", { credentials: "same-origin", headers: { Accept: "application/json" } });
          if (!status.ok) return;
          const body = await status.json();
          if (!body.available || typeof body.public_key !== "string") return;
          key = body.public_key;
        }
        subscription = await self.registration.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: key });
      }
      await fetch("/api/push/subscriptions", {
        method: "POST",
        credentials: "same-origin",
        headers: { "Content-Type": "application/json", Accept: "application/json" },
        body: JSON.stringify({ subscription: subscription.toJSON(), old_endpoint: old ? old.endpoint : undefined }),
      });
    })().catch(() => undefined),
  );
});
