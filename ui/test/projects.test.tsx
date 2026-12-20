import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { baseRoutes, mockApi, projectA, projectB, projectDetail, renderApp } from "./utils";

describe("Projects", () => {
  it("shows the first-run welcome when there are no projects", async () => {
    mockApi({ ...baseRoutes, "GET /api/projects": { body: { projects: [] } } });
    renderApp("/projects");
    expect(await screen.findByRole("heading", { name: "Welcome to Kite" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Add your first project" })).toBeTruthy();
  });

  it("lists projects and shows the chosen one with its addresses and an honest DNS status", async () => {
    mockApi({
      ...baseRoutes,
      "GET /api/projects": { body: { projects: [projectA, projectB] } },
      "GET /api/projects/p1": { body: { project: projectDetail() } },
    });
    renderApp("/projects/p1");
    const list = await screen.findByRole("region", { name: "Project list" });
    expect(await within(list).findByText("Lumen")).toBeTruthy();
    expect(await screen.findByDisplayValue("Northwind")).toBeTruthy();
    expect(screen.getAllByText("Not checked")).toHaveLength(2);
    expect(screen.getByText("support@")).toBeTruthy();
    expect(screen.getByText("catch-all")).toBeTruthy();
    expect(screen.getByText("owner@kite.example")).toBeTruthy();
  });

  it("saves a new name", async () => {
    const { calls } = mockApi({
      ...baseRoutes,
      "GET /api/projects": { body: { projects: [projectA] } },
      "GET /api/projects/p1": { body: { project: projectDetail() } },
      "PATCH /api/projects/p1": (call) => ({ body: { project: { ...projectA, ...(call.body as object) } } }),
    });
    renderApp("/projects/p1");
    const name = await screen.findByLabelText("Name");
    const save = screen.getByRole("button", { name: "Save" }) as HTMLButtonElement;
    expect(save.disabled).toBe(true);
    fireEvent.change(name, { target: { value: "Northwind Co" } });
    fireEvent.click(save);
    await waitFor(() => expect(calls.some((call) => call.method === "PATCH")).toBe(true));
    expect(calls.find((call) => call.method === "PATCH")?.body).toEqual({ name: "Northwind Co", color: "#0B5E58" });
    expect(await screen.findByText("Project saved")).toBeTruthy();
  });

  it("adds an address through the modal", async () => {
    const { calls } = mockApi({
      ...baseRoutes,
      "GET /api/projects": { body: { projects: [projectA] } },
      "GET /api/projects/p1": { body: { project: projectDetail() } },
      "POST /api/projects/p1/addresses": (call) => ({
        status: 201,
        body: { address: { id: "a9", project_id: "p1", can_send: 1, copy_to: null, created_at: "", ...(call.body as object) } },
      }),
    });
    renderApp("/projects/p1");
    fireEvent.click(await screen.findByRole("button", { name: "Add address" }));
    const dialog = screen.getByRole("dialog", { name: "Add an address" });
    fireEvent.change(within(dialog).getByLabelText("Address"), { target: { value: "Sales" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Add address" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(calls.find((call) => call.method === "POST")?.body).toEqual({ local_part: "sales", can_send: true, copy_to: null });
  });

  it("removes a project only after its name is typed", async () => {
    const { calls } = mockApi({
      ...baseRoutes,
      "GET /api/projects": { body: { projects: [projectA] } },
      "GET /api/projects/p1": { body: { project: projectDetail() } },
      "DELETE /api/projects/p1": { status: 204 },
    });
    renderApp("/projects/p1");
    fireEvent.click(await screen.findByRole("button", { name: "Remove project" }));
    const dialog = screen.getByRole("alertdialog", { name: "Remove Northwind?" });
    const confirm = within(dialog).getByRole("button", { name: "Remove project" }) as HTMLButtonElement;
    expect(confirm.disabled).toBe(true);
    fireEvent.change(within(dialog).getByLabelText("Type the project name to confirm"), { target: { value: "Northwind" } });
    fireEvent.click(confirm);
    await waitFor(() => expect(calls.some((call) => call.method === "DELETE" && call.path === "/api/projects/p1")).toBe(true));
  });

  it("add a project: step 1 creates it and moves on to DNS, which claims nothing", async () => {
    const created = { ...projectA, id: "p9", name: "Harbor", domain: "harbor.example", color: "#8B5CF6" };
    const { calls } = mockApi({
      ...baseRoutes,
      "GET /api/projects": { body: { projects: [projectA] } },
      "POST /api/projects": { status: 201, body: { project: created } },
      "GET /api/projects/p9": { body: { project: { ...created, addresses: [] } } },
    });
    renderApp("/projects/new");
    fireEvent.change(await screen.findByLabelText("Domain"), { target: { value: "Harbor.example" } });
    fireEvent.change(screen.getByLabelText("Project name"), { target: { value: "Harbor" } });
    fireEvent.click(screen.getByRole("button", { name: "Violet" }));
    fireEvent.click(screen.getByRole("button", { name: "Continue to DNS records" }));
    expect(await screen.findByRole("heading", { name: "DNS records" })).toBeTruthy();
    expect(calls.find((call) => call.method === "POST")?.body).toEqual({ domain: "harbor.example", name: "Harbor", color: "#8B5CF6" });
    expect(screen.getAllByText("Not checked")).toHaveLength(6);
    expect(screen.getByText(/Kite cannot check DNS records yet/)).toBeTruthy();
  });
});
