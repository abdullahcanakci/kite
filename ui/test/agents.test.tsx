import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import type { AgentView } from "../src/api/types";
import { address, baseRoutes, mockApi, projectA, projectB, projectDetail, renderApp } from "./utils";

/** Test-only; looks like a key, is not one. */
const FAKE_KEY = `kite_${"x".repeat(39)}TEST`;

const agent = (over: Partial<AgentView> = {}): AgentView => ({
  id: "ag1",
  name: "billing-agent",
  kind: "headless",
  key_hint: "TEST",
  created_at: "2026-12-19T09:00:00.000Z",
  last_used_at: "2026-12-20T09:31:00.000Z",
  revoked_at: null,
  grants: [
    {
      project_id: "p1",
      project_name: "Northwind",
      project_domain: "northwind.example",
      permissions: {
        email_read: false,
        email_draft: false,
        email_send_template: true,
        email_send_free: false,
        email_delete: false,
        templates_read: true,
        templates_write: false,
      },
      sender_address_ids: ["a3"],
    },
  ],
  client: null,
  connected: null,
  ...over,
});

const routes = {
  ...baseRoutes,
  "GET /api/projects": { body: { projects: [projectA, projectB] } },
  "GET /api/projects/p1": { body: { project: projectDetail({ addresses: [address(), address({ id: "a3", local_part: "billing" })] }) } },
  "GET /api/projects/p2": { body: { project: projectDetail({ ...projectB, addresses: [] }) } },
};

describe("Agents", () => {
  it("shows the empty state", async () => {
    mockApi({ ...routes, "GET /api/agents": { body: { agents: [] } } });
    renderApp("/agents");
    expect(await screen.findByText("No agents connected")).toBeTruthy();
  });

  it("lists agents with how they get in, key hint and a per-project summary", async () => {
    mockApi({ ...routes, "GET /api/agents": { body: { agents: [agent()] } } });
    renderApp("/agents");
    expect(await screen.findByText("billing-agent")).toBeTruthy();
    expect(screen.getByText("kite_…TEST")).toBeTruthy();
    expect(screen.getByText("Key from this page")).toBeTruthy();
    expect(screen.getByText("Email: send with templates from billing@")).toBeTruthy();
    expect(screen.getByText("Templates: read")).toBeTruthy();
  });

  it("adds an agent with per-project permissions and shows its key once", async () => {
    const { calls } = mockApi({
      ...routes,
      "GET /api/agents": { body: { agents: [] } },
      "POST /api/agents": { status: 201, body: { agent: agent(), key: FAKE_KEY } },
    });
    renderApp("/agents");
    fireEvent.click(await screen.findByRole("button", { name: "Add agent" }));
    const dialog = await screen.findByRole("dialog", { name: "Add an agent" });
    // The modal opens on "Claude app" (how to connect one); a key is for a headless agent.
    fireEvent.click(within(dialog).getByRole("button", { name: "Headless agent" }));
    fireEvent.change(within(dialog).getByRole("textbox", { name: "Name" }), { target: { value: "billing-agent" } });
    fireEvent.click(within(dialog).getByRole("checkbox", { name: "Northwind" }));
    const permissions = within(dialog).getByRole("group", { name: "Email" });
    fireEvent.click(within(permissions).getByRole("checkbox", { name: "Send with templates" }));
    fireEvent.click(within(within(dialog).getByRole("group", { name: "Templates" })).getByRole("checkbox", { name: "Read" }));
    fireEvent.click(within(dialog).getByRole("checkbox", { name: "billing@northwind.example" }));
    fireEvent.click(within(dialog).getByRole("button", { name: "Add agent" }));

    const keyDialog = await screen.findByRole("dialog", { name: "Key for billing-agent" });
    expect(within(keyDialog).getByText(FAKE_KEY)).toBeTruthy();
    expect(within(keyDialog).getByText(/only time the key is shown/)).toBeTruthy();
    // The config carries a placeholder, never the key.
    const config = keyDialog.querySelector("pre")?.textContent ?? "";
    expect(config).toContain("${KITE_API_KEY}");
    expect(config).not.toContain(FAKE_KEY);

    expect(calls.find((call) => call.method === "POST" && call.path === "/api/agents")?.body).toEqual({
      name: "billing-agent",
      kind: "headless",
      grants: [
        {
          project_id: "p1",
          permissions: {
            email_read: false,
            email_draft: false,
            email_send_template: true,
            email_send_free: false,
            email_delete: false,
            templates_read: true,
            templates_write: false,
          },
          sender_address_ids: ["a3"],
        },
      ],
    });

    fireEvent.click(within(keyDialog).getByRole("button", { name: "I’ve copied it" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(document.body.textContent).not.toContain(FAKE_KEY);
    expect(document.body.innerHTML).not.toContain(FAKE_KEY);
  });

  it("edits with the full grant list, and revokes and deletes after confirmation", async () => {
    const { calls } = mockApi({
      ...routes,
      "GET /api/agents": { body: { agents: [agent()] } },
      "PATCH /api/agents/ag1": { body: { agent: agent() } },
      "POST /api/agents/ag1/revoke": { body: { agent: agent({ revoked_at: "2026-12-20T10:00:00.000Z" }) } },
      "DELETE /api/agents/ag1": { status: 204 },
    });
    renderApp("/agents");
    fireEvent.click(await screen.findByRole("button", { name: "More actions for billing-agent" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Edit" }));
    const dialog = await screen.findByRole("dialog", { name: "Edit billing-agent" });
    fireEvent.click(within(dialog).getByRole("checkbox", { name: "Lumen" }));
    fireEvent.click(within(dialog).getByRole("button", { name: "Save" }));
    await waitFor(() => expect(calls.some((call) => call.method === "PATCH")).toBe(true));
    const grants = (calls.find((call) => call.method === "PATCH")?.body as { grants: { project_id: string }[] }).grants;
    expect(grants.map((grant) => grant.project_id)).toEqual(["p1", "p2"]);

    fireEvent.click(await screen.findByRole("button", { name: "More actions for billing-agent" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Revoke" }));
    fireEvent.click(within(await screen.findByRole("alertdialog", { name: "Revoke billing-agent?" })).getByRole("button", { name: "Revoke" }));
    await waitFor(() => expect(calls.some((call) => call.path === "/api/agents/ag1/revoke")).toBe(true));

    fireEvent.click(await screen.findByRole("button", { name: "More actions for billing-agent" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Delete" }));
    fireEvent.click(within(await screen.findByRole("alertdialog", { name: "Delete billing-agent?" })).getByRole("button", { name: "Delete agent" }));
    await waitFor(() => expect(calls.some((call) => call.method === "DELETE" && call.path === "/api/agents/ag1")).toBe(true));
  });
});
