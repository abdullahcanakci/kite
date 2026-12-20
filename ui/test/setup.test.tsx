import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import type { ProjectSetup, RunSetupResponse, SetupStep, Zone } from "../src/api/types";
import { address, baseRoutes, mockApi, projectA, projectDetail, renderApp } from "./utils";

/* Cloudflare setup automation in the panel. Sample data only; ids are synthetic. */

const available = { "GET /api/setup": { body: { available: true, missing: [] } } };
const unavailable = { "GET /api/setup": { body: { available: false, missing: ["CLOUDFLARE_API_TOKEN", "CLOUDFLARE_ACCOUNT_ID"] } } };

const zone = (name: string, over: Partial<Zone> = {}): Zone => ({ id: name.replace(/\W/g, "").padEnd(32, "0").slice(0, 32), name, status: "active", project_id: null, ...over });

const steps: SetupStep[] = [
  { key: "zone", label: "Find the domain's zone in Cloudflare", status: "done" },
  {
    key: "routing",
    label: "Turn on Email Routing",
    status: "needs_action",
    detail: "The domain already has MX records that point somewhere other than Cloudflare, so its mail goes to another provider today. Kite changed nothing.",
    hint: "Turning on Email Routing would take mail away from that provider.",
  },
  { key: "rules", label: "Routing rules for the addresses", status: "skipped", detail: "Needs Email Routing to be on first." },
  { key: "sending", label: "Onboard the domain for Email Sending", status: "failed", detail: "Cloudflare: Internal error (code 1000).", hint: "Try later." },
  { key: "events", label: "Send delivery events to Kite", status: "done" },
];

const setupOf = (over: Partial<ProjectSetup> = {}): ProjectSetup => ({
  available: true,
  missing: [],
  ran_at: "2026-12-20T09:42:00.000Z",
  zone_id: "1".repeat(32),
  steps,
  ...over,
});

describe("Add a project with setup automation", () => {
  it("step 1 picks the domain from the account's zones; used and inactive zones cannot be picked", async () => {
    const created = { ...projectA, id: "p9", name: "Harbor", domain: "harbor.example" };
    const { calls } = mockApi({
      ...baseRoutes,
      ...available,
      "GET /api/projects": { body: { projects: [projectA] } },
      "GET /api/zones": {
        body: {
          available: true,
          zones: [zone("harbor.example"), zone("northwind.example", { project_id: "p1" }), zone("pending.example", { status: "pending" })],
        },
      },
      "POST /api/projects": { status: 201, body: { project: created } },
      "GET /api/projects/p9": { body: { project: { ...created, addresses: [], dns_checks: null } } },
      "POST /api/projects/p9/setup": { body: { setup: setupOf(), project: { ...created, addresses: [], dns_checks: null }, dns: null } },
    });
    renderApp("/projects/new");
    const select = (await screen.findByRole("combobox", { name: "Domain" })) as HTMLSelectElement;
    await waitFor(() => expect(within(select).getAllByRole("option")).toHaveLength(4));
    const option = (name: string) => within(select).getByRole("option", { name: new RegExp(`^${name}`) }) as HTMLOptionElement;
    expect(option("northwind.example").disabled).toBe(true);
    expect(option("northwind.example").textContent).toContain("already a project");
    expect(option("pending.example").disabled).toBe(true);
    expect(option("harbor.example").disabled).toBe(false);
    fireEvent.change(select, { target: { value: zone("harbor.example").id } });
    fireEvent.click(screen.getByRole("button", { name: "Continue to DNS records" }));
    expect(await screen.findByRole("heading", { name: "Set up in Cloudflare" })).toBeTruthy();
    expect(calls.find((call) => call.method === "POST" && call.path === "/api/projects")?.body).toMatchObject({
      domain: "harbor.example",
      zone_id: zone("harbor.example").id,
    });
  });

  it("step 2 runs setup once and shows each step, with what to do for needs_action and failed", async () => {
    const detail = projectDetail({ id: "p9", addresses: [] });
    const answer: RunSetupResponse = { setup: setupOf(), project: detail, dns: null };
    const { calls } = mockApi({
      ...baseRoutes,
      ...available,
      "GET /api/projects": { body: { projects: [projectA] } },
      "GET /api/projects/p9": { body: { project: detail } },
      "POST /api/projects/p9/setup": { body: answer },
    });
    renderApp("/projects/p9/setup/2", { strict: true });
    const list = await screen.findByRole("list", { name: "Cloudflare setup steps" });
    const rows = within(list).getAllByRole("listitem");
    expect(rows.map((row) => row.querySelector(".chip")?.textContent)).toEqual(["Done", "Action needed", "Skipped", "Failed", "Done"]);
    expect(within(rows[1]!).getByText(/goes to another provider today/)).toBeTruthy();
    expect(within(rows[1]!).getByText(/take mail away from that provider/)).toBeTruthy();
    expect(within(rows[3]!).getByText("Try later.")).toBeTruthy();
    expect(calls.filter((call) => call.path === "/api/projects/p9/setup" && call.method === "POST")).toHaveLength(1);
    expect(calls.some((call) => call.path.endsWith("/dns-check"))).toBe(false);
    fireEvent.click(screen.getByRole("button", { name: "Run again" }));
    await waitFor(() => expect(calls.filter((call) => call.path === "/api/projects/p9/setup" && call.method === "POST")).toHaveLength(2));
  });

  it("step 3 says each address becomes a routing rule", async () => {
    mockApi({
      ...baseRoutes,
      ...available,
      "GET /api/projects": { body: { projects: [projectA] } },
      "GET /api/projects/p1": { body: { project: projectDetail({ addresses: [address({ routing_rule_status: "done", routing_rule_id: "r1" })] }) } },
    });
    renderApp("/projects/p1/setup/3");
    expect(await screen.findByText(/Each address becomes a routing rule in Cloudflare/)).toBeTruthy();
    expect(await screen.findByRole("columnheader", { name: "Routing rule" })).toBeTruthy();
  });
});

