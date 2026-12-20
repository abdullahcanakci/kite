import { type ReactNode, useEffect } from "react";
import { useNavigate } from "react-router";
import { NOTIFICATION_PATH } from "../lib/pwa";
import { Nav } from "./Nav";

/**
 * A tapped notification asks an open panel window to show its page (public/sw.js). Only a path of
 * the shapes the service worker builds is followed.
 */
function useNotificationNavigation() {
  const navigate = useNavigate();
  useEffect(() => {
    const container = typeof navigator !== "undefined" ? navigator.serviceWorker : undefined;
    if (!container) return;
    const onMessage = (event: MessageEvent) => {
      const data: unknown = event.data;
      if (typeof data !== "object" || data === null) return;
      const { type, path } = data as { type?: unknown; path?: unknown };
      if (type === "kite:navigate" && typeof path === "string" && NOTIFICATION_PATH.test(path)) navigate(path);
    };
    container.addEventListener("message", onMessage);
    return () => container.removeEventListener("message", onMessage);
  }, [navigate]);
}

export function AppShell({ children }: { children: ReactNode }) {
  useNotificationNavigation();
  return (
    <div className="app">
      <a href="#main" className="skip-link">
        Skip to content
      </a>
      <Nav />
      <main id="main" className="app-main" tabIndex={-1}>
        {children}
      </main>
    </div>
  );
}
