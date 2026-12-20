import { createLocalJWKSet, createRemoteJWKSet, jwtVerify, type JWTVerifyGetKey } from "jose";
import type { Env } from "../env";
import { AppError } from "../lib/util";
import type { Actor } from "./actor";

const remoteKeys = new Map<string, JWTVerifyGetKey>();

function keysFor(env: Env): JWTVerifyGetKey {
  if (env.ACCESS_JWKS) return createLocalJWKSet(JSON.parse(env.ACCESS_JWKS));
  const team = env.ACCESS_TEAM_DOMAIN!;
  let keys = remoteKeys.get(team);
  if (!keys) {
    keys = createRemoteJWKSet(new URL(`https://${team}/cdn-cgi/access/certs`));
    remoteKeys.set(team, keys);
  }
  return keys;
}

const unauthorized = (message: string) => new AppError(401, "unauthorized", message);

/**
 * The panel's only login: the Cloudflare Access token on the request.
 * The Worker verifies it itself, so a request that reaches the Worker around Access is still refused.
 */
export async function ownerFromRequest(request: Request, env: Env): Promise<Actor> {
  if (!env.ACCESS_TEAM_DOMAIN || !env.ACCESS_AUD) {
    const host = new URL(request.url).hostname;
    if (env.DEV_OWNER_EMAIL && (host === "localhost" || host === "127.0.0.1")) {
      return { kind: "owner", email: env.DEV_OWNER_EMAIL };
    }
    throw unauthorized("Cloudflare Access is not configured for this Worker");
  }
  const token = request.headers.get("Cf-Access-Jwt-Assertion");
  if (!token) throw unauthorized("Missing Cloudflare Access token");
  try {
    const { payload } = await jwtVerify(token, keysFor(env), {
      issuer: `https://${env.ACCESS_TEAM_DOMAIN}`,
      audience: env.ACCESS_AUD,
    });
    // Service tokens carry no email. The panel is for a person.
    if (typeof payload.email !== "string" || !payload.email) throw new Error("no email");
    return { kind: "owner", email: payload.email };
  } catch {
    throw unauthorized("Invalid Cloudflare Access token");
  }
}
