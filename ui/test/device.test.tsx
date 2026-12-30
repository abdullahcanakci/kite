import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PushStatus, PushSubscriptionView } from "../src/api/types";
import { deviceLabel, keyBytes, NOTIFICATION_PATH, platform } from "../src/lib/pwa";
import { baseRoutes, mockApi, projectA, renderApp } from "./utils";

const PUBLIC_KEY = "BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4";
const ENDPOINT = "https://fcm.googleapis.com/fcm/send/this-device";
const AT = "2026-12-20T09:42:00.000Z";
const IOS_SAFARI = "Mozilla/5.0 (iPhone; CPU iPhone OS 18_2 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.2 Mobile/15E148 Safari/604.1";
const ANDROID_CHROME = "Mozilla/5.0 (Linux; Android 15; Pixel 9) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Mobile Safari/537.36";

const device = (over: Partial<PushSubscriptionView> = {}): PushSubscriptionView => ({
  id: "d1",
  endpoint: ENDPOINT,
  service: "Google",
  label: "Chrome on Android",
  events: { inbound: true, drafts: true, delivery: true },
  hide_details: false,
  created_at: AT,
  last_success_at: null,
  last_error: null,
  failure_count: 0,
  ...over,
});

const available = (subscriptions: PushSubscriptionView[] = []): PushStatus => ({ available: true, missing: [], public_key: PUBLIC_KEY, subscriptions });

interface FakeSubscription {
  endpoint: string;
  options: { applicationServerKey: ArrayBuffer | null };
  toJSON: () => { endpoint: string; keys: { p256dh: string; auth: string } };
  unsubscribe: ReturnType<typeof vi.fn>;
}

function fakeSubscription(endpoint = ENDPOINT, key = PUBLIC_KEY): FakeSubscription {
  return {
    endpoint,
    options: { applicationServerKey: keyBytes(key).buffer },
    toJSON: () => ({ endpoint, keys: { p256dh: PUBLIC_KEY, auth: "BTBZMqHH6r4Tts7J_aSIgg" } }),
    unsubscribe: vi.fn(async () => true),
  };
}

const listeners = new Set<(event: MessageEvent) => void>();

/** Stands in for the browser's push support. `supported: false` removes it altogether. */
function fakeBrowser(options: { supported?: boolean; permission?: NotificationPermission; subscription?: FakeSubscription | null; userAgent?: string } = {}) {
  const { supported = true, permission = "default", subscription = null } = options;
  Object.defineProperty(navigator, "userAgent", { value: options.userAgent ?? ANDROID_CHROME, configurable: true });
  if (!supported) {
    vi.stubGlobal("PushManager", undefined);
    return null;
  }
  let current = subscription;
  const subscribe = vi.fn(async () => {
    current = fakeSubscription();
    return current;
  });
  const registration = {
    active: {},
    pushManager: { getSubscription: vi.fn(async () => current), subscribe },
  };
  vi.stubGlobal("PushManager", function PushManager() {});
  vi.stubGlobal("Notification", { permission });
  Object.defineProperty(navigator, "serviceWorker", {
    configurable: true,
    value: {
      getRegistration: vi.fn(async () => registration),
      register: vi.fn(async () => registration),
      ready: Promise.resolve(registration),
      addEventListener: (_: string, listener: (event: MessageEvent) => void) => listeners.add(listener),
      removeEventListener: (_: string, listener: (event: MessageEvent) => void) => listeners.delete(listener),
    },
  });
  return { registration, subscribe };
}

beforeEach(() => {
  listeners.clear();
});

afterEach(() => {
  vi.unstubAllGlobals();
  // Back to jsdom's own navigator: no service worker.
  delete (navigator as unknown as Record<string, unknown>).serviceWorker;
  delete (navigator as unknown as Record<string, unknown>).userAgent;
});

