import { afterEach, describe, expect, it, vi } from "vitest";
import type { ProjectSetupResponse, RunSetupResponse, SetupAvailabilityResponse, ZoneListResponse } from "../src/api/types";
import { cloudflareClient, CloudflareError, scrub } from "../src/lib/cloudflare";
import { all, first } from "../src/services/db";
import { createAddress, createProject, deleteAddress, deleteProject, updateAddress, type Address } from "../src/services/projects";
import { listZones, runSetup, setupAvailability, setupStatus } from "../src/services/setup";
import { accessEnv, json } from "./api-helpers";
import { ACCOUNT, cloudflareEnv, emptyResolver, FakeCloudflare, TOKEN } from "./cloudflare-fake";
import { agent, appError, env, makeProject, owner, uniqueDomain } from "./helpers";
import { agentKey, mcpFetch, rpcBody } from "./mcp-helpers";

afterEach(() => {
  vi.restoreAllMocks();
});

const cfEnv = cloudflareEnv(env);

/** A fake with a zone for a new project's domain, and the project (default addresses: hello, billing). */
async function setupFixture(addresses: string[] = ["hello", "billing"]) {
  const cf = new FakeCloudflare();
  const domain = uniqueDomain("setup");
  const zone = cf.addZone(domain);
  // Addresses are created without automation, as if they existed before the token was set.
  const tp = await makeProject({ domain, addresses });
  const deps = { fetcher: cf.fetcher, resolve: emptyResolver() };
  return { cf, zone, tp, deps, domain };
}

/** The CloudflareError a call rejects with. */
async function cfError(promise: Promise<unknown>): Promise<CloudflareError> {
  const error = await promise.then(() => null, (e: unknown) => e);
  if (!(error instanceof CloudflareError)) throw new Error("Expected a CloudflareError");
  return error;
}

const statuses = (result: RunSetupResponse) => Object.fromEntries(result.setup.steps.map((step) => [step.key, step.status]));
const addressRow = (id: string) => first<Address>(env.DB, "SELECT * FROM addresses WHERE id = ?", id);

