import type { Env } from "../env";
import type { Actor } from "./actor";
import { actorFromKey, actorFromOAuthAgent, KEY_PREFIX } from "./keys";
import { authorizationServer, issuerFor, type OAuthGrantData, oauthAvailable, resourceFor } from "./oauth";

/** What /mcp learned from the Authorization header. */
export type BearerResult =
  | { actor: Actor }
  /** No bearer credential at all. */
  | { actor: null; presented: false }
  /** A credential that is not valid (unknown, expired, revoked, malformed, for another resource). */
  | { actor: null; presented: true };

/**
 * The agent behind an `Authorization: Bearer ...` header. Used by /mcp only.
 *
 * Credentials are told apart by shape. Kite keys start with "kite_" and are checked against the
 * agents table, as before. Anything else is taken for an OAuth access token: the provider checks
 * it (its record in OAUTH_KV, expiry, and that it was issued for this Worker's /mcp), and its props
 * name an agent, which is then loaded like a key's agent. A Cloudflare Access token is never a
 * credential here: agents do not sign in through Access.
 */
export async function agentFromRequest(request: Request, env: Env): Promise<BearerResult> {
  const header = request.headers.get("Authorization") ?? "";
  const match = /^Bearer[ \t]+(\S+)[ \t]*$/i.exec(header);
  if (!match) return { actor: null, presented: false };
  const credential = match[1]!;
  const actor = credential.startsWith(KEY_PREFIX) ? await actorFromKey(env, credential) : await actorFromOAuthToken(request, env, credential);
  return actor ? { actor } : { actor: null, presented: true };
}

async function actorFromOAuthToken(request: Request, env: Env, token: string): Promise<Actor | null> {
  const issuer = issuerFor(request);
  if (!oauthAvailable(env) || !issuer) return null;
  // The provider's tokens are `<user>:<grant>:<secret>`; anything else cannot be one.
  if (token.split(":").length !== 3) return null;
  const validated = await authorizationServer(issuer).validateToken<OAuthGrantData>(resourceFor(issuer), token, env);
  const agentId = validated?.props?.agentId;
  if (!validated || typeof agentId !== "string") return null;
  return actorFromOAuthAgent(env, agentId, validated.clientId);
}
