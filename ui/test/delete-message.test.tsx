import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import type { MessageDetail, MessageSummary } from "../src/api/types";
import { address, baseRoutes, detail, mockApi, projectA, projectDetail, renderApp, summary } from "./utils";

const notFound = { status: 404, body: { error: { code: "not_found", message: "Message not found" } } };
const list = (messages: MessageSummary[]) => ({ body: { messages, next_cursor: null } });
const full = (message: MessageSummary): MessageDetail => ({ ...message, body: { subject: message.subject, text: "Text", html: "" }, delivery_events: [] });

const received = summary();
const other = summary({ id: "m2", subject: "Another one", thread_id: "th2" });
const reply = summary({
  id: "m0",
  direction: "out",
  status: "sent",
  author_kind: "owner",
  from_addr: "support@northwind.example",
  to_addrs: ["dana@customer.example"],
  envelope_to: null,
  in_reply_to: "m1",
  has_raw: false,
});

/** An API that forgets a message once it is deleted. */
function statefulApi(messages: MessageSummary[], extra: Parameters<typeof mockApi>[0] = {}) {
  const left = new Map(messages.map((message) => [message.id, message]));
  const all = () => [...left.values()];
  return mockApi({
    ...baseRoutes,
    "GET /api/projects": { body: { projects: [projectA] } },
    ...extra,
    "GET /api/messages\\?direction=in&limit=50": () => list(all().filter((message) => message.direction === "in")),
    "GET /api/messages\\?direction=out&status=.*": () => list(all().filter((message) => message.direction === "out")),
    "GET /api/messages\\?thread_id=(\\w+)&limit=50": (_call, match) => list(all().filter((message) => message.thread_id === match[1])),
    "GET /api/messages/(\\w+)": (_call, match) => (left.has(match[1]!) ? { body: { message: full(left.get(match[1]!)!) } } : notFound),
    "DELETE /api/messages/(\\w+)": (_call, match) => (left.delete(match[1]!) ? { status: 204 } : notFound),
  });
}

const deletes = (calls: { method: string; path: string }[]) => calls.filter((call) => call.method === "DELETE").map((call) => call.path);

