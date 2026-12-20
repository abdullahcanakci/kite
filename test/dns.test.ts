import { afterEach, describe, expect, it, vi } from "vitest";
import type { DnsCheckResponse } from "../src/api/types";
import { run } from "../src/services/db";
import {
  checkProjectDns,
  DOH_ENDPOINT,
  type DnsCheck,
  type DnsResolver,
  dohResolver,
  lookupsFor,
  mxValue,
  txtValue,
} from "../src/services/dns";
import { getProject, getProjectDetail } from "../src/services/projects";
import { json } from "./api-helpers";
import { agent, appError, env, makeProject, owner } from "./helpers";

afterEach(() => {
  vi.restoreAllMocks();
});

/** DNS data as DoH returns it: TXT quoted, names with trailing dots. */
type Zone = Record<string, string[] | Error>;

/** Every record Email Routing and Email Sending add, as the docs list them. */
function healthy(domain: string): Zone {
  const key = '"v=DKIM1; h=sha256; k=rsa; p=MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEAtestkey"';
  return {
    [`MX ${domain}`]: ["13 route1.mx.cloudflare.net.", "86 route2.mx.cloudflare.net.", "24 route3.mx.cloudflare.net."],
    [`TXT ${domain}`]: ['"v=spf1 include:_spf.mx.cloudflare.net ~all"', '"some-site-verification=abc"'],
    [`TXT cf2024-1._domainkey.${domain}`]: [key],
    [`MX cf-bounce.${domain}`]: ["10 route1.mx.cloudflare.net.", "20 route2.mx.cloudflare.net."],
    [`TXT cf-bounce.${domain}`]: ['"v=spf1 include:_spf.mx.cloudflare.net ~all"'],
    [`TXT cf-bounce._domainkey.${domain}`]: [key],
    [`TXT _dmarc.${domain}`]: ['"v=DMARC1; p=reject;"'],
  };
}

/** A resolver over `zone` that records every lookup. Names not in the zone have no records. */
function fakeResolver(zone: Zone) {
  const asked: string[] = [];
  const resolve: DnsResolver = async (name, type) => {
    asked.push(`${type} ${name}`);
    const value = zone[`${type} ${name}`];
    if (value instanceof Error) throw value;
    return value ?? [];
  };
  return { resolve, asked };
}

const byKey = (checks: DnsCheck[], key: string) => checks.find((check) => check.key === key)!;

describe("parsing", () => {
  it("joins split TXT strings and unescapes them", () => {
    expect(txtValue('"v=spf1 include:_spf.mx.cloud" "flare.net ~all"')).toBe("v=spf1 include:_spf.mx.cloudflare.net ~all");
    expect(txtValue('"a \\"quoted\\" word\\059 x"')).toBe('a "quoted" word; x');
    expect(txtValue("v=spf1 -all")).toBe("v=spf1 -all");
  });

  it("reads MX priority and host without the trailing dot, in lower case", () => {
    expect(mxValue("10 Route1.MX.Cloudflare.NET.")).toEqual({ priority: "10", host: "route1.mx.cloudflare.net" });
    expect(mxValue("0 .")).toEqual({ priority: "0", host: "" });
  });
});

