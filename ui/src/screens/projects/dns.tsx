import type { DnsCheck, DnsCheckResult, ProjectDetail, ProjectStatus } from "../../api/types";
import { Button } from "../../components/Button";
import { Chip } from "../../components/Chip";
import { useToast } from "../../components/Toast";

/*
 * The DNS check's results. Kite looks the records up in public DNS (POST /api/projects/:id/dns-check);
 * the server stores receiving_status and sending_status from that check and nothing else sets them.
 */

export function DnsCheckChip({ check }: { check: DnsCheck }) {
  if (check.status === "ok") return <Chip tone="solid">OK</Chip>;
  if (check.status === "unknown") return <Chip tone="waiting">Not checked</Chip>;
  const label = check.status === "missing" ? "Missing" : "Wrong";
  // A recommended record (DMARC, the routing DKIM key) does not stop mail, so it is not shown as broken.
  return check.required ? <Chip tone="danger">{label}</Chip> : <Chip>{label}</Chip>;
}

function CopyValue({ value, name }: { value: string; name: string }) {
  const notify = useToast();
  return (
    <Button
      className="btn-inline"
      aria-label={`Copy the expected value for ${name}`}
      onClick={() =>
        void navigator.clipboard.writeText(value).then(
          () => notify("Copied"),
          () => notify("Could not copy; select the value instead"),
        )
      }
    >
      Copy
    </Button>
  );
}

/** One row per record: what it is for, the value Cloudflare sets, what DNS answered, and the status. */
export function DnsRecordTable({ checks }: { checks: DnsCheck[] }) {
  return (
    <div className="table-wrap">
      <table className="table table-stack dns-table">
        <thead>
          <tr>
            <th scope="col" className="w-30">
              Record
            </th>
            <th scope="col">What it is for</th>
            <th scope="col" className="w-22">
              Expected
            </th>
            <th scope="col" className="w-18">
              Found
            </th>
            <th scope="col" className="w-10">
              Status
            </th>
          </tr>
        </thead>
        <tbody>
          {checks.map((check) => (
            <tr key={check.key}>
              <th scope="row" className="mono break">
                <span className="dns-type">{check.type}</span> {check.name}
              </th>
              <td>
                <span className="dns-label">
                  {check.label}
                  {!check.required && <span className="muted"> (recommended)</span>}
                </span>
                {check.hint && check.status !== "ok" && <span className="dns-hint muted small">{check.hint}</span>}
              </td>
              <td>
                <span className="table-stack-label muted">Expected: </span>
                <span className="mono break small">{check.expected}</span>
                {/* Only a literal value is worth copying, not a pattern or a placeholder. */}
                {!/[*<]/.test(check.expected) && (
                  <>
                    {" "}
                    <CopyValue value={check.expected} name={check.name} />
                  </>
                )}
              </td>
              <td>
                <span className="table-stack-label muted">Found: </span>
                {check.found.length ? (
                  <ul className="dns-found mono break small" role="list">
                    {check.found.map((value, index) => (
                      <li key={index}>{value}</li>
                    ))}
                  </ul>
                ) : (
                  <span className="muted small">{check.status === "unknown" ? "Could not look up" : "Nothing"}</span>
                )}
              </td>
              <td className="stack-end">
                <DnsCheckChip check={check} />
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

const WHERE = {
  receiving: "Email Service › Email Routing",
  sending: "Email Service › Email Sending › Onboard domain",
} as const;

function purposeSentence(purpose: "receiving" | "sending", status: ProjectStatus): string {
  const Name = purpose === "receiving" ? "Receiving" : "Sending";
  if (status === "working") return `${Name} records are in place.`;
  if (status === "broken") return `${Name} records are missing or wrong: open ${WHERE[purpose]} in the Cloudflare dashboard, then check again.`;
  return `Kite could not look up every ${purpose} record just now. Check again in a minute.`;
}

/** The paragraph under the records in step 2: what is ready, where to fix what is not. */
export function DnsCheckSummary({ dns }: { dns: DnsCheckResult }) {
  return (
    <p className="small measure">
      {purposeSentence("receiving", dns.receiving_status)} {purposeSentence("sending", dns.sending_status)} You can continue now and check
      later.
    </p>
  );
}

/** What a DNS lookup cannot tell, as the server lists it. */
export function NotCheckedList({ items }: { items: string[] }) {
  return (
    <div className="stack-tight">
      <h3 className="field-label">What Kite cannot check from DNS</h3>
      <ul className="muted small dns-not-checked">
        {items.map((item) => (
          <li key={item}>{item}</li>
        ))}
      </ul>
    </div>
  );
}

/** "MX record", "cf-bounce SPF record", "cf-bounce._domainkey": how the banner names a record. */
function shortName(check: DnsCheck, domain: string): string {
  const sub = check.name.endsWith(`.${domain}`) ? check.name.slice(0, -domain.length - 1) : "";
  const kind = check.key.split("_")[1] ?? "";
  if (kind === "dkim" && sub) return sub;
  const what = kind === "mx" ? "MX" : kind === "spf" ? "SPF" : kind === "dmarc" ? "DMARC" : check.type;
  return `${sub ? `${sub} ` : ""}${what} record`;
}

/** The required records of one purpose that the last check found missing or wrong. */
export const problemsOf = (project: ProjectDetail, purpose: "receiving" | "sending") =>
  (project.dns_checks ?? []).filter(
    (check) => check.purpose === purpose && check.required && (check.status === "missing" || check.status === "wrong"),
  );

/** "cf-bounce._domainkey not found", for the banner and the status table. */
export function problemText(project: ProjectDetail, purpose: "receiving" | "sending"): string {
  return problemsOf(project, purpose)
    .map((check) => `${shortName(check, project.domain)} ${check.status === "missing" ? "not found" : "not right"}`)
    .join(", ");
}

/** The "What Kite found" cell of the project's domain table, from the stored last check. */
export function foundText(project: ProjectDetail, purpose: "receiving" | "sending"): string {
  const checks = (project.dns_checks ?? []).filter((check) => check.purpose === purpose && check.required);
  if (!checks.length) return "Not checked yet";
  const problems = problemText(project, purpose);
  if (problems) return problems;
  if (checks.every((check) => check.status === "ok")) {
    return purpose === "receiving" ? "MX and SPF records in place" : "Bounce MX, SPF and DKIM records in place";
  }
  return "Some records could not be looked up in the last check";
}
