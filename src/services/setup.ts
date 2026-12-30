import { type Actor, requireOwner } from "../auth/actor";
import type { Env } from "../env";
import { accountId, CloudflareError, isCloudflareId, resourceId, zoneId } from "../lib/cloudflare";
import { AppError, badRequest, now } from "../lib/util";
import { all, run } from "./db";
import { checkProjectDns, type DnsCheckResult, type DnsResolver, dohResolver, mxValue } from "./dns";
import { type Address, getProjectDetail, type Project, type ProjectDetail, projectRow, type ProjectRow, toProject } from "./projects";
import {
  type Automation,
  automation,
  automationMissing,
  type CloudflareDeps,
  failure,
  listZoneRules,
  type SetupStatus,
  syncAddressRule,
} from "./routing";

/*
 * Sets a project's domain up in Cloudflare with the API token from the Worker's secrets: finds the
 * zone, turns Email Routing on, creates a routing rule per address, onboards the domain for Email
 * Sending and subscribes its delivery events to the events queue. Owner only; there is no MCP tool.
 *
 * Every step is idempotent: it reads first and writes only what is missing, so a second run makes no
 * changes. A step that cannot finish says why ("failed" with Cloudflare's scrubbed message, or
 * "needs_action" with what the owner has to do) and never leaves the project half-updated: each id is
 * stored right after the call that created it succeeded.
 *
 * What Kite never does: delete or overwrite DNS records, touch a routing rule it did not create,
 * disable Email Routing, or remove Email Sending. API shapes and their sources: docs/cloudflare-notes.md.
 */

export type { SetupStatus } from "./routing";

export const SETUP_STEPS = ["zone", "routing", "rules", "sending", "events"] as const;
export type SetupStepKey = (typeof SETUP_STEPS)[number];

export interface SetupStep {
  key: SetupStepKey;
  label: string;
  status: SetupStatus;
  detail?: string;
  /** What the owner can do about it. */
  hint?: string;
}

export interface SetupAvailability {
  available: boolean;
  /** Names of the variables or secrets that are missing or invalid. Never their values. */
  missing: string[];
}

export interface ProjectSetup extends SetupAvailability {
  /** When setup last ran; null before the first run. */
  ran_at: string | null;
  zone_id: string | null;
  /** The last result of each step, in order; empty before the first run. */
  steps: SetupStep[];
}

export interface SetupRunResult {
  setup: ProjectSetup;
  project: ProjectDetail;
  /** The DNS check that ran after setup reached the zone; null when it did not. */
  dns: DnsCheckResult | null;
}

export interface Zone {
  id: string;
  name: string;
  status: string;
  /** The Kite project that uses this zone's domain, if any. */
  project_id: string | null;
}

export interface SetupDeps extends CloudflareDeps {
  resolve?: DnsResolver;
}

const LABELS: Record<SetupStepKey, string> = {
  zone: "Find the domain's zone in Cloudflare",
  routing: "Turn on Email Routing",
  rules: "Routing rules for the addresses",
  sending: "Onboard the domain for Email Sending",
  events: "Send delivery events to Kite",
};

/**
 * Addresses whose rule may need a write, per run. On the Free plan a request may make 50
 * subrequests, and D1 queries count as well as fetches; a run spends about 30 on everything else and
 * two (the Cloudflare call and the D1 update) per address tried here. An estimate, not a measurement.
 */
export const MAX_RULE_WRITES = 8;

const DELIVERY_EVENTS = [
  "message.delivered",
  "message.deferred",
  "message.bounced",
  "message.failed",
  "message.rejected",
  "message.complained",
];


// ---- Availability and zones

export function setupAvailability(env: Env, actor: Actor): SetupAvailability {
  requireOwner(actor);
  const missing = automationMissing(env);
  return { available: missing.length === 0, missing };
}

interface CfZone {
  id?: unknown;
  name?: unknown;
  status?: unknown;
  account?: { id?: unknown };
}

/** The `account.id` query is a filter; the answer is checked too (documented field `account.id`). */
const inAccount = (zone: CfZone, auto: Automation) => zone.account?.id === auto.accountId;

