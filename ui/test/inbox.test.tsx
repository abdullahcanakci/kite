import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { FRAME_SANDBOX } from "../src/components/MessageFrame";
import { baseRoutes, detail, mockApi, projectA, projectB, projectDetail, renderApp, summary } from "./utils";

const inboxList = (
  messages = [
    summary(),
    summary({
      id: "m2",
      project_id: "p2",
      from_addr: "payments@processor.example",
      subject: "Payout scheduled",
      envelope_to: "billing@lumen.example",
      thread_id: "th2",
    }),
  ],
) => ({
  body: { messages, next_cursor: null },
});

const routes = {
  ...baseRoutes,
  "GET /api/projects": { body: { projects: [projectA, projectB] } },
  "GET /api/messages\\?direction=in&limit=50": inboxList(),
};

describe("Inbox", () => {
  it("lists received mail with project and address chips", async () => {
    mockApi(routes);
    renderApp("/inbox");
    const list = await screen.findByRole("region", { name: "Inbox" });
    expect(await within(list).findByText("Can't reset my password")).toBeTruthy();
    expect(within(list).getByText("Payout scheduled")).toBeTruthy();
    expect(within(list).getByText("support@")).toBeTruthy();
    expect(within(list).getAllByText("Lumen").length).toBeGreaterThan(0);
  });

  it("searches and filters by project through the API", async () => {
    const { calls } = mockApi({
      ...routes,
      "GET /api/messages\\?direction=in&project_id=p1&q=reset&limit=50": inboxList([summary()]),
    });
    renderApp("/inbox?project=p1&q=reset");
    expect(await screen.findByText(/1 message in Northwind match “reset”/)).toBeTruthy();
    expect(calls.some((call) => call.path === "/api/messages?direction=in&project_id=p1&q=reset&limit=50")).toBe(true);
    expect(screen.getAllByText("reset", { selector: "mark" }).length).toBeGreaterThan(0);
  });

  it("shows the empty state when no mail has arrived", async () => {
    mockApi({ ...routes, "GET /api/messages\\?direction=in&limit=50": inboxList([]) });
    renderApp("/inbox");
    expect(await screen.findByRole("heading", { name: "No mail yet" })).toBeTruthy();
  });

  it("reads a message: metadata, attachments by name and size, and the body in a sandboxed frame", async () => {
    mockApi({
      ...routes,
      "GET /api/messages/m1": {
        body: {
          message: detail({
            has_attachments: true,
            body: {
              subject: "s",
              text: "Hi",
              html: "<p id='body-marker'>Hi</p>",
              attachments: [{ filename: "invoice-december.pdf", type: "application/pdf", size: 86016 }],
            },
          }),
        },
      },
      "GET /api/messages\\?thread_id=th1&limit=50": { body: { messages: [summary()], next_cursor: null } },
    });
    renderApp("/inbox/m1");
    const reader = await screen.findByRole("article");
    expect(await within(reader).findByText("invoice-december.pdf")).toBeTruthy();
    expect(within(reader).getByText("84 KB")).toBeTruthy();
    expect(within(reader).getByText("dana@customer.example")).toBeTruthy();
    expect(reader.querySelector("iframe")?.getAttribute("sandbox")).toBe(FRAME_SANDBOX);
    expect(document.getElementById("body-marker")).toBeNull();
    expect(within(reader).getByRole("button", { name: "Reply" })).toBeTruthy();
  });

  it("shows the whole conversation when the thread has several messages", async () => {
    const reply = summary({
      id: "m0",
      direction: "out",
      status: "sent",
      author_kind: "owner",
      from_addr: "support@northwind.example",
      to_addrs: ["dana@customer.example"],
      envelope_to: null,
      preview: "We sent a new link.",
      created_at: "2026-12-20T08:00:00.000Z",
    });
    mockApi({
      ...routes,
      "GET /api/messages/m1": { body: { message: detail() } },
      "GET /api/messages\\?thread_id=th1&limit=50": { body: { messages: [summary(), reply], next_cursor: null } },
      "GET /api/messages/m0": { body: { message: detail({ ...reply, body: { subject: "s", text: "We sent a new link.", html: "" } }) } },
    });
    renderApp("/inbox/m1");
    expect(await screen.findByText("2 messages")).toBeTruthy();
    expect(screen.getByText("You, as support@")).toBeTruthy();
    expect(screen.getByText("We sent a new link.")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Show the message from You, as support@" }));
    await waitFor(() => expect(document.querySelectorAll(".message-frame")).toHaveLength(2));
  });

  it("names the agent, not the owner, on an agent's message in a conversation", async () => {
    const draft = summary({
      id: "m0",
      direction: "out",
      status: "draft",
      author_kind: "agent",
      author_name: "billing-bot",
      from_addr: "support@northwind.example",
      to_addrs: ["dana@customer.example"],
      envelope_to: null,
      preview: "Draft reply.",
      created_at: "2026-12-20T08:00:00.000Z",
    });
    mockApi({
      ...routes,
      "GET /api/messages/m1": { body: { message: detail() } },
      "GET /api/messages\\?thread_id=th1&limit=50": { body: { messages: [summary(), draft], next_cursor: null } },
    });
    renderApp("/inbox/m1");
    expect(await screen.findByText("billing-bot, as support@")).toBeTruthy();
    expect(screen.queryByText("You, as support@")).toBeNull();
  });

  it("opens the full-screen reply with the reply context, and sends it as a reply", async () => {
    const { calls } = mockApi({
      "POST /api/messages": { body: { message: summary({ id: "r1", direction: "out", status: "sent" }), warnings: [], sent: true } },
      ...routes,
      "GET /api/projects/p1": { body: { project: projectDetail() } },
      "GET /api/projects/p2": { body: { project: projectDetail({ ...projectB, addresses: [] }) } },
      "GET /api/projects/p1/bounced": { body: { bounced: [] } },
      "GET /api/messages/m1": { body: { message: detail() } },
      "GET /api/messages\\?thread_id=th1&limit=50": { body: { messages: [summary()], next_cursor: null } },
    });
    renderApp("/inbox/m1");
    fireEvent.click(await screen.findByRole("button", { name: "Reply" }));
    expect(await screen.findByRole("heading", { name: "Reply" })).toBeTruthy();
    const context = await screen.findByRole("region", { name: "Replying to" });
    expect(within(context).getByText("dana@customer.example")).toBeTruthy();
    expect((screen.getByRole("combobox", { name: "Reply as" }) as HTMLSelectElement).value).toBe("support@northwind.example");
    expect((screen.getByRole("textbox", { name: "Subject" }) as HTMLInputElement).value).toBe("Re: Can't reset my password");

    fireEvent.change(screen.getByRole("textbox", { name: "Your reply" }), { target: { value: "A new link is on its way." } });
    fireEvent.click(screen.getByRole("button", { name: "Send reply" }));
    await waitFor(() => expect(calls.some((call) => call.method === "POST" && call.path === "/api/messages")).toBe(true));
    expect(calls.find((call) => call.method === "POST")?.body).toEqual({
      mode: "send",
      project_id: "p1",
      from: "support@northwind.example",
      to: ["dana@customer.example"],
      in_reply_to: "m1",
      subject: "Re: Can't reset my password",
      text: "A new link is on its way.",
    });
  });
});
