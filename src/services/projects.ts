import { type Actor, PERMISSIONS, type Permission, reachable, requireOwner } from "../auth/actor";
import type { Env } from "../env";
import { CloudflareError, isCloudflareId } from "../lib/cloudflare";
import { AppError, badRequest, conflict, newId, normalizeAddress, notFound, now, splitAddress } from "../lib/util";
import { all, first, marks, run } from "./db";
import type { DnsCheck } from "./dns";
import { automation, type CloudflareDeps, removeAddressRule, type SetupStatus, syncAddressRule } from "./routing";

/** A domain's receiving or sending state. Set only by the DNS check (`services/dns.ts`). */
export type ProjectStatus = "unknown" | "working" | "broken";

export interface Project {
  id: string;
  name: string;
  domain: string;
  zone_id: string | null;
  color: string;
  receiving_status: ProjectStatus;
  sending_status: ProjectStatus;
  /** When the last DNS check that reached DNS ran; null before the first. */
  dns_checked_at: string | null;
  /** No push notifications for this project's events (services/push.ts). Nothing else changes. */
  notifications_muted: boolean;
  created_at: string;
}

/**
 * The row as stored: the last check's per-record detail is JSON, read only for one project's detail.
 * The setup columns are read by services/setup.ts only and are not part of a Project.
 */
export type ProjectRow = Omit<Project, "notifications_muted"> & {
  notifications_muted: number;
  dns_checks: string | null;
  sending_subdomain_id: string | null;
  events_subscription_id: string | null;
  setup_steps: string | null;
  setup_at: string | null;
};

export const toProject = ({
  dns_checks: _detail,
  sending_subdomain_id: _subdomain,
  events_subscription_id: _subscription,
  setup_steps: _steps,
  setup_at: _setupAt,
  ...project
}: ProjectRow): Project => ({ ...project, notifications_muted: !!project.notifications_muted });

function parseChecks(json: string | null): DnsCheck[] | null {
  if (!json) return null;
  try {
    const value: unknown = JSON.parse(json);
    return Array.isArray(value) ? (value as DnsCheck[]) : null;
  } catch {
    return null;
  }
}

export interface Address {
  id: string;
  project_id: string;
  local_part: string;
  can_send: number;
  copy_to: string | null;
  created_at: string;
  /** The Cloudflare routing rule Kite created for this address (services/routing.ts); null when none is Kite's. */
  routing_rule_id: string | null;
  /** The last rule sync's outcome; null when setup automation is off. */
  routing_rule_status: SetupStatus | null;
  /** What went wrong or what to do; scrubbed Cloudflare text. */
  routing_rule_detail: string | null;
}

const DOMAIN = /^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;
const COLOR = /^#[0-9a-fA-F]{6}$/;
const LOCAL = /^[a-z0-9._+-]{1,64}$/;

export const isDomainName = (value: string): boolean => DOMAIN.test(value);

export const fullAddress = (address: Address, project: Project): string =>
  address.local_part === "*" ? `*@${project.domain}` : `${address.local_part}@${project.domain}`;

export async function listProjects(env: Env, actor: Actor): Promise<Project[]> {
  if (actor.kind === "owner") return (await all<ProjectRow>(env.DB, "SELECT * FROM projects ORDER BY name")).map(toProject);
  const ids = [...actor.grants.keys()];
  if (!ids.length) return [];
  const rows = await all<ProjectRow>(env.DB, `SELECT * FROM projects WHERE id IN (${marks(ids.length)}) ORDER BY name`, ...ids);
  return rows.map(toProject);
}

/** Whether the last setup run found the zone and Email Routing on: only then do address changes write rules. */
function routingReady(row: ProjectRow): boolean {
  try {
    const steps = JSON.parse(row.setup_steps ?? "[]") as { key?: string; status?: string }[];
    const done = (key: string) => Array.isArray(steps) && steps.some((item) => item.key === key && item.status === "done");
    return done("zone") && done("routing");
  } catch {
    return false;
  }
}

export async function projectRow(env: Env, id: string): Promise<ProjectRow> {
  const row = await first<ProjectRow>(env.DB, "SELECT * FROM projects WHERE id = ?", id);
  if (!row) throw notFound("Project");
  return row;
}

export async function getProject(env: Env, id: string): Promise<Project> {
  return toProject(await projectRow(env, id));
}

export interface ProjectDetail extends Project {
  addresses: Address[];
  /** Per-record results of the last DNS check that reached DNS; null before the first. */
  dns_checks: DnsCheck[] | null;
}

