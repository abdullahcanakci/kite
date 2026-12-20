import { type Actor, requireOwner } from "../auth/actor";
import type { Env } from "../env";
import { badRequest, now } from "../lib/util";
import { run } from "./db";
import { getProject, getProjectDetail, isDomainName, type ProjectDetail, type ProjectStatus } from "./projects";

/*
 * A project's DNS, checked from public DNS through Cloudflare's DNS-over-HTTPS resolver. No API
 * token: the records Email Routing and Email Sending add are public. What is checked, and the docs
 * behind each record, is in docs/cloudflare-notes.md ("DNS records").
 *
 * Only names derived from the project's stored domain are ever looked up, and the resolver's host is
 * a constant, so this cannot be used to query arbitrary names or reach other hosts.
 */

export type DnsRecordType = "MX" | "TXT";

/**
 * Looks up one name. Resolves to the `data` of every answer of that type ([] when the name has none);
 * rejects when the lookup itself failed, which a check reports as "unknown", never as "missing".
 */
export type DnsResolver = (name: string, type: DnsRecordType) => Promise<string[]>;

export type DnsCheckStatus = "ok" | "missing" | "wrong" | "unknown";

export interface DnsCheck {
  key: string;
  label: string;
  purpose: "receiving" | "sending";
  /** Counts toward the purpose's status. DMARC and the routing DKIM key are shown but do not stop mail. */
  required: boolean;
  type: DnsRecordType;
  name: string;
  status: DnsCheckStatus;
  expected: string;
  found: string[];
  hint?: string;
}

export interface DnsCheckResult {
  domain: string;
  checked_at: string;
  /** From this check alone: "unknown" when a required record could not be looked up. */
  receiving_status: ProjectStatus;
  sending_status: ProjectStatus;
  checks: DnsCheck[];
  /** What a DNS lookup cannot tell. */
  not_checked: string[];
}

export const DOH_ENDPOINT = "https://cloudflare-dns.com/dns-query";
const TYPE_CODE: Record<DnsRecordType, number> = { MX: 15, TXT: 16 };
const CLOUDFLARE_MX = ".mx.cloudflare.net";
const CLOUDFLARE_SPF = "_spf.mx.cloudflare.net";

export const NOT_CHECKED = [
  "Whether Email Routing is turned on for the domain and its routing rules deliver to this Worker. A test message proves receiving.",
  "Whether the domain is onboarded and verified for Email Sending. A test send proves sending.",
  "Whether the DKIM keys are the ones Cloudflare holds: the public key differs for every domain, so Kite only checks that a key is published.",
  "SPF includes nested inside another include.",
];

// ---- The DoH resolver

/**
 * Cloudflare's DoH JSON API: GET ?name=&type= with Accept: application/dns-json. A DNS Status of 0
 * (NOERROR) or 3 (NXDOMAIN) is an answer; anything else, an HTTP error, bad JSON or a timeout is a
 * failed lookup. One retry, for a network error, a timeout or a 5xx.
 */
export function dohResolver(
  fetcher: (input: string, init: RequestInit) => Promise<Response> = (input, init) => fetch(input, init),
  timeoutMs = 3000,
): DnsResolver {
  return async (name, type) => {
    const url = new URL(DOH_ENDPOINT);
    url.searchParams.set("name", name);
    url.searchParams.set("type", type);
    let lastError: unknown;
    for (let attempt = 0; attempt < 2; attempt++) {
      let response: Response;
      try {
        response = await fetcher(url.toString(), {
          headers: { Accept: "application/dns-json" },
          signal: AbortSignal.timeout(timeoutMs),
        });
      } catch (error) {
        lastError = error;
        continue;
      }
      if (response.status >= 500) {
        lastError = new Error(`DNS lookup failed with HTTP ${response.status}`);
        continue;
      }
      if (!response.ok) throw new Error(`DNS lookup failed with HTTP ${response.status}`);
      return answersOf(await response.json<unknown>(), TYPE_CODE[type]);
    }
    throw lastError instanceof Error ? lastError : new Error("DNS lookup failed");
  };
}

function answersOf(body: unknown, typeCode: number): string[] {
  if (typeof body !== "object" || body === null) throw new Error("DNS answer is not an object");
  const { Status, Answer } = body as { Status?: unknown; Answer?: unknown };
  if (Status === 3) return [];
  if (Status !== 0) throw new Error(`DNS lookup failed with status ${String(Status)}`);
  if (Answer === undefined) return [];
  if (!Array.isArray(Answer)) throw new Error("DNS answer is malformed");
  // A CNAME on the way shows up as its own row; only rows of the asked type count.
  return Answer.filter(
    (row): row is { type: number; data: string } =>
      typeof row === "object" && row !== null && row.type === typeCode && typeof row.data === "string",
  ).map((row) => row.data);
}

// ---- Parsing answers