describe("checkProjectDns", () => {
  it("reports every record ok and stores working for both", async () => {
    const { project } = await makeProject();
    const { resolve } = fakeResolver(healthy(project.domain));
    const { project: after, dns } = await checkProjectDns(env, owner(), project.id, resolve);

    expect(dns.checks.map((check) => [check.key, check.status])).toEqual([
      ["receiving_mx", "ok"],
      ["receiving_spf", "ok"],
      ["receiving_dkim", "ok"],
      ["sending_mx", "ok"],
      ["sending_spf", "ok"],
      ["sending_dkim", "ok"],
      ["sending_dmarc", "ok"],
    ]);
    expect(dns).toMatchObject({ domain: project.domain, receiving_status: "working", sending_status: "working" });
    expect(dns.not_checked.length).toBeGreaterThan(0);
    expect(byKey(dns.checks, "receiving_mx").found).toEqual([
      "13 route1.mx.cloudflare.net",
      "86 route2.mx.cloudflare.net",
      "24 route3.mx.cloudflare.net",
    ]);
    // Only the SPF record is reported, not every TXT on the name.
    expect(byKey(dns.checks, "receiving_spf").found).toEqual(["v=spf1 include:_spf.mx.cloudflare.net ~all"]);

    expect(after).toMatchObject({ receiving_status: "working", sending_status: "working", dns_checked_at: dns.checked_at });
    expect(after.dns_checks).toEqual(dns.checks);
    // The list and plain reads carry the time, not the detail.
    const plain = await getProject(env, project.id);
    expect(plain.dns_checked_at).toBe(dns.checked_at);
    expect(plain).not.toHaveProperty("dns_checks");
  });

  it("looks up only names derived from the stored domain", async () => {
    const { project } = await makeProject();
    const { resolve, asked } = fakeResolver(healthy(project.domain));
    await checkProjectDns(env, owner(), project.id, resolve);
    const d = project.domain;
    expect(asked.sort()).toEqual(
      [
        `MX ${d}`,
        `TXT ${d}`,
        `TXT cf2024-1._domainkey.${d}`,
        `MX cf-bounce.${d}`,
        `TXT cf-bounce.${d}`,
        `TXT cf-bounce._domainkey.${d}`,
        `TXT _dmarc.${d}`,
      ].sort(),
    );
    expect(lookupsFor(d).every(({ name }) => name === d || name.endsWith(`.${d}`))).toBe(true);
  });

  it("marks a missing MX and stores receiving as broken", async () => {
    const { project } = await makeProject();
    const zone = healthy(project.domain);
    delete zone[`MX ${project.domain}`];
    const { project: after, dns } = await checkProjectDns(env, owner(), project.id, fakeResolver(zone).resolve);
    const mx = byKey(dns.checks, "receiving_mx");
    expect(mx).toMatchObject({ status: "missing", found: [] });
    expect(mx.hint).toContain("No MX record");
    expect(after).toMatchObject({ receiving_status: "broken", sending_status: "working" });
  });

  it("marks an MX pointing elsewhere, or a null MX, as wrong", async () => {
    const { project } = await makeProject();
    const zone = healthy(project.domain);
    zone[`MX ${project.domain}`] = ["10 route1.mx.cloudflare.net.", "20 mail.other-provider.example."];
    zone[`MX cf-bounce.${project.domain}`] = ["0 ."];
    const { project: after, dns } = await checkProjectDns(env, owner(), project.id, fakeResolver(zone).resolve);
    expect(byKey(dns.checks, "receiving_mx")).toMatchObject({
      status: "wrong",
      found: ["10 route1.mx.cloudflare.net", "20 mail.other-provider.example"],
    });
    const bounce = byKey(dns.checks, "sending_mx");
    expect(bounce).toMatchObject({ status: "wrong", found: ["0 ."] });
    expect(bounce.hint).toContain("null MX");
    expect(after).toMatchObject({ receiving_status: "broken", sending_status: "broken" });
  });

  it("marks SPF without Cloudflare's include as wrong, and does not accept it as a substring", async () => {
    const { project } = await makeProject();
    const zone = healthy(project.domain);
    zone[`TXT ${project.domain}`] = ['"v=spf1 include:_spf.example.net -all"'];
    zone[`TXT cf-bounce.${project.domain}`] = ['"v=spf1 include:_spf.mx.cloudflare.net.evil.example ~all"'];
    const { dns } = await checkProjectDns(env, owner(), project.id, fakeResolver(zone).resolve);
    expect(byKey(dns.checks, "receiving_spf")).toMatchObject({ status: "wrong", found: ["v=spf1 include:_spf.example.net -all"] });
    expect(byKey(dns.checks, "sending_spf").status).toBe("wrong");
    expect(dns).toMatchObject({ receiving_status: "broken", sending_status: "broken" });
  });

  it("marks two SPF records as wrong, even when one is right", async () => {
    const { project } = await makeProject();
    const zone = healthy(project.domain);
    zone[`TXT ${project.domain}`] = ['"v=spf1 include:_spf.mx.cloudflare.net ~all"', '"v=spf1 include:_spf.example.net -all"'];
    const { dns } = await checkProjectDns(env, owner(), project.id, fakeResolver(zone).resolve);
    const spf = byKey(dns.checks, "receiving_spf");
    expect(spf.status).toBe("wrong");
    expect(spf.found).toHaveLength(2);
    expect(spf.hint).toContain("2 SPF records");
  });

  it("reads split TXT strings and upper-case terms", async () => {
    const { project } = await makeProject();
    const zone = healthy(project.domain);
    zone[`TXT ${project.domain}`] = ['"v=spf1 include:_SPF.mx.cloud" "flare.net ~all"'];
    zone[`TXT cf-bounce._domainkey.${project.domain}`] = ['"v=DKIM1; h=sha256; k=rsa; " "p=MIIBIjANBgkqhkiG9w0BAQEFAAOC"'];
    const { dns } = await checkProjectDns(env, owner(), project.id, fakeResolver(zone).resolve);
    expect(byKey(dns.checks, "receiving_spf")).toMatchObject({ status: "ok", found: ["v=spf1 include:_SPF.mx.cloudflare.net ~all"] });
    expect(byKey(dns.checks, "sending_dkim").status).toBe("ok");
  });

  it("marks a revoked DKIM key (empty p=) as wrong", async () => {
    const { project } = await makeProject();
    const zone = healthy(project.domain);
    zone[`TXT cf-bounce._domainkey.${project.domain}`] = ['"v=DKIM1; p="'];
    const { dns } = await checkProjectDns(env, owner(), project.id, fakeResolver(zone).resolve);
    expect(byKey(dns.checks, "sending_dkim").status).toBe("wrong");
    expect(dns.sending_status).toBe("broken");
  });

  it("shows a missing DMARC or routing DKIM record without marking the domain broken", async () => {
    const { project } = await makeProject();
    const zone = healthy(project.domain);
    delete zone[`TXT _dmarc.${project.domain}`];
    delete zone[`TXT cf2024-1._domainkey.${project.domain}`];
    const { project: after, dns } = await checkProjectDns(env, owner(), project.id, fakeResolver(zone).resolve);
    expect(byKey(dns.checks, "sending_dmarc")).toMatchObject({ status: "missing", required: false });
    expect(byKey(dns.checks, "receiving_dkim")).toMatchObject({ status: "missing", required: false });
    expect(after).toMatchObject({ receiving_status: "working", sending_status: "working" });
  });

  it("marks two DMARC records as wrong", async () => {
    const { project } = await makeProject();
    const zone = healthy(project.domain);
    zone[`TXT _dmarc.${project.domain}`] = ['"v=DMARC1; p=reject;"', '"v=DMARC1; p=none;"'];
    const { dns } = await checkProjectDns(env, owner(), project.id, fakeResolver(zone).resolve);
    expect(byKey(dns.checks, "sending_dmarc").status).toBe("wrong");
  });

  /*
   * A failed lookup is not evidence: it gives "unknown" for that record, never "missing", and does not
   * change a stored status. Chosen over writing "unknown" so a resolver hiccup neither hides a known
   * breakage nor makes a working domain look unchecked.
   */
  it("reports a failed lookup as unknown and leaves the stored status as it was", async () => {
    const { project } = await makeProject();
    await checkProjectDns(env, owner(), project.id, fakeResolver(healthy(project.domain)).resolve);

    const zone = healthy(project.domain);
    zone[`MX ${project.domain}`] = new Error("timeout");
    zone[`TXT cf-bounce._domainkey.${project.domain}`] = new Error("SERVFAIL");
    const { project: after, dns } = await checkProjectDns(env, owner(), project.id, fakeResolver(zone).resolve);
    expect(byKey(dns.checks, "receiving_mx")).toMatchObject({ status: "unknown", found: [] });
    expect(byKey(dns.checks, "sending_dkim").status).toBe("unknown");
    expect(dns).toMatchObject({ receiving_status: "unknown", sending_status: "unknown" });
    expect(after).toMatchObject({ receiving_status: "working", sending_status: "working", dns_checked_at: dns.checked_at });
    expect(byKey(after.dns_checks!, "receiving_mx").status).toBe("unknown");
  });

  it("still stores broken when one lookup fails and another record is missing", async () => {
    const { project } = await makeProject();
    const zone = healthy(project.domain);
    zone[`MX ${project.domain}`] = new Error("timeout");
    delete zone[`TXT ${project.domain}`];
    const { project: after } = await checkProjectDns(env, owner(), project.id, fakeResolver(zone).resolve);
    expect(after.receiving_status).toBe("broken");
  });

  it("stores nothing when every lookup failed", async () => {
    const { project } = await makeProject();
    await run(env.DB, "UPDATE projects SET sending_status = 'broken' WHERE id = ?", project.id);
    const failing: DnsResolver = async () => {
      throw new Error("offline");
    };
    const { project: after, dns } = await checkProjectDns(env, owner(), project.id, failing);
    expect(dns.checks.every((check) => check.status === "unknown")).toBe(true);
    expect(after).toMatchObject({ receiving_status: "unknown", sending_status: "broken", dns_checked_at: null, dns_checks: null });
  });

  it("refuses an agent, even one with every permission in the project", async () => {
    const { project } = await makeProject();
    const { resolve, asked } = fakeResolver(healthy(project.domain));
    const all = agent({ [project.id]: { permissions: ["email_read", "email_send_free", "templates_write"] } });
    expect((await appError(checkProjectDns(env, all, project.id, resolve))).status).toBe(403);
    expect(asked).toEqual([]);
  });

  it("answers 404 for an unknown project without looking anything up", async () => {
    const { resolve, asked } = fakeResolver({});
    expect((await appError(checkProjectDns(env, owner(), crypto.randomUUID(), resolve))).status).toBe(404);
    expect(asked).toEqual([]);
  });

  it("refuses to query a stored domain that is not a domain name", async () => {
    const { project } = await makeProject();
    await run(env.DB, "UPDATE projects SET domain = ? WHERE id = ?", "169.254.169.254/latest", project.id);
    const { resolve, asked } = fakeResolver({});
    expect((await appError(checkProjectDns(env, owner(), project.id, resolve))).status).toBe(400);
    expect(asked).toEqual([]);
  });
});