/** The account's zones for the domain picker, every page up to 1000, marking those a project uses. */
export async function listZones(env: Env, actor: Actor, deps: CloudflareDeps = {}): Promise<{ available: boolean; zones: Zone[] }> {
  requireOwner(actor);
  const auto = automation(env, deps);
  if (!auto) return { available: false, zones: [] };
  let zones: CfZone[];
  try {
    zones = await auto.client.list<CfZone>("/zones", { "account.id": accountId(auto.accountId) }, { perPage: 50, maxPages: 20 });
  } catch (error) {
    throw cloudflareRefused(error, auto, "Zone: Read");
  }
  const projects = await all<{ id: string; domain: string; zone_id: string | null }>(env.DB, "SELECT id, domain, zone_id FROM projects");
  return {
    available: true,
    zones: zones
      .filter((zone): zone is { id: string; name: string; status?: unknown } => isCloudflareId(zone.id) && typeof zone.name === "string" && inAccount(zone, auto))
      .map((zone) => ({
        id: zone.id,
        name: zone.name.toLowerCase(),
        status: typeof zone.status === "string" ? zone.status : "unknown",
        project_id: projects.find((project) => project.zone_id === zone.id || project.domain === zone.name.toLowerCase())?.id ?? null,
      }))
      .sort((a, b) => a.name.localeCompare(b.name)),
  };
}

function cloudflareRefused(error: unknown, auto: Automation, permission: string): AppError {
  return new AppError(502, "cloudflare_error", failure(error, auto, permission).detail ?? "Cloudflare refused the request");
}

// ---- Status

function parseSteps(json: string | null): SetupStep[] {
  if (!json) return [];
  try {
    const value: unknown = JSON.parse(json);
    return Array.isArray(value) ? (value as SetupStep[]) : [];
  } catch {
    return [];
  }
}

function setupOf(env: Env, row: ProjectRow): ProjectSetup {
  const missing = automationMissing(env);
  return { available: missing.length === 0, missing, ran_at: row.setup_at, zone_id: row.zone_id, steps: parseSteps(row.setup_steps) };
}

/** What the last run found, from D1. Makes no request to Cloudflare. */
export async function setupStatus(env: Env, actor: Actor, projectId: string): Promise<ProjectSetup> {
  requireOwner(actor);
  return setupOf(env, await projectRow(env, projectId));
}

// ---- Running it

function parseStepKeys(value: unknown): Set<SetupStepKey> {
  if (value === undefined || value === null) return new Set(SETUP_STEPS);
  if (!Array.isArray(value) || !value.length || !value.every((key) => (SETUP_STEPS as readonly unknown[]).includes(key))) {
    throw badRequest(`steps is a list of: ${SETUP_STEPS.join(", ")}`);
  }
  const keys = new Set(value as SetupStepKey[]);
  // Rules need Email Routing to be on; the zone step is how every other step finds the zone.
  if (keys.has("rules")) keys.add("routing");
  keys.add("zone");
  return keys;
}

type Outcome = Omit<SetupStep, "key" | "label">;

/**
 * Runs the given steps (all by default) for one project and stores each result. Without a token
 * nothing is requested and every step is "unavailable". When the zone was found, the DNS check runs
 * afterwards so the stored receiving and sending statuses reflect what setup did.
 */