/** A project and its addresses. The owner sees any; an agent only a project it has a grant in. */
export async function getProjectDetail(env: Env, actor: Actor, id: string): Promise<ProjectDetail> {
  if (actor.kind === "agent" && !actor.grants.has(id)) throw notFound("Project");
  const row = await projectRow(env, id);
  return { ...toProject(row), addresses: await listAddresses(env, actor, id), dns_checks: parseChecks(row.dns_checks) };
}

/**
 * A project by id or by domain, for callers that name projects either way (the MCP tools). An agent
 * gets the same 404 for a project that does not exist and for one it has no grant in.
 */
export async function resolveProject(env: Env, actor: Actor, ref: unknown): Promise<Project> {
  const value = typeof ref === "string" ? ref.trim() : "";
  if (!value) throw badRequest("Name a project by its id or its domain");
  const row =
    (await first<ProjectRow>(env.DB, "SELECT * FROM projects WHERE id = ?", value)) ??
    (await first<ProjectRow>(env.DB, "SELECT * FROM projects WHERE domain = ?", value.toLowerCase()));
  if (!row || (actor.kind === "agent" && !actor.grants.has(row.id))) throw notFound("Project");
  return toProject(row);
}

/** A project as an actor can use it: what it may do there and the addresses it may send as. */
export interface ProjectAccess {
  id: string;
  name: string;
  domain: string;
  /** The owner gets no push notifications for this project, drafts waiting for approval included. */
  notifications_muted: boolean;
  permissions: Permission[];
  /** Full addresses the actor may draft or send as. */
  senders: string[];
}

/** Every project the actor can reach, with its permissions and senders there. The owner has all of both. */
export async function listProjectAccess(env: Env, actor: Actor): Promise<ProjectAccess[]> {
  const projects = await listProjects(env, actor);
  if (!projects.length) return [];
  const addresses = await all<Address>(
    env.DB,
    `SELECT * FROM addresses WHERE can_send = 1 AND project_id IN (${marks(projects.length)}) ORDER BY local_part`,
    ...projects.map((project) => project.id),
  );
  return projects.map((project) => {
    const grant = actor.kind === "agent" ? actor.grants.get(project.id) : undefined;
    return {
      id: project.id,
      name: project.name,
      domain: project.domain,
      notifications_muted: project.notifications_muted,
      permissions: actor.kind === "owner" ? [...PERMISSIONS] : PERMISSIONS.filter((permission) => grant?.permissions.has(permission)),
      senders: addresses
        .filter((address) => address.project_id === project.id && (actor.kind === "owner" || grant?.senders.has(address.id)))
        .map((address) => fullAddress(address, project)),
    };
  });
}

export async function createProject(
  env: Env,
  actor: Actor,
  input: { name?: unknown; domain?: unknown; color?: unknown; zone_id?: unknown },
): Promise<Project> {
  requireOwner(actor);
  const domain = String(input.domain ?? "").trim().toLowerCase();
  if (!DOMAIN.test(domain)) throw badRequest("Not a domain name");
  const name = String(input.name ?? "").trim() || domain;
  const color = input.color === undefined ? "#1F4FD8" : String(input.color);
  if (!COLOR.test(color)) throw badRequest("Colour must look like #1F4FD8");
  if (await first(env.DB, "SELECT 1 FROM projects WHERE domain = ?", domain)) {
    throw conflict("A project already uses this domain");
  }
  // A zone id becomes part of Cloudflare API paths, so only the real shape is stored. Setup checks
  // with Cloudflare that the zone is this domain's before using it.
  const zoneId = input.zone_id === undefined || input.zone_id === null || input.zone_id === "" ? null : String(input.zone_id);
  if (zoneId !== null && !isCloudflareId(zoneId)) throw badRequest("A zone id is 32 hexadecimal characters");
  const id = newId();
  await run(
    env.DB,
    "INSERT INTO projects (id, name, domain, zone_id, color, created_at) VALUES (?, ?, ?, ?, ?, ?)",
    id, name.slice(0, 80), domain, zoneId, color, now(),
  );
  return getProject(env, id);
}

