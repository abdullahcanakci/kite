import { describe, expect, it, vi } from "vitest";
import { api, ApiRequestError, request } from "../src/api/client";
import { summary } from "./utils";

function respond(status: number, body?: unknown) {
  const fetchMock = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) =>
    status === 204 ? new Response(null, { status }) : new Response(body === undefined ? "" : JSON.stringify(body), { status }),
  );
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

describe("api client", () => {
  it("sends JSON with same-origin credentials", async () => {
    const fetchMock = respond(201, { project: { id: "p1" } });
    await api.createProject({ domain: "northwind.example" });
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe("/api/projects");
    expect(init?.method).toBe("POST");
    expect(init?.credentials).toBe("same-origin");
    expect(new Headers(init?.headers).get("Content-Type")).toBe("application/json");
    expect(init?.body).toBe(JSON.stringify({ domain: "northwind.example" }));
  });

  it("does not send a Content-Type without a body", async () => {
    const fetchMock = respond(200, { projects: [] });
    await api.listProjects();
    const [, init] = fetchMock.mock.calls[0]!;
    expect(new Headers(init?.headers).has("Content-Type")).toBe(false);
  });

  it("maps { error: { code, message, details } } into an ApiRequestError", async () => {
    respond(422, { error: { code: "missing_variables", message: "Missing template variables: name", details: { missing: ["name"] } } });
    const error = await api.renderTemplate("p1", "t1", {}).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(ApiRequestError);
    const apiError = error as ApiRequestError;
    expect(apiError.status).toBe(422);
    expect(apiError.code).toBe("missing_variables");
    expect(apiError.message).toBe("Missing template variables: name");
    expect(apiError.details).toEqual({ missing: ["name"] });
  });

  it("returns a refused send (HTTP 502 with a send body) as a result with sent: false", async () => {
    const body = {
      message: summary({ status: "failed", direction: "out" }),
      warnings: [],
      sent: false,
      error: { code: "send_failed", message: "Sender not verified" },
    };
    respond(502, body);
    const result = await api.sendMessage({ mode: "send", project_id: "p1", to: ["dana@customer.example"], text: "Hi" });
    expect(result.sent).toBe(false);
    expect(result.error?.message).toBe("Sender not verified");
  });

  it("still throws on a 502 that is not a send result (a gateway error)", async () => {
    respond(502, undefined);
    const error = await api
      .sendMessage({ mode: "send", project_id: "p1", to: ["dana@customer.example"], text: "Hi" })
      .catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(ApiRequestError);
    expect((error as ApiRequestError).status).toBe(502);
  });

  it("throws on a 502 from a route that does not send, even with a send-like body", async () => {
    respond(502, { message: summary(), warnings: [], sent: false });
    await expect(request("GET", "/messages")).rejects.toBeInstanceOf(ApiRequestError);
  });

  it("reads 204 as no content", async () => {
    respond(204);
    await expect(api.deleteProject("p1")).resolves.toBeUndefined();
  });

  it("turns a failed fetch into status 0", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => Promise.reject(new TypeError("Failed to fetch"))),
    );
    const error = (await api.me().catch((caught: unknown) => caught)) as ApiRequestError;
    expect(error.status).toBe(0);
    expect(error.code).toBe("network");
  });

  it("encodes path parts and drops empty query values", async () => {
    const fetchMock = respond(200, { messages: [], next_cursor: null });
    await api.listMessages({ project_id: "p/1", q: "", limit: 10 });
    expect(fetchMock.mock.calls[0]?.[0]).toBe("/api/messages?project_id=p%2F1&limit=10");
    const second = respond(200, { template: {} });
    await api.getTemplate("p 1", "t?1");
    expect(second.mock.calls[0]?.[0]).toBe("/api/projects/p%201/templates/t%3F1");
  });
});