export async function runSetup(
  env: Env,
  actor: Actor,
  projectId: string,
  input: { steps?: unknown; confirm_catch_all?: unknown } = {},
  deps: SetupDeps = {},
): Promise<SetupRunResult> {
  requireOwner(actor);
  const row = await projectRow(env, projectId);
  const keys = parseStepKeys(input.steps);
  const auto = automation(env, deps);
  if (!auto) {
    const setup = setupOf(env, row);
    return {
      setup: { ...setup, steps: SETUP_STEPS.filter((key) => keys.has(key)).map((key) => ({ key, label: LABELS[key], status: "unavailable" })) },
      project: await getProjectDetail(env, actor, projectId),
      dns: null,
    };
  }
  const resolve = deps.resolve ?? dohResolver();
  const results = new Map<SetupStepKey, Outcome>();
  const project = {
    ...toProject(row),
    sending_subdomain_id: row.sending_subdomain_id,
    events_subscription_id: row.events_subscription_id,
  };

  const zone = await step(auto, "Zone: Read", () => zoneStep(env, auto, project));
  results.set("zone", zone);
  const skip = (detail: string): Outcome => ({ status: "skipped", detail });
  const noZone = skip("Needs the zone, which the first step did not find.");

  if (keys.has("routing")) {
    results.set("routing", zone.status !== "done" ? noZone : await step(auto, "Zone Settings: Edit", () => routingStep(auto, project, resolve)));
  }
  if (keys.has("rules")) {
    const routing = results.get("routing")!;
    results.set(
      "rules",
      zone.status !== "done"
        ? noZone
        : routing.status !== "done"
          ? skip("Needs Email Routing to be on first; Kite creates no rules until it is.")
          : await step(auto, "Email Routing Rules: Edit", () => rulesStep(env, auto, project, input.confirm_catch_all === true)),
    );
  }
  if (keys.has("sending")) {
    results.set("sending", zone.status !== "done" ? noZone : await step(auto, "Email Sending: Edit", () => sendingStep(env, auto, project)));
  }
  if (keys.has("events")) {
    results.set("events", zone.status !== "done" ? noZone : await step(auto, "Queues: Edit", () => eventsStep(env, auto, project)));
  }

  // This run's results replace the stored ones step by step; steps not run keep their last result.
  const previous = new Map(parseSteps(row.setup_steps).map((item) => [item.key, item]));
  for (const [key, outcome] of results) previous.set(key, { key, label: LABELS[key], ...outcome });
  const steps = SETUP_STEPS.filter((key) => previous.has(key)).map((key) => previous.get(key)!);
  const ranAt = now();
  await run(env.DB, "UPDATE projects SET setup_steps = ?, setup_at = ? WHERE id = ?", JSON.stringify(steps), ranAt, projectId);

  let dns: DnsCheckResult | null = null;
  if (zone.status === "done") dns = (await checkProjectDns(env, actor, projectId, resolve)).dns;
  const after = await projectRow(env, projectId);
  return {
    setup: { ...setupOf(env, after), steps: SETUP_STEPS.filter((key) => results.has(key)).map((key) => previous.get(key)!) },
    project: await getProjectDetail(env, actor, projectId),
    dns,
  };
}

/** Runs one step; any error becomes a "failed" result with the scrubbed message. */
async function step(auto: Automation, permission: string, body: () => Promise<Outcome>): Promise<Outcome> {
  try {
    return await body();
  } catch (error) {
    const { status, detail } = failure(error, auto, permission);
    return { status, ...(detail ? { detail } : {}) };
  }
}

// ---- a. The zone

/*
 * DOCUMENTED (developers.cloudflare.com/api/zones/methods/list/, read 2026-12-20): GET /zones with
 * `name` (exact by default) and `account.id`; `result[]` has id, name, status.
 * Only a zone whose name is exactly the project's domain counts; Kite does not guess a parent zone.
 */
async function zoneStep(env: Env, auto: Automation, project: Project): Promise<Outcome> {
  const zones = await auto.client.get<CfZone[]>("/zones", { name: project.domain, "account.id": accountId(auto.accountId) });
  const zone = (Array.isArray(zones) ? zones : []).find(
    (item) => typeof item.name === "string" && item.name.toLowerCase() === project.domain && inAccount(item, auto),
  );
  if (!zone) {
    return {
      status: "needs_action",
      detail: `No zone named ${project.domain} in the configured account.`,
      hint: "Add the domain to Cloudflare (it must use Cloudflare DNS), or check that the token can read this zone and CLOUDFLARE_ACCOUNT_ID is the right account. Kite only sets up a domain that is a zone of its own.",
    };
  }
  if (!isCloudflareId(zone.id)) return { status: "failed", detail: "Cloudflare returned a zone id Kite does not recognise." };
  if (zone.status !== "active") {
    return {
      status: "needs_action",
      detail: `The zone ${project.domain} is ${typeof zone.status === "string" ? zone.status : "not active"}.`,
      hint: "Finish adding the domain in Cloudflare (point it at Cloudflare's nameservers), then run setup again.",
    };
  }
  const changed = project.zone_id !== null && project.zone_id !== zone.id;
  if (project.zone_id !== zone.id) {
    await run(env.DB, "UPDATE projects SET zone_id = ? WHERE id = ?", zone.id, project.id);
    project.zone_id = zone.id;
  }
  return changed ? { status: "done", detail: "The stored zone did not match this domain; Kite now uses the zone named after it." } : { status: "done" };
}

// ---- b. Email Routing

/*
 * DOCUMENTED (api/email-routing/settings/methods/get/ and api/email-routing/methods/enable/, read
 * 2026-12-20): GET /zones/{zone}/email/routing answers { enabled, status }; POST
 * /zones/{zone}/email/routing/dns with { name } turns it on and adds and locks the MX and SPF records.
 * DOCUMENTED on the Email Service domains page, not in the API reference: onboarding fails with error
 * 2008 ("Non-Cloudflare MX records exist") when other MX records exist. Kite also checks public DNS
 * first, so that it does not even ask when mail for the domain goes elsewhere.
 */