describe("dohResolver", () => {
  const answer = (body: unknown, status = 200) =>
    new Response(typeof body === "string" ? body : JSON.stringify(body), { status, headers: { "Content-Type": "application/dns-json" } });

  it("asks Cloudflare's resolver for the name and type and returns that type's data only", async () => {
    const fetcher = vi.fn(async (_input: string, _init: RequestInit) =>
      answer({
        Status: 0,
        Answer: [
          { name: "cf-bounce.shop.example.", type: 5, TTL: 300, data: "elsewhere.example." },
          { name: "elsewhere.example.", type: 16, TTL: 300, data: '"v=spf1 -all"' },
        ],
      }),
    );
    expect(await dohResolver(fetcher)("cf-bounce.shop.example", "TXT")).toEqual(['"v=spf1 -all"']);
    const [input, init] = fetcher.mock.calls[0]!;
    const url = new URL(input);
    expect(`${url.origin}${url.pathname}`).toBe(DOH_ENDPOINT);
    expect(Object.fromEntries(url.searchParams)).toEqual({ name: "cf-bounce.shop.example", type: "TXT" });
    expect(new Headers(init.headers).get("Accept")).toBe("application/dns-json");
    expect(init.signal).toBeInstanceOf(AbortSignal);
  });

  it("treats NOERROR without answers and NXDOMAIN as no records", async () => {
    expect(await dohResolver(async () => answer({ Status: 0 }))("shop.example", "MX")).toEqual([]);
    expect(await dohResolver(async () => answer({ Status: 3 }))("shop.example", "MX")).toEqual([]);
  });

  it("fails on SERVFAIL, a 4xx, malformed JSON or a malformed answer", async () => {
    for (const response of [
      () => answer({ Status: 2 }),
      () => answer({ error: "bad" }, 400),
      () => answer("not json"),
      () => answer({ Status: 0, Answer: "nope" }),
      () => answer(null),
    ]) {
      await expect(dohResolver(async () => response())("shop.example", "MX")).rejects.toThrow();
    }
  });

  it("retries once after a network error or a 5xx, and no more", async () => {
    const flaky = vi
      .fn<(input: string, init: RequestInit) => Promise<Response>>()
      .mockRejectedValueOnce(new Error("reset"))
      .mockResolvedValueOnce(answer({ Status: 0, Answer: [{ type: 15, data: "10 route1.mx.cloudflare.net." }] }));
    expect(await dohResolver(flaky)("shop.example", "MX")).toEqual(["10 route1.mx.cloudflare.net."]);

    const down = vi.fn(async () => answer("", 503));
    await expect(dohResolver(down)("shop.example", "MX")).rejects.toThrow();
    expect(down).toHaveBeenCalledTimes(2);
  });

  it("makes a failed lookup an unknown check, never a missing one", async () => {
    const { project } = await makeProject();
    const { dns } = await checkProjectDns(env, owner(), project.id, dohResolver(async () => answer("not json")));
    expect(dns.checks.every((check) => check.status === "unknown")).toBe(true);
  });
});

