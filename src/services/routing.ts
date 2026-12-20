import type { Env } from "../env";
import {
  CloudflareError,
  type CloudflareClient,
  cloudflareClient,
  type Fetcher,
  isCloudflareId,
  resourceId,
  scrub,
  zoneId,
} from "../lib/cloudflare";
import { run } from "./db";
import type { Address, Project } from "./projects";

/*
 * The Cloudflare side of setup that projects.ts needs too: whether automation is configured, and one
 * Email Routing rule per Kite address. Kept apart from setup.ts so projects.ts can call it without an
 * import cycle. Every function here is called only after the caller checked the actor is the owner.
 *
 * Rules Kite owns: only those whose id it stored on the address row. Kite never edits or deletes a
 * rule it did not create, and never replaces one that already handles an address.
 */

export type SetupStatus = "done" | "skipped" | "failed" | "needs_action" | "unavailable";

export interface RuleOutcome {
  status: SetupStatus;
  detail?: string;
}

/** For tests: the fetch Kite uses for Cloudflare's API and, in setup, the DNS resolver. */
export interface CloudflareDeps {
  fetcher?: Fetcher;
}

export interface Automation {
  client: CloudflareClient;
  token: string;
  accountId: string;
  workerName: string;
  eventsQueue: string;
}

// Only checked to be one safe value for a rule's action; Cloudflare decides what a valid script name is.
const WORKER_NAME = /^[A-Za-z0-9_-]{1,63}$/;
const QUEUE_NAME = /^[A-Za-z0-9_-]{1,63}$/;

const workerName = (env: Env) => (env.KITE_WORKER_NAME ?? "").trim() || "kite";
const eventsQueue = (env: Env) => (env.KITE_EVENTS_QUEUE ?? "").trim() || "kite-email-events";

/** What is missing for automation. Names only: never a value. */
export function automationMissing(env: Env): string[] {
  const missing: string[] = [];
  if (!(env.CLOUDFLARE_API_TOKEN ?? "").trim()) missing.push("CLOUDFLARE_API_TOKEN");
  if (!isCloudflareId((env.CLOUDFLARE_ACCOUNT_ID ?? "").trim())) missing.push("CLOUDFLARE_ACCOUNT_ID");
  if (!WORKER_NAME.test(workerName(env))) missing.push("KITE_WORKER_NAME");
  if (!QUEUE_NAME.test(eventsQueue(env))) missing.push("KITE_EVENTS_QUEUE");
  return missing;
}

/** The configured client, or null when automation is not configured. Building it makes no request. */
export function automation(env: Env, deps: CloudflareDeps = {}): Automation | null {
  if (automationMissing(env).length) return null;
  const token = env.CLOUDFLARE_API_TOKEN!.trim();
  return {
    client: cloudflareClient(token, deps.fetcher),
    token,
    accountId: env.CLOUDFLARE_ACCOUNT_ID!.trim(),
    workerName: workerName(env),
    eventsQueue: eventsQueue(env),
  };
}

/** What a Cloudflare failure becomes in a step or on an address: the scrubbed message, and a hint for a refused permission. */
export function failure(error: unknown, auto: Automation, permission: string): RuleOutcome {
  if (error instanceof CloudflareError) {
    const code = error.code.startsWith("http_") || /^[a-z_]+$/.test(error.code) ? "" : ` (code ${error.code})`;
    const hint = error.status === 403 || error.status === 401 ? ` Check that the API token has ${permission}.` : "";
    return { status: "failed", detail: scrub(`Cloudflare: ${error.message}${code}.${hint}`, auto.token, 400) };
  }
  const message = error instanceof Error ? error.message : String(error);
  return { status: "failed", detail: scrub(`Unexpected error: ${message}`, auto.token, 400) };
}

// ---- Rule shapes

/*
 * Rule body: DOCUMENTED (developers.cloudflare.com/api/email-routing/rules/methods/create/, read
 * 2026-12-20): actions [{ type, value: [string] }], matchers [{ type: "literal", field: "to", value }]
 * or [{ type: "all" }], enabled, name. The rule's id is `id` (`tag` is deprecated).
 * The worker action's `value` is the Worker's script name: SOURCE (wrangler 4.176.0
 * `ruleShapeForTarget` builds { type: "worker", value: [workerName] }) and an example in the
 * plan-account-rules reference (`value: ["my-worker"]`); not stated in the field docs. Medium confidence.
 */
interface CfRule {
  id?: unknown;
  tag?: unknown;
  name?: unknown;
  enabled?: unknown;
  matchers?: { type?: unknown; field?: unknown; value?: unknown }[];
  actions?: { type?: unknown; value?: unknown }[];
}

const workerAction = (name: string) => [{ type: "worker", value: [name] }];

