import type { Address, SetupStatus, SetupStep } from "../../api/types";
import { Chip } from "../../components/Chip";

/*
 * Cloudflare setup automation (POST /api/projects/:id/setup): Kite sets the domain up with the API
 * token from the Worker's secrets. These pieces show what each step did, on step 2 of Add a project
 * and on the project page, and whether an address's routing rule is in place.
 */

const LABEL: Record<SetupStatus, string> = {
  done: "Done",
  skipped: "Skipped",
  failed: "Failed",
  needs_action: "Action needed",
  unavailable: "Not available",
};

export function SetupStatusChip({ status }: { status: SetupStatus }) {
  if (status === "done") return <Chip tone="solid">{LABEL.done}</Chip>;
  if (status === "failed") return <Chip tone="danger">{LABEL.failed}</Chip>;
  if (status === "needs_action") return <Chip>{LABEL.needs_action}</Chip>;
  return <Chip tone="waiting">{LABEL[status]}</Chip>;
}

/** One row per step: what it is, what happened, and for a problem what to do. */
export function SetupStepList({ steps, compact = false }: { steps: SetupStep[]; compact?: boolean }) {
  return (
    <ul className={compact ? "checklist setup-steps setup-steps-compact" : "checklist setup-steps"} aria-label="Cloudflare setup steps">
      {steps.map((step) => (
        <li key={step.key}>
          <SetupStatusChip status={step.status} />
          <span className="setup-step-text">
            <span className="strong">{step.label}</span>
            {step.detail && <span className="dns-hint muted small">{step.detail}</span>}
            {step.hint && (step.status === "needs_action" || step.status === "failed") && <span className="dns-hint small">{step.hint}</span>}
          </span>
        </li>
      ))}
    </ul>
  );
}

/** The one-line note under the manual steps when automation is not configured. */
export function EnableAutomationNote() {
  return (
    <p className="muted small measure">
      Kite can do these steps itself: store a Cloudflare API token as the Worker secret <span className="mono">CLOUDFLARE_API_TOKEN</span>{" "}
      and set <span className="mono">CLOUDFLARE_ACCOUNT_ID</span> (see the README, “Cloudflare setup automation”).
    </p>
  );
}

/** What the address table says about an address's routing rule, when automation is on. */
export function RuleCell({ address }: { address: Address }) {
  if (address.routing_rule_status === null) return <span className="muted small">Not set up by Kite</span>;
  return (
    <span className="setup-step-text">
      <SetupStatusChip status={address.routing_rule_status} />
      {address.routing_rule_detail && address.routing_rule_status !== "done" && (
        <span className="dns-hint muted small">{address.routing_rule_detail}</span>
      )}
    </span>
  );
}

/** The toast after adding or saving an address, saying whether its rule is in place. */
export function ruleToast(address: Address, label: string, verb: "added" | "saved"): string {
  if (address.routing_rule_status === null) return `${label} ${verb}`;
  if (address.routing_rule_status === "done") return `${label} ${verb}; its routing rule is in place`;
  return `${label} ${verb}, but its routing rule is not in place yet`;
}
