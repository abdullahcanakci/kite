import { type Actor, PERMISSIONS, type Permission, requireOwner } from "../auth/actor";
import { generateKey, hashKey, keyHint } from "../auth/keys";
import type { Env } from "../env";
import { badRequest, conflict, newId, notFound, now } from "../lib/util";
import { all, first, marks, run, stmt } from "./db";

export type AgentKind = "headless" | "oauth";
export const AGENT_KINDS: AgentKind[] = ["headless", "oauth"];

/** The six permissions of one project as booleans, as the Agents screen shows them. */
export type PermissionFlags = Record<Permission, boolean>;

/** One project an agent can reach. Named apart from `Grant` in auth/actor.ts, which is the runtime form. */
export interface AgentGrantView {
  project_id: string;
  project_name: string;
  project_domain: string;
  permissions: PermissionFlags;
  sender_address_ids: string[];
}

/** An agent as the owner sees it. The key hash is never returned; `key_hint` tells keys apart. */
export interface AgentView {
  id: string;
  name: string;
  kind: AgentKind;
  key_hint: string;
  created_at: string;
  last_used_at: string | null;
  revoked_at: string | null;
  grants: AgentGrantView[];
}

export interface AgentGrantInput {
  project_id?: unknown;
  /** Permission name -> boolean. Missing permissions are false. */
  permissions?: unknown;
  sender_address_ids?: unknown;
}

export interface AgentInput {
  name?: unknown;
  kind?: unknown;
  grants?: unknown;
}

/** An agent and its key. The key is returned here and nowhere else. */
export interface AgentWithKey {
  agent: AgentView;
  key: string;
}

interface AgentRow {
  id: string;
  name: string;
  kind: AgentKind;
  key_hint: string;
  created_at: string;
  last_used_at: string | null;
  revoked_at: string | null;
}

interface ValidGrant {
  projectId: string;
  permissions: PermissionFlags;
  senders: string[];
}

const NAME_MAX = 80;
const GRANTS_MAX = 100;
const AGENT_COLUMNS = "id, name, kind, key_hint, created_at, last_used_at, revoked_at";

function readName(value: unknown): string {
  const name = String(value ?? "").trim();
  if (!name) throw badRequest("An agent needs a name");
  if (name.length > NAME_MAX) throw badRequest(`An agent name can be at most ${NAME_MAX} characters`);
  return name;
}

function readKind(value: unknown): AgentKind {
  if (value === undefined) return "headless";
  if (!AGENT_KINDS.includes(value as AgentKind)) throw badRequest(`An agent's kind is ${AGENT_KINDS.join(" or ")}`);
  return value as AgentKind;
}

function readPermissions(input: unknown): PermissionFlags {
  const value = input ?? {};
  if (typeof value !== "object" || Array.isArray(value)) throw badRequest("Permissions must map permission names to true or false");
  const flags = Object.fromEntries(PERMISSIONS.map((permission) => [permission, false])) as PermissionFlags;
  for (const [name, on] of Object.entries(value)) {
    if (!PERMISSIONS.includes(name as Permission)) throw badRequest(`Unknown permission: ${name.slice(0, 80)}`);
    if (typeof on !== "boolean") throw badRequest(`Permission ${name} must be true or false`);
    flags[name as Permission] = on;
  }
  return flags;
}

/**
 * Checks every grant before anything is written: the project exists, it appears once, and each sender
 * is an address of that project that can send. A grant may draft or send with no senders; it then
 * cannot send as anyone.
 */
async function readGrants(env: Env, value: unknown): Promise<ValidGrant[]> {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) throw badRequest("Grants must be a list");
  if (value.length > GRANTS_MAX) throw badRequest(`At most ${GRANTS_MAX} grants`);
  const grants: ValidGrant[] = [];
  const seen = new Set<string>();
  for (const item of value as unknown[]) {
    if (typeof item !== "object" || item === null) throw badRequest("Each grant must be an object");
    const input = item as AgentGrantInput;
    if (typeof input.project_id !== "string" || !input.project_id) throw badRequest("Each grant needs a project_id");
    const projectId = input.project_id;
    if (seen.has(projectId)) throw badRequest("A project can appear in only one grant");
    seen.add(projectId);
    if (!(await first(env.DB, "SELECT 1 FROM projects WHERE id = ?", projectId))) throw notFound("Project");

    const ids = input.sender_address_ids ?? [];
    if (!Array.isArray(ids) || ids.some((id) => typeof id !== "string")) {
      throw badRequest("sender_address_ids must be a list of address ids");
    }
    const senders = [...new Set(ids as string[])];
    if (senders.length) {
      const found = await all<{ id: string; project_id: string; can_send: number }>(
        env.DB,
        `SELECT id, project_id, can_send FROM addresses WHERE id IN (${marks(senders.length)})`,
        ...senders,
      );
      const byId = new Map(found.map((address) => [address.id, address]));
      for (const id of senders) {
        const address = byId.get(id);
        if (!address || address.project_id !== projectId) throw badRequest(`Address ${id} is not an address of this project`);
        if (address.can_send !== 1) throw badRequest(`Address ${id} cannot send`);
      }
    }
    grants.push({ projectId, permissions: readPermissions(input.permissions), senders });
  }
  return grants;
}

