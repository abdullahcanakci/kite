import type { Env } from "../env";
import type { Actor } from "./actor";
import { actorFromKey, KEY_PREFIX } from "./keys";

/**
 * The agent behind an `Authorization: Bearer ...` header, or null. Used by /mcp only.
 *
 * Credentials are told apart by shape: Kite keys start with "kite_". A second kind (an OAuth access
 * token that maps to an agent row of kind 'oauth') is added here as another branch returning the
 * same Actor, so the MCP endpoint and its tools do not change. A Cloudflare Access token is never
 * a credential here: agents do not sign in through Access.
 */
export async function agentFromRequest(request: Request, env: Env): Promise<Actor | null> {
  const header = request.headers.get("Authorization") ?? "";
  const match = /^Bearer[ \t]+(\S+)[ \t]*$/i.exec(header);
  if (!match) return null;
  const credential = match[1]!;
  if (credential.startsWith(KEY_PREFIX)) return actorFromKey(env, credential);
  return null;
}
