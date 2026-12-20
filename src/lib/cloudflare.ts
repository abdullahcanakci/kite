/*
 * A small client for Cloudflare's REST API, for the setup automation only (src/services/setup.ts).
 *
 * The host is a constant and every path is built here from fixed segments and validated ids, so a
 * caller cannot make the Worker send its token anywhere else. Errors carry Cloudflare's code and
 * message with the token scrubbed out; the token itself is never part of anything this returns.
 */

export const CLOUDFLARE_API = "https://api.cloudflare.com/client/v4";

export type Fetcher = (input: string, init: RequestInit) => Promise<Response>;

/** Zone and account ids are 32 lower-case hex characters. */
const HEX32 = /^[0-9a-f]{32}$/;
/** Other ids (rules, sending subdomains, subscriptions, queues) are only checked to be one safe path segment. */
const SEGMENT = /^[A-Za-z0-9_-]{1,64}$/;

export const isCloudflareId = (value: unknown): value is string => typeof value === "string" && HEX32.test(value);

export class CloudflareError extends Error {
  constructor(
    /** HTTP status; 0 when no answer came back (network error, timeout). */
    public status: number,
    /** Cloudflare's first error code, or "network", "timeout", "bad_response", "invalid_id". */
    public code: string,
    message: string,
  ) {
    super(message);
    this.name = "CloudflareError";
  }
}

/** One path segment that is not a fixed word. Zone and account ids must be 32 hex; anything else one safe segment. */
export function zoneId(value: unknown): string {
  if (!isCloudflareId(value)) throw new CloudflareError(0, "invalid_id", "A zone id must be 32 hexadecimal characters");
  return value;
}
export function accountId(value: unknown): string {
  if (!isCloudflareId(value)) throw new CloudflareError(0, "invalid_id", "An account id must be 32 hexadecimal characters");
  return value;
}
export function resourceId(value: unknown, what: string): string {
  if (typeof value !== "string" || !SEGMENT.test(value)) throw new CloudflareError(0, "invalid_id", `Not a valid ${what} id`);
  return value;
}

/**
 * Removes the token from text that may echo it (an upstream error body, an exception message), and
 * anything that looks like a bearer credential. Also shortens it: these end up in D1 and the panel.
 */
export function scrub(text: string, token: string | undefined, max = 300): string {
  let out = text;
  if (token) out = out.split(token).join("[redacted]");
  out = out.replace(/Bearer\s+\S+/gi, "Bearer [redacted]").replace(/[\r\n]+/g, " ").trim();
  return out.length > max ? `${out.slice(0, max)}…` : out;
}

interface Envelope {
  success?: unknown;
  errors?: unknown;
  result?: unknown;
  result_info?: unknown;
}

export interface ResultInfo {
  page?: number;
  per_page?: number;
  total_pages?: number;
  total_count?: number;
  count?: number;
}

export interface CloudflareClient {
  get<T>(path: string, query?: Record<string, string | number>): Promise<T>;
  /** GET that answers null for a 404 instead of throwing: "this id no longer exists". */
  find<T>(path: string): Promise<T | null>;
  post<T>(path: string, body: unknown): Promise<T>;
  put<T>(path: string, body: unknown): Promise<T>;
  delete(path: string): Promise<void>;
  /** Every page of a list, up to `maxPages` pages; throws if there are more, so a list is never silently partial. */
  list<T>(path: string, query?: Record<string, string | number>, options?: { perPage?: number; maxPages?: number }): Promise<T[]>;
}

/**
 * `token` is used only in the Authorization header. `fetcher` is injectable for tests; by default
 * the global fetch, looked up at call time so a test can also spy on it.
 */
export function cloudflareClient(
  token: string,
  fetcher: Fetcher = (input, init) => fetch(input, init),
  timeoutMs = 10_000,
): CloudflareClient {
  async function send(method: string, path: string, body?: unknown): Promise<{ status: number; envelope: Envelope }> {
    if (!path.startsWith("/") || path.includes("..") || path.includes("//")) {
      throw new CloudflareError(0, "invalid_id", "Refused to build a Cloudflare API path");
    }
    let response: Response;
    try {
      response = await fetcher(`${CLOUDFLARE_API}${path}`, {
        method,
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: "application/json",
          ...(body === undefined ? {} : { "Content-Type": "application/json" }),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (error) {
      const timedOut = error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError");
      if (timedOut) throw new CloudflareError(0, "timeout", "Cloudflare did not answer in time");
      throw new CloudflareError(0, "network", `Cloudflare could not be reached: ${scrub(String(error instanceof Error ? error.message : error), token, 120)}`);
    }
    let envelope: Envelope;
    try {
      envelope = (await response.json()) as Envelope;
    } catch {
      throw new CloudflareError(response.status, "bad_response", `Cloudflare answered HTTP ${response.status} without JSON`);
    }
    if (typeof envelope !== "object" || envelope === null) {
      throw new CloudflareError(response.status, "bad_response", `Cloudflare answered HTTP ${response.status} with an unexpected body`);
    }
    if (!response.ok || envelope.success === false) {
      const errors = Array.isArray(envelope.errors) ? envelope.errors : [];
      const first = errors.find((item): item is { code?: unknown; message?: unknown } => typeof item === "object" && item !== null);
      const code = first?.code === undefined ? `http_${response.status}` : String(first.code);
      const message = errors
        .map((item) => (typeof item === "object" && item !== null && typeof (item as { message?: unknown }).message === "string" ? (item as { message: string }).message : ""))
        .filter(Boolean)
        .join("; ");
      throw new CloudflareError(response.status, scrub(code, token, 40), scrub(message || `Cloudflare answered HTTP ${response.status}`, token));
    }
    return { status: response.status, envelope };
  }

  const withQuery = (path: string, query?: Record<string, string | number>) => {
    if (!query) return path;
    const search = new URLSearchParams();
    for (const [key, value] of Object.entries(query)) search.set(key, String(value));
    return `${path}?${search.toString()}`;
  };

  return {
    async get<T>(path: string, query?: Record<string, string | number>) {
      return (await send("GET", withQuery(path, query))).envelope.result as T;
    },
    async find<T>(path: string) {
      try {
        return (await send("GET", path)).envelope.result as T;
      } catch (error) {
        if (error instanceof CloudflareError && error.status === 404) return null;
        throw error;
      }
    },
    async post<T>(path: string, body: unknown) {
      return (await send("POST", path, body)).envelope.result as T;
    },
    async put<T>(path: string, body: unknown) {
      return (await send("PUT", path, body)).envelope.result as T;
    },
    async delete(path: string) {
      await send("DELETE", path);
    },
    async list<T>(path: string, query: Record<string, string | number> = {}, { perPage = 50, maxPages = 20 } = {}) {
      const items: T[] = [];
      for (let page = 1; ; page++) {
        const { envelope } = await send("GET", withQuery(path, { ...query, page, per_page: perPage }));
        const result = Array.isArray(envelope.result) ? (envelope.result as T[]) : [];
        items.push(...result);
        const info = (envelope.result_info ?? {}) as ResultInfo;
        const totalPages = typeof info.total_pages === "number" ? info.total_pages : undefined;
        const done = totalPages !== undefined ? page >= totalPages : result.length < perPage;
        if (done) return items;
        if (page >= maxPages) {
          throw new CloudflareError(0, "too_many", `More than ${maxPages * perPage} items; Kite stops listing there`);
        }
      }
    },
  };
}