describe("POST /api/projects/:id/dns-check", () => {
  /** Stands in for cloudflare-dns.com: answers from `zone`, refuses any other host. */
  function stubDoh(zone: Zone) {
    const asked: string[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input: RequestInfo | URL) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      if (`${url.origin}${url.pathname}` !== DOH_ENDPOINT) throw new Error(`unexpected fetch to ${url.origin}`);
      const name = url.searchParams.get("name")!;
      const type = url.searchParams.get("type")!;
      asked.push(`${type} ${name}`);
      const value = zone[`${type} ${name}`];
      const code = type === "MX" ? 15 : 16;
      const rows = Array.isArray(value) ? value.map((data) => ({ name: `${name}.`, type: code, TTL: 300, data })) : [];
      return new Response(JSON.stringify({ Status: 0, ...(rows.length ? { Answer: rows } : {}) }));
    });
    return asked;
  }

  it("checks, stores and answers { project, dns }", async () => {
    const { project } = await makeProject();
    const zone = healthy(project.domain);
    delete zone[`TXT cf-bounce._domainkey.${project.domain}`];
    const asked = stubDoh(zone);

    // A body naming another host is ignored: only the stored domain is queried.
    const { status, body } = await json<DnsCheckResponse>(`/api/projects/${project.id}/dns-check`, {
      method: "POST",
      body: { domain: "internal.example" },
    });
    expect(status).toBe(200);
    expect(body.project).toMatchObject({ id: project.id, receiving_status: "working", sending_status: "broken" });
    expect(body.project.addresses.length).toBe(2);
    expect(byKey(body.dns.checks, "sending_dkim").status).toBe("missing");
    expect(asked.sort()).toEqual(lookupsFor(project.domain).map(({ name, type }) => `${type} ${name}`).sort());

    const stored = await getProjectDetail(env, owner(), project.id);
    expect(stored.sending_status).toBe("broken");
    expect(stored.dns_checks).toEqual(body.dns.checks);
  });

  it("needs Access and answers 404 for an unknown project", async () => {
    const { project } = await makeProject();
    stubDoh({});
    expect((await json(`/api/projects/${project.id}/dns-check`, { method: "POST", auth: false })).status).toBe(401);
    expect((await json(`/api/projects/${crypto.randomUUID()}/dns-check`, { method: "POST" })).status).toBe(404);
  });
});