describe("the Cloudflare client", () => {
  it("refuses ids that are not 32 hex before any request, and paths it did not build", async () => {
    const cf = new FakeCloudflare();
    const fetcher = vi.fn(cf.fetcher);
    const tp = await makeProject({ addresses: [] });
    // A stored zone id of the wrong shape (as if written before validation existed) never becomes a path.
    await env.DB.prepare("UPDATE projects SET zone_id = ? WHERE id = ?").bind("../../accounts/x", tp.project.id).run();
    const address = await createAddress(cfEnv, owner(), tp.project.id, { local_part: "support" }, { fetcher });
    expect(address.routing_rule_status).toBe("skipped");
    expect((await appError(createProject(cfEnv, owner(), { domain: uniqueDomain(), zone_id: "not-a-zone" }))).status).toBe(400);
    const client = cloudflareClient(TOKEN, fetcher);
    await expect(client.get("../zones")).rejects.toThrow(CloudflareError);
    await expect(client.get("/zones//x")).rejects.toThrow(CloudflareError);
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("maps Cloudflare's error envelope to code and message, and scrubs the token", async () => {
    const client = cloudflareClient("wrong-token", new FakeCloudflare().fetcher);
    const error = await cfError(client.get("/zones"));
    expect(error).toBeInstanceOf(CloudflareError);
    expect([error.status, error.code]).toEqual([403, "10000"]);
    expect(error.message).not.toContain("wrong-token");
    expect(error.message).toContain("[redacted]");
    expect(scrub(`x ${TOKEN} y`, TOKEN)).toBe("x [redacted] y");
  });

  it("turns a network error and a non-JSON answer into typed errors", async () => {
    const offline = cloudflareClient(TOKEN, async () => {
      throw new Error(`connect failed with ${TOKEN}`);
    });
    const error = await cfError(offline.get("/zones"));
    expect([error.status, error.code]).toEqual([0, "network"]);
    expect(error.message).not.toContain(TOKEN);
    const html = cloudflareClient(TOKEN, async () => new Response("<html>", { status: 502 }));
    expect((await cfError(html.get("/zones"))).code).toBe("bad_response");
  });
});

describe("without a token", () => {
  it("reports unavailable everywhere and makes no request at all", async () => {
    const spy = vi.spyOn(globalThis, "fetch");
    const tp = await makeProject({ addresses: [] });
    expect(setupAvailability(env, owner())).toEqual({ available: false, missing: ["CLOUDFLARE_API_TOKEN", "CLOUDFLARE_ACCOUNT_ID"] });
    expect(await listZones(env, owner())).toEqual({ available: false, zones: [] });
    const result = await runSetup(env, owner(), tp.project.id);
    expect(new Set(result.setup.steps.map((step) => step.status))).toEqual(new Set(["unavailable"]));
    expect(result.dns).toBeNull();
    // Addresses work as before: no rule, no confirmation, no status.
    const catchAll = await createAddress(env, owner(), tp.project.id, { local_part: "*" });
    expect(catchAll).toMatchObject({ routing_rule_id: null, routing_rule_status: null });
    await deleteAddress(env, owner(), catchAll.id);
    await deleteProject(env, owner(), tp.project.id);
    // The API too.
    expect((await json<SetupAvailabilityResponse>("/api/setup")).body.available).toBe(false);
    expect((await json<ZoneListResponse>("/api/zones")).body).toEqual({ available: false, zones: [] });
    expect(spy).not.toHaveBeenCalled();
  });

  it("names an invalid account id or worker name as missing", () => {
    expect(setupAvailability(cloudflareEnv(env, { CLOUDFLARE_ACCOUNT_ID: "123" }), owner()).missing).toEqual(["CLOUDFLARE_ACCOUNT_ID"]);
    expect(setupAvailability(cloudflareEnv(env, { KITE_WORKER_NAME: "Not A Name" }), owner()).missing).toEqual(["KITE_WORKER_NAME"]);
    expect(setupAvailability(cfEnv, owner())).toEqual({ available: true, missing: [] });
  });
});

describe("listZones", () => {
  it("reads every page and marks zones a project already uses", async () => {
    const cf = new FakeCloudflare();
    for (let i = 0; i < 60; i++) cf.addZone(`zone-${String(i).padStart(2, "0")}.example`);
    const used = cf.zones[7]!;
    const { project } = await makeProject({ domain: used.name, addresses: [] });
    const { available, zones } = await listZones(cfEnv, owner(), { fetcher: cf.fetcher });
    expect(available).toBe(true);
    expect(zones).toHaveLength(60);
    expect(cf.requests.map((request) => request.query.get("page"))).toEqual(["1", "2"]);
    expect(cf.requests[0]!.query.get("account.id")).toBe(ACCOUNT);
    expect(zones.find((zone) => zone.id === used.id)?.project_id).toBe(project.id);
    expect(zones.filter((zone) => zone.project_id)).toHaveLength(1);
  });

  it("answers 502 with the scrubbed reason when Cloudflare refuses", async () => {
    const cf = new FakeCloudflare();
    cf.fail("GET", /^\/zones$/, { status: 403, code: 9109, message: `Unauthorized: token ${TOKEN}` });
    const error = await appError(listZones(cfEnv, owner(), { fetcher: cf.fetcher }));
    expect(error.status).toBe(502);
    expect(error.message).not.toContain(TOKEN);
    expect(error.message).toContain("Zone: Read");
  });
});

describe("runSetup", () => {
  it("sets everything up, stores the ids, then a second run makes no writes", async () => {
    const { cf, zone, tp, deps } = await setupFixture();
    const first_ = await runSetup(cfEnv, owner(), tp.project.id, {}, deps);
    expect(statuses(first_)).toEqual({ zone: "done", routing: "done", rules: "done", sending: "done", events: "done" });
    expect(first_.dns).not.toBeNull();
    expect(zone.routing.enabled).toBe(true);
    expect(zone.rules.map((rule) => [rule.matchers[0]!.value, rule.actions[0], rule.name]).sort()).toEqual(
      [
        [`billing@${tp.project.domain}`, { type: "worker", value: ["kite"] }, `Kite: billing@${tp.project.domain}`],
        [`hello@${tp.project.domain}`, { type: "worker", value: ["kite"] }, `Kite: hello@${tp.project.domain}`],
      ],
    );
    const row = await first<Record<string, string | null>>(env.DB, "SELECT * FROM projects WHERE id = ?", tp.project.id);
    expect(row).toMatchObject({ zone_id: zone.id, sending_subdomain_id: zone.subdomains[0]!.tag, events_subscription_id: cf.subscriptions[0]!.id });
    expect(cf.subscriptions[0]).toMatchObject({
      source: { type: "email.sending", zone_id: zone.id, domain: tp.project.domain },
      destination: { type: "queues.queue", queue_id: cf.queues[0]!.queue_id },
      events: expect.arrayContaining(["message.delivered", "message.bounced"]),
    });
    expect((await addressRow(tp.addresses.hello!.id))).toMatchObject({ routing_rule_id: zone.rules.find((r) => r.matchers[0]!.value!.startsWith("hello"))!.id, routing_rule_status: "done" });

    const writes = cf.writes().length;
    const second = await runSetup(cfEnv, owner(), tp.project.id, {}, deps);
    expect(statuses(second)).toEqual({ zone: "done", routing: "done", rules: "done", sending: "done", events: "done" });
    expect(cf.writes()).toHaveLength(writes);
    expect(zone.rules).toHaveLength(2);
    expect(cf.subscriptions).toHaveLength(1);

    const stored = await setupStatus(cfEnv, owner(), tp.project.id);
    expect(stored).toMatchObject({ available: true, zone_id: zone.id });
    expect(stored.steps.map((step) => step.status)).toEqual(["done", "done", "done", "done", "done"]);
  });

  it("adopts what already exists instead of creating it twice", async () => {
    const { cf, zone, tp, deps, domain } = await setupFixture(["hello"]);
    zone.routing = { enabled: true, status: "ready" };
    zone.subdomains.push({ tag: "f".repeat(32), name: domain, enabled: true, dnsStatus: "ready", errors: [] });
    // A Kite rule whose id was lost (created, then the D1 write failed).
    zone.rules.push(cf.newRule({ name: `Kite: hello@${domain}`, matchers: [{ type: "literal", field: "to", value: `hello@${domain}` }], actions: [{ type: "worker", value: ["kite"] }] }));
    cf.subscriptions.push({ id: "sub-existing", source: { type: "email.sending", zone_id: zone.id, domain }, destination: { type: "queues.queue", queue_id: cf.queues[0]!.queue_id } });
    const result = await runSetup(cfEnv, owner(), tp.project.id, {}, deps);
    expect(statuses(result)).toEqual({ zone: "done", routing: "done", rules: "done", sending: "done", events: "done" });
    expect(cf.writes()).toEqual([]);
    expect((await addressRow(tp.addresses.hello!.id))?.routing_rule_id).toBe(zone.rules[0]!.id);
    expect(await first(env.DB, "SELECT sending_subdomain_id, events_subscription_id FROM projects WHERE id = ?", tp.project.id)).toEqual({
      sending_subdomain_id: "f".repeat(32),
      events_subscription_id: "sub-existing",
    });
  });

  it("Cloudflare refusing to enable routing (2008): failed with its message and the foreign-MX hint; rules skipped", async () => {
    const { cf, zone, tp, deps } = await setupFixture();
    zone.foreignMx = true;
    const result = await runSetup(cfEnv, owner(), tp.project.id, { steps: ["routing", "rules"] }, deps);
    expect(statuses(result)).toEqual({ zone: "done", routing: "failed", rules: "skipped" });
    expect(result.setup.steps[1]!.detail).toContain("Non-Cloudflare MX records exist");
    expect(result.setup.steps[1]!.hint).toMatch(/take mail away from that provider/);
    expect(zone.routing.enabled).toBe(false);
    expect(zone.rules).toEqual([]);
    // The refused enable is the only write attempted.
    expect(cf.writes().map((w) => `${w.method} ${w.path}`)).toEqual([`POST /zones/${zone.id}/email/routing/dns`]);
  });

  it("foreign MX seen in public DNS: Kite does not even ask Cloudflare to enable routing", async () => {
    const { cf, tp } = await setupFixture();
    const deps = { fetcher: cf.fetcher, resolve: emptyResolver(["10 mx.other-provider.example."]) };
    const result = await runSetup(cfEnv, owner(), tp.project.id, {}, deps);
    expect(statuses(result)).toMatchObject({ routing: "needs_action", rules: "skipped" });
    expect(cf.writes().some((w) => w.path.includes("/email/routing"))).toBe(false);
  });

  it("a failing step is failed with the scrubbed error; the other steps still run", async () => {
    const { cf, tp, deps } = await setupFixture();
    cf.fail("POST", /\/email\/sending\/subdomains$/, { status: 500, code: 1000, message: `Internal error (auth was Bearer ${TOKEN})` });
    cf.fail("GET", /\/queues$/, { status: 403, code: 10000, message: "Authentication error" });
    const result = await runSetup(cfEnv, owner(), tp.project.id, {}, deps);
    expect(statuses(result)).toEqual({ zone: "done", routing: "done", rules: "done", sending: "failed", events: "failed" });
    const sending = result.setup.steps.find((step) => step.key === "sending")!;
    expect(sending.detail).toContain("Internal error");
    expect(sending.detail).toContain("code 1000");
    expect(sending.detail).not.toContain(TOKEN);
    const events = result.setup.steps.find((step) => step.key === "events")!;
    expect(events.detail).toContain("Queues: Edit");
    expect(events.hint).toContain("wrangler queues subscription create kite-email-events --source email.sending");
    expect(await first(env.DB, "SELECT sending_subdomain_id FROM projects WHERE id = ?", tp.project.id)).toEqual({ sending_subdomain_id: null });
  });

  it("no zone: needs_action and every later step skipped", async () => {
    const cf = new FakeCloudflare();
    const tp = await makeProject();
    const result = await runSetup(cfEnv, owner(), tp.project.id, {}, { fetcher: cf.fetcher, resolve: emptyResolver() });
    expect(statuses(result)).toEqual({ zone: "needs_action", routing: "skipped", rules: "skipped", sending: "skipped", events: "skipped" });
    expect(result.dns).toBeNull();
    expect(cf.writes()).toEqual([]);
  });

  it("a zone that is not active, sending records not ready, and no events queue are needs_action", async () => {
    const { cf, zone, tp, deps, domain } = await setupFixture([]);
    zone.status = "pending";
    expect(statuses(await runSetup(cfEnv, owner(), tp.project.id, { steps: ["zone"] }, deps))).toEqual({ zone: "needs_action" });
    zone.status = "active";
    zone.subdomains.push({ tag: "d".repeat(32), name: domain, enabled: true, dnsStatus: "misconfigured", errors: ["spf.multiple"] });
    cf.queues = [];
    const result = await runSetup(cfEnv, owner(), tp.project.id, { steps: ["sending", "events"] }, deps);
    expect(statuses(result)).toEqual({ zone: "done", sending: "needs_action", events: "needs_action" });
    expect(result.setup.steps[1]!.detail).toContain("spf.multiple");
    expect(result.setup.steps[2]!.hint).toContain("wrangler queues create kite-email-events");
  });

  it("rules: when listing is refused, creates none", async () => {
    const { cf, zone, tp, deps } = await setupFixture();
    cf.fail("GET", /\/email\/routing\/rules$/, { status: 403, code: 10000, message: "Authentication error" });
    const result = await runSetup(cfEnv, owner(), tp.project.id, { steps: ["rules"] }, deps);
    expect(statuses(result).rules).toBe("failed");
    expect(result.setup.steps.find((step) => step.key === "rules")!.hint).toContain("Email Routing Account Rules Read");
    expect(zone.rules).toEqual([]);
  });

  it("ignores a zone of the same name in another account, even if Cloudflare ignored the filter", async () => {
    const { cf, zone, tp, deps } = await setupFixture([]);
    zone.account = "b".repeat(32);
    cf.strictAccountFilter = false;
    const result = await runSetup(cfEnv, owner(), tp.project.id, { steps: ["zone"] }, deps);
    expect(statuses(result)).toEqual({ zone: "needs_action" });
    expect(await first(env.DB, "SELECT zone_id FROM projects WHERE id = ?", tp.project.id)).toEqual({ zone_id: null });
    expect((await listZones(cfEnv, owner(), { fetcher: cf.fetcher })).zones.map((item) => item.id)).not.toContain(zone.id);
  });

  it("rules: once ids are stored, a run reads them by id and needs no list", async () => {
    const { cf, zone, tp, deps } = await setupFixture();
    await runSetup(cfEnv, owner(), tp.project.id, {}, deps);
    cf.fail("GET", /\/email\/routing\/rules$/, { status: 403, code: 10000, message: "Authentication error" });
    const writes = cf.writes().length;
    const again = await runSetup(cfEnv, owner(), tp.project.id, { steps: ["rules"] }, deps);
    expect(statuses(again).rules).toBe("done");
    expect(cf.writes()).toHaveLength(writes);
    expect(cf.requests.filter((r) => r.method === "GET" && r.path.startsWith(`/zones/${zone.id}/email/routing/rules/`))).not.toHaveLength(0);
  });

  it("refuses unknown step names", async () => {
    const { tp, deps } = await setupFixture();
    expect((await appError(runSetup(cfEnv, owner(), tp.project.id, { steps: ["everything"] }, deps))).status).toBe(400);
  });
});

describe("routing rules follow addresses", () => {
  async function ready(addresses: string[] = []) {
    const fixture = await setupFixture(addresses);
    await runSetup(cfEnv, owner(), fixture.tp.project.id, { steps: ["zone", "routing"] }, fixture.deps);
    return fixture;
  }

  it("creates a rule with the address, keeps it on update, removes it with the address", async () => {
    const { cf, zone, tp, deps } = await ready();
    const address = await createAddress(cfEnv, owner(), tp.project.id, { local_part: "support" }, deps);
    expect(address).toMatchObject({ routing_rule_status: "done", routing_rule_detail: null });
    expect(zone.rules.map((rule) => rule.id)).toEqual([address.routing_rule_id]);
    const writes = cf.writes().length;
    expect(await updateAddress(cfEnv, owner(), address.id, { can_send: false }, deps)).toMatchObject({ can_send: 0, routing_rule_status: "done" });
    expect(cf.writes()).toHaveLength(writes);
    await deleteAddress(cfEnv, owner(), address.id, deps);
    expect(zone.rules).toEqual([]);
    expect(await addressRow(address.id)).toBeNull();
  });

  it("a rule that fails is recorded on the address, which is kept; an update tries again", async () => {
    const { cf, zone, tp, deps } = await ready();
    cf.fail("POST", /\/email\/routing\/rules$/, { status: 500, code: 2001, message: "Try again later" }, { once: true });
    const address = await createAddress(cfEnv, owner(), tp.project.id, { local_part: "support" }, deps);
    expect(address).toMatchObject({ routing_rule_id: null, routing_rule_status: "failed" });
    expect(address.routing_rule_detail).toContain("Try again later");
    const retried = await updateAddress(cfEnv, owner(), address.id, {}, deps);
    expect(retried).toMatchObject({ routing_rule_status: "done" });
    expect(zone.rules).toHaveLength(1);
  });

  it("does not replace a rule it did not create, and leaves it when the address goes", async () => {
    const { cf, zone, tp, deps, domain } = await ready();
    const foreign = cf.newRule({ name: "forward to someone", matchers: [{ type: "literal", field: "to", value: `sales@${domain}` }], actions: [{ type: "forward", value: ["someone@elsewhere.example"] }] });
    zone.rules.push(foreign);
    const address = await createAddress(cfEnv, owner(), tp.project.id, { local_part: "sales" }, deps);
    expect(address).toMatchObject({ routing_rule_id: null, routing_rule_status: "needs_action" });
    expect(address.routing_rule_detail).toMatch(/does not replace rules it did not create/);
    expect(zone.rules).toEqual([foreign]);
    await deleteAddress(cfEnv, owner(), address.id, deps);
    expect(zone.rules).toEqual([foreign]);
    expect(cf.writes().filter((w) => w.path.includes("/rules"))).toEqual([]);
  });

  it("the catch-all needs confirmation, then points the zone's catch-all at Kite and resets it on removal", async () => {
    const { zone, tp, deps } = await ready();
    const refused = await appError(createAddress(cfEnv, owner(), tp.project.id, { local_part: "*" }, deps));
    expect([refused.status, refused.code]).toEqual([400, "confirm_catch_all"]);
    expect(await first(env.DB, "SELECT 1 FROM addresses WHERE project_id = ? AND local_part = '*'", tp.project.id)).toBeNull();
    const catchAll = await createAddress(cfEnv, owner(), tp.project.id, { local_part: "*", confirm_catch_all: true }, deps);
    expect(catchAll.routing_rule_status).toBe("done");
    expect(zone.catchAll).toMatchObject({ enabled: true, actions: [{ type: "worker", value: ["kite"] }], matchers: [{ type: "all" }] });
    await deleteAddress(cfEnv, owner(), catchAll.id, deps);
    expect(zone.catchAll).toMatchObject({ enabled: false, actions: [{ type: "drop" }] });
  });

  it("does not take over a catch-all that is already on for something else, even when confirmed", async () => {
    const { cf, zone, tp, deps } = await ready();
    zone.catchAll = { ...zone.catchAll, enabled: true, actions: [{ type: "forward", value: ["owner@elsewhere.example"] }] };
    const catchAll = await createAddress(cfEnv, owner(), tp.project.id, { local_part: "*", confirm_catch_all: true }, deps);
    expect(catchAll).toMatchObject({ routing_rule_id: null, routing_rule_status: "needs_action" });
    expect(cf.writes().some((w) => w.path.endsWith("catch_all"))).toBe(false);
  });

  it("setup reports a catch-all address that is not confirmed as needs_action and sets the rest", async () => {
    const { zone, tp, deps } = await setupFixture(["hello", "*"]);
    const result = await runSetup(cfEnv, owner(), tp.project.id, {}, deps);
    expect(statuses(result).rules).toBe("needs_action");
    expect(result.setup.steps.find((step) => step.key === "rules")!.detail).toMatch(/1 of 2 addresses route to Kite.*Confirm the catch-all/);
    expect(zone.catchAll.enabled).toBe(false);
    const confirmed = await runSetup(cfEnv, owner(), tp.project.id, { steps: ["rules"], confirm_catch_all: true }, deps);
    expect(statuses(confirmed).rules).toBe("done");
    expect(zone.catchAll.enabled).toBe(true);
  });

  it("deleting a project removes only Kite's rules; routing stays on", async () => {
    const { cf, zone, tp, deps, domain } = await setupFixture(["hello", "*"]);
    const foreign = cf.newRule({ name: "mine", matchers: [{ type: "literal", field: "to", value: `other@${domain}` }], actions: [{ type: "drop" }] });
    zone.rules.push(foreign);
    await runSetup(cfEnv, owner(), tp.project.id, { confirm_catch_all: true }, deps);
    expect(zone.rules).toHaveLength(2);
    await deleteProject(cfEnv, owner(), tp.project.id, deps);
    expect(zone.rules).toEqual([foreign]);
    expect(zone.catchAll.enabled).toBe(false);
    expect(zone.routing.enabled).toBe(true);
    expect(cf.writes().some((w) => w.method === "DELETE" && w.path.endsWith("/email/routing/dns"))).toBe(false);
  });

  it("writes no rule before setup found the zone and Email Routing on (foreign MX, or never run)", async () => {
    const { cf, zone, tp, deps } = await setupFixture([]);
    // Never run, though a zone id is stored (as the domain picker would).
    await env.DB.prepare("UPDATE projects SET zone_id = ? WHERE id = ?").bind(zone.id, tp.project.id).run();
    const early = await createAddress(cfEnv, owner(), tp.project.id, { local_part: "early" }, deps);
    expect(early).toMatchObject({ routing_rule_id: null, routing_rule_status: "skipped" });
    // Setup finds foreign MX: routing needs_action. Adding and saving addresses still writes nothing.
    zone.foreignMx = true;
    await runSetup(cfEnv, owner(), tp.project.id, {}, deps);
    const before = cf.writes().length;
    const late = await createAddress(cfEnv, owner(), tp.project.id, { local_part: "late" }, deps);
    const catchAll = await createAddress(cfEnv, owner(), tp.project.id, { local_part: "*", confirm_catch_all: true }, deps);
    await updateAddress(cfEnv, owner(), early.id, { can_send: false }, deps);
    expect([late.routing_rule_status, catchAll.routing_rule_status]).toEqual(["skipped", "skipped"]);
    expect(late.routing_rule_detail).toMatch(/Run setup/);
    expect(cf.writes().slice(before).filter((w) => w.path.includes("/email/routing/rules"))).toEqual([]);
    expect(zone.rules).toEqual([]);
    expect(zone.catchAll.enabled).toBe(false);
  });

  it("keeps the address (and project) when Cloudflare will not remove the rule", async () => {
    const { cf, zone, tp, deps } = await ready();
    const address = await createAddress(cfEnv, owner(), tp.project.id, { local_part: "support" }, deps);
    cf.fail("DELETE", /\/email\/routing\/rules\//, { status: 500, code: 1000, message: `Oops ${TOKEN}` });
    const error = await appError(deleteAddress(cfEnv, owner(), address.id, deps));
    expect([error.status, error.code]).toEqual([502, "cloudflare_error"]);
    expect(error.message).not.toContain(TOKEN);
    expect(await addressRow(address.id)).not.toBeNull();
    expect((await appError(deleteProject(cfEnv, owner(), tp.project.id, deps))).status).toBe(502);
    expect(await first(env.DB, "SELECT 1 FROM projects WHERE id = ?", tp.project.id)).not.toBeNull();
    expect(zone.rules).toHaveLength(1);
  });

  it("a rule removed in the dashboard counts as gone, and setup creates it again", async () => {
    const { zone, tp, deps } = await ready();
    const address = await createAddress(cfEnv, owner(), tp.project.id, { local_part: "support" }, deps);
    zone.rules = [];
    expect(statuses(await runSetup(cfEnv, owner(), tp.project.id, { steps: ["rules"] }, deps)).rules).toBe("done");
    expect(zone.rules).toHaveLength(1);
    expect((await addressRow(address.id))?.routing_rule_id).toBe(zone.rules[0]!.id);
    zone.rules = [];
    await deleteAddress(cfEnv, owner(), address.id, deps);
    expect(await addressRow(address.id)).toBeNull();
  });
});

describe("the token never leaks", () => {
  it("appears in no response, stored row, step result, thrown message or log", async () => {
    const logs: string[] = [];
    for (const method of ["log", "warn", "error", "info"] as const) {
      vi.spyOn(console, method).mockImplementation((...args: unknown[]) => void logs.push(args.map(String).join(" ")));
    }
    const { cf, tp, deps } = await setupFixture(["hello", "*"]);
    // Every failure message echoes the token; the wrong-token path echoes the header.
    const echo = { status: 500, code: 1000, message: `boom Bearer ${TOKEN} ${TOKEN}` };
    cf.fail("POST", /\/email\/routing\/rules$/, echo);
    cf.fail("POST", /\/sending\/subdomains$/, echo);
    cf.fail("GET", /\/queues$/, echo);
    const seen: string[] = [];
    seen.push(JSON.stringify(await runSetup(cfEnv, owner(), tp.project.id, { confirm_catch_all: true }, deps)));
    seen.push(JSON.stringify(await createAddress(cfEnv, owner(), tp.project.id, { local_part: "support" }, deps)));
    const wrong = cloudflareEnv(env, { CLOUDFLARE_API_TOKEN: `${TOKEN}-wrong` });
    seen.push(JSON.stringify(await runSetup(wrong, owner(), tp.project.id, {}, deps)));
    seen.push((await appError(listZones(wrong, owner(), deps))).message);
    cf.fail("DELETE", /./, echo);
    cf.fail("PUT", /./, echo);
    seen.push((await appError(deleteProject(cfEnv, owner(), tp.project.id, deps))).message);
    seen.push(JSON.stringify(await setupStatus(cfEnv, owner(), tp.project.id)));
    seen.push(JSON.stringify(await all(env.DB, "SELECT * FROM projects")));
    seen.push(JSON.stringify(await all(env.DB, "SELECT * FROM addresses")));
    // Through the API, with the global fetch answered by the fake.
    vi.spyOn(globalThis, "fetch").mockImplementation((input, init) => cf.fetcher(String(input), init));
    const apiEnv = cloudflareEnv(accessEnv);
    for (const path of ["/api/setup", "/api/zones", `/api/projects/${tp.project.id}/setup`]) seen.push(JSON.stringify((await json(path, { env: apiEnv })).body));
    seen.push(JSON.stringify((await json(`/api/projects/${tp.project.id}/setup`, { method: "POST", body: {}, env: apiEnv })).body));

    expect(seen.join("\n")).toContain("[redacted]");
    for (const text of [...seen, ...logs]) expect(text).not.toContain(TOKEN);
  });
});

describe("the API and agents", () => {
  it("serves the setup routes to the owner", async () => {
    const { cf, tp } = await setupFixture(["hello"]);
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = String(input);
      // The DNS check after setup asks public DNS; the fake has no records there.
      if (url.startsWith("https://cloudflare-dns.com/")) return Response.json({ Status: 3 });
      return cf.fetcher(url, init);
    });
    const apiEnv = cloudflareEnv(accessEnv);
    expect((await json<SetupAvailabilityResponse>("/api/setup", { env: apiEnv })).body).toEqual({ available: true, missing: [] });
    const zones = await json<ZoneListResponse>("/api/zones", { env: apiEnv });
    expect(zones.body.zones.map((zone) => zone.name)).toEqual([tp.project.domain]);
    const ran = await json<RunSetupResponse>(`/api/projects/${tp.project.id}/setup`, { method: "POST", body: {}, env: apiEnv });
    expect(ran.status).toBe(200);
    expect(statuses(ran.body)).toMatchObject({ zone: "done", rules: "done" });
    expect(ran.body.dns?.domain).toBe(tp.project.domain);
    const stored = await json<ProjectSetupResponse>(`/api/projects/${tp.project.id}/setup`, { env: apiEnv });
    expect(stored.body.setup.steps).toHaveLength(5);
    const refused = await json(`/api/projects/${tp.project.id}/addresses`, { method: "POST", body: { local_part: "*" }, env: apiEnv });
    expect([refused.status, refused.body.error.code]).toEqual([400, "confirm_catch_all"]);
  });

  it("agents cannot reach setup: not as an actor, not on /api, not over /mcp", async () => {
    const { cf, tp, deps } = await setupFixture();
    const reader = agent({ [tp.project.id]: { permissions: ["email_read", "email_send_free", "templates_write"] } });
    for (const call of [
      () => runSetup(cfEnv, reader, tp.project.id, {}, deps),
      () => setupStatus(cfEnv, reader, tp.project.id),
      () => listZones(cfEnv, reader, deps),
    ]) {
      expect((await appError(call())).status).toBe(403);
    }
    expect(() => setupAvailability(cfEnv, reader)).toThrow();
    expect(cf.requests).toEqual([]);

    const { key } = await agentKey({ [tp.project.id]: { permissions: ["email_read", "email_send_free"] } });
    const apiEnv = cloudflareEnv(accessEnv);
    for (const [path, method] of [["/api/setup", "GET"], ["/api/zones", "GET"], [`/api/projects/${tp.project.id}/setup`, "POST"]] as const) {
      const response = await json(path, { method, auth: false, headers: { Authorization: `Bearer ${key}` }, env: apiEnv, ...(method === "POST" ? { body: {} } : {}) });
      expect(response.status).toBe(401);
    }
    const tools = (await rpcBody(await mcpFetch({ jsonrpc: "2.0", id: 1, method: "tools/list" }, { key, env: apiEnv }))).result.tools as { name: string }[];
    expect(tools.length).toBeGreaterThan(0);
    expect(tools.some((tool) => /setup|zone|cloudflare|routing/i.test(tool.name))).toBe(false);
    const called = await rpcBody(
      await mcpFetch({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "run_setup", arguments: { project: tp.project.id } } }, { key, env: apiEnv }),
    );
    expect(JSON.stringify(called)).toMatch(/not found|unknown|error/i);
    expect(cf.requests).toEqual([]);
  });
});
