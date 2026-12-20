import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import type { MessageDetail, MessageSummary } from "../src/api/types";
import { baseRoutes, mockApi, projectA, projectB, renderApp, summary } from "./utils";

const out = (over: Partial<MessageSummary> = {}): MessageSummary =>
  summary({
    direction: "out",
    status: "sent",
    from_addr: "hello@lumen.example",
    to_addrs: ["leo@typo.example"],
    envelope_to: null,
    project_id: "p2",
    author_kind: "agent",
    author_name: "onboarding-agent",
    approved_at: "2026-12-20T08:55:00.000Z",
    sent_at: "2026-12-20T08:55:00.000Z",
    template_name: "welcome",
    subject: "Welcome to Lumen",
    preview: "Hi Leo, welcome aboard.",
    ...over,
  });

const full = (message: MessageSummary, over: Partial<MessageDetail> = {}): MessageDetail => ({
  ...message,
  body: { subject: message.subject, text: "Hi Leo, welcome aboard.", html: "<p>Hi Leo</p>" },
  delivery_events: [],
  ...over,
});

const bounced = out({ id: "b1", status: "bounced" });
const failed = out({ id: "f1", status: "failed", error: "Sender domain not verified", subject: "Your receipt" });
const stuck = out({ id: "s1", status: "sending", sending_at: "2026-12-20T07:00:00.000Z", subject: "Stuck one" });

const routes = {
  ...baseRoutes,
  "GET /api/projects": { body: { projects: [projectA, projectB] } },
  "GET /api/messages\\?direction=out&status=sending%2Csent%2Cdelivered%2Cbounced%2Cfailed.*": {
    body: { messages: [out(), bounced, failed, stuck], next_cursor: null },
  },
  "GET /api/messages/b1": {
    body: {
      message: full(bounced, {
        delivery_events: [
          { id: "e1", event: "bounced", recipient: "leo@typo.example", reason: "user unknown", code: "550 5.1.1", occurred_at: "2026-12-20T08:56:00.000Z" },
        ],
      }),
    },
  },
  "GET /api/messages/f1": { body: { message: full(failed) } },
  "GET /api/messages/s1": { body: { message: full(stuck) } },
};

describe("Sent", () => {
  it("lists sent mail with project, author and delivery status chips", async () => {
    mockApi(routes);
    renderApp("/sent");
    const list = await screen.findByRole("region", { name: "Sent" });
    expect(await within(list).findAllByText("Welcome to Lumen")).toHaveLength(2);
    expect(within(list).getByText("Bounced")).toBeTruthy();
    expect(within(list).getByText("Failed")).toBeTruthy();
    expect(within(list).getByText("Sending")).toBeTruthy();
    expect(within(list).getAllByText("onboarding-agent, approved").length).toBeGreaterThan(0);
  });

  it("explains a bounce and lists delivery events per recipient", async () => {
    mockApi(routes);
    renderApp("/sent/b1");
    expect(await screen.findByText("Could not be delivered")).toBeTruthy();
    const delivery = screen.getByRole("region", { name: "Delivery" });
    expect(within(delivery).getByText("leo@typo.example")).toBeTruthy();
    expect(within(delivery).getByText("user unknown")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Send to another address" })).toBeTruthy();
  });

  it("retries a failed message", async () => {
    const { calls } = mockApi({
      ...routes,
      "POST /api/messages/f1/retry": { body: { message: { ...failed, status: "sent" }, warnings: [], sent: true } },
    });
    renderApp("/sent/f1");
    expect(await screen.findByText("Sender domain not verified")).toBeTruthy();
    // Retry resends the same message; a copy next to it could reach the recipient twice.
    expect(screen.queryByRole("button", { name: "Send again" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    await waitFor(() => expect(calls.some((call) => call.method === "POST" && call.path === "/api/messages/f1/retry")).toBe(true));
  });

  it("offers the two owner actions for a message stuck in sending, after a confirmation", async () => {
    const { calls } = mockApi({
      ...routes,
      "POST /api/messages/s1/resolve": { body: { message: { ...stuck, status: "sent" }, warnings: [] } },
    });
    renderApp("/sent/s1");
    expect(await screen.findByText("Kite does not know whether this went out")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "It was sent" }));
    const confirm = await screen.findByRole("alertdialog", { name: "Mark as sent?" });
    fireEvent.click(within(confirm).getByRole("button", { name: "Mark as sent" }));
    await waitFor(() => expect(calls.find((call) => call.path === "/api/messages/s1/resolve")?.body).toEqual({ outcome: "sent" }));
  });
});
