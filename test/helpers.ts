import { env } from "cloudflare:workers";
import type { Actor, Grant, Permission } from "../src/auth/actor";
import { AppError } from "../src/lib/util";
import { type Address, createAddress, createProject, type Project } from "../src/services/projects";

export { env };

/**
 * Storage is shared by the tests in one file (each file starts from a fresh database), so every
 * project gets its own domain and tests do not depend on each other.
 */
export const uniqueDomain = (label = "project"): string => `${label}-${crypto.randomUUID().slice(0, 8)}.example`;

export const owner = (email = "owner@kite.example"): Actor => ({ kind: "owner", email });

/** An agent Actor built directly, as `actorFromKey` would: per project, its permissions and sender ids. */
export function agent(
  grants: Record<string, { permissions?: Permission[]; senders?: string[] }> = {},
  name = "test-agent",
): Actor {
  const map = new Map<string, Grant>();
  for (const [projectId, grant] of Object.entries(grants)) {
    map.set(projectId, { permissions: new Set(grant.permissions ?? []), senders: new Set(grant.senders ?? []) });
  }
  return { kind: "agent", agentId: crypto.randomUUID(), name, grants: map };
}

export interface TestProject {
  project: Project;
  /** Addresses by local part; "*" is the catch-all. */
  addresses: Record<string, Address>;
}

/** Creates a project on a unique domain with the given addresses (default: hello, billing). */
export async function makeProject(
  options: {
    domain?: string;
    name?: string;
    addresses?: (string | { local_part: string; can_send?: boolean; copy_to?: string })[];
  } = {},
): Promise<TestProject> {
  const project = await createProject(env, owner(), {
    name: options.name ?? "Test project",
    domain: options.domain ?? uniqueDomain(),
  });
  const addresses: Record<string, Address> = {};
  for (const spec of options.addresses ?? ["hello", "billing"]) {
    const input = typeof spec === "string" ? { local_part: spec } : spec;
    const address = await createAddress(env, owner(), project.id, input);
    addresses[address.local_part] = address;
  }
  return { project, addresses };
}

/** Awaits `promise` and returns the AppError it rejects with; fails if it resolves or throws something else. */
export async function appError(promise: Promise<unknown>): Promise<AppError> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof AppError) return error;
    throw error;
  }
  throw new Error("Expected an AppError, but the call succeeded");
}

/** Same as `appError` for a synchronous call. */
export function appErrorSync(fn: () => unknown): AppError {
  try {
    fn();
  } catch (error) {
    if (error instanceof AppError) return error;
    throw error;
  }
  throw new Error("Expected an AppError, but the call succeeded");
}

/**
 * An agent with a real row in `agents` (messages reference it by foreign key), as `actorFromKey`
 * would load it. Grants: project id -> permissions and sender address ids.
 */
export async function makeAgent(
  grants: Record<string, { permissions?: Permission[]; senders?: string[] }> = {},
  name = "test-agent",
): Promise<Extract<Actor, { kind: "agent" }>> {
  const { createAgent } = await import("../src/services/agents");
  const { actorFromKey } = await import("../src/auth/keys");
  const { key } = await createAgent(env, owner(), {
    name,
    grants: Object.entries(grants).map(([project_id, grant]) => ({
      project_id,
      permissions: Object.fromEntries((grant.permissions ?? []).map((permission) => [permission, true])),
      sender_address_ids: grant.senders ?? [],
    })),
  });
  return (await actorFromKey(env, key)) as Extract<Actor, { kind: "agent" }>;
}