export async function updateProject(
  env: Env,
  actor: Actor,
  id: string,
  input: { name?: unknown; color?: unknown; notifications_muted?: unknown; receiving_status?: unknown; sending_status?: unknown },
): Promise<Project> {
  requireOwner(actor);
  // Statuses say what DNS showed, so only the DNS check writes them (checkProjectDns).
  if (input.receiving_status !== undefined || input.sending_status !== undefined) {
    throw badRequest("Receiving and sending status are set by the DNS check, not by hand");
  }
  const project = await getProject(env, id);
  const name = input.name === undefined ? project.name : String(input.name ?? "").trim().slice(0, 80);
  const color = input.color === undefined ? project.color : String(input.color);
  const muted = input.notifications_muted === undefined ? project.notifications_muted : input.notifications_muted;
  if (!name) throw badRequest("A project needs a name");
  if (!COLOR.test(color)) throw badRequest("Colour must look like #1F4FD8");
  if (typeof muted !== "boolean") throw badRequest("notifications_muted must be true or false");
  await run(env.DB, "UPDATE projects SET name = ?, color = ?, notifications_muted = ? WHERE id = ?", name, color, muted ? 1 : 0, id);
  return getProject(env, id);
}

/** Kite keeps an address (and its rule id) when Cloudflare would not remove the rule, so it can try again. */
function ruleRemovalFailed(error: unknown, what: string): AppError {
  const reason = error instanceof CloudflareError ? error.message : "Cloudflare could not be reached";
  return new AppError(502, "cloudflare_error", `Kite could not remove the routing rule for ${what} in Cloudflare: ${reason}. Nothing was removed; try again.`);
}

/**
 * Removes the project, its records, and every stored message body. With setup automation, first the
 * routing rules Kite created for it (and only those); Email Routing stays on and DNS is untouched.
 * If a rule cannot be removed, nothing of the project is deleted, so Kite does not lose track of it.
 */
export async function deleteProject(env: Env, actor: Actor, id: string, deps: CloudflareDeps = {}): Promise<void> {
  requireOwner(actor);
  const project = await getProject(env, id);
  const auto = automation(env, deps);
  if (auto) {
    const owned = await all<Address>(env.DB, "SELECT * FROM addresses WHERE project_id = ? AND routing_rule_id IS NOT NULL", id);
    for (const address of owned) {
      try {
        await removeAddressRule(auto, project, address);
      } catch (error) {
        throw ruleRemovalFailed(error, fullAddress(address, project));
      }
      await run(env.DB, "UPDATE addresses SET routing_rule_id = NULL WHERE id = ?", address.id);
    }
  }
  // cache/: remote images fetched for the panel (src/services/images.ts).
  for (const prefix of [`raw/${id}/`, `body/${id}/`, `cache/${id}/`]) {
    let cursor: string | undefined;
    do {
      const page = await env.MAIL.list({ prefix, cursor });
      if (page.objects.length) await env.MAIL.delete(page.objects.map((object) => object.key));
      cursor = page.truncated ? page.cursor : undefined;
    } while (cursor);
  }
  await run(env.DB, "DELETE FROM projects WHERE id = ?", id);
}

export async function listAddresses(env: Env, actor: Actor, projectId: string): Promise<Address[]> {
  if (actor.kind === "agent" && !actor.grants.has(projectId)) throw notFound("Project");
  return all<Address>(env.DB, "SELECT * FROM addresses WHERE project_id = ? ORDER BY local_part", projectId);
}

function addressFields(input: { local_part?: unknown; can_send?: unknown; copy_to?: unknown }) {
  const local = String(input.local_part ?? "").trim().toLowerCase();
  if (local !== "*" && !LOCAL.test(local)) throw badRequest("Not a valid address name (use * for the catch-all)");
  const copyTo = input.copy_to ? normalizeAddress(input.copy_to) : null;
  // A catch-all is a pattern, not an address: nothing can be sent from it.
  const canSend = local === "*" ? 0 : input.can_send === false || input.can_send === 0 ? 0 : 1;
  return { local, copyTo, canSend };
}

/**
 * Adds an address. With setup automation, also creates its routing rule in Cloudflare; a rule that
 * fails is recorded on the address (routing_rule_status) and the address is kept. A catch-all takes
 * over all mail for the domain, so with automation it needs `confirm_catch_all: true`.
 */
