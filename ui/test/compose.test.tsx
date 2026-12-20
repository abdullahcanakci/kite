import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { address, baseRoutes, mockApi, projectA, projectDetail, renderApp, summary, template } from "./utils";

const outbound = summary({
  id: "o1",
  direction: "out",
  status: "sent",
  from_addr: "support@northwind.example",
  to_addrs: ["omar@customer.example"],
  envelope_to: null,
  author_kind: "owner",
  author_name: "owner@kite.example",
});

const routes = {
  ...baseRoutes,
  "GET /api/projects": { body: { projects: [projectA] } },
  "GET /api/projects/p1": {
    body: { project: projectDetail({ addresses: [address(), address({ id: "a3", local_part: "billing" })] }) },
  },
  "GET /api/projects/p1/bounced": {
    body: { bounced: [{ project_id: "p1", address: "leo@typo.example", reason: "550 user unknown", last_bounced_at: "2026-12-19T08:00:00Z" }] },
  },
  "GET /api/templates": { body: { templates: [template(), template({ id: "t2", name: "password-reset", subject: "Reset" })] } },
  "POST /api/projects/p1/templates/t1/render": {
    body: { rendered: { subject: "Your receipt for December", html: "<p>Hi Omar</p>", text: "Hi Omar" } },
  },
  "GET /api/messages/o1": { body: { message: { ...outbound, body: { subject: "s", text: "t", html: "" }, delivery_events: [] } } },
  "GET /api/messages\\?.*": { body: { messages: [], next_cursor: null } },
};

async function fillFreeForm() {
  const from = (await screen.findByRole("combobox", { name: "From" })) as HTMLSelectElement;
  expect(from.value).toBe("support@northwind.example");
  fireEvent.change(screen.getByRole("textbox", { name: "To" }), { target: { value: "omar@customer.example" } });
  fireEvent.change(screen.getByRole("textbox", { name: "Subject" }), { target: { value: "Your invoice" } });
  fireEvent.change(screen.getByRole("textbox", { name: "Message" }), { target: { value: "Hi Omar, here it is." } });
}

