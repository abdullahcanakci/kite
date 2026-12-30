import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import type { DnsCheck, DnsCheckResponse, ProjectDetail } from "../src/api/types";
import { baseRoutes, mockApi, projectA, projectB, projectDetail, renderApp } from "./utils";

const record = (over: Partial<DnsCheck> & Pick<DnsCheck, "key" | "name">): DnsCheck => ({
  label: "Receiving: mail for the domain reaches Cloudflare",
  purpose: "receiving",
  required: true,
  type: "MX",
  status: "ok",
  expected: "route1.mx.cloudflare.net",
  found: ["13 route1.mx.cloudflare.net"],
  ...over,
});

/** The seven records the server checks, for `domain`, all ok unless overridden by key. */
function records(domain: string, over: Record<string, Partial<DnsCheck>> = {}): DnsCheck[] {
  const spf = "v=spf1 include:_spf.mx.cloudflare.net ~all";
  const base: DnsCheck[] = [
    record({ key: "receiving_mx", name: domain }),
    record({ key: "receiving_spf", name: domain, type: "TXT", label: "Receiving: SPF", expected: spf, found: [spf] }),
    record({ key: "receiving_dkim", name: `cf2024-1._domainkey.${domain}`, type: "TXT", label: "Receiving: DKIM for forwarded mail", required: false, expected: "v=DKIM1; p=<key>", found: ["v=DKIM1; p=MIIB"] }),
    record({ key: "sending_mx", name: `cf-bounce.${domain}`, purpose: "sending", label: "Sending: where bounces come back" }),
    record({ key: "sending_spf", name: `cf-bounce.${domain}`, purpose: "sending", type: "TXT", label: "Sending: SPF for the bounce address", expected: spf, found: [spf] }),
    record({ key: "sending_dkim", name: `cf-bounce._domainkey.${domain}`, purpose: "sending", type: "TXT", label: "Sending: DKIM signature", expected: "v=DKIM1; p=<key>", found: ["v=DKIM1; p=MIIB"] }),
    record({ key: "sending_dmarc", name: `_dmarc.${domain}`, purpose: "sending", type: "TXT", label: "Sending: DMARC policy", required: false, expected: "v=DMARC1; p=reject;", found: ["v=DMARC1; p=reject;"] }),
  ];
  return base.map((check) => ({ ...check, ...over[check.key] }));
}

const NOT_CHECKED = ["Whether Email Routing is turned on for the domain and its routing rules deliver to this Worker."];