/** Statements that replace all of an agent's grants and senders. */
function grantStatements(env: Env, agentId: string, grants: ValidGrant[]): D1PreparedStatement[] {
  const statements = [
    stmt(env.DB, "DELETE FROM agent_senders WHERE agent_id = ?", agentId),
    stmt(env.DB, "DELETE FROM agent_grants WHERE agent_id = ?", agentId),
  ];
  for (const grant of grants) {
    statements.push(
      stmt(
        env.DB,
        `INSERT INTO agent_grants (agent_id, project_id, ${PERMISSIONS.join(", ")}) VALUES (?, ?, ${marks(PERMISSIONS.length)})`,
        agentId, grant.projectId, ...PERMISSIONS.map((permission) => (grant.permissions[permission] ? 1 : 0)),
      ),
    );
    for (const addressId of grant.senders) {
      statements.push(stmt(env.DB, "INSERT INTO agent_senders (agent_id, address_id) VALUES (?, ?)", agentId, addressId));
    }
  }
  return statements;
}

async function views(env: Env, agents: AgentRow[]): Promise<AgentView[]> {
  if (!agents.length) return [];
  const ids = agents.map((agent) => agent.id);
  const grants = await all<Record<Permission, number> & { agent_id: string; project_id: string; project_name: string; project_domain: string }>(
    env.DB,
    `SELECT g.*, p.name AS project_name, p.domain AS project_domain
     FROM agent_grants g JOIN projects p ON p.id = g.project_id
     WHERE g.agent_id IN (${marks(ids.length)}) ORDER BY p.name`,
    ...ids,
  );
  const senders = await all<{ agent_id: string; address_id: string; project_id: string }>(
    env.DB,
    `SELECT s.agent_id, s.address_id, a.project_id FROM agent_senders s JOIN addresses a ON a.id = s.address_id
     WHERE s.agent_id IN (${marks(ids.length)}) ORDER BY a.local_part`,
    ...ids,
  );
  const byAgent = new Map<string, AgentGrantView[]>(ids.map((id) => [id, []]));
  for (const row of grants) {
    byAgent.get(row.agent_id)!.push({
      project_id: row.project_id,
      project_name: row.project_name,
      project_domain: row.project_domain,
      permissions: Object.fromEntries(PERMISSIONS.map((permission) => [permission, row[permission] === 1])) as PermissionFlags,
      sender_address_ids: senders
        .filter((sender) => sender.agent_id === row.agent_id && sender.project_id === row.project_id)
        .map((sender) => sender.address_id),
    });
  }
  return agents.map((agent) => ({ ...agent, grants: byAgent.get(agent.id)! }));
}

async function agentRow(env: Env, id: string): Promise<AgentRow> {
  const row = await first<AgentRow>(env.DB, `SELECT ${AGENT_COLUMNS} FROM agents WHERE id = ?`, id);
  if (!row) throw notFound("Agent");
  return row;
}

export async function listAgents(env: Env, actor: Actor): Promise<AgentView[]> {
  requireOwner(actor);
  return views(env, await all<AgentRow>(env.DB, `SELECT ${AGENT_COLUMNS} FROM agents ORDER BY name, created_at`));
}

export async function getAgent(env: Env, actor: Actor, id: string): Promise<AgentView> {
  requireOwner(actor);
  return (await views(env, [await agentRow(env, id)]))[0]!;
}

export async function createAgent(env: Env, actor: Actor, input: AgentInput): Promise<AgentWithKey> {
  requireOwner(actor);
  const name = readName(input.name);
  const kind = readKind(input.kind);
  const grants = await readGrants(env, input.grants);
  const id = newId();
  const key = generateKey();
  await env.DB.batch([
    stmt(
      env.DB,
      "INSERT INTO agents (id, name, kind, key_hash, key_hint, created_at) VALUES (?, ?, ?, ?, ?, ?)",
      id, name, kind, await hashKey(key), keyHint(key), now(),
    ),
    ...grantStatements(env, id, grants),
  ]);
  return { agent: await getAgent(env, actor, id), key };
}

/** Renames an agent and/or replaces all of its grants. The kind and the key do not change here. */
export async function updateAgent(
  env: Env,
  actor: Actor,
  id: string,
  input: { name?: unknown; grants?: unknown },
): Promise<AgentView> {
  requireOwner(actor);
  const agent = await agentRow(env, id);
  const name = input.name === undefined ? agent.name : readName(input.name);
  const statements = [stmt(env.DB, "UPDATE agents SET name = ? WHERE id = ?", name, id)];
  if (input.grants !== undefined) statements.push(...grantStatements(env, id, await readGrants(env, input.grants)));
  await env.DB.batch(statements);
  return getAgent(env, actor, id);
}

/** Stops the key working at once. The record stays, so its drafts and sent mail still name it. */
export async function revokeAgent(env: Env, actor: Actor, id: string): Promise<AgentView> {
  requireOwner(actor);
  await agentRow(env, id);
  await run(env.DB, "UPDATE agents SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL", now(), id);
  return getAgent(env, actor, id);
}

/** Removes the agent and its grants. Messages it wrote keep its name in author_name. */
export async function deleteAgent(env: Env, actor: Actor, id: string): Promise<void> {
  requireOwner(actor);
  const result = await run(env.DB, "DELETE FROM agents WHERE id = ?", id);
  if (!result.meta.changes) throw notFound("Agent");
}

/** Issues a new key; the old one stops working. A revoked agent stays revoked: create a new one instead. */
export async function rotateAgentKey(env: Env, actor: Actor, id: string): Promise<AgentWithKey> {
  requireOwner(actor);
  const agent = await agentRow(env, id);
  if (agent.revoked_at) throw conflict("This agent is revoked. Create a new agent instead.");
  const key = generateKey();
  await run(env.DB, "UPDATE agents SET key_hash = ?, key_hint = ? WHERE id = ?", await hashKey(key), keyHint(key), id);
  return { agent: await getAgent(env, actor, id), key };
}
