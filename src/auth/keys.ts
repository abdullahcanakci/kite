import type { Env } from "../env";
import { sha256Hex } from "../lib/util";
import { all, first, run } from "../services/db";
import { type Actor, type Grant, PERMISSIONS } from "./actor";

/**
 * Agent keys: "kite_" + 32 random bytes, base64url. Kite stores only the SHA-256 of a key and its
 * last 4 characters; the key itself is shown once, when it is created or rotated, and never logged.
 */
export const KEY_PREFIX = "kite_";
const KEY_SHAPE = /^kite_[A-Za-z0-9_-]{43}$/;
/** last_used_at is written at most this often per agent, so a busy agent does not cost a write per call. */
const LAST_USED_EVERY_MS = 60_000;

export function generateKey(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  const base64 = btoa(String.fromCharCode(...bytes));
  return KEY_PREFIX + base64.replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export const looksLikeKey = (value: string): boolean => KEY_SHAPE.test(value);
export const hashKey = (key: string): Promise<string> => sha256Hex(key);
export const keyHint = (key: string): string => key.slice(-4);

interface GrantRow {
  project_id: string;
  email_read: number;
  email_draft: number;
  email_send_template: number;
  email_send_free: number;
  templates_read: number;
  templates_write: number;
}

/**
 * The agent's grants by project. Senders are kept only for projects the agent has a grant in and
 * only while the address can still send.
 */
export async function loadGrants(env: Env, agentId: string): Promise<Map<string, Grant>> {
  const rows = await all<GrantRow>(env.DB, "SELECT * FROM agent_grants WHERE agent_id = ?", agentId);
  const senders = await all<{ address_id: string; project_id: string }>(
    env.DB,
    `SELECT s.address_id, a.project_id FROM agent_senders s JOIN addresses a ON a.id = s.address_id
     WHERE s.agent_id = ? AND a.can_send = 1`,
    agentId,
  );
  const grants = new Map<string, Grant>();
  for (const row of rows) {
    grants.set(row.project_id, {
      permissions: new Set(PERMISSIONS.filter((permission) => row[permission] === 1)),
      senders: new Set(),
    });
  }
  for (const sender of senders) grants.get(sender.project_id)?.senders.add(sender.address_id);
  return grants;
}

/** The agent a key belongs to, or null for a malformed, unknown or revoked key. */
export async function actorFromKey(env: Env, key: string): Promise<Actor | null> {
  if (typeof key !== "string" || !looksLikeKey(key)) return null;
  const agent = await first<{ id: string; name: string; last_used_at: string | null; revoked_at: string | null }>(
    env.DB,
    "SELECT id, name, last_used_at, revoked_at FROM agents WHERE key_hash = ?",
    await hashKey(key),
  );
  if (!agent || agent.revoked_at) return null;
  const time = Date.now();
  const staleBefore = new Date(time - LAST_USED_EVERY_MS).toISOString();
  if (!agent.last_used_at || agent.last_used_at < staleBefore) {
    await run(
      env.DB,
      "UPDATE agents SET last_used_at = ? WHERE id = ? AND (last_used_at IS NULL OR last_used_at < ?)",
      new Date(time).toISOString(), agent.id, staleBefore,
    );
  }
  return { kind: "agent", agentId: agent.id, name: agent.name, grants: await loadGrants(env, agent.id) };
}