/** TXT data comes quoted, possibly as several strings, which together are one value (RFC 7208 3.3). */
export function txtValue(data: string): string {
  const text = data.trim();
  if (!text.startsWith('"')) return text;
  const parts = [...text.matchAll(/"((?:[^"\\]|\\.)*)"/g)].map((match) =>
    match[1]!.replace(/\\(\d{3}|.)/g, (_, escaped: string) =>
      /^\d{3}$/.test(escaped) ? String.fromCharCode(Number(escaped)) : escaped,
    ),
  );
  return parts.join("");
}

/** "10 route1.mx.cloudflare.net." as priority and lower-case host without the trailing dot. */
export function mxValue(data: string): { priority: string; host: string } {
  const [priority = "", host = ""] = data.trim().split(/\s+/);
  return { priority, host: host.toLowerCase().replace(/\.$/, "") };
}

const shorten = (value: string, max = 100) => (value.length > max ? `${value.slice(0, max)}… (${value.length} characters)` : value);

type Outcome = Pick<DnsCheck, "status" | "found" | "hint">;

function checkMx(records: string[], name: string, onboarding: string): Outcome {
  const mx = records.map(mxValue);
  const found = mx.map(({ priority, host }) => `${priority} ${host || "."}`);
  if (!mx.length) return { status: "missing", found, hint: `No MX record on ${name}. ${onboarding}` };
  if (mx.every(({ host }) => host.endsWith(CLOUDFLARE_MX))) return { status: "ok", found };
  const hint = mx.some(({ host }) => host === "")
    ? `${name} has a null MX ("0 ."), which says it accepts no mail. Replace it with Cloudflare's MX records.`
    : `Mail for ${name} goes to servers that are not Cloudflare's. Only Cloudflare's MX records may be on this name.`;
  return { status: "wrong", found, hint };
}

function checkSpf(records: string[], name: string): Outcome {
  const spf = records.map(txtValue).filter((value) => /^v=spf1(\s|$)/i.test(value));
  const found = spf.map((value) => shorten(value));
  if (!spf.length) return { status: "missing", found, hint: `No SPF record on ${name}.` };
  if (spf.length > 1) {
    return { status: "wrong", found, hint: `${name} has ${spf.length} SPF records; receivers treat that as an error. Merge them into one.` };
  }
  const includes = spf[0]!
    .split(/\s+/)
    .some((term) => new RegExp(`^\\+?include:${CLOUDFLARE_SPF.replace(/\./g, "\\.")}\\.?$`, "i").test(term));
  if (includes) return { status: "ok", found };
  return { status: "wrong", found, hint: `The SPF record on ${name} does not include ${CLOUDFLARE_SPF}.` };
}

function checkDkim(records: string[], name: string, onboarding: string): Outcome {
  const keys = records.map(txtValue).filter((value) => /(^|;)\s*(v=DKIM1|p=)/i.test(value));
  const found = keys.map((value) => shorten(value));
  if (!keys.length) return { status: "missing", found, hint: `No DKIM key at ${name}. ${onboarding}` };
  const published = keys.some((value) => /(^|;)\s*v=DKIM1\s*(;|$)/i.test(value) && /(^|;)\s*p=[A-Za-z0-9+/]/.test(value));
  if (published) return { status: "ok", found };
  return { status: "wrong", found, hint: `The record at ${name} has no public key (an empty p= means the key was revoked).` };
}

function checkDmarc(records: string[], name: string): Outcome {
  const dmarc = records.map(txtValue).filter((value) => /^v=DMARC1\s*(;|$)/i.test(value));
  const found = dmarc.map((value) => shorten(value));
  if (!dmarc.length) {
    return {
      status: "missing",
      found,
      hint: `No DMARC record at ${name}. Recommended: Cloudflare adds v=DMARC1; p=reject; when it onboards a domain that has none. Without one, receivers may treat mail as spam.`,
    };
  }
  if (dmarc.length > 1) return { status: "wrong", found, hint: `${name} has ${dmarc.length} DMARC records; receivers then ignore DMARC. Keep one.` };
  return { status: "ok", found };
}

// ---- The checks

interface CheckSpec {
  key: string;
  label: string;
  purpose: DnsCheck["purpose"];
  required: boolean;
  type: DnsRecordType;
  name: (domain: string) => string;
  expected: string;
  evaluate: (records: string[], name: string) => Outcome;
}

const ROUTING = "Email Routing adds this record when the domain is onboarded.";
const SENDING = "Email Sending adds this record when the domain is onboarded.";