describe("Deleting a message", () => {
  it("from the inbox: asks first, says it is permanent, then goes back to a list without it", async () => {
    const { calls } = statefulApi([received, other]);
    renderApp("/inbox/m1");
    const button = await screen.findByRole("button", { name: "Delete" });
    expect(button.className).toContain("btn-danger-text");
    fireEvent.click(button);
    let confirm = await screen.findByRole("alertdialog", { name: "Delete this message?" });
    expect(confirm.textContent).toMatch(/Can't reset my password.*dana@customer\.example.*can’t be undone/);
    fireEvent.click(within(confirm).getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    expect(deletes(calls)).toEqual([]);

    fireEvent.click(screen.getByRole("button", { name: "Delete" }));
    confirm = await screen.findByRole("alertdialog", { name: "Delete this message?" });
    fireEvent.click(within(confirm).getByRole("button", { name: "Delete message" }));
    expect(await screen.findByText("Message deleted")).toBeTruthy();
    expect(await screen.findByRole("heading", { name: "Choose a message" })).toBeTruthy();
    await waitFor(() => expect(screen.queryByText("Can't reset my password")).toBeNull());
    expect(screen.getByText("Another one")).toBeTruthy();
    expect(deletes(calls)).toEqual(["/api/messages/m1"]);
    // The deleted message was not asked for again, which would flash an error.
    const after = calls.slice(calls.findIndex((call) => call.method === "DELETE") + 1);
    expect(after.some((call) => call.path === "/api/messages/m1")).toBe(false);
  });

  it("in a conversation: each message has its own Delete; deleting another one stays on the page", async () => {
    const { calls } = statefulApi([received, reply]);
    renderApp("/inbox/m1");
    expect(await screen.findByText("2 messages")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Delete" })).toBeNull();
    expect(screen.getByRole("button", { name: "Delete the message from dana@customer.example" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Delete the message from You, as support@" }));
    const confirm = await screen.findByRole("alertdialog");
    expect(confirm.textContent).toContain("from you");
    fireEvent.click(within(confirm).getByRole("button", { name: "Delete message" }));
    // One message is left, shown on its own with the header's Delete.
    expect(await screen.findByRole("button", { name: "Delete" })).toBeTruthy();
    expect(screen.queryByText("2 messages")).toBeNull();
    expect(screen.queryByRole("alertdialog")).toBeNull();
    expect(deletes(calls)).toEqual(["/api/messages/m0"]);
  });

  it("from Sent, and not while the message is being sent", async () => {
    const sending = summary({ ...reply, id: "s1", status: "sending", sending_at: new Date().toISOString(), subject: "On its way" });
    const { calls } = statefulApi([reply, sending]);
    const { unmount } = renderApp("/sent/s1");
    expect(await screen.findByText("Sending now.")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Delete" })).toBeNull();
    unmount();

    renderApp("/sent/m0");
    fireEvent.click(await screen.findByRole("button", { name: "Delete" }));
    fireEvent.click(within(await screen.findByRole("alertdialog")).getByRole("button", { name: "Delete message" }));
    expect(await screen.findByRole("heading", { name: "Choose a message" })).toBeTruthy();
    expect(deletes(calls)).toEqual(["/api/messages/m0"]);
  });

  it("shows why when the API refuses, and keeps the message", async () => {
    statefulApi([received], {
      "DELETE /api/messages/m1": { status: 409, body: { error: { code: "conflict", message: "This message is being sent." } } },
    });
    renderApp("/inbox/m1");
    fireEvent.click(await screen.findByRole("button", { name: "Delete" }));
    const confirm = await screen.findByRole("alertdialog");
    fireEvent.click(within(confirm).getByRole("button", { name: "Delete message" }));
    expect(await within(confirm).findByText("This message is being sent.")).toBeTruthy();
    expect(screen.getByRole("article")).toBeTruthy();
  });
});

describe("After the message a reply answers was deleted", () => {
  it("the draft says so instead of showing an error, and can still be approved", async () => {
    const draft = summary({ ...reply, id: "d1", status: "draft", author_kind: "agent", author_name: "Claude Code", version: "v1" });
    statefulApi([draft]);
    renderApp("/drafts/d1");
    const details = (await screen.findByText("Show the message this answers")).closest("details")!;
    details.open = true;
    fireEvent(details, new Event("toggle"));
    expect(await screen.findByText("That message was deleted.")).toBeTruthy();
    expect((screen.getByRole("button", { name: "Approve and send" }) as HTMLButtonElement).disabled).toBe(false);
  });

  it("a draft deleted while it is open says so and cannot be approved again", async () => {
    const draft = summary({ ...reply, id: "d1", status: "draft", version: "v1" });
    let deleted = false;
    mockApi({
      ...baseRoutes,
      "GET /api/projects": { body: { projects: [projectA] } },
      "GET /api/messages\\?status=draft&limit=50": () => list(deleted ? [] : [draft]),
      "GET /api/messages/d1": () => (deleted ? notFound : { body: { message: full(draft) } }),
      "POST /api/messages/d1/approve": () => {
        deleted = true;
        return notFound;
      },
    });
    renderApp("/drafts/d1");
    fireEvent.click(await screen.findByRole("button", { name: "Send" }));
    expect(await screen.findByText("This draft was sent, discarded or deleted meanwhile.")).toBeTruthy();
    expect((screen.getByRole("button", { name: "Send" }) as HTMLButtonElement).disabled).toBe(true);
  });

  it("Send again copies the reply without naming the deleted message", async () => {
    for (const original of [[], [received]]) {
      const { calls } = statefulApi([reply, ...original], {
        "GET /api/projects/p1": { body: { project: projectDetail({ addresses: [address({ local_part: "support" })] }) } },
        "GET /api/projects/p1/bounced": { body: { bounced: [] } },
        "POST /api/messages": { body: { message: { ...reply, id: "n1" }, warnings: [], sent: true } },
      });
      const { unmount } = renderApp("/compose?copy=m0");
      fireEvent.click(await screen.findByRole("button", { name: "Send" }));
      await waitFor(() => expect(calls.some((call) => call.method === "POST")).toBe(true));
      const body = calls.find((call) => call.method === "POST")!.body as { in_reply_to?: string };
      expect(body.in_reply_to).toBe(original.length ? "m1" : undefined);
      unmount();
    }
  });
});

describe("The Delete mail permission", () => {
  it("is off for a new agent, and its summary line is its own", async () => {
    const { calls } = mockApi({
      ...baseRoutes,
      "GET /api/projects": { body: { projects: [projectA] } },
      "GET /api/projects/p1": { body: { project: projectDetail({ addresses: [address()] }) } },
      "GET /api/agents": {
        body: {
          agents: [
            {
              id: "ag1", name: "cleaner", kind: "headless", key_hint: "TEST", created_at: "2026-12-19T09:00:00.000Z", last_used_at: null, revoked_at: null,
              client: null, connected: null,
              grants: [
                {
                  project_id: "p1", project_name: "Northwind", project_domain: "northwind.example", sender_address_ids: [],
                  permissions: { email_read: true, email_draft: false, email_send_template: false, email_send_free: false, email_delete: true, templates_read: false, templates_write: false },
                },
              ],
            },
          ],
        },
      },
      "POST /api/agents": { status: 400, body: { error: { code: "bad_request", message: "stop here" } } },
    });
    renderApp("/agents");
    expect(await screen.findByText("Can delete mail")).toBeTruthy();
    expect(screen.getByText("Email: read")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Add agent" }));
    const dialog = await screen.findByRole("dialog", { name: "Add an agent" });
    fireEvent.click(within(dialog).getByRole("button", { name: "Headless agent" }));
    fireEvent.change(within(dialog).getByRole("textbox", { name: "Name" }), { target: { value: "x" } });
    fireEvent.click(within(dialog).getByRole("checkbox", { name: "Northwind" }));
    const box = within(dialog).getByRole("checkbox", { name: "Delete mail" }) as HTMLInputElement;
    expect(box.checked).toBe(false);
    fireEvent.click(box);
    fireEvent.click(within(dialog).getByRole("button", { name: "Add agent" }));
    await waitFor(() => expect(calls.some((call) => call.method === "POST")).toBe(true));
    expect(calls.find((call) => call.method === "POST")!.body).toMatchObject({ grants: [{ permissions: { email_delete: true, email_read: false } }] });
  });
});
