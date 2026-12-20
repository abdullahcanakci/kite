import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { FRAME_SANDBOX } from "../src/components/MessageFrame";
import { baseRoutes, mockApi, projectA, projectB, projectDetail, renderApp, summary, template } from "./utils";

const routes = {
  ...baseRoutes,
  "GET /api/projects": { body: { projects: [projectA, projectB] } },
  "GET /api/projects/p1": { body: { project: projectDetail() } },
  "GET /api/templates": {
    body: {
      templates: [
        template(),
        template({ id: "t2", name: "password-reset", subject: "Reset your password" }),
        template({ id: "t3", project_id: "p2", name: "welcome", subject: "Welcome to Lumen" }),
      ],
    },
  },
  "GET /api/projects/p1/templates/t1": { body: { template: template() } },
  "POST /api/templates/preview": {
    body: { rendered: { subject: "Your receipt for December", html: "<p id='rendered-marker'>Hi Omar</p>", text: "Hi Omar" } },
  },
};

describe("Templates", () => {
  it("groups templates by project, and filters by search and project", async () => {
    mockApi(routes);
    renderApp("/templates");
    const list = await screen.findByRole("region", { name: "Template list" });
    expect(await within(list).findByRole("region", { name: "Northwind" })).toBeTruthy();
    expect(within(list).getByRole("region", { name: "Lumen" })).toBeTruthy();

    fireEvent.change(within(list).getByLabelText("Search templates"), { target: { value: "reset" } });
    expect(within(list).queryByText("receipt")).toBeNull();
    expect(within(list).getByText("password-reset")).toBeTruthy();

    fireEvent.change(within(list).getByLabelText("Search templates"), { target: { value: "" } });
    fireEvent.click(within(list).getByRole("button", { name: "Lumen" }));
    expect(within(list).queryByText("receipt")).toBeNull();
    expect(within(list).getByText("welcome")).toBeTruthy();
  });

  it("opens the editor with variables and a sandboxed preview", async () => {
    const { calls } = mockApi(routes);
    renderApp("/templates/p1/t1");
    expect(await screen.findByDisplayValue("Your receipt for {{month}}")).toBeTruthy();
    expect(screen.getByLabelText("month")).toBeTruthy();
    expect(await screen.findByText("Your receipt for December")).toBeTruthy();
    const frame = document.querySelector("iframe");
    expect(frame?.getAttribute("sandbox")).toBe(FRAME_SANDBOX);
    expect(document.getElementById("rendered-marker")).toBeNull();
    const preview = calls.find((call) => call.path === "/api/templates/preview");
    expect(preview?.body).toEqual({
      project_id: "p1",
      subject: "Your receipt for {{month}}",
      html: "<p>Hi {{name}}</p>",
      text: "",
      samples: { month: "December", name: "Omar" },
      use_samples: true,
    });
    expect((screen.getByRole("combobox", { name: "Project" }) as HTMLSelectElement).disabled).toBe(true);
  });

  it("warns that renaming breaks agents, and saves", async () => {
    const { calls } = mockApi({
      ...routes,
      "PATCH /api/projects/p1/templates/t1": (call) => ({
        body: { template: template({ ...(call.body as object), updated_at: "2026-12-20T10:00:00.000Z" }) },
      }),
    });
    renderApp("/templates/p1/t1");
    const name = await screen.findByLabelText("Name, used by agents and the API");
    fireEvent.change(name, { target: { value: "monthly-receipt" } });
    expect(screen.getByText(/will get an error until they use the new one/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(calls.some((call) => call.method === "PATCH")).toBe(true));
    expect(calls.find((call) => call.method === "PATCH")?.body).toMatchObject({
      name: "monthly-receipt",
      subject: "Your receipt for {{month}}",
    });
  });

  it("refuses a bad name before asking the server", async () => {
    mockApi(routes);
    renderApp("/templates/p1/t1");
    fireEvent.change(await screen.findByLabelText("Name, used by agents and the API"), { target: { value: "Bad Name" } });
    expect(screen.getByText(/lower-case letters, digits and single hyphens/)).toBeTruthy();
    expect((screen.getByRole("button", { name: "Save" }) as HTMLButtonElement).disabled).toBe(true);
  });

  it("new template: the modal opens an unsaved editor, and Save creates it", async () => {
    const { calls } = mockApi({
      ...routes,
      "POST /api/projects/p1/templates": (call) => ({ status: 201, body: { template: template({ id: "t9", ...(call.body as object) }) } }),
      "GET /api/projects/p1/templates/t9": { body: { template: template({ id: "t9", name: "invoice-reminder" }) } },
      "POST /api/projects/p1/templates/t9/render": { body: { rendered: { subject: "s", html: "", text: "t" } } },
    });
    renderApp("/templates");
    fireEvent.click(await screen.findByRole("button", { name: "New" }));
    const dialog = screen.getByRole("dialog", { name: "New template" });
    fireEvent.change(within(dialog).getByLabelText(/^Name/), { target: { value: "invoice-reminder" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Create template" }));
    expect(calls.some((call) => call.method === "POST")).toBe(false);
    fireEvent.change(await screen.findByLabelText("Subject"), { target: { value: "Invoice {{number}} is due" } });
    fireEvent.change(screen.getByLabelText("Body, HTML"), { target: { value: "<p>Pay {{number}}</p>" } });
    fireEvent.change(screen.getByLabelText("number"), { target: { value: "1042" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(calls.some((call) => call.method === "POST" && call.path === "/api/projects/p1/templates")).toBe(true));
    expect(calls.find((call) => call.path === "/api/projects/p1/templates")?.body).toEqual({
      name: "invoice-reminder",
      subject: "Invoice {{number}} is due",
      html: "<p>Pay {{number}}</p>",
      text: "",
      default_sender: null,
      samples: { number: "1042" },
    });
  });

  it("deletes after confirmation", async () => {
    const { calls } = mockApi({ ...routes, "DELETE /api/projects/p1/templates/t1": { status: 204 } });
    renderApp("/templates/p1/t1");
    fireEvent.click(await screen.findByRole("button", { name: "More actions for receipt" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Delete" }));
    const dialog = screen.getByRole("alertdialog", { name: "Delete the receipt template?" });
    fireEvent.click(within(dialog).getByRole("button", { name: "Delete template" }));
    await waitFor(() => expect(calls.some((call) => call.method === "DELETE")).toBe(true));
  });

  it("Send test to me sends the saved template to the owner, and shows a refused send", async () => {
    const { calls } = mockApi({
      ...routes,
      "POST /api/messages": {
        status: 502,
        body: {
          message: summary({ direction: "out", status: "failed" }),
          warnings: [],
          sent: false,
          error: { code: "send_failed", message: "Sender not verified" },
        },
      },
    });
    renderApp("/templates/p1/t1");
    fireEvent.click(await screen.findByRole("button", { name: "Send test to me" }));
    expect(await screen.findByText("The test was not sent")).toBeTruthy();
    expect(screen.getByText("Sender not verified")).toBeTruthy();
    expect(calls.find((call) => call.method === "POST" && call.path === "/api/messages")?.body).toEqual({
      mode: "send",
      project_id: "p1",
      template_id: "t1",
      from: "support@northwind.example",
      to: ["owner@kite.example"],
      variables: { month: "December", name: "Omar" },
    });
  });
});
