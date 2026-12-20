import { AuthorizationError, CimdFetchError } from "@cloudflare/workers-oauth-provider";
import { type Actor, requireOwner } from "../auth/actor";
import {
  authorizationServer,
  isMetadataDocumentClient,
  issuerFor,
  markClientApproved,
  OAUTH_PATHS,
  OAUTH_SCOPE,
  OAUTH_USER,
  type OAuthGrantData,
  oauthAvailable,
} from "../auth/oauth";
import type { Env } from "../env";
import { AppError, badRequest, oneLine } from "../lib/util";
import { type AgentView, agentForClient, checkAgentInput, saveOAuthAgent } from "./agents";

/*
 * Connecting a Claude app: the owner's side of the OAuth authorization request. The client sends
 * the owner's browser to /oauth/authorize (behind Access); the panel shows this approval page and
 * calls these through /api/oauth/* (behind Access too, JSON and same-origin only). The pending
 * request stays server-side, in the provider's consent transaction: the page holds a one-time
 * handle that works only in the browser that opened it (a __Host- cookie binds it), for ten minutes.
 */

/** Longest client name shown or stored. A client can call itself anything; this is display text. */
const CLIENT_NAME_MAX = 80;

/** What the approval page shows. Every string about the client comes from the client: display it as text only. */
export interface ConnectRequestView {
  /** Posted back with the decision. One use, this browser only, ten minutes. */
  handle: string;
  client: {
    /** Self-asserted unless `verified_domain` is set. Capped, one line. */
    name: string;
    /** For a client identified by a metadata document URL: the domain serving it. */
    verified_domain: string | null;
    /** Where the authorization (and so the tokens) will go. Show it prominently. */
    redirect_host: string;
    /** The redirect goes to a program on this computer, which any local process could be. */
    redirect_is_loopback: boolean;
  };
  /** The live agent this client already has, when it authorizes again; the page starts from its grants. */
  agent: AgentView | null;
}

/** The browser goes here next: back to the app, with a code or with access_denied. */
export interface ConnectDecision {
  redirect_to: string;
}

export interface ServiceResult<T> {
  body: T;
  /** Set-Cookie headers for the response: the consent binding cookie, set or cleared. */
  cookies: string[];
}

function requireOAuth(env: Env, request: Request): string {
  const issuer = issuerFor(request);
  if (!oauthAvailable(env) || !issuer) throw new AppError(503, "oauth_unavailable", "Connecting apps is not set up on this Kite (it needs the OAUTH_KV binding)");
  return issuer;
}

function cookiesOf(headers: Headers): string[] {
  return headers.getSetCookie();
}

const clientName = (value: string) => oneLine(value).slice(0, CLIENT_NAME_MAX) || "Unnamed app";

/** OAuth validation failures, as the page can show them. With `redirect_to` the page returns to the client with the error. */
function oauthFailure(error: unknown): never {
  if (error instanceof AuthorizationError) {
    // A redirect only when the library validated the client and its exact redirect URI.
    const details = error.redirectTo ? { redirect_to: error.redirectTo } : undefined;
    throw new AppError(400, "oauth_request_invalid", error.description || "This connection request is not valid", details);
  }
  if (error instanceof CimdFetchError) {
    throw new AppError(400, "oauth_client_unverifiable", "The app's metadata document could not be fetched or is not valid, so Kite cannot tell who is asking");
  }
  throw error;
}

/**
 * Opens an approval: validates the authorization request (client, exact redirect URI, PKCE S256,
 * resource) and starts a consent transaction. `query` is the /oauth/authorize query string the
 * browser arrived with; `request` is the API request, for its origin and cookies.
 */
export async function beginConnect(env: Env, actor: Actor, request: Request, query: unknown): Promise<ServiceResult<ConnectRequestView>> {
  requireOwner(actor);
  const issuer = requireOAuth(env, request);
  if (typeof query !== "string" || query.length > 8192) throw badRequest("query must be the authorization request's query string");
  const oauth = authorizationServer(issuer).getOAuthApi(env);
  // parseAuthRequest accepts only requests on the advertised endpoint, so rebuild that request.
  const authorizeUrl = `${issuer}${OAUTH_PATHS.authorize}?${query.replace(/^\?/, "")}`;
  try {
    const authRequest = await oauth.parseAuthRequest(new Request(authorizeUrl));
    const details = await oauth.describeConsent(authRequest); // first: a failed lookup leaves nothing in KV
    const consent = await oauth.beginConsent(authRequest);
    return {
      body: {
        handle: consent.handle,
        client: {
          name: clientName(details.clientName),
          verified_domain: details.clientDomain ?? null,
          redirect_host: details.redirectHost.slice(0, 253),
          redirect_is_loopback: details.redirectIsLoopback,
        },
        agent: await agentForClient(env, actor, authRequest.clientId),
      },
      cookies: cookiesOf(consent.headers),
    };
  } catch (error) {
    oauthFailure(error);
  }
}

export interface ApproveConnectInput {
  handle?: unknown;
  /** The agent's name. */
  name?: unknown;
  /** As on the Agents screen: per project, permissions and sender address ids. */
  grants?: unknown;
}

/**
 * The owner approved. Checks the name and grants before using the handle (a mistake can be fixed
 * and approved again), consumes it, saves the agent with exactly those grants, and completes the
 * authorization: the grant's props carry only the agent id, so what the token can do is read from
 * the agent row on every request.
 */
export async function approveConnect(env: Env, actor: Actor, request: Request, input: ApproveConnectInput): Promise<ServiceResult<ConnectDecision>> {
  requireOwner(actor);
  const issuer = requireOAuth(env, request);
  await checkAgentInput(env, actor, input);
  const oauth = authorizationServer(issuer).getOAuthApi(env);
  let approved;
  let details;
  try {
    approved = await oauth.approveConsent(request, String(input.handle ?? ""));
    details = await oauth.describeConsent(approved.request);
  } catch (error) {
    oauthFailure(error);
  }
  const clientId = approved.request.clientId;
  const agentId = await saveOAuthAgent(env, actor, {
    clientId,
    clientName: clientName(details.clientName),
    redirectHost: details.redirectHost.slice(0, 253),
    name: input.name,
    grants: input.grants,
  });
  if (isMetadataDocumentClient(clientId)) await markClientApproved(env, clientId);
  const data: OAuthGrantData = { agentId };
  const { redirectTo } = await oauth.completeAuthorization({
    request: approved.request, // from storage, never from the page
    userId: OAUTH_USER,
    metadata: data,
    scope: [OAUTH_SCOPE],
    props: data,
  });
  return { body: { redirect_to: redirectTo }, cookies: cookiesOf(approved.headers) };
}

/** The owner declined: the app gets access_denied (with its state and our issuer), and nothing is saved. */
export async function denyConnect(env: Env, actor: Actor, request: Request, input: { handle?: unknown }): Promise<ServiceResult<ConnectDecision>> {
  requireOwner(actor);
  const issuer = requireOAuth(env, request);
  const oauth = authorizationServer(issuer).getOAuthApi(env);
  try {
    const denied = await oauth.denyConsent(request, String(input.handle ?? ""));
    return { body: { redirect_to: denied.redirectTo }, cookies: cookiesOf(denied.headers) };
  } catch (error) {
    oauthFailure(error);
  }
}