describe("New message", () => {
  it("sends free-form mail as the chosen address", async () => {
    const { calls } = mockApi({
      ...routes,
      "POST /api/messages": { body: { message: outbound, warnings: [], sent: true } },
    });
    renderApp("/compose");
    await fillFreeForm();
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    await screen.findByRole("heading", { name: "Can't reset my password" });
    const post = calls.find((call) => call.method === "POST" && call.path === "/api/messages");
    expect(post?.body).toEqual({
      mode: "send",
      project_id: "p1",
      from: "support@northwind.example",
      to: ["omar@customer.example"],
      subject: "Your invoice",
      text: "Hi Omar, here it is.",
    });
  });

  it("shows why a send failed, keeps the form, and retries the same message", async () => {
    const failed = { ...outbound, id: "f1", status: "failed" as const, error: "support@northwind.example is not set up for sending" };
    const { calls } = mockApi({
      ...routes,
      "POST /api/messages": {
        status: 502,
        body: { message: failed, warnings: [], sent: false, error: { code: "send_failed", message: failed.error } },
      },
      "POST /api/messages/f1/retry": {
        status: 502,
        body: { message: failed, warnings: [], sent: false, error: { code: "send_failed", message: "Still refused" } },
      },
    });
    renderApp("/compose");
    await fillFreeForm();
    fireEvent.click(screen.getByRole("button", { name: "Send" }));

    const alert = await screen.findByText("This message was not sent");
    expect(alert).toBeTruthy();
    expect(screen.getByText(/is not set up for sending/)).toBeTruthy();
    expect((screen.getByRole("textbox", { name: "Subject" }) as HTMLInputElement).value).toBe("Your invoice");
    expect((screen.getByRole("textbox", { name: "Message" }) as HTMLTextAreaElement).value).toBe("Hi Omar, here it is.");

    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    await screen.findByText(/Still refused/);
    expect(calls.filter((call) => call.method === "POST" && call.path === "/api/messages")).toHaveLength(1);
    expect(calls.some((call) => call.path === "/api/messages/f1/retry")).toBe(true);

    // Once the text changes, Send goes out as a new message instead.
    fireEvent.change(screen.getByRole("textbox", { name: "Subject" }), { target: { value: "Your invoice, fixed" } });
    expect(screen.getByRole("button", { name: "Send" })).toBeTruthy();
  });

  it("Save draft only stores a draft: it never sends or approves", async () => {
    const draft = { ...outbound, id: "d9", status: "draft" as const, version: "v1" };
    const { calls } = mockApi({
      ...routes,
      "POST /api/messages": (call) =>
        (call.body as { mode: string }).mode === "draft" ? { status: 201, body: { message: draft, warnings: [] } } : { status: 500 },
      "GET /api/messages/d9": { body: { message: { ...draft, body: { subject: "s", text: "Hi Omar, here it is.", html: "" }, delivery_events: [] } } },
    });
    renderApp("/compose");
    await fillFreeForm();
    fireEvent.click(screen.getByRole("button", { name: "Save draft" }));
    expect(await screen.findByRole("heading", { name: "Edit draft" })).toBeTruthy();

    const posts = calls.filter((call) => call.method !== "GET");
    expect(posts).toHaveLength(1);
    expect((posts[0]!.body as { mode: string }).mode).toBe("draft");
    expect(calls.some((call) => call.path.includes("/approve") || call.path.includes("/retry"))).toBe(false);
  });

  it("warns about a recipient that bounced before", async () => {
    mockApi(routes);
    renderApp("/compose");
    await screen.findByRole("combobox", { name: "From" });
    fireEvent.change(screen.getByRole("textbox", { name: "To" }), { target: { value: "leo@typo.example" } });
    expect(await screen.findByText("This address bounced before")).toBeTruthy();
    expect(screen.getByText(/550 user unknown/)).toBeTruthy();
  });

  it("sends with a template: pill, required variables and a preview, but no subject or text", async () => {
    const { calls } = mockApi({
      ...routes,
      "POST /api/messages": { body: { message: outbound, warnings: [], sent: true } },
    });
    renderApp("/compose");
    await screen.findByRole("combobox", { name: "From" });
    fireEvent.click(screen.getByRole("button", { name: "Select template" }));
    const dialog = await screen.findByRole("dialog", { name: "Select template" });
    fireEvent.click(await within(dialog).findByRole("button", { name: /receipt/ }));
    fireEvent.click(within(dialog).getByRole("button", { name: "Use template" }));

    expect(screen.getByRole("button", { name: "Remove template receipt" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Replace template" })).toBeTruthy();
    expect(screen.queryByRole("textbox", { name: "Subject" })).toBeNull();
    const vars = screen.getByRole("group", { name: "Template variables" });
    fireEvent.change(screen.getByRole("textbox", { name: "To" }), { target: { value: "omar@customer.example" } });
    expect((screen.getByRole("button", { name: "Send" }) as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByText("Fill in month, name.")).toBeTruthy();

    fireEvent.change(within(vars).getByRole("textbox", { name: /month/ }), { target: { value: "December" } });
    fireEvent.change(within(vars).getByRole("textbox", { name: /name/ }), { target: { value: "Omar" } });
    expect(await screen.findByText("Your receipt for December")).toBeTruthy();
    expect(document.querySelector("iframe")?.getAttribute("sandbox")).toBe("allow-popups allow-popups-to-escape-sandbox");

    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    await waitFor(() => expect(calls.some((call) => call.method === "POST" && call.path === "/api/messages")).toBe(true));
    const post = calls.find((call) => call.method === "POST" && call.path === "/api/messages");
    expect(post?.body).toEqual({
      mode: "send",
      project_id: "p1",
      from: "support@northwind.example",
      to: ["omar@customer.example"],
      template_id: "t1",
      variables: { month: "December", name: "Omar" },
    });
  });
});
