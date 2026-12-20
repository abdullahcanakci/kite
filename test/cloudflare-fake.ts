import { CLOUDFLARE_API } from "../src/lib/cloudflare";
import type { DnsResolver } from "../src/services/dns";

/*
 * An in-memory stand-in for the parts of Cloudflare's REST API that setup uses, behind the injectable
 * fetch. Its shapes follow docs/cloudflare-notes.md, including the ones marked INFERRED or SOURCE, so
 * it proves Kite's logic against those shapes, not the shapes themselves.
 *
 * Every id is synthetic. A request without the expected bearer token is a 403 whose message echoes
 * the Authorization header it got, as a careless upstream might, so the scrubbing is exercised.
 */

export const TOKEN = "cf-test-token-0123456789abcdefSECRET";
export const ACCOUNT = "a".repeat(32);
const hex = (n: number) => n.toString(16).padStart(32, "0");

export interface FakeRule {
  id: string;
  name: string;
  enabled: boolean;
  matchers: { type: string; field?: string; value?: string }[];
  actions: { type: string; value?: string[] }[];
}

export interface FakeZone {
  id: string;
  /** The account the zone belongs to (default ACCOUNT); `/zones?account.id=` filters on it. */
  account: string;
  name: string;
  status: string;
  routing: { enabled: boolean; status: string };
  /** MX hosts in the zone that are not Cloudflare's: enabling routing then fails with 2008. */
  foreignMx: boolean;
  rules: FakeRule[];
  catchAll: FakeRule;
  subdomains: { tag: string; name: string; enabled: boolean; dnsStatus: string; errors: string[] }[];
}

export interface Request {
  method: string;
  path: string;
  query: URLSearchParams;
  body: any;
}

type Failure = { status: number; code: number; message: string };

export class FakeCloudflare {
  zones: FakeZone[] = [];
  queues: { queue_id: string; queue_name: string }[] = [{ queue_id: hex(0xeeee), queue_name: "kite-email-events" }];
  subscriptions: any[] = [];
  requests: Request[] = [];
  strictAccountFilter = true;
  private failures: { method: string; pattern: RegExp; failure: Failure; once: boolean }[] = [];
  private next = 0x1000;

  /** Adds an active zone with Email Routing off, no rules, a disabled catch-all and no sending domain. */
  addZone(name: string, over: Partial<FakeZone> = {}): FakeZone {
    const zone: FakeZone = {
      id: hex(++this.next),
      account: ACCOUNT,
      name,
      status: "active",
      routing: { enabled: false, status: "unconfigured" },
      foreignMx: false,
      rules: [],
      catchAll: { id: hex(++this.next), name: "", enabled: false, matchers: [{ type: "all" }], actions: [{ type: "drop" }] },
      subdomains: [],
      ...over,
    };
    this.zones.push(zone);
    return zone;
  }

  /** Makes matching requests fail with Cloudflare's error envelope. */
  fail(method: string, pattern: RegExp, failure: Failure, { once = false } = {}) {
    this.failures.push({ method, pattern, failure, once });
  }

  /** Requests that change something. */
  writes(): Request[] {
    return this.requests.filter((request) => request.method !== "GET");
  }

  newRule(over: Partial<FakeRule>): FakeRule {
    return { id: hex(++this.next), name: "", enabled: true, matchers: [], actions: [], ...over };
  }

  fetcher = async (input: string, init: RequestInit = {}): Promise<Response> => {
    if (!input.startsWith(`${CLOUDFLARE_API}/`)) throw new Error(`The fake Cloudflare API got a request for ${input}`);
    const url = new URL(input);
    const path = url.pathname.slice(new URL(CLOUDFLARE_API).pathname.length);
    const method = (init.method ?? "GET").toUpperCase();
    const body = typeof init.body === "string" ? JSON.parse(init.body) : undefined;
    this.requests.push({ method, path, query: url.searchParams, body });

    const auth = new Headers(init.headers).get("Authorization") ?? "";
    if (auth !== `Bearer ${TOKEN}`) return this.error(403, 10000, `Authentication error for header ${auth}`);
    const index = this.failures.findIndex((item) => item.method === method && item.pattern.test(path));
    if (index >= 0) {
      const { failure, once } = this.failures[index]!;
      if (once) this.failures.splice(index, 1);
      return this.error(failure.status, failure.code, failure.message);
    }
    return this.route(method, path, url.searchParams, body);
  };

  private ok(result: unknown, resultInfo?: unknown): Response {
    return Response.json({ success: true, errors: [], messages: [], result, ...(resultInfo ? { result_info: resultInfo } : {}) });
  }

  private error(status: number, code: number, message: string): Response {
    return Response.json({ success: false, errors: [{ code, message }], messages: [], result: null }, { status });
  }

  private page<T>(items: T[], query: URLSearchParams): Response {
    const page = Number(query.get("page") ?? 1);
    const perPage = Number(query.get("per_page") ?? 20);
    const slice = items.slice((page - 1) * perPage, page * perPage);
    return this.ok(slice, { page, per_page: perPage, count: slice.length, total_count: items.length, total_pages: Math.max(1, Math.ceil(items.length / perPage)) });
  }

