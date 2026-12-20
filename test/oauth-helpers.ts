import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import worker from "../src/index";
import type { Env } from "../src/env";
import { accessEnv, call, ORIGIN } from "./api-helpers";
import { env } from "./helpers";

/*
 * A scripted OAuth client, as a Claude app would act: register (DCR), send the owner's browser to
 * /oauth/authorize, let the panel's approval page call /api/oauth/*, then exchange the code with
 * PKCE. Every request goes through the Worker's fetch.
 */

export const RESOURCE = `${ORIGIN}/mcp`;
export const REDIRECT_URI = "http://localhost:3118/callback";

/** One request to the Worker, without any Access token unless given in headers. */
export async function workerFetch(path: string, init: RequestInit = {}, options: { env?: Env; origin?: string } = {}): Promise<Response> {
  const request = new Request(`${options.origin ?? ORIGIN}${path}`, init);
  const ctx = createExecutionContext();
  const response = await worker.fetch(request, options.env ?? accessEnv, ctx);
  await waitOnExecutionContext(ctx);
  return response;
}

const base64url = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

export async function pkce(): Promise<{ verifier: string; challenge: string }> {
  const verifier = base64url(crypto.getRandomValues(new Uint8Array(32)));
  const challenge = base64url(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier))));
  return { verifier, challenge };
}

export interface Client {
  client_id: string;
  client_name?: string;
}

/** RFC 7591 registration of a public client, as Claude does it. */
export async function register(metadata: Record<string, unknown> = {}, env?: Env): Promise<{ status: number; body: any }> {
  const response = await workerFetch(
    "/oauth/register",
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        client_name: "Claude Code (test)",
        redirect_uris: [REDIRECT_URI],
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
        token_endpoint_auth_method: "none",
        ...metadata,
      }),
    },
    { env },
  );
  return { status: response.status, body: await response.json() };
}

export async function registerClient(metadata: Record<string, unknown> = {}): Promise<Client> {
  const { status, body } = await register(metadata);
  if (status !== 201) throw new Error(`registration answered ${status}: ${JSON.stringify(body)}`);
  return body;
}

export interface Authorization {
  query: string;
  state: string;
  verifier: string;
}

/** The query string a client sends the browser to /oauth/authorize with. */
export async function authorization(client: Client, overrides: Record<string, string | null> = {}): Promise<Authorization> {
  const { verifier, challenge } = await pkce();
  const state = crypto.randomUUID();
  const params = new URLSearchParams({
    response_type: "code",
    client_id: client.client_id,
    redirect_uri: REDIRECT_URI,
    code_challenge: challenge,
    code_challenge_method: "S256",
    state,
    resource: RESOURCE,
  });
  for (const [name, value] of Object.entries(overrides)) {
    if (value === null) params.delete(name);
    else params.set(name, value);
  }
  return { query: params.toString(), state, verifier };
}

/** The consent binding cookie(s) from Set-Cookie, as the browser would send them back. */
export function cookiesFrom(response: Response): string {
  return response.headers
    .getSetCookie()
    .map((cookie) => cookie.split(";")[0]!)
    .filter((pair) => !pair.endsWith("="))
    .join("; ");
}

/** The approval page opening: POST /api/oauth/authorize as the signed-in owner. */
export async function beginApproval(auth: Authorization): Promise<{ status: number; body: any; cookie: string }> {
  const response = await call("/api/oauth/authorize", { method: "POST", body: { query: auth.query } });
  return { status: response.status, body: await response.json(), cookie: cookiesFrom(response) };
}

export type GrantInput = { project_id: string; permissions?: Record<string, boolean>; sender_address_ids?: string[] }[];

export async function approve(
  handle: string,
  cookie: string,
  input: { name?: string; grants?: GrantInput } = {},
  headers: Record<string, string> = {},
): Promise<{ status: number; body: any; response: Response }> {
  const response = await call("/api/oauth/approve", {
    method: "POST",
    body: { handle, name: input.name ?? "Claude Code", grants: input.grants ?? [] },
    headers: { Cookie: cookie, ...headers },
  });
  return { status: response.status, body: await response.json(), response };
}

/** The code and state on the redirect back to the client. */
export function codeFrom(redirectTo: string): { code: string | null; state: string | null; iss: string | null; error: string | null } {
  const url = new URL(redirectTo);
  return {
    code: url.searchParams.get("code"),
    state: url.searchParams.get("state"),
    iss: url.searchParams.get("iss"),
    error: url.searchParams.get("error"),
  };
}

/** A form POST to the token endpoint. */
export async function tokenRequest(form: Record<string, string>, env?: Env): Promise<{ status: number; body: any }> {
  const response = await workerFetch(
    "/oauth/token",
    { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: new URLSearchParams(form).toString() },
    { env },
  );
  const text = await response.text();
  return { status: response.status, body: text ? JSON.parse(text) : null };
}

export interface Tokens {
  access_token: string;
  refresh_token?: string;
  expires_in: number;
  token_type: string;
  scope?: string;
  resource?: string;
}

/**
 * The whole flow for one client: authorize, approve with these grants, exchange the code.
 * Returns the tokens and the agent id the approval created.
 */
export async function connect(client: Client, input: { name?: string; grants?: GrantInput } = {}): Promise<{ tokens: Tokens; agentId: string }> {
  const auth = await authorization(client);
  const begun = await beginApproval(auth);
  if (begun.status !== 200) throw new Error(`begin answered ${begun.status}: ${JSON.stringify(begun.body)}`);
  const approved = await approve(begun.body.handle, begun.cookie, input);
  if (approved.status !== 200) throw new Error(`approve answered ${approved.status}: ${JSON.stringify(approved.body)}`);
  const { code } = codeFrom(approved.body.redirect_to);
  const exchanged = await tokenRequest({
    grant_type: "authorization_code",
    code: code!,
    redirect_uri: REDIRECT_URI,
    client_id: client.client_id,
    code_verifier: auth.verifier,
    resource: RESOURCE,
  });
  if (exchanged.status !== 200) throw new Error(`token answered ${exchanged.status}: ${JSON.stringify(exchanged.body)}`);
  const row = await env.DB.prepare("SELECT id FROM agents WHERE oauth_client_id = ? AND revoked_at IS NULL ORDER BY created_at DESC LIMIT 1")
    .bind(client.client_id)
    .first<{ id: string }>();
  return { tokens: exchanged.body, agentId: row!.id };
}
