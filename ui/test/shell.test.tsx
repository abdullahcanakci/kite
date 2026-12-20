import { screen, within } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { baseRoutes, mockApi, projectA, projectDetail, renderApp } from "./utils";

describe("app shell", () => {
  it("shows how to sign in when /api/me answers 401", async () => {
    mockApi({ "GET /api/me": { status: 401, body: { error: { code: "unauthorized", message: "Missing Cloudflare Access token" } } } });
    renderApp("/inbox");
    expect(await screen.findByRole("heading", { name: "You are not signed in" })).toBeTruthy();
    expect(screen.getByText(/Missing Cloudflare Access token/)).toBeTruthy();
  });

  it("explains when Access is not configured", async () => {
    mockApi({
      "GET /api/me": {
        status: 401,
        body: { error: { code: "unauthorized", message: "Cloudflare Access is not configured for this Worker" } },
      },
    });
    renderApp("/inbox");
    expect(await screen.findByRole("heading", { name: "Cloudflare Access is not set up" })).toBeTruthy();
    expect(screen.getByText("DEV_OWNER_EMAIL")).toBeTruthy();
  });

  it("has the six navigation entries, the drafts count and who is signed in", async () => {
    mockApi({
      ...baseRoutes,
      "GET /api/counts": { body: { drafts_pending: 2 } },
      "GET /api/projects": { body: { projects: [projectA] } },
      "GET /api/messages\\?.*": { body: { messages: [], next_cursor: null } },
    });
    renderApp("/inbox");
    const nav = await screen.findByRole("navigation", { name: "Main" });
    expect(await screen.findByRole("link", { name: "Agent drafts, 2 waiting" })).toBeTruthy();
    for (const name of ["Inbox", "Sent", "Templates", "Agents", "Projects"]) {
      expect(screen.getByRole("link", { name })).toBeTruthy();
    }
    expect(screen.getByRole("link", { name: "Inbox" }).getAttribute("aria-current")).toBe("page");
    // The avatar is a link to This device now; its name still says who is signed in.
    const avatar = within(nav).getByRole("link", { name: "This device and notifications, signed in as owner@kite.example" });
    expect(avatar.getAttribute("href")).toBe("/device");
  });

  it("has no placeholder screens left: New message is a real form with a back arrow", async () => {
    mockApi({
      ...baseRoutes,
      "GET /api/projects": { body: { projects: [projectA] } },
      "GET /api/projects/p1": { body: { project: projectDetail() } },
    });
    renderApp("/compose");
    expect(await screen.findByRole("heading", { name: "New message" })).toBeTruthy();
    expect(screen.queryByText("Coming next")).toBeNull();
    expect(screen.getByRole("button", { name: "Back to Inbox" })).toBeTruthy();
    expect(await screen.findByRole("combobox", { name: "From" })).toBeTruthy();
  });
});
