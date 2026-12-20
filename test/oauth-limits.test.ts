import { afterEach, describe, expect, it, vi } from "vitest";
import { MAX_REGISTRATION_BYTES, MAX_TOKEN_REQUEST_BYTES, REGISTRATION_LIMITS } from "../src/auth/oauth-endpoints";
import { oauthStore } from "../src/auth/oauth";
import { env } from "./helpers";
import { connect, register, workerFetch } from "./oauth-helpers";

/*
 * Registration is public, so it is limited. Its own file: storage starts empty here, and the
 * hourly count is not disturbed by other tests' clients.
 */

const defaults = { ...REGISTRATION_LIMITS };
afterEach(() => {
  Object.assign(REGISTRATION_LIMITS, defaults);
  vi.useRealTimers();
});

async function clientIds(): Promise<string[]> {
  return (await oauthStore(env).listClients()).items.map((client) => client.clientId);
}

describe("client registration limits", () => {
  it("refuses a body over the size limit, declared or streamed, and stores nothing", async () => {
    const big = JSON.stringify({ client_name: "x".repeat(MAX_REGISTRATION_BYTES), redirect_uris: ["http://localhost:1/cb"] });
    const declared = await workerFetch("/oauth/register", { method: "POST", headers: { "Content-Type": "application/json" }, body: big });
    expect(declared.status).toBe(413);
    expect((await declared.json<any>()).error).toBe("invalid_client_metadata");
    const stream = new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(big));
        controller.close();
      },
    });
    const streamed = await workerFetch("/oauth/register", { method: "POST", headers: { "Content-Type": "application/json" }, body: stream, duplex: "half" } as RequestInit);
    expect(streamed.status).toBe(413);
    expect(await clientIds()).toEqual([]);
  });

  it("caps the token request body", async () => {
    const response = await workerFetch("/oauth/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: `grant_type=authorization_code&code=${"x".repeat(MAX_TOKEN_REQUEST_BYTES)}`,
    });
    expect(response.status).toBe(413);
  });

  it("allows ten registrations an hour, then answers 429 with Retry-After", async () => {
    for (let i = 0; i < REGISTRATION_LIMITS.perHour; i++) expect((await register({ client_name: `c${i}` })).status).toBe(201);
    const response = await workerFetch("/oauth/register", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ client_name: "one too many", redirect_uris: ["http://localhost:1/cb"], token_endpoint_auth_method: "none" }),
    });
    expect(response.status).toBe(429);
    expect(response.headers.get("Retry-After")).toBe("3600");
    // Clean up for the next test: these clients never got a grant.
    for (const id of await clientIds()) await oauthStore(env).deleteClient(id);
  });

  it("at the cap, evicts old clients that never got a grant, keeps approved ones, and refuses when none can go", async () => {
    Object.assign(REGISTRATION_LIMITS, { maxClients: 3, perHour: 100 });
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.now() - 3 * 60 * 60 * 1000);
    const approved = (await register({ client_name: "approved" })).body;
    await connect(approved);
    const stale = (await register({ client_name: "stale" })).body;
    vi.useRealTimers();
    const fresh = (await register({ client_name: "fresh" })).body;
    expect((await clientIds()).sort()).toEqual([approved.client_id, stale.client_id, fresh.client_id].sort());

    // At the cap: the stale client without a grant goes; the approved one and the fresh one stay.
    const newcomer = await register({ client_name: "newcomer" });
    expect(newcomer.status).toBe(201);
    expect((await clientIds()).sort()).toEqual([approved.client_id, fresh.client_id, newcomer.body.client_id].sort());

    // Nothing left to evict: the fresh ones are under an hour old, the approved one has a grant.
    const refused = await register({ client_name: "refused" });
    expect(refused.status).toBe(429);
  });
});