function ruleIdOf(rule: CfRule | null | undefined): string | null {
  const id = rule?.id ?? rule?.tag;
  return typeof id === "string" && id ? id : null;
}

function routesTo(rule: CfRule, worker: string): boolean {
  return (rule.actions ?? []).some(
    (action) => action.type === "worker" && Array.isArray(action.value) && action.value[0] === worker,
  );
}

function literalTo(rule: CfRule): string | null {
  const matcher = (rule.matchers ?? []).find((item) => item.type === "literal" && item.field === "to");
  return typeof matcher?.value === "string" ? matcher.value.toLowerCase() : null;
}

/** The name Kite gives its rules. A lost id is recovered only from a rule with this exact name that routes to Kite. */
export const ruleName = (address: string) => `Kite: ${address}`;

const full = (address: Address, project: Project) => `${address.local_part}@${project.domain}`;

const CATCH_ALL = "catch_all";
/** What wrangler resets a catch-all to when it stops managing it (SOURCE: wrangler 4.176.0 RESET_CATCH_ALL_BODY). */
const RESET_CATCH_ALL = { matchers: [{ type: "all" }], actions: [{ type: "drop" }], enabled: false, name: "" };

const rulesPath = (project: Project) => `/zones/${zoneId(project.zone_id)}/email/routing/rules`;

/** Every rule of the project's zone. Needs the list permission, whose name is not settled (docs/cloudflare-notes.md). */
export function listZoneRules(auto: Automation, project: Project): Promise<CfRule[]> {
  return auto.client.list<CfRule>(rulesPath(project));
}

async function saveRule(env: Env, address: Address, id: string | null, outcome: RuleOutcome, token: string): Promise<Address> {
  const detail = outcome.detail ? scrub(outcome.detail, token, 400) : null;
  // D1 queries count as subrequests too, so an unchanged row is not written again.
  if (address.routing_rule_id === id && address.routing_rule_status === outcome.status && address.routing_rule_detail === detail) return address;
  await run(
    env.DB,
    "UPDATE addresses SET routing_rule_id = ?, routing_rule_status = ?, routing_rule_detail = ? WHERE id = ?",
    id, outcome.status, detail, address.id,
  );
  return { ...address, routing_rule_id: id, routing_rule_status: outcome.status, routing_rule_detail: detail };
}

const PERMISSION = "Email Routing Rules: Edit";

/**
 * Makes sure Cloudflare routes this address to the Worker, and stores the outcome on the address.
 * Never throws for a Cloudflare failure: that is stored as "failed" with the scrubbed message.
 * `rules`: loads the zone's rules, so setup lists them at most once for all addresses. A rule
 * whose id Kite stored is read by id; the list (whose permission is unconfirmed) is needed only to
 * look for existing rules before creating one.
 */
export async function syncAddressRule(
  env: Env,
  auto: Automation,
  project: Project,
  address: Address,
  options: {
    /**
     * Setup found the zone and Email Routing on. Without that Kite writes no rule: the domain's mail
     * may go elsewhere today, or the stored zone may not be the domain's.
     */
    routingReady: boolean;
    confirmCatchAll?: boolean;
    rules?: () => Promise<CfRule[]>;
  },
): Promise<Address> {
  if (!isCloudflareId(project.zone_id) || !options.routingReady) {
    return saveRule(env, address, address.routing_rule_id, {
      status: "skipped",
      detail: "Kite creates the rule once Cloudflare setup has found the zone and turned Email Routing on. Run setup for the project, then save the address again.",
    }, auto.token);
  }
  try {
    if (address.local_part === "*") return await syncCatchAll(env, auto, project, address, options.confirmCatchAll === true);
    return await syncLiteral(env, auto, project, address, options.rules ?? (() => listZoneRules(auto, project)));
  } catch (error) {
    return saveRule(env, address, address.routing_rule_id, failure(error, auto, PERMISSION), auto.token);
  }
}

