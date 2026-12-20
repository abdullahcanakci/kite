import { useCallback, useEffect, useState } from "react";
import { pushSupported } from "../../lib/pwa";

export interface BrowserPush {
  /** False until the browser has been asked. */
  ready: boolean;
  supported: boolean;
  permission: NotificationPermission;
  /** The service worker registration; null when it could not register (Access answered, or it failed). */
  registration: ServiceWorkerRegistration | null;
  /** This browser's current push subscription, if any. */
  subscription: PushSubscription | null;
  refresh: () => Promise<void>;
}

const READY_TIMEOUT_MS = 5000;

/** `navigator.serviceWorker.ready` never settles when registration failed, so it gets a time limit. */
async function registration(): Promise<ServiceWorkerRegistration | null> {
  const existing = await navigator.serviceWorker.getRegistration("/");
  if (existing?.active) return existing;
  const timeout = new Promise<null>((resolve) => setTimeout(() => resolve(null), READY_TIMEOUT_MS));
  try {
    if (!existing) await navigator.serviceWorker.register("/sw.js", { scope: "/", updateViaCache: "none" });
    return await Promise.race([navigator.serviceWorker.ready, timeout]);
  } catch {
    return null;
  }
}

/** What this browser has: support, permission, the service worker and its push subscription. */
export function useBrowserPush(): BrowserPush {
  const supported = pushSupported();
  const [state, setState] = useState<Omit<BrowserPush, "refresh" | "supported">>({
    ready: !supported,
    permission: supported ? Notification.permission : "denied",
    registration: null,
    subscription: null,
  });

  const refresh = useCallback(async () => {
    if (!supported) return;
    const reg = await registration();
    let subscription: PushSubscription | null = null;
    try {
      subscription = reg ? await reg.pushManager.getSubscription() : null;
    } catch {
      subscription = null;
    }
    setState({ ready: true, permission: Notification.permission, registration: reg, subscription });
  }, [supported]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  return { ...state, supported, refresh };
}
