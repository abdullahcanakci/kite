import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import type { Permission } from "../src/auth/actor";
import worker from "../src/index";
import type { Env } from "../src/env";
import { createAgent } from "../src/services/agents";
import { accessEnv, ORIGIN } from "./api-helpers";
import { env, owner } from "./helpers";

export const LEGACY_VERSION = "2025-06-18";
export const MODERN_VERSION = "2026-07-28";

/** A real agent row and its key, as the Agents screen would issue it. */
export async function agentKey(
  grants: Record<string, { permissions?: Permission[]; senders?: string[] }> = {},
  name = "mcp-agent",
): Promise<{ key: string; agentId: string }> {
  const { key, agent } = await createAgent(env, owner(), {
    name,
    grants: Object.entries(grants).map(([project_id, grant]) => ({
      project_id,
      permissions: Object.fromEntries((grant.permissions ?? []).map((permission) => [permission, true])),
      sender_address_ids: grant.senders ?? [],
    })),
  });
  return { key, agentId: agent.id };
}

export interface PostOptions {
  key?: string | null;
  headers?: Record<string, string>;
  method?: string;
  env?: Env;
  origin?: string;
}

/** Sends one HTTP request to /mcp through the Worker's fetch. */
export async function mcpFetch(body: unknown, options: PostOptions = {}): Promise<Response> {
  const headers = new Headers({
    "Content-Type": "application/json",
    Accept: "application/json, text/event-stream",
    ...options.headers,
  });
  if (options.key) headers.set("Authorization", `Bearer ${options.key}`);
  const method = options.method ?? "POST";
  const request = new Request(`${options.origin ?? ORIGIN}/mcp`, {
    method,
    headers,
    body: method === "GET" || method === "HEAD" ? undefined : typeof body === "string" ? body : JSON.stringify(body),
  });
  const ctx = createExecutionContext();
  const response = await worker.fetch(request, options.env ?? accessEnv, ctx);
  await waitOnExecutionContext(ctx);
  return response;
}

/** The JSON-RPC message in a response, whether it came as JSON or as one SSE event. */
export async function rpcBody(response: Response): Promise<any> {
  const text = await response.text();
  if (!text) return null;
  if ((response.headers.get("Content-Type") ?? "").startsWith("text/event-stream")) {
    const data = text
      .split("\n")
      .filter((line) => line.startsWith("data:"))
      .map((line) => line.slice(5).trim())
      .filter(Boolean);
    return JSON.parse(data.at(-1)!);
  }
  return JSON.parse(text);
}

let nextId = 1;

/** A 2025-era JSON-RPC request (after initialize, which a stateless server does not require). */
export async function rpc(key: string | null, method: string, params?: unknown): Promise<{ status: number; body: any }> {
  const response = await mcpFetch(
    { jsonrpc: "2.0", id: nextId++, method, ...(params === undefined ? {} : { params }) },
    { key, headers: { "MCP-Protocol-Version": LEGACY_VERSION } },
  );
  return { status: response.status, body: await rpcBody(response) };
}

export interface ToolCall {
  isError: boolean;
  text: string;
  data: any;
}

/** Calls a tool and returns its result; fails the test if the answer is a JSON-RPC error. */
export async function callTool(key: string, name: string, args: Record<string, unknown> = {}): Promise<ToolCall> {
  const { status, body } = await rpc(key, "tools/call", { name, arguments: args });
  if (status !== 200 || body.error) throw new Error(`tools/call ${name} answered ${status}: ${JSON.stringify(body)}`);
  const result = body.result;
  return {
    isError: result.isError === true,
    text: result.content.map((part: { text: string }) => part.text).join("\n"),
    data: result.structuredContent,
  };
}

/** The `_meta` envelope a 2026-07-28 client puts on every request. */
export const modernMeta = {
  "io.modelcontextprotocol/protocolVersion": MODERN_VERSION,
  "io.modelcontextprotocol/clientCapabilities": {},
  "io.modelcontextprotocol/clientInfo": { name: "kite-test", version: "1.0.0" },
};

/** A 2026-07-28 request: the envelope in params, and the headers that must agree with the body. */
export async function modernRpc(
  key: string,
  method: string,
  params: Record<string, unknown> = {},
  headers: Record<string, string> = {},
): Promise<{ status: number; body: any }> {
  const response = await mcpFetch(
    { jsonrpc: "2.0", id: nextId++, method, params: { ...params, _meta: modernMeta } },
    { key, headers: { "MCP-Protocol-Version": MODERN_VERSION, "Mcp-Method": method, ...headers } },
  );
  return { status: response.status, body: await rpcBody(response) };
}