describe("without automation", () => {
  it("step 1 is the text field, and no zones are asked for", async () => {
    const { calls } = mockApi({ ...baseRoutes, ...unavailable, "GET /api/projects": { body: { projects: [projectA] } } });
    renderApp("/projects/new");
    const domain = await screen.findByLabelText("Domain");
    expect(domain.tagName).toBe("INPUT");
    await waitFor(() => expect(calls.some((call) => call.path === "/api/setup")).toBe(true));
    expect(calls.some((call) => call.path === "/api/zones")).toBe(false);
  });

  it("step 2 is today's DNS check with a note on enabling automation", async () => {
    const detail = projectDetail({ id: "p9", addresses: [] });
    const { calls } = mockApi({
      ...baseRoutes,
      ...unavailable,
      "GET /api/projects": { body: { projects: [projectA] } },
      "GET /api/projects/p9": { body: { project: detail } },
      "POST /api/projects/p9/dns-check": {
        body: {
          project: detail,
          dns: { domain: detail.domain, checked_at: "2026-12-20T09:42:00.000Z", receiving_status: "unknown", sending_status: "unknown", checks: [], not_checked: [] },
        },
      },
    });
    renderApp("/projects/p9/setup/2");
    expect(await screen.findByRole("heading", { name: "DNS records" })).toBeTruthy();
    expect(screen.getByText(/Kite can do these steps itself/)).toBeTruthy();
    await waitFor(() => expect(calls.some((call) => call.path === "/api/projects/p9/dns-check")).toBe(true));
    expect(calls.some((call) => call.path.endsWith("/setup") && call.method === "POST")).toBe(false);
  });

  it("the project page has no Cloudflare setup section and adding a catch-all asks nothing", async () => {
    const { calls } = mockApi({
      ...baseRoutes,
      ...unavailable,
      "GET /api/projects": { body: { projects: [projectA] } },
      "GET /api/projects/p1": { body: { project: projectDetail({ addresses: [address()] }) } },
      "POST /api/projects/p1/addresses": (call) => ({ status: 201, body: { address: address({ id: "a9", ...(call.body as object) }) } }),
    });
    renderApp("/projects/p1");
    await screen.findByDisplayValue("Northwind");
    expect(screen.queryByRole("heading", { name: "Cloudflare setup" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Add address" }));
    const dialog = screen.getByRole("dialog", { name: "Add an address" });
    fireEvent.click(within(dialog).getByLabelText(/Catch-all/));
    fireEvent.click(within(dialog).getByRole("button", { name: "Add address" }));
    await waitFor(() => expect(calls.some((call) => call.method === "POST")).toBe(true));
    expect(calls.find((call) => call.method === "POST")?.body).toEqual({ local_part: "*", can_send: false, copy_to: null });
  });
});

describe("Projects with automation", () => {
  it("adding a catch-all asks first, in plain words, and sends the confirmation", async () => {
    const { calls } = mockApi({
      ...baseRoutes,
      ...available,
      "GET /api/projects": { body: { projects: [projectA] } },
      "GET /api/projects/p1": { body: { project: projectDetail({ addresses: [address()] }) } },
      "GET /api/projects/p1/setup": { body: { setup: setupOf() } },
      "POST /api/projects/p1/addresses": {
        status: 201,
        body: { address: address({ id: "a9", local_part: "*", can_send: 0, routing_rule_id: "catch_all", routing_rule_status: "done" }) },
      },
    });
    renderApp("/projects/p1");
    fireEvent.click(await screen.findByRole("button", { name: "Add address" }));
    const dialog = screen.getByRole("dialog", { name: "Add an address" });
    fireEvent.click(within(dialog).getByLabelText(/Catch-all/));
    fireEvent.click(within(dialog).getByRole("button", { name: "Add address" }));
    const confirm = await screen.findByRole("alertdialog", { name: "Send all mail for northwind.example to Kite?" });
    expect(within(confirm).getByText(/every address of the domain that has no rule of its own delivers to Kite/)).toBeTruthy();
    expect(calls.some((call) => call.method === "POST")).toBe(false);
    fireEvent.click(within(confirm).getByRole("button", { name: "Use the catch-all" }));
    await waitFor(() => expect(calls.some((call) => call.method === "POST")).toBe(true));
    expect(calls.find((call) => call.method === "POST")?.body).toEqual({ local_part: "*", can_send: false, copy_to: null, confirm_catch_all: true });
    expect(await screen.findByText(/\*@northwind.example added; its routing rule is in place/)).toBeTruthy();
  });

  it("an address whose rule failed shows why; the project page shows the setup steps and runs them again", async () => {
    const failed = address({ local_part: "sales", routing_rule_status: "failed", routing_rule_detail: "Cloudflare: Try again later (code 2001)." });
    const detail = projectDetail({ addresses: [failed] });
    const { calls } = mockApi({
      ...baseRoutes,
      ...available,
      "GET /api/projects": { body: { projects: [projectA] } },
      "GET /api/projects/p1": { body: { project: detail } },
      "GET /api/projects/p1/setup": { body: { setup: setupOf() } },
      "POST /api/projects/p1/setup": { body: { setup: setupOf(), project: detail, dns: null } },
    });
    renderApp("/projects/p1");
    expect(await screen.findByText("Cloudflare: Try again later (code 2001).")).toBeTruthy();
    const section = (await screen.findByRole("heading", { name: "Cloudflare setup" })).closest("section")!;
    expect(await within(section).findByText("Turn on Email Routing")).toBeTruthy();
    expect(within(section).getByText("Action needed")).toBeTruthy();
    fireEvent.click(within(section).getByRole("button", { name: "Run setup again" }));
    await waitFor(() => expect(calls.some((call) => call.method === "POST" && call.path === "/api/projects/p1/setup")).toBe(true));
    expect(await screen.findByText(/2 steps need attention/)).toBeTruthy();
  });

  it("the remove-project dialog says Kite removes only its own rules", async () => {
    mockApi({
      ...baseRoutes,
      ...available,
      "GET /api/projects": { body: { projects: [projectA] } },
      "GET /api/projects/p1": { body: { project: projectDetail() } },
      "GET /api/projects/p1/setup": { body: { setup: setupOf({ steps: [], ran_at: null }) } },
    });
    renderApp("/projects/p1");
    expect(await screen.findByText(/has not set this domain up in Cloudflare yet/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Remove project" }));
    const dialog = screen.getByRole("alertdialog", { name: "Remove Northwind?" });
    expect(within(dialog).getByText(/removes the routing rules it created for it in Cloudflare; Email Routing stays on/)).toBeTruthy();
  });
});