  private route(method: string, path: string, query: URLSearchParams, body: any): Response {
    let m: RegExpMatchArray | null;
    if (method === "GET" && path === "/zones") {
      let zones = this.zones;
      if (query.get("name")) zones = zones.filter((zone) => zone.name === query.get("name"));
      // Like a filter Cloudflare might ignore: the account filter is applied only when `strictAccountFilter` is on.
      if (this.strictAccountFilter && query.get("account.id")) zones = zones.filter((zone) => zone.account === query.get("account.id"));
      return this.page(zones.map(({ id, name, status, account }) => ({ id, name, status, account: { id: account } })), query);
    }
    if ((m = path.match(/^\/zones\/([0-9a-f]{32})\/email\/(.*)$/))) {
      const zone = this.zones.find((item) => item.id === m![1]);
      if (!zone) return this.error(404, 1001, "Zone not found");
      return this.email(zone, method, m[2]!, query, body);
    }
    if ((m = path.match(/^\/accounts\/([0-9a-f]{32})\/(.*)$/))) {
      if (m[1] !== ACCOUNT) return this.error(403, 9109, "Unauthorized to access requested resource");
      const rest = m[2]!;
      if (method === "GET" && rest === "queues") {
        const names = query.getAll("name");
        return this.ok(this.queues.filter((queue) => !names.length || names.includes(queue.queue_name)));
      }
      if (rest === "event_subscriptions/subscriptions") {
        if (method === "GET") {
          const queueId = query.get("queue_id");
          return this.page(this.subscriptions.filter((item) => !queueId || item.destination.queue_id === queueId), query);
        }
        if (method === "POST") {
          const created = { id: `sub${++this.next}`, created_at: "2026-12-20T00:00:00Z", modified_at: "2026-12-20T00:00:00Z", ...body };
          this.subscriptions.push(created);
          return this.ok(created);
        }
      }
      if ((m = rest.match(/^event_subscriptions\/subscriptions\/([\w-]+)$/)) && method === "GET") {
        const found = this.subscriptions.find((item) => item.id === m![1]);
        return found ? this.ok(found) : this.error(404, 1404, "Subscription not found");
      }
    }
    return this.error(404, 7003, `No route for ${method} ${path}`);
  }

  private email(zone: FakeZone, method: string, rest: string, query: URLSearchParams, body: any): Response {
    let m: RegExpMatchArray | null;
    if (rest === "routing" && method === "GET") return this.ok({ id: hex(1), name: zone.name, ...zone.routing });
    if (rest === "routing/dns" && method === "POST") {
      if (zone.foreignMx) return this.error(400, 2008, "Non-Cloudflare MX records exist");
      zone.routing = { enabled: true, status: "ready" };
      return this.ok({ id: hex(1), name: zone.name, ...zone.routing });
    }
    if (rest === "routing/rules" && method === "GET") return this.page(zone.rules, query);
    if (rest === "routing/rules" && method === "POST") {
      const rule = this.newRule(body);
      zone.rules.push(rule);
      return this.ok(rule);
    }
    if (rest === "routing/rules/catch_all") {
      if (method === "GET") return this.ok(zone.catchAll);
      if (method === "PUT") {
        zone.catchAll = { ...zone.catchAll, ...body };
        return this.ok(zone.catchAll);
      }
    }
    if ((m = rest.match(/^routing\/rules\/([\w-]+)$/))) {
      const index = zone.rules.findIndex((rule) => rule.id === m![1]);
      if (index < 0) return this.error(404, 2020, "Rule not found");
      if (method === "GET") return this.ok(zone.rules[index]);
      if (method === "DELETE") return this.ok(zone.rules.splice(index, 1)[0]);
    }
    if (rest === "sending/subdomains") {
      if (method === "GET") return this.ok(zone.subdomains.map(({ tag, name, enabled }) => ({ tag, name, enabled })));
      if (method === "POST") {
        let sub = zone.subdomains.find((item) => item.name === body.name);
        if (sub) sub.enabled = true;
        else {
          sub = { tag: hex(++this.next), name: body.name, enabled: true, dnsStatus: "ready", errors: [] };
          zone.subdomains.push(sub);
        }
        return this.ok({ tag: sub.tag, name: sub.name, enabled: sub.enabled, return_path_domain: `cf-bounce.${sub.name}` });
      }
    }
    if ((m = rest.match(/^sending\/subdomains\/([\w-]+)(\/dns\/status)?$/)) && method === "GET") {
      const sub = zone.subdomains.find((item) => item.tag === m![1]);
      if (!sub) return this.error(404, 1404, "Subdomain not found");
      if (m[2]) return this.ok({ status: sub.dnsStatus, records: [], errors: sub.errors.map((code) => ({ code })) });
      return this.ok({ tag: sub.tag, name: sub.name, enabled: sub.enabled });
    }
    return this.error(404, 7003, `No route for ${method} ${rest}`);
  }
}

/** A DNS resolver with no records anywhere (or the given MX on the apex). */
export function emptyResolver(mx: string[] = []): DnsResolver {
  return async (_name, type) => (type === "MX" && _name.split(".").length === 2 ? mx : []);
}

/** The env setup tests run with: automation configured against the fake. */
export function cloudflareEnv<T extends object>(env: T, over: Record<string, string> = {}): T {
  return { ...env, CLOUDFLARE_API_TOKEN: TOKEN, CLOUDFLARE_ACCOUNT_ID: ACCOUNT, ...over };
}