const CHECKS: CheckSpec[] = [
  {
    key: "receiving_mx",
    label: "Receiving: mail for the domain reaches Cloudflare",
    purpose: "receiving",
    required: true,
    type: "MX",
    name: (domain) => domain,
    // The docs list route1-3; the postmaster page shows other hosts in the same zone.
    expected: "*.mx.cloudflare.net",
    evaluate: (records, name) => checkMx(records, name, ROUTING),
  },
  {
    key: "receiving_spf",
    label: "Receiving: SPF",
    purpose: "receiving",
    required: true,
    type: "TXT",
    name: (domain) => domain,
    expected: `v=spf1 include:${CLOUDFLARE_SPF} ~all`,
    evaluate: checkSpf,
  },
  {
    key: "receiving_dkim",
    label: "Receiving: DKIM for forwarded mail",
    purpose: "receiving",
    required: false,
    type: "TXT",
    name: (domain) => `cf2024-1._domainkey.${domain}`,
    expected: "v=DKIM1; h=sha256; k=rsa; p=<public key from Cloudflare>",
    evaluate: (records, name) => checkDkim(records, name, ROUTING),
  },
  {
    key: "sending_mx",
    label: "Sending: where bounces come back",
    purpose: "sending",
    required: true,
    type: "MX",
    name: (domain) => `cf-bounce.${domain}`,
    // The docs list route1-3; the postmaster page shows other hosts in the same zone.
    expected: "*.mx.cloudflare.net",
    evaluate: (records, name) => checkMx(records, name, SENDING),
  },
  {
    key: "sending_spf",
    label: "Sending: SPF for the bounce address",
    purpose: "sending",
    required: true,
    type: "TXT",
    name: (domain) => `cf-bounce.${domain}`,
    expected: `v=spf1 include:${CLOUDFLARE_SPF} ~all`,
    evaluate: checkSpf,
  },
  {
    key: "sending_dkim",
    label: "Sending: DKIM signature",
    purpose: "sending",
    required: true,
    type: "TXT",
    name: (domain) => `cf-bounce._domainkey.${domain}`,
    expected: "v=DKIM1; h=sha256; k=rsa; p=<public key from Cloudflare>",
    evaluate: (records, name) => checkDkim(records, name, SENDING),
  },
  {
    key: "sending_dmarc",
    label: "Sending: DMARC policy",
    purpose: "sending",
    required: false,
    type: "TXT",
    name: (domain) => `_dmarc.${domain}`,
    expected: "v=DMARC1; p=reject;",
    evaluate: checkDmarc,
  },
];

/** The (name, type) pairs a check of `domain` looks up. Exported for tests. */
export const lookupsFor = (domain: string) => CHECKS.map((spec) => ({ name: spec.name(domain), type: spec.type }));

async function runCheck(spec: CheckSpec, domain: string, resolve: DnsResolver): Promise<DnsCheck> {
  const name = spec.name(domain);
  const base = { key: spec.key, label: spec.label, purpose: spec.purpose, required: spec.required, type: spec.type, name, expected: spec.expected };
  let records: string[];
  try {
    records = await resolve(name, spec.type);
  } catch {
    return { ...base, status: "unknown", found: [], hint: "Kite could not look this record up just now. Check again in a minute." };
  }
  const outcome = spec.evaluate(records, name);
  return { ...base, status: outcome.status, found: outcome.found, ...(outcome.hint ? { hint: outcome.hint } : {}) };
}

/** Broken when a required record is missing or wrong, working when all are ok, else unknown. */
export function groupStatus(checks: DnsCheck[], purpose: DnsCheck["purpose"]): ProjectStatus {
  const required = checks.filter((check) => check.purpose === purpose && check.required);
  if (required.some((check) => check.status === "missing" || check.status === "wrong")) return "broken";
  if (required.every((check) => check.status === "ok")) return "working";
  return "unknown";
}

/**
 * Checks a project's DNS and stores the outcome. Owner only.
 *
 * Stored: a purpose's status changes only when this check is conclusive for it (broken or working).
 * A failed lookup is not evidence, so it neither clears a known breakage nor turns a working domain
 * into "not checked". When every lookup failed nothing is stored, not even the time.
 */
export async function checkProjectDns(
  env: Env,
  actor: Actor,
  projectId: string,
  resolve: DnsResolver = dohResolver(),
): Promise<{ project: ProjectDetail; dns: DnsCheckResult }> {
  requireOwner(actor);
  const project = await getProject(env, projectId);
  // The stored domain was validated on create; checked again because it is about to become a query.
  if (!isDomainName(project.domain)) throw badRequest("The project's domain is not a valid domain name");

  const checks = await Promise.all(CHECKS.map((spec) => runCheck(spec, project.domain, resolve)));
  const dns: DnsCheckResult = {
    domain: project.domain,
    checked_at: now(),
    receiving_status: groupStatus(checks, "receiving"),
    sending_status: groupStatus(checks, "sending"),
    checks,
    not_checked: NOT_CHECKED,
  };

  if (checks.some((check) => check.status !== "unknown")) {
    await run(
      env.DB,
      "UPDATE projects SET receiving_status = ?, sending_status = ?, dns_checked_at = ?, dns_checks = ? WHERE id = ?",
      dns.receiving_status === "unknown" ? project.receiving_status : dns.receiving_status,
      dns.sending_status === "unknown" ? project.sending_status : dns.sending_status,
      dns.checked_at,
      JSON.stringify(checks),
      project.id,
    );
  }
  return { project: await getProjectDetail(env, actor, project.id), dns };
}
