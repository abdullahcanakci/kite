import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AgentView, ConnectRequestView } from "../src/api/types";
import { browser } from "../src/screens/agents/ConnectScreen";
import { address, baseRoutes, mockApi, projectA, projectB, projectDetail, renderApp } from "./utils";

/*
 * The OAuth approval page (/oauth/authorize) and connected apps on the Agents screen. Every string
 * about the app comes from the app; the page must show it as text only.
 */

const QUERY = "response_type=code&client_id=c1&state=s1";

const projectRoutes = {
  ...baseRoutes,
  "GET /api/projects": { body: { projects: [projectA, projectB] } },
  "GET /api/projects/p1": { body: { project: projectDetail({ addresses: [address(), address({ id: "a3", local_part: "billing" })] }) } },
  "GET /api/projects/p2": { body: { project: projectDetail({ ...projectB, addresses: [] }) } },
};

const view = (over: Partial<ConnectRequestView> = {}): ConnectRequestView => ({
  handle: "handle-1",
  client: { name: "Claude Code", verified_domain: null, redirect_host: "localhost", redirect_is_loopback: true },
  agent: null,
  ...over,
});

const app = (over: Partial<AgentView> = {}): AgentView => ({
  id: "ag9",
  name: "Laptop Claude",
  kind: "oauth",
  key_hint: "",
  created_at: "2026-12-19T09:00:00.000Z",
  last_used_at: "2026-12-20T09:47:00.000Z",
  revoked_at: null,
  grants: [],
  client: { name: "Claude Code", redirect_host: "localhost", verified_domain: "claude.ai" },
  connected: true,
  ...over,
});

afterEach(() => vi.restoreAllMocks());