function dnsAnswer(project: ProjectDetail, checks: DnsCheck[], statuses: Pick<ProjectDetail, "receiving_status" | "sending_status">): DnsCheckResponse {
  const checked_at = "2026-12-20T09:42:00.000Z";
  return {
    project: { ...project, ...statuses, dns_checked_at: checked_at, dns_checks: checks },
    dns: { domain: project.domain, checked_at, checks, not_checked: NOT_CHECKED, ...statuses },
  };
}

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

  it("mutes a project's notifications, and marks muted projects in the list", async () => {
    let muted = false;
    const { calls } = mockApi({
      ...baseRoutes,
      "GET /api/projects": () => ({ body: { projects: [{ ...projectA, notifications_muted: muted }, projectB] } }),
      "GET /api/projects/p1": () => ({ body: { project: projectDetail({ notifications_muted: muted }) } }),
      "PATCH /api/projects/p1": (call) => {
        muted = (call.body as { notifications_muted: boolean }).notifications_muted;
        return { body: { project: { ...projectA, notifications_muted: muted } } };
      },
    });
    renderApp("/projects/p1");
    const toggle = (await screen.findByRole("checkbox", { name: "Mute notifications" })) as HTMLInputElement;
    const save = screen.getByRole("button", { name: "Save" }) as HTMLButtonElement;
    expect(toggle.checked).toBe(false);
    expect(screen.getByText("No push notifications for this project’s mail, drafts or bounces.")).toBeTruthy();
    expect(screen.queryByText("Muted")).toBeNull();

    fireEvent.click(toggle);
    expect(save.disabled).toBe(false);
    fireEvent.click(save);
    const list = screen.getByRole("region", { name: "Project list" });
    const label = await within(list).findByText("Muted");
    expect(label.closest("a")?.getAttribute("href")).toBe("/projects/p1");
    expect(within(list).getAllByText("Muted")).toHaveLength(1);
    expect(calls.find((call) => call.method === "PATCH")?.body).toEqual({ name: "Northwind", color: "#0B5E58", notifications_muted: true });
    await waitFor(() => expect(save.disabled).toBe(true));

    fireEvent.click(toggle);
    fireEvent.click(save);
    await waitFor(() => expect(within(list).queryByText("Muted")).toBeNull());
    expect(calls.filter((call) => call.method === "PATCH").at(-1)?.body).toMatchObject({ notifications_muted: false });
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

  it("add a project: step 1 creates it and moves on to DNS, which checks the records once", async () => {
    const created = { ...projectA, id: "p9", name: "Harbor", domain: "harbor.example", color: "#8B5CF6" };
    const detail = { ...created, addresses: [], dns_checks: null };
    const { calls } = mockApi({
      ...baseRoutes,
      "GET /api/projects": { body: { projects: [projectA] } },
      "POST /api/projects": { status: 201, body: { project: created } },
      "GET /api/projects/p9": { body: { project: detail } },
      "POST /api/projects/p9/dns-check": {
        body: dnsAnswer(detail, records("harbor.example"), { receiving_status: "working", sending_status: "working" }),
      },
    });
    renderApp("/projects/new");
    fireEvent.change(await screen.findByLabelText("Domain"), { target: { value: "Harbor.example" } });
    fireEvent.change(screen.getByLabelText("Project name"), { target: { value: "Harbor" } });
    fireEvent.click(screen.getByRole("button", { name: "Violet" }));
    fireEvent.click(screen.getByRole("button", { name: "Continue to DNS records" }));
    expect(await screen.findByRole("heading", { name: "DNS records" })).toBeTruthy();
    expect(calls.find((call) => call.method === "POST")?.body).toEqual({ domain: "harbor.example", name: "Harbor", color: "#8B5CF6" });
    expect(await screen.findAllByText("OK")).toHaveLength(7);
    expect(calls.filter((call) => call.path === "/api/projects/p9/dns-check")).toHaveLength(1);
    expect(screen.getByText(/Receiving records are in place. Sending records are in place./)).toBeTruthy();
  });

  it("DNS step: shows each record with expected value, what was found and its status, and checks again", async () => {
    const detail = projectDetail({ id: "p9", domain: "harbor.example", name: "Harbor" });
    const checks = records("harbor.example", {
      sending_mx: { status: "missing", found: [], hint: "No MX record on cf-bounce.harbor.example." },
      sending_spf: { status: "wrong", found: ["v=spf1 include:_spf.example.net -all"] },
      sending_dmarc: { status: "missing", found: [] },
    });
    let posts = 0;
    const { calls } = mockApi({
      ...baseRoutes,
      "GET /api/projects": { body: { projects: [projectA] } },
      "GET /api/projects/p9": { body: { project: detail } },
      "POST /api/projects/p9/dns-check": () => {
        posts++;
        return { body: dnsAnswer(detail, checks, { receiving_status: "working", sending_status: "broken" }) };
      },
    });
    renderApp("/projects/p9/setup/2");
    const table = await screen.findByRole("table");
    const names = within(table).getAllByRole("rowheader").map((header) => header.textContent);
    expect(names).toEqual([
      "MX harbor.example",
      "TXT harbor.example",
      "TXT cf2024-1._domainkey.harbor.example",
      "MX cf-bounce.harbor.example",
      "TXT cf-bounce.harbor.example",
      "TXT cf-bounce._domainkey.harbor.example",
      "TXT _dmarc.harbor.example",
    ]);
    expect(within(table).getAllByText("Missing")).toHaveLength(2);
    expect(within(table).getByText("Wrong")).toBeTruthy();
    expect(within(table).getByText("v=spf1 include:_spf.example.net -all")).toBeTruthy();
    expect(within(table).getByText("No MX record on cf-bounce.harbor.example.")).toBeTruthy();
    expect(within(table).getAllByText("v=spf1 include:_spf.mx.cloudflare.net ~all", { selector: ".mono.break.small" }).length).toBeGreaterThan(0);
    expect(within(table).getByRole("button", { name: "Copy the expected value for _dmarc.harbor.example" })).toBeTruthy();
    // A placeholder is not offered for copying.
    expect(within(table).queryByRole("button", { name: "Copy the expected value for cf-bounce._domainkey.harbor.example" })).toBeNull();
    expect(screen.getByText(/Sending records are missing or wrong: open Email Service › Email Sending › Onboard domain/)).toBeTruthy();
    expect(screen.getByText(/receiving is proven when the test message in step 4 arrives/)).toBeTruthy();
    expect(screen.getByRole("heading", { name: "What Kite cannot check from DNS" })).toBeTruthy();
    expect(screen.getByText(NOT_CHECKED[0]!)).toBeTruthy();

    expect(posts).toBe(1);
    fireEvent.click(screen.getByRole("button", { name: "Check again" }));
    await waitFor(() => expect(posts).toBe(2));
    expect(calls.filter((call) => call.method === "POST").every((call) => call.body === undefined)).toBe(true);
  });

  it("DNS step: under StrictMode, as in the real panel, checks once and shows the result", async () => {
    const detail = projectDetail({ id: "p9", domain: "harbor.example" });
    const { calls } = mockApi({
      ...baseRoutes,
      "GET /api/projects": { body: { projects: [projectA] } },
      "GET /api/projects/p9": { body: { project: detail } },
      "POST /api/projects/p9/dns-check": { body: dnsAnswer(detail, records("harbor.example"), { receiving_status: "working", sending_status: "working" }) },
    });
    renderApp("/projects/p9/setup/2", { strict: true });
    expect(await screen.findAllByText("OK")).toHaveLength(7);
    expect(calls.filter((call) => call.path === "/api/projects/p9/dns-check")).toHaveLength(1);
  });

  it("DNS step: a record that could not be looked up is 'Not checked', and the summary says so", async () => {
    const detail = projectDetail({ id: "p9", domain: "harbor.example" });
    const checks = records("harbor.example", {
      receiving_mx: { status: "unknown", found: [], hint: "Kite could not look this record up just now. Check again in a minute." },
    });
    mockApi({
      ...baseRoutes,
      "GET /api/projects": { body: { projects: [projectA] } },
      "GET /api/projects/p9": { body: { project: detail } },
      "POST /api/projects/p9/dns-check": { body: dnsAnswer(detail, checks, { receiving_status: "unknown", sending_status: "working" }) },
    });
    renderApp("/projects/p9/setup/2");
    const table = await screen.findByRole("table");
    expect(within(table).getByText("Not checked")).toBeTruthy();
    expect(within(table).getByText("Could not look up")).toBeTruthy();
    expect(within(table).queryByText("Missing")).toBeNull();
    expect(screen.getByText(/Kite could not look up every receiving record just now/)).toBeTruthy();
  });

  it("DNS step: when the check itself fails, says nothing was checked", async () => {
    mockApi({
      ...baseRoutes,
      "GET /api/projects": { body: { projects: [projectA] } },
      "GET /api/projects/p9": { body: { project: projectDetail({ id: "p9" }) } },
      "POST /api/projects/p9/dns-check": { status: 500, body: { error: { code: "internal", message: "Something went wrong" } } },
    });
    renderApp("/projects/p9/setup/2");
    expect(await screen.findByText(/Nothing was checked/)).toBeTruthy();
    expect(screen.queryByRole("table")).toBeNull();
  });

  it("project page: a broken domain shows the banner with what is missing, and Check again re-posts", async () => {
    const checks = records("northwind.example", { sending_dkim: { status: "missing", found: [] } });
    const broken = projectDetail({ sending_status: "broken", receiving_status: "working", dns_checked_at: "2026-12-20T07:10:00.000Z", dns_checks: checks });
    const { calls } = mockApi({
      ...baseRoutes,
      "GET /api/projects": { body: { projects: [{ ...projectA, sending_status: "broken", receiving_status: "working" }] } },
      "GET /api/projects/p1": { body: { project: broken } },
      "POST /api/projects/p1/dns-check": {
        body: dnsAnswer(broken, records("northwind.example"), { receiving_status: "working", sending_status: "working" }),
      },
    });
    renderApp("/projects/p1");
    const banner = await screen.findByRole("alert");
    expect(within(banner).getByText("Sending is not working for northwind.example")).toBeTruthy();
    expect(within(banner).getByText(/Cf-bounce._domainkey not found/)).toBeTruthy();
    expect(within(banner).getByText(/Receiving records were in place at the last check/)).toBeTruthy();
    expect(within(banner).getByRole("link", { name: "Open in Cloudflare" })).toBeTruthy();
    expect(screen.getByText("cf-bounce._domainkey not found")).toBeTruthy();
    expect(screen.getByText("MX and SPF records in place")).toBeTruthy();
    const list = screen.getByRole("region", { name: "Project list" });
    expect(within(list).getByText("Sending: broken")).toBeTruthy();

    fireEvent.click(within(banner).getByRole("button", { name: "Check again" }));
    await waitFor(() => expect(calls.some((call) => call.method === "POST" && call.path === "/api/projects/p1/dns-check")).toBe(true));
    expect(await screen.findByText("DNS checked")).toBeTruthy();
    await waitFor(() => expect(screen.queryByRole("alert")).toBeNull());
    expect(screen.getByText("Bounce MX, SPF and DKIM records in place")).toBeTruthy();
  });

  it("project page: a broken status kept through an inconclusive check says so instead of naming records", async () => {
    const checks = records("northwind.example", { sending_dkim: { status: "unknown", found: [] } });
    mockApi({
      ...baseRoutes,
      "GET /api/projects": { body: { projects: [projectA] } },
      "GET /api/projects/p1": {
        body: { project: projectDetail({ sending_status: "broken", receiving_status: "working", dns_checked_at: "2026-12-20T07:10:00.000Z", dns_checks: checks }) },
      },
    });
    renderApp("/projects/p1");
    const banner = await screen.findByRole("alert");
    expect(within(banner).getByText(/An earlier check found records missing or wrong; the last check could not look every record up/)).toBeTruthy();
    expect(screen.getByText("Some records could not be looked up in the last check")).toBeTruthy();
  });

  it("project page: before any check, says so and offers to check", async () => {
    mockApi({
      ...baseRoutes,
      "GET /api/projects": { body: { projects: [projectA] } },
      "GET /api/projects/p1": { body: { project: projectDetail() } },
    });
    renderApp("/projects/p1");
    expect(await screen.findByText(/DNS not checked yet/)).toBeTruthy();
    expect(screen.getAllByText("Not checked yet")).toHaveLength(2);
    expect(screen.getByRole("button", { name: "Check DNS again" })).toBeTruthy();
  });
});