describe("This device: entry points", () => {
  it("is linked from the avatar in the rail and, for phones, from the Inbox header", async () => {
    fakeBrowser();
    mockApi({
      ...baseRoutes,
      "GET /api/projects": { body: { projects: [projectA] } },
      "GET /api/messages\\?.*": { body: { messages: [], next_cursor: null } },
    });
    renderApp("/inbox");
    const links = await screen.findAllByRole("link", { name: /This device and notifications/ });
    expect(links).toHaveLength(2);
    expect(links.every((link) => link.getAttribute("href") === "/device")).toBe(true);
    expect(links.some((link) => link.classList.contains("device-link-phone"))).toBe(true);
  });

  it("has a back arrow (no navigation entry of its own)", async () => {
    fakeBrowser();
    mockApi({ ...baseRoutes, "GET /api/push": { body: available() } });
    renderApp("/device");
    expect(await screen.findByRole("heading", { name: "This device" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Back to Inbox" })).toBeTruthy();
  });
});

describe("This device: notifications", () => {
  it("says how to enable push when the server has no key, and offers nothing to turn on", async () => {
    fakeBrowser();
    mockApi({ ...baseRoutes, "GET /api/push": { body: { available: false, missing: ["VAPID_PRIVATE_KEY"], subscriptions: [] } } });
    renderApp("/device");
    expect(await screen.findByText("Push notifications are not set up on this Kite")).toBeTruthy();
    expect(screen.getByText(/npm run deploy:vapid/)).toBeTruthy();
    expect(screen.getByText(/Missing: VAPID_PRIVATE_KEY/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Turn on notifications" })).toBeNull();
  });

  it("says when the browser cannot do push", async () => {
    fakeBrowser({ supported: false });
    mockApi({ ...baseRoutes, "GET /api/push": { body: available() } });
    renderApp("/device");
    expect(await screen.findByText("This browser cannot receive push notifications")).toBeTruthy();
  });

  it("on iPhone in Safari: explains Add to Home Screen first", async () => {
    fakeBrowser({ supported: false, userAgent: IOS_SAFARI });
    mockApi({ ...baseRoutes, "GET /api/push": { body: available() } });
    renderApp("/device");
    expect(await screen.findByText(/notifications work only in the installed app/)).toBeTruthy();
    expect(screen.getAllByText(/Add to Home Screen/).length).toBeGreaterThan(0);
  });

  it("explains how to allow notifications again when they are blocked", async () => {
    fakeBrowser({ permission: "denied" });
    mockApi({ ...baseRoutes, "GET /api/push": { body: available() } });
    renderApp("/device");
    expect(await screen.findByText("Notifications are blocked for Kite in this browser")).toBeTruthy();
    expect(screen.getByText(/set Notifications to Allow/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Turn on notifications" })).toBeNull();
  });

  it("turns notifications on from a tap: subscribes with the server key and registers the device", async () => {
    const browser = fakeBrowser()!;
    const api = mockApi({
      ...baseRoutes,
      "GET /api/push": { body: available() },
      "POST /api/push/subscriptions": { status: 201, body: { subscription: device() } },
    });
    renderApp("/device");
    const button = await screen.findByRole("button", { name: "Turn on notifications" });
    expect(button.className).toContain("btn-filled");
    expect(document.querySelectorAll(".btn-filled")).toHaveLength(1);
    fireEvent.click(button);
    await waitFor(() => expect(api.calls.some((call) => call.method === "POST" && call.path === "/api/push/subscriptions")).toBe(true));
    const [options] = browser.subscribe.mock.calls[0] as unknown as [{ userVisibleOnly: boolean; applicationServerKey: Uint8Array }];
    expect(options.userVisibleOnly).toBe(true);
    expect([...options.applicationServerKey]).toEqual([...keyBytes(PUBLIC_KEY)]);
    const post = api.calls.find((call) => call.path === "/api/push/subscriptions")!;
    expect(post.body).toEqual({
      subscription: { endpoint: ENDPOINT, keys: { p256dh: PUBLIC_KEY, auth: "BTBZMqHH6r4Tts7J_aSIgg" } },
      label: "Chrome on Android",
    });
  });

  it("with this device subscribed: settings, a test notification, and the device marked in the list", async () => {
    fakeBrowser({ permission: "granted", subscription: fakeSubscription() });
    const api = mockApi({
      ...baseRoutes,
      "GET /api/push": { body: available([device(), device({ id: "d2", endpoint: "https://web.push.apple.com/other", service: "Apple", label: "Safari on iPhone", hide_details: true, last_error: "HTTP 429", failure_count: 3 })]) },
      "PATCH /api/push/subscriptions/d1": (call) => ({ body: { subscription: device(call.body as Partial<PushSubscriptionView>) } }),
      "POST /api/push/subscriptions/d1/test": { body: { delivered: true, removed: false, error: null } },
    });
    renderApp("/device");
    const hide = await screen.findByRole("checkbox", { name: "Hide details on the lock screen" });
    expect((hide as HTMLInputElement).checked).toBe(false);
    for (const name of ["New mail", "Agent drafts waiting for approval", "Bounced or failed messages"]) {
      expect((screen.getByRole("checkbox", { name }) as HTMLInputElement).checked).toBe(true);
    }
    fireEvent.click(hide);
    await waitFor(() => expect(api.calls.find((call) => call.method === "PATCH")?.body).toEqual({ hide_details: true }));
    fireEvent.click(screen.getByRole("checkbox", { name: "New mail" }));
    await waitFor(() => expect(api.calls.filter((call) => call.method === "PATCH").at(-1)?.body).toEqual({ events: { inbound: false } }));

    fireEvent.click(screen.getByRole("button", { name: "Send a test notification" }));
    expect(await screen.findByText("Test sent. It should arrive in a few seconds.")).toBeTruthy();

    const list = screen.getByRole("list", { name: "Devices" });
    const rows = within(list).getAllByRole("listitem");
    expect(rows).toHaveLength(2);
    expect(within(rows[0]!).getByText("This device")).toBeTruthy();
    expect(within(rows[1]!).queryByText("This device")).toBeNull();
    expect(within(rows[1]!).getByText(/Last attempt failed: HTTP 429 \(3 times in a row\)/)).toBeTruthy();
    expect(screen.getByText(/even after its Cloudflare Access session ends/)).toBeTruthy();
    expect(screen.getByText(/Projects you mute on the Projects screen send no notifications/)).toBeTruthy();
  });

  it("a setting the server refuses flips back, with the reason shown", async () => {
    fakeBrowser({ permission: "granted", subscription: fakeSubscription() });
    mockApi({
      ...baseRoutes,
      "GET /api/push": { body: available([device()]) },
      "PATCH /api/push/subscriptions/d1": { status: 500, body: { error: { code: "internal", message: "Something went wrong" } } },
    });
    renderApp("/device");
    const hide = (await screen.findByRole("checkbox", { name: "Hide details on the lock screen" })) as HTMLInputElement;
    fireEvent.click(hide);
    expect(await screen.findByText("Something went wrong")).toBeTruthy();
    await waitFor(() => expect(hide.checked).toBe(false));
  });

  it("removes a device after confirming; removing this one also unsubscribes the browser", async () => {
    const subscription = fakeSubscription();
    fakeBrowser({ permission: "granted", subscription });
    let removed = false;
    const api = mockApi({
      ...baseRoutes,
      "GET /api/push": () => ({ body: available(removed ? [] : [device()]) }),
      "DELETE /api/push/subscriptions/d1": () => {
        removed = true;
        return { status: 204 };
      },
    });
    renderApp("/device");
    fireEvent.click(await screen.findByRole("button", { name: "Remove Chrome on Android" }));
    const dialog = await screen.findByRole("alertdialog");
    fireEvent.click(within(dialog).getByRole("button", { name: "Remove device" }));
    await waitFor(() => expect(api.calls.some((call) => call.method === "DELETE")).toBe(true));
    await waitFor(() => expect(subscription.unsubscribe).toHaveBeenCalled());
    expect(await screen.findByText("Device removed")).toBeTruthy();
  });

  it("offers to reconnect when the browser is subscribed but Kite does not know it", async () => {
    fakeBrowser({ permission: "granted", subscription: fakeSubscription() });
    const api = mockApi({
      ...baseRoutes,
      "GET /api/push": { body: available([]) },
      "POST /api/push/subscriptions": { status: 201, body: { subscription: device() } },
    });
    renderApp("/device");
    fireEvent.click(await screen.findByRole("button", { name: "Reconnect notifications" }));
    await waitFor(() => expect(api.calls.find((call) => call.method === "POST")?.body).toMatchObject({ subscription: { endpoint: ENDPOINT } }));
  });
});

describe("notifications and the panel", () => {
  it("a tapped notification opens its message in an open window; any other path is ignored", async () => {
    fakeBrowser();
    const id = "8b89f6fc-a5d3-467c-a23b-cb04280c1721";
    mockApi({
      ...baseRoutes,
      "GET /api/push": { body: available() },
      "GET /api/projects": { body: { projects: [projectA] } },
      "GET /api/messages\\?.*": { body: { messages: [], next_cursor: null } },
      [`GET /api/messages/${id}`]: { status: 404, body: { error: { code: "not_found", message: "Message not found" } } },
    });
    renderApp("/device");
    await screen.findByRole("heading", { name: "This device" });
    const send = (data: unknown) => listeners.forEach((listener) => listener(new MessageEvent("message", { data })));
    send({ type: "kite:navigate", path: "https://evil.example/" });
    send({ type: "kite:navigate", path: "//evil.example/inbox" });
    send({ type: "other", path: `/inbox/${id}` });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(screen.getByRole("heading", { name: "This device" })).toBeTruthy();
    send({ type: "kite:navigate", path: `/inbox/${id}` });
    expect(await screen.findByRole("heading", { name: "Inbox" })).toBeTruthy();
  });

  it("accepts only the paths the service worker builds", () => {
    for (const ok of ["/", "/inbox/8b89f6fc-a5d3-467c-a23b-cb04280c1721", "/drafts/8b89f6fc-a5d3-467c-a23b-cb04280c1721", "/sent/8b89f6fc-a5d3-467c-a23b-cb04280c1721"]) {
      expect(NOTIFICATION_PATH.test(ok), ok).toBe(true);
    }
    for (const bad of ["", "/agents", "/inbox/", "/inbox/abc", "//evil.example", "https://evil.example/inbox/x", "/inbox/8b89f6fc-a5d3-467c-a23b-cb04280c1721/reply", "/templates/8b89f6fc-a5d3-467c-a23b-cb04280c1721"]) {
      expect(NOTIFICATION_PATH.test(bad), bad).toBe(false);
    }
  });

  it("names devices by browser and system only", () => {
    expect(deviceLabel(ANDROID_CHROME)).toBe("Chrome on Android");
    expect(deviceLabel(IOS_SAFARI)).toBe("Safari on iPhone");
    expect(deviceLabel("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.2 Safari/605.1.15", 5)).toBe("Safari on iPad");
    expect(deviceLabel("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36 Edg/143.0.0.0")).toBe("Edge on Windows");
    expect(deviceLabel("Mozilla/5.0 (X11; Linux x86_64; rv:146.0) Gecko/20100101 Firefox/146.0")).toBe("Firefox on Linux");
    expect(platform(IOS_SAFARI)).toBe("ios");
    expect(platform(ANDROID_CHROME)).toBe("android");
  });
});

describe("an ended Access session", () => {
  it("offers Sign in again when /api/me answers 401", async () => {
    mockApi({ "GET /api/me": { status: 401, body: { error: { code: "unauthorized", message: "Missing Cloudflare Access token" } } } });
    renderApp("/inbox");
    expect(await screen.findByRole("button", { name: "Sign in again" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Reload" })).toBeNull();
  });

  it("losing the connection after signing in keeps the screen, and what was typed, under a banner", async () => {
    let meCalls = 0;
    mockApi({
      "GET /api/me": () => {
        meCalls++;
        if (meCalls > 1) throw new TypeError("Failed to fetch");
        return { body: { email: "owner@kite.example" } };
      },
      "GET /api/counts": { body: { drafts_pending: 0 } },
      "GET /api/projects": { body: { projects: [projectA] } },
      "GET /api/messages\\?(.*)": (call) => {
        if (call.path.includes("q=")) throw new TypeError("Failed to fetch");
        return { body: { messages: [], next_cursor: null } };
      },
    });
    renderApp("/inbox");
    const search = (await screen.findByRole("searchbox")) as HTMLInputElement;
    fireEvent.change(search, { target: { value: "invoice" } });
    expect(await screen.findByText("Kite is not answering", {}, { timeout: 5000 })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Sign in again" })).toBeTruthy();
    expect(screen.getByRole("searchbox")).toBe(search);
    expect(search.value).toBe("invoice");
    expect(screen.getByRole("heading", { name: "Inbox" })).toBeTruthy();
  });

  it("offers Sign in again when Kite cannot be reached (Access's redirect looks like that to fetch)", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => {
      throw new TypeError("Failed to fetch");
    }));
    renderApp("/inbox");
    expect(await screen.findByRole("heading", { name: "Kite is not answering" }, { timeout: 5000 })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Sign in again" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Try again" })).toBeTruthy();
  });
});
