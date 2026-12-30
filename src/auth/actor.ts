import { forbidden } from "../lib/util";

export type Permission =
  | "email_read"
  | "email_draft"
  | "email_send_template"
  | "email_send_free"
  | "email_delete"
  | "templates_read"
  | "templates_write";

export const PERMISSIONS: Permission[] = [
  "email_read",
  "email_draft",
  "email_send_template",
  "email_send_free",
  "email_delete",
  "templates_read",
  "templates_write",
];

export interface Grant {
  permissions: Set<Permission>;
  /** Address ids this agent may send or draft as, in this project. */
  senders: Set<string>;
}

/** Who is asking. Every service function takes one, so the UI and MCP share the same checks. */
export type Actor =
  | { kind: "owner"; email: string }
  | { kind: "agent"; agentId: string; name: string; grants: Map<string, Grant> };

export const isOwner = (actor: Actor): actor is Extract<Actor, { kind: "owner" }> => actor.kind === "owner";

export function requireOwner(actor: Actor): void {
  if (!isOwner(actor)) throw forbidden("Only the owner can do this");
}

export function can(actor: Actor, projectId: string, permission: Permission): boolean {
  if (actor.kind === "owner") return true;
  return actor.grants.get(projectId)?.permissions.has(permission) ?? false;
}

export function require(actor: Actor, projectId: string, ...permissions: Permission[]): void {
  for (const permission of permissions) {
    if (!can(actor, projectId, permission)) {
      // Same answer whether the project exists or not, so an agent cannot probe for projects.
      throw forbidden(`This agent is not allowed to do that in this project (needs ${permission})`);
    }
  }
}

/** Project ids the actor can reach with a permission; null means every project. */
export function reachable(actor: Actor, permission: Permission): string[] | null {
  if (actor.kind === "owner") return null;
  return [...actor.grants].filter(([, grant]) => grant.permissions.has(permission)).map(([id]) => id);
}

export function maySendAs(actor: Actor, projectId: string, addressId: string): boolean {
  if (actor.kind === "owner") return true;
  return actor.grants.get(projectId)?.senders.has(addressId) ?? false;
}
