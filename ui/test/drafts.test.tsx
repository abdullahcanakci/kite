import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import type { MessageDetail, MessageSummary } from "../src/api/types";
import { baseRoutes, mockApi, projectA, renderApp, summary } from "./utils";

const draft = (over: Partial<MessageSummary> = {}): MessageSummary =>
  summary({
    id: "d1",
    direction: "out",
    status: "draft",
    from_addr: "support@northwind.example",
    to_addrs: ["dana@customer.example"],
    envelope_to: null,
    author_kind: "agent",
    author_agent_id: "ag1",
    author_name: "Claude Code",
    subject: "Re: Can't reset my password",
    preview: "Hi Dana, sorry about that.",
    version: "v1",
    ...over,
  });

const full = (message: MessageSummary, text = "Hi Dana, sorry about that."): MessageDetail => ({
  ...message,
  body: { subject: message.subject, text, html: "" },
  delivery_events: [],
});

const routes = {
  ...baseRoutes,
  "GET /api/counts": { body: { drafts_pending: 1 } },
  "GET /api/projects": { body: { projects: [projectA] } },
  "GET /api/messages\\?status=draft&limit=50": { body: { messages: [draft()], next_cursor: null } },
};

describe("Agent drafts", () => {
  it("shows the empty state when there are no drafts", async () => {
    mockApi({ ...routes, "GET /api/messages\\?status=draft&limit=50": { body: { messages: [], next_cursor: null } } });
    renderApp("/drafts");
    expect(await screen.findByText("Nothing waiting for approval")).toBeTruthy();
  });

  it("lists the owner's own drafts as You, with a plain Send", async () => {
    const own = draft({ id: "d2", author_kind: "owner", author_agent_id: null, author_name: "owner@kite.example", version: "w1" });
    const { calls } = mockApi({
      ...routes,
      "GET /api/messages\\?status=draft&limit=50": { body: { messages: [draft(), own], next_cursor: null } },
      "GET /api/messages/d2": { body: { message: full(own) } },
      "POST /api/messages/d2/approve": { body: { message: { ...own, status: "sent" }, warnings: [], sent: true } },
    });
    renderApp("/drafts/d2");
    const list = await screen.findByRole("region", { name: "Agent drafts" });
    expect(await within(list).findByText("You")).toBeTruthy();
    expect(within(list).getByText("Claude Code")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Approve and send" })).toBeNull();
    fireEvent.click(await screen.findByRole("button", { name: "Send" }));
    await waitFor(() => expect(calls.find((call) => call.path === "/api/messages/d2/approve")?.body).toEqual({ version: "w1" }));
  });

  it("approves the version on screen", async () => {
    const { calls } = mockApi({
      ...routes,
      "GET /api/messages/d1": { body: { message: full(draft()) } },
      "POST /api/messages/d1/approve": { body: { message: { ...draft(), status: "sent" }, warnings: [], sent: true } },
    });
    renderApp("/drafts/d1");
    const list = await screen.findByRole("region", { name: "Agent drafts" });
    expect(await within(list).findByText("Claude Code")).toBeTruthy();
    expect(await screen.findByText("None, written free-form")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Approve and send" }));
    await waitFor(() => expect(calls.find((call) => call.path === "/api/messages/d1/approve")?.body).toEqual({ version: "v1" }));
  });

  it("on draft_changed, says so, blocks approval, and shows the new version on request", async () => {
    let edited = false;
    const { calls } = mockApi({
      ...routes,
      "GET /api/messages/d1": () => ({
        body: { message: edited ? full(draft({ version: "v2" }), "Edited by the agent.") : full(draft()) },
      }),
      "POST /api/messages/d1/approve": () => {
        edited = true;
        return {
          status: 409,
          body: { error: { code: "draft_changed", message: "This draft changed since you opened it. Review it again before approving." } },
        };
      },
    });
    renderApp("/drafts/d1");
    fireEvent.click(await screen.findByRole("button", { name: "Approve and send" }));
    expect(await screen.findByText(/changed since you opened it/)).toBeTruthy();
    expect((screen.getByRole("button", { name: "Approve and send" }) as HTMLButtonElement).disabled).toBe(true);

    fireEvent.click(screen.getByRole("button", { name: "Show the new version" }));
    await waitFor(() => expect((screen.getByRole("button", { name: "Approve and send" }) as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(screen.getByRole("button", { name: "Approve and send" }));
    await waitFor(() => expect(calls.filter((call) => call.path === "/api/messages/d1/approve")).toHaveLength(2));
    expect(calls.filter((call) => call.path === "/api/messages/d1/approve")[1]!.body).toEqual({ version: "v2" });
  });

  it("discards after a confirmation", async () => {
    const { calls } = mockApi({
      ...routes,
      "GET /api/messages/d1": { body: { message: full(draft()) } },
      "POST /api/messages/d1/discard": { body: { message: { ...draft(), status: "discarded" }, warnings: [] } },
    });
    renderApp("/drafts/d1");
    fireEvent.click(await screen.findByRole("button", { name: "Discard" }));
    const confirm = await screen.findByRole("alertdialog", { name: "Discard this draft?" });
    fireEvent.click(within(confirm).getByRole("button", { name: "Discard draft" }));
    await waitFor(() => expect(calls.some((call) => call.path === "/api/messages/d1/discard")).toBe(true));
    expect(calls.some((call) => call.path.includes("/approve"))).toBe(false);
  });

  it("the draft editor saves changes with PATCH and never sends on Save", async () => {
    const { calls } = mockApi({
      ...routes,
      "GET /api/messages/d1": { body: { message: full(draft()) } },
      "GET /api/projects/p1": {
        body: {
          project: {
            ...projectA,
            addresses: [{ id: "a1", project_id: "p1", local_part: "support", can_send: 1, copy_to: null, created_at: "2026-12-20T09:00:00Z" }],
          },
        },
      },
      "GET /api/projects/p1/bounced": { body: { bounced: [] } },
      "PATCH /api/messages/d1": (call) => ({ body: { message: draft({ version: "v2" }), warnings: [], echo: call.body } }),
    });
    renderApp("/drafts/d1/edit");
    const text = (await screen.findByRole("textbox", { name: "Message" })) as HTMLTextAreaElement;
    expect(text.value).toBe("Hi Dana, sorry about that.");
    fireEvent.change(text, { target: { value: "Hi Dana, a fresh link is on its way." } });
    fireEvent.click(screen.getByRole("button", { name: "Save changes" }));
    await waitFor(() => expect(calls.some((call) => call.method === "PATCH")).toBe(true));
    expect(calls.find((call) => call.method === "PATCH")?.body).toEqual({
      from: "support@northwind.example",
      to: ["dana@customer.example"],
      subject: "Re: Can't reset my password",
      text: "Hi Dana, a fresh link is on its way.",
    });
    expect(calls.some((call) => call.path.includes("/approve"))).toBe(false);
  });

  it("edit then Approve and send: saves, approves the saved version, and shows a refused send", async () => {
    let patched = false;
    const projectWithSender = {
      ...projectA,
      addresses: [{ id: "a1", project_id: "p1", local_part: "support", can_send: 1, copy_to: null, created_at: "2026-12-20T09:00:00Z" }],
    };
    const { calls } = mockApi({
      ...routes,
      "GET /api/messages/d1": () => ({ body: { message: patched ? full(draft({ version: "v2" }), "Changed by me.") : full(draft()) } }),
      "GET /api/projects/p1": { body: { project: projectWithSender } },
      "GET /api/projects/p1/bounced": { body: { bounced: [] } },
      "PATCH /api/messages/d1": () => {
        patched = true;
        return { body: { message: draft({ version: "v2" }), warnings: [] } };
      },
      "POST /api/messages/d1/approve": {
        status: 502,
        body: {
          message: { ...draft({ version: "v2" }), status: "failed", error: "Sender not verified" },
          warnings: [],
          sent: false,
          error: { code: "send_failed", message: "Sender not verified" },
        },
      },
    });
    renderApp("/drafts/d1/edit");
    const text = (await screen.findByRole("textbox", { name: "Message" })) as HTMLTextAreaElement;
    fireEvent.change(text, { target: { value: "Changed by me." } });
    fireEvent.click(screen.getByRole("button", { name: "Approve and send" }));
    expect(await screen.findByText("This message was not sent")).toBeTruthy();
    expect(screen.getByText(/Sender not verified/)).toBeTruthy();
    expect(calls.find((call) => call.path === "/api/messages/d1/approve")?.body).toEqual({ version: "v2" });
    expect((screen.getByRole("textbox", { name: "Message" }) as HTMLTextAreaElement).value).toBe("Changed by me.");
  });
});