describe("approval page", () => {
  it("shows the app's name and where access goes, as text, outside the navigation", async () => {
    const hostile = view({ client: { name: "<img src=x onerror=alert(1)>Evil", verified_domain: null, redirect_host: "localhost", redirect_is_loopback: true } });
    const { calls } = mockApi({ ...projectRoutes, "POST /api/oauth/authorize": { body: hostile } });
    renderApp(`/oauth/authorize?${QUERY}`);
    expect(await screen.findByRole("heading", { name: "<img src=x onerror=alert(1)>Evil wants to connect" })).toBeTruthy();
    expect(document.querySelector("img")).toBeNull();
    expect(screen.getByText("localhost")).toBeTruthy();
    expect(screen.getByText(/The app gave itself this name/)).toBeTruthy();
    expect(screen.getByText(/a program on this computer/)).toBeTruthy();
    expect(screen.getByText("owner@kite.example")).toBeTruthy();
    // No rail: the page stands alone.
    expect(screen.queryByRole("navigation")).toBeNull();
    expect(calls.find((call) => call.path === "/api/oauth/authorize")?.body).toEqual({ query: QUERY });
    // One filled button: Allow connection.
    expect(document.querySelectorAll(".btn-filled").length).toBe(1);
  });

  it("names a verified domain, and no loopback warning for a hosted app", async () => {
    mockApi({
      ...projectRoutes,
      "POST /api/oauth/authorize": { body: view({ client: { name: "Claude", verified_domain: "claude.ai", redirect_host: "claude.ai", redirect_is_loopback: false } }) },
    });
    renderApp(`/oauth/authorize?${QUERY}`);
    expect(await screen.findByText(/Published by/)).toBeTruthy();
    expect(screen.queryByText(/a program on this computer/)).toBeNull();
  });

  it("allows with exactly the chosen name, projects, permissions and senders, then returns to the app", async () => {
    const leave = vi.spyOn(browser, "leave").mockImplementation(() => {});
    const { calls } = mockApi({
      ...projectRoutes,
      "POST /api/oauth/authorize": { body: view() },
      "POST /api/oauth/approve": { body: { redirect_to: "http://localhost:3118/callback?code=abc&state=s1" } },
    });
    renderApp(`/oauth/authorize?${QUERY}`);
    const name = await screen.findByRole("textbox", { name: "Name for this connection" });
    expect((name as HTMLInputElement).value).toBe("Claude Code");
    fireEvent.change(name, { target: { value: "Laptop Claude" } });
    fireEvent.click(screen.getByRole("checkbox", { name: "Northwind" }));
    expect((screen.getByRole("checkbox", { name: "Delete mail" }) as HTMLInputElement).checked).toBe(false);
    fireEvent.click(within(screen.getByRole("group", { name: "Email" })).getByRole("checkbox", { name: "Read" }));
    fireEvent.click(screen.getByRole("checkbox", { name: "billing@northwind.example" }));
    fireEvent.click(screen.getByRole("button", { name: "Allow connection" }));
    await waitFor(() => expect(leave).toHaveBeenCalledWith("http://localhost:3118/callback?code=abc&state=s1"));
    expect(calls.find((call) => call.path === "/api/oauth/approve")?.body).toEqual({
      handle: "handle-1",
      name: "Laptop Claude",
      grants: [
        {
          project_id: "p1",
          permissions: {
            email_read: true,
            email_draft: false,
            email_send_template: false,
            email_send_free: false,
            email_delete: false,
            templates_read: false,
            templates_write: false,
          },
          sender_address_ids: ["a3"],
        },
      ],
    });
  });

  it("starts from the existing agent's grants when the app authorizes again", async () => {
    const existing = app({
      name: "Desk Claude",
      grants: [
        {
          project_id: "p1",
          project_name: "Northwind",
          project_domain: "northwind.example",
          permissions: { email_read: true, email_draft: false, email_send_template: false, email_send_free: false, email_delete: false, templates_read: true, templates_write: false },
          sender_address_ids: [],
        },
      ],
    });
    mockApi({ ...projectRoutes, "POST /api/oauth/authorize": { body: view({ agent: existing }) } });
    renderApp(`/oauth/authorize?${QUERY}`);
    expect(((await screen.findByRole("textbox", { name: "Name for this connection" })) as HTMLInputElement).value).toBe("Desk Claude");
    expect((screen.getByRole("checkbox", { name: "Northwind" }) as HTMLInputElement).checked).toBe(true);
    expect(screen.getByText(/already connected as Desk Claude/)).toBeTruthy();
  });

  it("deny returns to the app with its redirect", async () => {
    const leave = vi.spyOn(browser, "leave").mockImplementation(() => {});
    const { calls } = mockApi({
      ...projectRoutes,
      "POST /api/oauth/authorize": { body: view() },
      "POST /api/oauth/deny": { body: { redirect_to: "http://localhost:3118/callback?error=access_denied&state=s1" } },
    });
    renderApp(`/oauth/authorize?${QUERY}`);
    fireEvent.click(await screen.findByRole("button", { name: "Deny" }));
    await waitFor(() => expect(leave).toHaveBeenCalledWith("http://localhost:3118/callback?error=access_denied&state=s1"));
    expect(calls.find((call) => call.path === "/api/oauth/deny")?.body).toEqual({ handle: "handle-1" });
    expect(calls.some((call) => call.path === "/api/oauth/approve")).toBe(false);
  });

  it("shows why a request cannot be approved, and offers to tell the app only when the server gave a redirect", async () => {
    const leave = vi.spyOn(browser, "leave").mockImplementation(() => {});
    mockApi({
      ...projectRoutes,
      "POST /api/oauth/authorize": {
        status: 400,
        body: { error: { code: "oauth_request_invalid", message: "Invalid resource", details: { redirect_to: "http://localhost:3118/callback?error=invalid_target" } } },
      },
    });
    renderApp(`/oauth/authorize?${QUERY}`);
    expect(await screen.findByText("This connection cannot be approved")).toBeTruthy();
    expect(screen.getByText("Invalid resource")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Tell the app and return" }));
    expect(leave).toHaveBeenCalledWith("http://localhost:3118/callback?error=invalid_target");
  });

  it("never offers a redirect that is not http(s)", async () => {
    mockApi({
      ...projectRoutes,
      "POST /api/oauth/authorize": { status: 400, body: { error: { code: "oauth_request_invalid", message: "Bad", details: { redirect_to: "javascript:alert(1)" } } } },
    });
    renderApp(`/oauth/authorize?${QUERY}`);
    expect(await screen.findByText("This connection cannot be approved")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Tell the app and return" })).toBeNull();
  });

  it("asks the server once, even under StrictMode", async () => {
    const { calls } = mockApi({ ...projectRoutes, "POST /api/oauth/authorize": { body: view() } });
    renderApp(`/oauth/authorize?${QUERY}`, { strict: true });
    await screen.findByRole("button", { name: "Allow connection" });
    expect(calls.filter((call) => call.path === "/api/oauth/authorize").length).toBe(1);
  });
});

describe("connected apps on the Agents screen", () => {
  it("lists an app with its client, connected date and last use; no key; Disconnect instead of Revoke", async () => {
    const { calls } = mockApi({
      ...projectRoutes,
      "GET /api/agents": { body: { agents: [app()] } },
      "POST /api/agents/ag9/revoke": { body: { agent: app({ revoked_at: "2026-12-20T10:00:00.000Z", connected: false }) } },
    });
    renderApp("/agents");
    expect(await screen.findByText("Laptop Claude")).toBeTruthy();
    expect(screen.getByText("Approved in browser")).toBeTruthy();
    expect(screen.getByText(/Claude Code · claude\.ai · connected/)).toBeTruthy();
    expect(screen.queryByText(/kite_…/)).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "More actions for Laptop Claude" }));
    expect(screen.queryByRole("menuitem", { name: "Replace key" })).toBeNull();
    fireEvent.click(screen.getByRole("menuitem", { name: "Disconnect" }));
    fireEvent.click(within(await screen.findByRole("alertdialog", { name: "Disconnect Laptop Claude?" })).getByRole("button", { name: "Disconnect" }));
    await waitFor(() => expect(calls.some((call) => call.path === "/api/agents/ag9/revoke")).toBe(true));
  });

  it("marks an app whose access is gone as not connected", async () => {
    mockApi({ ...projectRoutes, "GET /api/agents": { body: { agents: [app({ connected: false })] } } });
    renderApp("/agents");
    expect(await screen.findByText("Not connected")).toBeTruthy();
  });

  it("edits an app with the same permission editor, without Replace key", async () => {
    const { calls } = mockApi({
      ...projectRoutes,
      "GET /api/agents": { body: { agents: [app()] } },
      "PATCH /api/agents/ag9": { body: { agent: app() } },
    });
    renderApp("/agents");
    fireEvent.click(await screen.findByRole("button", { name: "More actions for Laptop Claude" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Edit" }));
    const dialog = await screen.findByRole("dialog", { name: "Edit Laptop Claude" });
    expect(within(dialog).queryByRole("button", { name: "Replace key" })).toBeNull();
    fireEvent.click(within(dialog).getByRole("checkbox", { name: "Lumen" }));
    fireEvent.click(within(dialog).getByRole("button", { name: "Save" }));
    await waitFor(() => expect(calls.some((call) => call.method === "PATCH" && call.path === "/api/agents/ag9")).toBe(true));
  });

  it("the add modal's Claude app tab explains how to connect: the MCP address, no key", async () => {
    mockApi({ ...projectRoutes, "GET /api/agents": { body: { agents: [app()] } } });
    renderApp("/agents");
    fireEvent.click(await screen.findByRole("button", { name: "Add agent" }));
    const dialog = await screen.findByRole("dialog", { name: "Add an agent" });
    expect(within(dialog).getByRole("button", { name: "Claude app" }).getAttribute("aria-pressed")).toBe("true");
    expect(within(dialog).getAllByText(`${window.location.origin}/mcp`, { exact: false }).length).toBeGreaterThan(0);
    expect(within(dialog).getByText(/claude mcp add --transport http kite/)).toBeTruthy();
    expect(within(dialog).queryByRole("textbox", { name: "Name" })).toBeNull();
    fireEvent.click(within(dialog).getByRole("button", { name: "Done" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });
});
