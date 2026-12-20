/*
 * The installable app and push notifications, browser side. The service worker itself is
 * public/sw.js; this file registers it, reads what the browser supports, and subscribes.
 */

/** Pages a notification may open: the same pattern the service worker builds and checks. */
export const NOTIFICATION_PATH = /^\/(?:(?:inbox|drafts|sent)\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})?$/i;

/** Registers /sw.js at the root scope. Failure (an old browser, Access answering instead) only means no push. */
export function registerServiceWorker(): void {
  if (!("serviceWorker" in navigator)) return;
  navigator.serviceWorker.register("/sw.js", { scope: "/", updateViaCache: "none" }).catch((error: unknown) => {
    console.warn("Kite's service worker did not register", error);
  });
}

export type Platform = "ios" | "android" | "desktop";

export function platform(userAgent = navigator.userAgent, touchPoints = navigator.maxTouchPoints ?? 0): Platform {
  if (/iPhone|iPad|iPod/.test(userAgent)) return "ios";
  // iPadOS asks for desktop sites and says "Macintosh"; only touch gives it away.
  if (/Macintosh/.test(userAgent) && touchPoints > 1) return "ios";
  if (/Android/.test(userAgent)) return "android";
  return "desktop";
}

/** Running as the installed app, not in a browser tab. */
export function isStandalone(): boolean {
  const iosStandalone = (navigator as Navigator & { standalone?: boolean }).standalone === true;
  return iosStandalone || (typeof window.matchMedia === "function" && window.matchMedia("(display-mode: standalone)").matches);
}

/** What the browser can do: everything push needs, or why not. */
export function pushSupported(): boolean {
  return "serviceWorker" in navigator && typeof window.PushManager !== "undefined" && typeof window.Notification !== "undefined";
}

/** "Chrome on Android", for the device list. Only the browser and system names, never the full user agent. */
export function deviceLabel(userAgent = navigator.userAgent, touchPoints = navigator.maxTouchPoints ?? 0): string {
  const browser = /Edg\//.test(userAgent)
    ? "Edge"
    : /SamsungBrowser\//.test(userAgent)
      ? "Samsung Internet"
      : /Firefox\/|FxiOS\//.test(userAgent)
        ? "Firefox"
        : /Chrome\/|CriOS\//.test(userAgent)
          ? "Chrome"
          : /Safari\//.test(userAgent)
            ? "Safari"
            : "Browser";
  const system = /iPad/.test(userAgent) || (/Macintosh/.test(userAgent) && touchPoints > 1)
    ? "iPad"
    : /iPhone|iPod/.test(userAgent)
      ? "iPhone"
      : /Android/.test(userAgent)
        ? "Android"
        : /Macintosh|Mac OS X/.test(userAgent)
          ? "Mac"
          : /Windows/.test(userAgent)
            ? "Windows"
            : /CrOS/.test(userAgent)
              ? "ChromeOS"
              : /Linux/.test(userAgent)
                ? "Linux"
                : "";
  return system ? `${browser} on ${system}` : browser;
}

/** The server's base64url VAPID key as bytes, for `applicationServerKey`. */
export function keyBytes(base64url: string): Uint8Array<ArrayBuffer> {
  const binary = atob(base64url.replace(/-/g, "+").replace(/_/g, "/"));
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

/** Whether a subscription was made with this server key (a rotated key needs a new subscription). */
export function sameKey(subscription: PushSubscription, base64url: string): boolean {
  const key = subscription.options?.applicationServerKey;
  if (!key) return true; // unknown: assume it is
  const a = new Uint8Array(key);
  const b = keyBytes(base64url);
  return a.length === b.length && a.every((byte, i) => byte === b[i]);
}

/** The JSON Kite stores. Throws when the browser gave no keys. */
export function subscriptionJson(subscription: PushSubscription): { endpoint: string; keys: { p256dh: string; auth: string } } {
  const json = subscription.toJSON();
  if (!json.endpoint || !json.keys?.p256dh || !json.keys?.auth) throw new Error("The browser gave a push subscription without keys");
  return { endpoint: json.endpoint, keys: { p256dh: json.keys.p256dh, auth: json.keys.auth } };
}

/** The event Chromium fires when the app can be installed; kept so the device page can offer it. */
export interface InstallPromptEvent extends Event {
  prompt: () => Promise<void>;
  userChoice: Promise<{ outcome: "accepted" | "dismissed" }>;
}

let installPrompt: InstallPromptEvent | null = null;
const installListeners = new Set<() => void>();

export function captureInstallPrompt(): void {
  window.addEventListener("beforeinstallprompt", (event) => {
    event.preventDefault();
    installPrompt = event as InstallPromptEvent;
    installListeners.forEach((listener) => listener());
  });
  window.addEventListener("appinstalled", () => {
    installPrompt = null;
    installListeners.forEach((listener) => listener());
  });
}

export const getInstallPrompt = () => installPrompt;
export function onInstallPromptChange(listener: () => void): () => void {
  installListeners.add(listener);
  return () => installListeners.delete(listener);
}