interface CfRoutingSettings {
  enabled?: unknown;
  status?: unknown;
}

const FOREIGN_MX: Outcome = {
  status: "needs_action",
  detail: "The domain already has MX records that point somewhere other than Cloudflare, so its mail goes to another provider today. Kite changed nothing.",
  hint: "Turning on Email Routing would take mail away from that provider. If that is what you want, remove those MX records in Cloudflare DNS yourself, then run setup again.",
};

async function routingStep(auto: Automation, project: Project, resolve: DnsResolver): Promise<Outcome> {
  const path = `/zones/${zoneId(project.zone_id)}/email/routing`;
  const settings = await auto.client.get<CfRoutingSettings>(path);
  if (settings?.enabled === true) {
    if (settings.status === undefined || settings.status === "ready") return { status: "done" };
    return {
      status: "needs_action",
      detail: `Email Routing is on, but Cloudflare reports its records as "${String(settings.status)}".`,
      hint: "Open Email Service › Email Routing in the Cloudflare dashboard and let it repair the records. Kite does not edit DNS records.",
    };
  }
  if (await hasForeignMx(project.domain, resolve)) return FOREIGN_MX;
  let enabled: CfRoutingSettings;
  try {
    enabled = await auto.client.post<CfRoutingSettings>(`${path}/dns`, { name: project.domain });
  } catch (error) {
    // Any refusal is a failure with Cloudflare's message. Error 2008 is documented only on the Email
    // Service domains page, not in the API reference, so it chooses the hint and nothing else.
    const result = failure(error, auto, "Zone Settings: Edit");
    const foreign = error instanceof CloudflareError && (error.code === "2008" || /non-cloudflare mx/i.test(error.message));
    return { status: "failed", ...(result.detail ? { detail: result.detail } : {}), ...(foreign ? { hint: FOREIGN_MX.hint } : {}) };
  }
  if (enabled?.enabled === true) return { status: "done", detail: "Turned on. Cloudflare added and locked the MX and SPF records." };
  return {
    status: "needs_action",
    detail: "Cloudflare accepted the request, but Email Routing is not on yet.",
    hint: "Check Email Service › Email Routing in the Cloudflare dashboard, then run setup again.",
  };
}

/** True when public DNS shows MX records that are not Cloudflare's. A failed lookup is not evidence: false. */
async function hasForeignMx(domain: string, resolve: DnsResolver): Promise<boolean> {
  try {
    const hosts = (await resolve(domain, "MX")).map((data) => mxValue(data).host);
    return hosts.some((host) => !host.endsWith(".mx.cloudflare.net"));
  } catch {
    return false;
  }
}

// ---- c. Routing rules, one per address (services/routing.ts)

async function rulesStep(env: Env, auto: Automation, project: Project, confirmCatchAll: boolean): Promise<Outcome> {
  const addresses = await all<Address>(env.DB, "SELECT * FROM addresses WHERE project_id = ? ORDER BY local_part", project.id);
  if (!addresses.length) return { status: "done", detail: "No addresses yet. Kite creates a rule for each address you add." };
  // Listed at most once, and only when an address has no stored rule to read by id.
  let listed: Promise<Awaited<ReturnType<typeof listZoneRules>>> | null = null;
  let listFailed = false;
  const rules = () => {
    listed ??= listZoneRules(auto, project).catch((error: unknown) => {
      listFailed = true;
      throw error;
    });
    return listed;
  };
  const outcomes: { address: Address; synced: Address }[] = [];
  let attempts = 0;
  let deferred = 0;
  for (const address of addresses) {
    // An address not yet done may need one write (a create or the catch-all update); stop before the budget runs out.
    const mayWrite = address.routing_rule_status !== "done";
    if (mayWrite && attempts >= MAX_RULE_WRITES) {
      deferred++;
      continue;
    }
    if (mayWrite) attempts++;
    // This step runs only after this run's zone and routing steps were done.
    outcomes.push({ address, synced: await syncAddressRule(env, auto, project, address, { routingReady: true, confirmCatchAll, rules }) });
  }
  const label = (address: Address) => (address.local_part === "*" ? `*@${project.domain}` : `${address.local_part}@${project.domain}`);
  const problems = outcomes.filter(({ synced }) => synced.routing_rule_status !== "done");
  const ok = outcomes.length - problems.length;
  const parts = [`${ok} of ${addresses.length} addresses route to Kite.`];
  for (const { synced } of problems) parts.push(`${label(synced)}: ${synced.routing_rule_detail ?? synced.routing_rule_status}`);
  if (deferred) parts.push(`${deferred} not tried in this run (Kite makes at most ${MAX_RULE_WRITES} rule changes at a time); run setup again.`);
  const status: SetupStatus = problems.some(({ synced }) => synced.routing_rule_status === "failed")
    ? "failed"
    : problems.length || deferred
      ? "needs_action"
      : "done";
  if (listFailed) {
    return {
      status: "failed",
      detail: `Kite could not list the zone's routing rules, so it created no new ones. ${parts.join(" ")}`,
      hint: "Listing rules may need a permission Cloudflare names \"Email Routing Account Rules Read\" (see the README). Kite does not create rules without checking for existing ones first.",
    };
  }
  return { status, detail: parts.join(" ") };
}