async function syncLiteral(
  env: Env,
  auto: Automation,
  project: Project,
  address: Address,
  loadRules: () => Promise<CfRule[]>,
): Promise<Address> {
  const target = full(address, project);
  if (address.routing_rule_id) {
    const mine = await auto.client.find<CfRule>(`${rulesPath(project)}/${resourceId(address.routing_rule_id, "routing rule")}`);
    if (mine) {
      if (literalTo(mine) === target && routesTo(mine, auto.workerName) && mine.enabled !== false) {
        return saveRule(env, address, address.routing_rule_id, { status: "done" }, auto.token);
      }
      return saveRule(env, address, address.routing_rule_id, {
        status: "needs_action",
        detail: `The rule Kite created for ${target} was changed in Cloudflare and no longer delivers to the Worker "${auto.workerName}". Kite leaves it as it is: fix it in Email Routing › Routing rules, or remove it and run setup again.`,
      }, auto.token);
    }
    // The stored rule is gone (removed in the dashboard): create it again below.
  }
  const forAddress = (await loadRules()).filter((rule) => literalTo(rule) === target);
  const lost = forAddress.find((rule) => rule.name === ruleName(target) && routesTo(rule, auto.workerName) && ruleIdOf(rule));
  if (lost) return saveRule(env, address, ruleIdOf(lost), { status: "done" }, auto.token);
  if (forAddress.some((rule) => routesTo(rule, auto.workerName) && rule.enabled !== false)) {
    return saveRule(env, address, null, {
      status: "done",
      detail: "A rule you created already delivers this address to Kite. Kite leaves it alone and will not remove it.",
    }, auto.token);
  }
  if (forAddress.length) {
    return saveRule(env, address, null, {
      status: "needs_action",
      detail: `A routing rule in Cloudflare already handles ${target} and does not deliver to Kite. Kite does not replace rules it did not create: change or remove it in Email Routing › Routing rules, then run setup again.`,
    }, auto.token);
  }
  const created = await auto.client.post<CfRule>(rulesPath(project), {
    name: ruleName(target),
    enabled: true,
    matchers: [{ type: "literal", field: "to", value: target }],
    actions: workerAction(auto.workerName),
  });
  const id = ruleIdOf(created);
  if (!id) {
    return saveRule(env, address, null, { status: "failed", detail: "Cloudflare created the rule but returned no id. Check Email Routing › Routing rules." }, auto.token);
  }
  return saveRule(env, address, id, { status: "done" }, auto.token);
}

/*
 * Catch-all: DOCUMENTED GET/PUT /zones/{zone}/email/routing/rules/catch_all (read 2026-12-20); it
 * cannot be created or deleted, only changed. Kite points it at the Worker only with the owner's
 * confirmation and only when it is not already enabled for something else.
 */
async function syncCatchAll(env: Env, auto: Automation, project: Project, address: Address, confirmed: boolean): Promise<Address> {
  const path = `${rulesPath(project)}/${CATCH_ALL}`;
  const current = await auto.client.get<CfRule>(path);
  const ours = address.routing_rule_id !== null;
  const toKite = routesTo(current ?? {}, auto.workerName) && current?.enabled !== false;
  if (toKite) {
    return saveRule(env, address, address.routing_rule_id, ours ? { status: "done" } : {
      status: "done",
      detail: "The domain's catch-all rule already delivers to Kite. You set it up, so Kite leaves it alone and will not reset it.",
    }, auto.token);
  }
  if (current?.enabled === true || ours) {
    return saveRule(env, address, address.routing_rule_id, {
      status: "needs_action",
      detail: ours
        ? "The catch-all rule Kite set was changed in Cloudflare. Kite leaves it as it is: fix it in Email Routing › Routing rules, then run setup again."
        : "The domain's catch-all rule is already on and does something else. Kite does not replace it: turn it off in Email Routing › Routing rules, then run setup again.",
    }, auto.token);
  }
  if (!confirmed) {
    return saveRule(env, address, null, {
      status: "needs_action",
      detail: "Confirm the catch-all first: it sends every address of the domain without a rule of its own to Kite. Edit the address and save it to confirm.",
    }, auto.token);
  }
  const updated = await auto.client.put<CfRule>(path, {
    name: ruleName(`*@${project.domain}`),
    enabled: true,
    matchers: [{ type: "all" }],
    actions: workerAction(auto.workerName),
  });
  return saveRule(env, address, ruleIdOf(updated) ?? ruleIdOf(current) ?? CATCH_ALL, { status: "done" }, auto.token);
}

/**
 * Removes the rule Kite created for an address, if it still is Kite's. A rule already gone counts as
 * removed; a rule someone changed is left in place. Throws a CloudflareError when Cloudflare fails,
 * so the caller can keep the address and its id rather than lose track of the rule.
 */
export async function removeAddressRule(auto: Automation, project: Project, address: Address): Promise<void> {
  if (!address.routing_rule_id || !isCloudflareId(project.zone_id)) return;
  if (address.local_part === "*") {
    const path = `${rulesPath(project)}/${CATCH_ALL}`;
    const current = await auto.client.get<CfRule>(path);
    if (current && routesTo(current, auto.workerName)) await auto.client.put(path, RESET_CATCH_ALL);
    return;
  }
  const path = `${rulesPath(project)}/${resourceId(address.routing_rule_id, "routing rule")}`;
  const rule = await auto.client.find<CfRule>(path);
  if (!rule) return;
  if (literalTo(rule) !== full(address, project) || !routesTo(rule, auto.workerName)) return;
  try {
    await auto.client.delete(path);
  } catch (error) {
    if (error instanceof CloudflareError && error.status === 404) return;
    throw error;
  }
}
