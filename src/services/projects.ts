import { type Actor, PERMISSIONS, type Permission, reachable, requireOwner } from "../auth/actor";
import type { Env } from "../env";
import { badRequest, conflict, newId, normalizeAddress, notFound, now, splitAddress } from "../lib/util";
import { all, first, marks, run } from "./db";
import type { DnsCheck } from "./dns";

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
  created_at: string;
}

/** The row as stored: the last check's per-record detail is JSON, read only for one project's detail. */
type ProjectRow = Project & { dns_checks: string | null };

const toProject = ({ dns_checks: _detail, ...project }: ProjectRow): Project => project;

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

async function projectRow(env: Env, id: string): Promise<ProjectRow> {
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
  const id = newId();
  await run(
    env.DB,
    "INSERT INTO projects (id, name, domain, zone_id, color, created_at) VALUES (?, ?, ?, ?, ?, ?)",
    id, name.slice(0, 80), domain, input.zone_id ? String(input.zone_id) : null, color, now(),
  );
  return getProject(env, id);
}

export async function updateProject(
  env: Env,
  actor: Actor,
  id: string,
  input: { name?: unknown; color?: unknown; receiving_status?: unknown; sending_status?: unknown },
): Promise<Project> {
  requireOwner(actor);
  // Statuses say what DNS showed, so only the DNS check writes them (checkProjectDns).
  if (input.receiving_status !== undefined || input.sending_status !== undefined) {
    throw badRequest("Receiving and sending status are set by the DNS check, not by hand");
  }
  const project = await getProject(env, id);
  const name = input.name === undefined ? project.name : String(input.name ?? "").trim().slice(0, 80);
  const color = input.color === undefined ? project.color : String(input.color);
  if (!name) throw badRequest("A project needs a name");
  if (!COLOR.test(color)) throw badRequest("Colour must look like #1F4FD8");
  await run(env.DB, "UPDATE projects SET name = ?, color = ? WHERE id = ?", name, color, id);
  return getProject(env, id);
}

/** Removes the project, its records, and every stored message body. Cloudflare's DNS and routing rules are untouched. */
export async function deleteProject(env: Env, actor: Actor, id: string): Promise<void> {
  requireOwner(actor);
  await getProject(env, id);
  for (const prefix of [`raw/${id}/`, `body/${id}/`]) {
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

export async function createAddress(
  env: Env,
  actor: Actor,
  projectId: string,
  input: { local_part?: unknown; can_send?: unknown; copy_to?: unknown },
): Promise<Address> {
  requireOwner(actor);
  await getProject(env, projectId);
  const { local, copyTo, canSend } = addressFields(input);
  if (await first(env.DB, "SELECT 1 FROM addresses WHERE project_id = ? AND local_part = ?", projectId, local)) {
    throw conflict("This address already exists");
  }
  const id = newId();
  await run(
    env.DB,
    "INSERT INTO addresses (id, project_id, local_part, can_send, copy_to, created_at) VALUES (?, ?, ?, ?, ?, ?)",
    id, projectId, local, canSend, copyTo, now(),
  );
  return (await first<Address>(env.DB, "SELECT * FROM addresses WHERE id = ?", id))!;
}

export async function updateAddress(
  env: Env,
  actor: Actor,
  id: string,
  input: { can_send?: unknown; copy_to?: unknown },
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
  return (await first<Address>(env.DB, "SELECT * FROM addresses WHERE id = ?", id))!;
}

export async function deleteAddress(env: Env, actor: Actor, id: string): Promise<void> {
  requireOwner(actor);
  const result = await run(env.DB, "DELETE FROM addresses WHERE id = ?", id);
  if (!result.meta.changes) throw notFound("Address");
}

/** The project and address rule that receive mail for a recipient, or null when Kite has none. */
export async function routeFor(
  env: Env,
  recipient: string,
): Promise<{ project: Project; address: Address } | null> {
  const { local, domain } = splitAddress(recipient.trim().toLowerCase());
  const row = await first<ProjectRow>(env.DB, "SELECT * FROM projects WHERE domain = ?", domain);
  if (!row) return null;
  const project = toProject(row);
  const address =
    (await first<Address>(env.DB, "SELECT * FROM addresses WHERE project_id = ? AND local_part = ?", project.id, local)) ??
    (await first<Address>(env.DB, "SELECT * FROM addresses WHERE project_id = ? AND local_part = '*'", project.id));
  return address ? { project, address } : null;
}

/** The address row a From address belongs to, if the project has it and it may send. */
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
