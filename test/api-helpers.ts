import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { exportJWK, generateKeyPair, type JWTPayload, SignJWT } from "jose";
import worker from "../src/index";
import type { Env } from "../src/env";
import { env } from "./helpers";

/** Placeholders only: the key pair below is generated per test file and its public half passed as ACCESS_JWKS. */
export const TEAM = "kite-test.cloudflareaccess.example";
export const AUD = "test-audience-tag";
export const ORIGIN = "https://kite.example";
export const OWNER_EMAIL = "owner@kite.example";

const { publicKey, privateKey } = await generateKeyPair("RS256", { extractable: true });
const jwk = { ...(await exportJWK(publicKey)), kid: "test-key", alg: "RS256", use: "sig" };

/**
 * The env the Worker gets in API tests: the real test bindings (D1, R2, EMAIL from vitest.config.ts)
 * plus Access variables pointing at the generated key. Passed straight to `worker.fetch`.
 */
export const accessEnv: Env = { ...env, ACCESS_TEAM_DOMAIN: TEAM, ACCESS_AUD: AUD, ACCESS_JWKS: JSON.stringify({ keys: [jwk] }) };

/** An Access token as Cloudflare would issue it, with overrides for the failure cases. */
export async function token(
  options: { email?: string | null; aud?: string; iss?: string; expiresIn?: string | number; key?: CryptoKey } = {},
): Promise<string> {
  const payload: JWTPayload = {};
  if (options.email !== null) payload.email = options.email ?? OWNER_EMAIL;
  return new SignJWT(payload)
    .setProtectedHeader({ alg: "RS256", kid: "test-key" })
    .setIssuer(options.iss ?? `https://${TEAM}`)
    .setAudience(options.aud ?? AUD)
    .setSubject("owner-subject")
    .setIssuedAt()
    .setExpirationTime(options.expiresIn ?? "1h")
    .sign(options.key ?? privateKey);
}

export interface CallOptions {
  method?: string;
  body?: unknown;
  /** A raw string body, sent as given. */
  rawBody?: string;
  headers?: Record<string, string>;
  /** false: no Access token. A string: this token. Default: a valid owner token. */
  auth?: false | string;
  env?: Env;
  origin?: string;
}

/** Calls the Worker's fetch end to end, as a browser on the panel's origin would. */
export async function call(path: string, options: CallOptions = {}): Promise<Response> {
  const headers = new Headers(options.headers);
  if (options.auth !== false) headers.set("Cf-Access-Jwt-Assertion", options.auth ?? (await token()));
  let body: string | undefined = options.rawBody;
  if (options.body !== undefined) {
    body = JSON.stringify(options.body);
    if (!headers.has("Content-Type")) headers.set("Content-Type", "application/json");
  }
  const request = new Request(`${options.origin ?? ORIGIN}${path}`, { method: options.method ?? "GET", headers, body });
  const ctx = createExecutionContext();
  const response = await worker.fetch(request, options.env ?? accessEnv, ctx);
  await waitOnExecutionContext(ctx);
  return response;
}

/** `call` and parse the JSON body. */
export async function json<T = any>(path: string, options: CallOptions = {}): Promise<{ status: number; body: T; response: Response }> {
  const response = await call(path, options);
  const text = await response.text();
  return { status: response.status, body: (text ? JSON.parse(text) : null) as T, response };
}