// ---- d. Email Sending

/*
 * DOCUMENTED (api/email-sending/subdomains/, read 2026-12-20): GET and POST
 * /zones/{zone}/email/sending/subdomains (body { name }; the id is `tag`), GET .../{tag}, and
 * GET .../{tag}/dns/status answering { status: ready | unconfigured | unlocked | misconfigured, errors[] }.
 * INFERRED: creating the subdomain adds its DNS records (the reference says delete "removes its DNS
 * records"). SOURCE: the zone apex is accepted as `name` (wrangler's `email sending enable`).
 */
interface CfSubdomain {
  tag?: unknown;
  id?: unknown;
  name?: unknown;
  enabled?: unknown;
}
interface CfDnsStatus {
  status?: unknown;
  errors?: { code?: unknown }[];
}

const subdomainIdOf = (item: CfSubdomain | null | undefined): string | null => {
  const id = item?.tag ?? item?.id;
  return typeof id === "string" && id ? id : null;
};

async function sendingStep(env: Env, auto: Automation, project: Project & { sending_subdomain_id: string | null }): Promise<Outcome> {
  const base = `/zones/${zoneId(project.zone_id)}/email/sending/subdomains`;
  let current: CfSubdomain | null = null;
  if (project.sending_subdomain_id) {
    current = await auto.client.find<CfSubdomain>(`${base}/${resourceId(project.sending_subdomain_id, "sending subdomain")}`);
  }
  if (!current) {
    const list = await auto.client.get<CfSubdomain[]>(base);
    current = (Array.isArray(list) ? list : []).find((item) => typeof item.name === "string" && item.name.toLowerCase() === project.domain) ?? null;
  }
  let onboarded = false;
  if (!current || current.enabled === false) {
    // Also re-enables sending on a subdomain that had it turned off (documented on the create method).
    current = await auto.client.post<CfSubdomain>(base, { name: project.domain });
    onboarded = true;
  }
  const id = subdomainIdOf(current);
  if (!id) return { status: "failed", detail: "Cloudflare did not return the sending domain's id." };
  if (id !== project.sending_subdomain_id) {
    await run(env.DB, "UPDATE projects SET sending_subdomain_id = ? WHERE id = ?", id, project.id);
    project.sending_subdomain_id = id;
  }
  const status = await auto.client.get<CfDnsStatus>(`${base}/${resourceId(id, "sending subdomain")}/dns/status`);
  const prefix = onboarded ? "Onboarded. " : "";
  if (status?.status === "ready") return { status: "done", ...(onboarded ? { detail: "Onboarded; its DNS records are ready." } : {}) };
  const codes = (status?.errors ?? []).map((item) => item.code).filter((code): code is string => typeof code === "string");
  return {
    status: "needs_action",
    detail: `${prefix}Cloudflare reports the sending records as "${String(status?.status ?? "unknown")}"${codes.length ? `: ${codes.join(", ")}` : ""}.`,
    hint: codes.some((code) => code.endsWith(".foreign") || code.endsWith(".multiple") || code.endsWith(".conflict"))
      ? "Some records conflict with ones already in the zone. Kite does not edit DNS records: resolve them under Email Service › Email Sending in the Cloudflare dashboard, then run setup again."
      : "New records can take a few minutes. Run setup again shortly, or open Email Service › Email Sending in the Cloudflare dashboard.",
  };
}

// ---- e. Delivery events

