import { render } from "@testing-library/react";
import { type ReactNode, StrictMode } from "react";
import { MemoryRouter } from "react-router";
import { vi } from "vitest";
import { createQueryClient, Providers, RootRoutes } from "../src/App";
import type { Address, MessageDetail, MessageSummary, Project, ProjectDetail, Template } from "../src/api/types";
import { AuthGate } from "../src/shell/AuthGate";

export interface Call {
  method: string;
  path: string;
  body: unknown;
  headers: Headers;
  credentials: RequestCredentials | undefined;
}

/** `response`: answered as given (e.g. image bytes) instead of JSON. */
type Answer = { status?: number; body?: unknown; response?: () => Response };
type Handler = (call: Call, match: RegExpMatchArray) => Answer | undefined;

/**
 * A fake /api. Routes are "METHOD /path-regex"; the first match answers. Unmatched requests get 404
 * in the API's error shape, so a missing mock shows up as a visible error, not a hang.
 */
export function mockApi(routes: Record<string, Handler | Answer>) {
  const calls: Call[] = [];
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const url = new URL(String(input), "http://kite.example");
    const method = (init.method ?? "GET").toUpperCase();
    const call: Call = {
      method,
      path: url.pathname + url.search,
      body: typeof init.body === "string" ? (JSON.parse(init.body) as unknown) : undefined,
      headers: new Headers(init.headers),
      credentials: init.credentials,
    };
    calls.push(call);
    for (const [key, handler] of Object.entries(routes)) {
      const [routeMethod, pattern] = key.split(" ") as [string, string];
      if (routeMethod !== method) continue;
      const match = call.path.match(new RegExp(`^${pattern}$`));
      if (!match) continue;
      const answer = typeof handler === "function" ? handler(call, match) : handler;
      if (!answer) continue;
      if (answer.response) return answer.response();
      const status = answer.status ?? 200;
      if (status === 204) return new Response(null, { status });
      return new Response(JSON.stringify(answer.body ?? {}), { status, headers: { "Content-Type": "application/json" } });
    }
    return new Response(JSON.stringify({ error: { code: "not_found", message: `No mock for ${method} ${call.path}` } }), { status: 404 });
  });
  vi.stubGlobal("fetch", fetchMock);
  return { calls, fetchMock };
}

/** The whole panel at `path`, with a fresh query cache. `strict` wraps it in StrictMode, as main.tsx does. */
export function renderApp(path: string, { strict = false }: { strict?: boolean } = {}) {
  const client = createQueryClient();
  client.setDefaultOptions({ queries: { ...client.getDefaultOptions().queries, retry: false } });
  const Wrap = strict ? StrictMode : ({ children }: { children: ReactNode }) => <>{children}</>;
  return render(
    <Wrap>
    <Providers client={client}>
      <MemoryRouter initialEntries={[path]}>
        <AuthGate>
          <RootRoutes />
        </AuthGate>
      </MemoryRouter>
    </Providers>
    </Wrap>,
  );
}

// ---- Fixtures. Sample data only, on *.example domains.

const AT = "2026-12-20T09:42:00.000Z";

export const projectA: Project = {
  id: "p1",
  name: "Northwind",
  domain: "northwind.example",
  zone_id: null,
  color: "#0B5E58",
  receiving_status: "unknown",
  sending_status: "unknown",
  dns_checked_at: null,
  notifications_muted: false,
  created_at: AT,
};

export const projectB: Project = { ...projectA, id: "p2", name: "Lumen", domain: "lumen.example", color: "#D97706" };

export const address = (over: Partial<Address> = {}): Address => ({
  id: "a1",
  project_id: "p1",
  local_part: "support",
  can_send: 1,
  copy_to: null,
  created_at: AT,
  routing_rule_id: null,
  routing_rule_status: null,
  routing_rule_detail: null,
  ...over,
});

export const projectDetail = (over: Partial<ProjectDetail> = {}): ProjectDetail => ({
  ...projectA,
  addresses: [address(), address({ id: "a2", local_part: "*", can_send: 0, copy_to: "owner@kite.example" })],
  dns_checks: null,
  ...over,
});

export const template = (over: Partial<Template> = {}): Template => ({
  id: "t1",
  project_id: "p1",
  name: "receipt",
  subject: "Your receipt for {{month}}",
  html: "<p>Hi {{name}}</p>",
  text: "",
  default_sender: "support@northwind.example",
  samples: { month: "December", name: "Omar" },
  variables: ["month", "name"],
  created_at: AT,
  updated_at: AT,
  ...over,
});

export const summary = (over: Partial<MessageSummary> = {}): MessageSummary => ({
  id: "m1",
  project_id: "p1",
  direction: "in",
  status: "received",
  from_addr: "dana@customer.example",
  to_addrs: ["support@northwind.example"],
  envelope_to: "support@northwind.example",
  subject: "Can't reset my password",
  preview: "I asked for a reset link twice and nothing arrives",
  header_message_id: null,
  in_reply_to: null,
  thread_id: "th1",
  author_kind: "external",
  author_agent_id: null,
  author_name: null,
  approved_at: null,
  template_id: null,
  template_name: null,
  size: 1200,
  has_attachments: false,
  has_raw: true,
  provider_id: null,
  error: null,
  created_at: AT,
  sent_at: null,
  sending_at: null,
  version: null,
  ...over,
});

export const detail = (over: Partial<MessageDetail> = {}): MessageDetail => ({
  ...summary(),
  body: {
    subject: "Can't reset my password",
    text: "Hi, I asked for a reset link twice.",
    html: "<p>Hi, I asked for a <b>reset</b> link twice.</p>",
  },
  delivery_events: [],
  ...over,
});

/** Routes every screen needs: the owner, and no drafts waiting. */
export const baseRoutes = {
  "GET /api/me": { body: { email: "owner@kite.example" } },
  "GET /api/counts": { body: { drafts_pending: 0 } },
  // Senders whose remote images load automatically: none, unless a test says otherwise.
  "GET /api/projects/[^/]+/image-senders": { body: { senders: [] } },
};