export async function createAddress(
  env: Env,
  actor: Actor,
  projectId: string,
  input: { local_part?: unknown; can_send?: unknown; copy_to?: unknown; confirm_catch_all?: unknown },
  deps: CloudflareDeps = {},
): Promise<Address> {
  requireOwner(actor);
  const row = await projectRow(env, projectId);
  const project = toProject(row);
  const { local, copyTo, canSend } = addressFields(input);
  if (await first(env.DB, "SELECT 1 FROM addresses WHERE project_id = ? AND local_part = ?", projectId, local)) {
    throw conflict("This address already exists");
  }
  const auto = automation(env, deps);
  if (auto && local === "*" && input.confirm_catch_all !== true) {
    throw new AppError(
      400,
      "confirm_catch_all",
      `A catch-all sends every address of ${project.domain} without a rule of its own to Kite. Confirm it with confirm_catch_all: true.`,
    );
  }
  const id = newId();
  await run(
    env.DB,
    "INSERT INTO addresses (id, project_id, local_part, can_send, copy_to, created_at) VALUES (?, ?, ?, ?, ?, ?)",
    id, projectId, local, canSend, copyTo, now(),
  );
  const address = (await first<Address>(env.DB, "SELECT * FROM addresses WHERE id = ?", id))!;
  if (!auto) return address;
  return syncAddressRule(env, auto, project, address, { routingReady: routingReady(row), confirmCatchAll: input.confirm_catch_all === true });
}

/**
 * Changes an address. Nothing about it changes its routing rule, but with setup automation a rule
 * that is not in place yet is tried again here.
 */
export async function updateAddress(
  env: Env,
  actor: Actor,
  id: string,
  input: { can_send?: unknown; copy_to?: unknown; confirm_catch_all?: unknown },
  deps: CloudflareDeps = {},
): Promise<Address> {
  requireOwner(actor);
  const address = await first<Address>(env.DB, "SELECT * FROM addresses WHERE id = ?", id);
  if (!address) throw notFound("Address");
  const { copyTo, canSend } = addressFields({
    local_part: address.local_part,
    can_send: input.can_send === undefined ? address.can_send : input.can_send,
    copy_to: input.copy_to === undefined ? address.copy_to : input.copy_to,
  });
  await run(env.DB, "UPDATE addresses SET can_send = ?, copy_to = ? WHERE id = ?", canSend, copyTo, id);
  const updated = (await first<Address>(env.DB, "SELECT * FROM addresses WHERE id = ?", id))!;
  const auto = automation(env, deps);
  if (!auto || updated.routing_rule_status === "done") return updated;
  const row = await projectRow(env, updated.project_id);
  return syncAddressRule(env, auto, toProject(row), updated, { routingReady: routingReady(row), confirmCatchAll: input.confirm_catch_all === true });
}

/**
 * Removes an address. With setup automation, first the routing rule Kite created for it. If
 * Cloudflare will not remove the rule, the address is kept (502) so the rule is not orphaned.
 */
export async function deleteAddress(env: Env, actor: Actor, id: string, deps: CloudflareDeps = {}): Promise<void> {
  requireOwner(actor);
  const address = await first<Address>(env.DB, "SELECT * FROM addresses WHERE id = ?", id);
  if (!address) throw notFound("Address");
  const auto = automation(env, deps);
  if (auto && address.routing_rule_id) {
    const project = await getProject(env, address.project_id);
    try {
      await removeAddressRule(auto, project, address);
    } catch (error) {
      throw ruleRemovalFailed(error, fullAddress(address, project));
    }
  }
  const result = await run(env.DB, "DELETE FROM addresses WHERE id = ?", id);
  if (!result.meta.changes) throw notFound("Address");
}

/**
 * The project and address rule that receive mail for a recipient, or null when Kite has none. The
 * exact address wins, then the address without its tag (`user+tag` is filed under `user`), then the
 * catch-all.
 */
export async function routeFor(
  env: Env,
  recipient: string,
): Promise<{ project: Project; address: Address } | null> {
  const { local, domain } = splitAddress(recipient.trim().toLowerCase());
  const row = await first<ProjectRow>(env.DB, "SELECT * FROM projects WHERE domain = ?", domain);
  if (!row) return null;
  const project = toProject(row);
  const byLocal = (part: string) =>
    first<Address>(env.DB, "SELECT * FROM addresses WHERE project_id = ? AND local_part = ?", project.id, part);
  const plus = local.indexOf("+");
  const address = (await byLocal(local)) ?? (plus > 0 ? await byLocal(local.slice(0, plus)) : null) ?? (await byLocal("*"));
  return address ? { project, address } : null;
}

/** The address row a From address belongs to, if the project has it and it may send. Exact only: no `+tag`. */
export async function senderAddress(env: Env, projectId: string, from: string): Promise<Address | null> {
  const project = await getProject(env, projectId);
  const { local, domain } = splitAddress(from.trim().toLowerCase());
  if (domain !== project.domain) return null;
  return first<Address>(
    env.DB,
    "SELECT * FROM addresses WHERE project_id = ? AND local_part = ? AND can_send = 1",
    projectId, local,
  );
}

export { reachable };