/*
 * DOCUMENTED (api/queues/methods/list/ and api/queues/subscriptions/, read 2026-12-20): GET
 * /accounts/{account}/queues?name= answers queue_id and queue_name; POST and GET
 * /accounts/{account}/event_subscriptions/subscriptions take and answer { id, name, enabled, source,
 * destination: { type: "queues.queue", queue_id }, events }, and list filters by queue_id.
 * The `email.sending` source is NOT in the reference's source union. Its body here is SOURCE only
 * (wrangler 4.176.0: { type: "email.sending", zone_id, domain }). The short event names are
 * DOCUMENTED on the Email Service event-subscriptions page; that `events` takes them in this short
 * form is INFERRED. Low confidence: verify on a real account.
 */
interface CfQueue {
  queue_id?: unknown;
  queue_name?: unknown;
}
interface CfSubscription {
  id?: unknown;
  source?: { type?: unknown; zone_id?: unknown; domain?: unknown };
  destination?: { type?: unknown; queue_id?: unknown };
}

function emailSendingSubscription(project: Project, queueId: string) {
  return {
    name: `kite-${project.domain.replace(/[^a-z0-9]+/g, "-")}`.slice(0, 63),
    enabled: true,
    source: { type: "email.sending", zone_id: project.zone_id, domain: project.domain },
    destination: { type: "queues.queue", queue_id: queueId },
    events: DELIVERY_EVENTS,
  };
}

const EVENTS_MANUAL = (queue: string, project: Project) =>
  `This step uses an API shape Cloudflare has not documented yet. You can create the subscription yourself: in the dashboard (Queues › ${queue} › Event subscriptions, source Email Sending) or with wrangler queues subscription create ${queue} --source email.sending --events message.delivered,message.deferred,message.bounced,message.failed,message.rejected,message.complained --zone-id <zone id> --domain ${project.domain}`;

async function eventsStep(env: Env, auto: Automation, project: Project & { events_subscription_id: string | null }): Promise<Outcome> {
  try {
    const outcome = await ensureSubscription(env, auto, project);
    return outcome.status === "failed" ? { ...outcome, hint: EVENTS_MANUAL(auto.eventsQueue, project) } : outcome;
  } catch (error) {
    const { detail } = failure(error, auto, "Queues: Edit");
    return { status: "failed", ...(detail ? { detail } : {}), hint: EVENTS_MANUAL(auto.eventsQueue, project) };
  }
}

async function ensureSubscription(env: Env, auto: Automation, project: Project & { events_subscription_id: string | null }): Promise<Outcome> {
  const account = `/accounts/${accountId(auto.accountId)}`;
  const queueId = await findQueueId(auto, account);
  if (!queueId) {
    return {
      status: "needs_action",
      detail: `No queue named ${auto.eventsQueue} in the account.`,
      hint: `Create it (wrangler queues create ${auto.eventsQueue}) or set KITE_EVENTS_QUEUE to the queue Kite consumes, then run setup again.`,
    };
  }
  const base = `${account}/event_subscriptions/subscriptions`;
  if (project.events_subscription_id) {
    const stored = await auto.client.find<CfSubscription>(`${base}/${resourceId(project.events_subscription_id, "event subscription")}`);
    if (stored) return { status: "done" };
  }
  const existing = (await auto.client.list<CfSubscription>(base, { queue_id: queueId }, { perPage: 100, maxPages: 10 })).find(
    (item) =>
      item.source?.type === "email.sending" &&
      typeof item.source.domain === "string" &&
      item.source.domain.toLowerCase() === project.domain &&
      item.destination?.queue_id === queueId,
  );
  const subscription = existing ?? (await auto.client.post<CfSubscription>(base, emailSendingSubscription(project, queueId)));
  const id = typeof subscription?.id === "string" && subscription.id ? subscription.id : null;
  if (!id) return { status: "failed", detail: "Cloudflare did not return the event subscription's id." };
  await run(env.DB, "UPDATE projects SET events_subscription_id = ? WHERE id = ?", id, project.id);
  project.events_subscription_id = id;
  return existing ? { status: "done" } : { status: "done", detail: `Subscribed to the queue ${auto.eventsQueue}.` };
}

async function findQueueId(auto: Automation, account: string): Promise<string | null> {
  if (isCloudflareId(auto.eventsQueue)) return auto.eventsQueue;
  const queues = await auto.client.get<CfQueue[]>(`${account}/queues`, { name: auto.eventsQueue });
  const queue = (Array.isArray(queues) ? queues : []).find((item) => item.queue_name === auto.eventsQueue);
  return typeof queue?.queue_id === "string" && queue.queue_id ? queue.queue_id : null;
}
