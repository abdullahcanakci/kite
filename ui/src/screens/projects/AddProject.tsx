import { type FormEvent, type ReactNode, useEffect, useMemo, useRef, useState } from "react";
import { useNavigate, useParams } from "react-router";
import {
  useCreateProject,
  useDeleteProject,
  useDnsCheck,
  useMessages,
  useProject,
  useProjects,
  useRunSetup,
  useSendMessage,
  useSetupAvailable,
  useUpdateProject,
  useZones,
} from "../../api/hooks";
import type { Address, ProjectDetail, SendResponse } from "../../api/types";
import { Banner } from "../../components/Banner";
import { Button } from "../../components/Button";
import { Chip } from "../../components/Chip";
import { ColorPicker } from "../../components/ColorPicker";
import { SelectField, TextField } from "../../components/Field";
import { Modal } from "../../components/Modal";
import { ProjectDot } from "../../components/ProjectDot";
import { Skeleton } from "../../components/Spinner";
import { useToast } from "../../components/Toast";
import { suggestColor } from "../../lib/colors";
import { errorText } from "../../lib/errors";
import { addressLabel, longDate } from "../../lib/format";
import { useOwner } from "../../shell/AuthGate";
import { PageHeader } from "../../shell/PageHeader";
import { AddressModal } from "./AddressModal";
import { DnsCheckSummary, DnsRecordTable, NotCheckedList } from "./dns";
import { AddressTable } from "./ProjectsScreen";
import { EnableAutomationNote, SetupStepList } from "./setup";

const STEPS = ["Domain, name and colour", "DNS records", "Addresses", "Send a test"] as const;
type Step = 1 | 2 | 3 | 4;

/**
 * Add a project, in four steps. Step 1 creates the project, so steps 2 to 4 live at
 * /projects/:id/setup/:step and survive a reload.
 */
export function AddProject() {
  const { projectId, step } = useParams();
  const current = (Number(step) || 1) as Step;
  if (!projectId) return <StepOne />;
  return <SetupForProject key={projectId} projectId={projectId} step={current >= 1 && current <= 4 ? current : 1} />;
}

function SetupForProject({ projectId, step }: { projectId: string; step: Step }) {
  const project = useProject(projectId);
  if (project.isPending) {
    return (
      <WizardFrame step={step}>
        <Skeleton lines={5} label="Loading project" />
      </WizardFrame>
    );
  }
  if (project.isError) {
    return (
      <WizardFrame step={step}>
        <Banner actions={<Button onClick={() => void project.refetch()}>Try again</Button>}>{errorText(project.error)}</Banner>
      </WizardFrame>
    );
  }
  if (step === 1) return <StepOne project={project.data} />;
  if (step === 2) return <StepDns project={project.data} />;
  if (step === 3) return <StepAddresses project={project.data} />;
  return <StepTest project={project.data} />;
}

interface WizardFrameProps {
  step: Step;
  project?: ProjectDetail;
  /** Text button(s) on the left: Cancel. */
  start?: ReactNode;
  /** Back and the step's one filled button, on the right. */
  end?: ReactNode;
  children: ReactNode;
}

/** Header, step list (a progress bar on a phone) and the bottom action row shared by every step. */
function WizardFrame({ step, project, start, end, children }: WizardFrameProps) {
  return (
    <div className="page wizard">
      <PageHeader
        level="pane"
        title="Add a project"
        back={{ to: "/projects", label: "Back to Projects" }}
        subtitle={
          <>
            <span className="phone-only">
              Step {step} of 4 · {STEPS[step - 1]}
            </span>
            <span className="desktop-only mono title-with-dot">
              {project ? (
                <>
                  <ProjectDot color={project.color} />
                  {project.domain}
                </>
              ) : (
                "A project is one domain with its addresses, templates and mail"
              )}
            </span>
          </>
        }
      />
      <ol className="steps" aria-label="Steps">
        {STEPS.map((label, index) => {
          const number = index + 1;
          const state = number < step ? "done" : number === step ? "current" : "todo";
          return (
            <li key={label} className={`step step-${state}`} aria-current={state === "current" ? "step" : undefined}>
              <span className="step-number" aria-hidden="true">
                {number}
              </span>
              {label}
              {state === "done" && <span className="visually-hidden"> (done)</span>}
            </li>
          );
        })}
      </ol>
      <div className="steps-bar" aria-hidden="true">
        {STEPS.map((label, index) => (
          <span key={label} className={index + 1 < step ? "done" : index + 1 === step ? "current" : ""} />
        ))}
      </div>
      <div className="wizard-body">{children}</div>
      <div className="wizard-foot">
        <div className="cluster">{start}</div>
        <div className="cluster">{end}</div>
      </div>
    </div>
  );
}

/** Cancel after the project exists: it is saved already, so say so and offer to remove it. */
function CancelSetup({ project }: { project: ProjectDetail }) {
  const [open, setOpen] = useState(false);
  const remove = useDeleteProject();
  const navigate = useNavigate();
  const notify = useToast();
  return (
    <>
      <Button onClick={() => setOpen(true)}>Cancel</Button>
      {open && (
        <Modal
          role="alertdialog"
          width="narrow"
          title={`Stop setting up ${project.name}?`}
          description={
            <>
              The project for <span className="mono">{project.domain}</span> is saved already. Keep it and finish later from Projects, or
              remove it.
            </>
          }
          onClose={() => setOpen(false)}
          footer={
            <>
              <Button onClick={() => setOpen(false)}>Continue setup</Button>
              <Button onClick={() => navigate(`/projects/${project.id}`)}>Keep project</Button>
              <Button
                variant="danger"
                busy={remove.isPending}
                onClick={async () => {
                  try {
                    await remove.mutateAsync(project.id);
                  } catch {
                    return; // Shown in the dialog.
                  }
                  notify(`${project.name} removed`);
                  navigate("/projects");
                }}
              >
                Remove project
              </Button>
            </>
          }
        >
          {remove.isError && <Banner>{errorText(remove.error)}</Banner>}
        </Modal>
      )}
    </>
  );
}

// ---- Step 1: domain, name, colour. Creates the project, or updates it when coming back.

function StepOne({ project }: { project?: ProjectDetail }) {
  const projects = useProjects();
  const [domain, setDomain] = useState(project?.domain ?? "");
  const [name, setName] = useState(project?.name ?? "");
  const [color, setColor] = useState<string | null>(project?.color ?? null);
  const [zoneId, setZoneId] = useState<string | null>(null);
  const { available: automated } = useSetupAvailable();
  // With setup automation the domain is picked from the account's zones; without, it is typed in.
  const zones = useZones(automated && !project);
  const picking = automated && !project && !zones.isError;
  const create = useCreateProject();
  const update = useUpdateProject(project?.id ?? "");
  const navigate = useNavigate();
  const shownColor = color ?? suggestColor((projects.data ?? []).map((item) => item.color));
  const error = create.error ?? update.error;

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (project) {
      await update.mutateAsync({ name: name.trim() || project.domain, color: shownColor });
      navigate(`/projects/${project.id}/setup/2`);
      return;
    }
    const created = await create.mutateAsync({
      domain: domain.trim().toLowerCase(),
      name: name.trim() || undefined,
      color: shownColor,
      ...(picking && zoneId ? { zone_id: zoneId } : {}),
    });
    navigate(`/projects/${created.id}/setup/2`, { replace: true });
  }

  return (
    <WizardFrame
      step={1}
      project={project}
      start={project ? <CancelSetup project={project} /> : <Button onClick={() => navigate("/projects")}>Cancel</Button>}
      end={
        <Button
          variant="filled"
          type="submit"
          form="add-project-1"
          busy={create.isPending || update.isPending}
          disabled={!project && !domain.trim()}
        >
          Continue to DNS records
        </Button>
      }
    >
      <form id="add-project-1" className="wizard-section stack" onSubmit={(event) => void submit(event).catch(() => {})}>
        <div className="stack-tight">
          <h2 className="section-title">Domain, name and colour</h2>
          <p className="muted small">The domain must already be in your Cloudflare account and use Cloudflare DNS.</p>
        </div>
        {picking ? (
          <SelectField
            label="Domain"
            mono
            value={zoneId ?? ""}
            disabled={zones.isPending}
            hint={
              zones.data && zones.data.length === 0
                ? "The API token sees no domains in this account. Add the domain to Cloudflare first."
                : "Domains in your Cloudflare account. Ones that are already a project, or not active yet, cannot be picked."
            }
            onChange={(event) => {
              const zone = zones.data?.find((item) => item.id === event.target.value);
              setZoneId(zone?.id ?? null);
              setDomain(zone?.name ?? "");
            }}
            required
          >
            <option value="">{zones.isPending ? "Loading your domains…" : "Choose a domain"}</option>
            {(zones.data ?? []).map((zone) => (
              <option key={zone.id} value={zone.id} disabled={zone.project_id !== null || zone.status !== "active"}>
                {zone.name}
                {zone.project_id !== null ? " (already a project)" : zone.status !== "active" ? ` (${zone.status})` : ""}
              </option>
            ))}
          </SelectField>
        ) : (
        <TextField
          label="Domain"
          mono
          value={domain}
          onChange={(event) => setDomain(event.target.value)}
          disabled={!!project}
          hint={project ? "The domain cannot change once the project exists." : undefined}
          placeholder="yourdomain.example"
          autoComplete="off"
          spellCheck={false}
          required
        />
        )}
        {automated && !project && zones.isError && (
          <Banner tone="warning">Kite could not list your Cloudflare domains: {errorText(zones.error)} Type the domain instead.</Banner>
        )}
        <TextField
          label="Project name"
          value={name}
          onChange={(event) => setName(event.target.value)}
          placeholder={domain.split(".")[0] || "Name"}
          maxLength={80}
        />
        <ColorPicker value={shownColor} onChange={setColor} />
        {error && <Banner>{errorText(error)}</Banner>}
      </form>
    </WizardFrame>
  );
}

// ---- Step 2: Kite sets the domain up itself when automation is configured; otherwise DNS records,
// looked up in public DNS when the step opens, with the manual steps.

function StepDns({ project }: { project: ProjectDetail }) {
  const { available, isPending } = useSetupAvailable();
  if (isPending) {
    return (
      <WizardFrame step={2} project={project} start={<CancelSetup project={project} />}>
        <Skeleton lines={5} label="Loading" />
      </WizardFrame>
    );
  }
  return available ? <StepSetup project={project} /> : <StepManualDns project={project} />;
}

function StepSetup({ project }: { project: ProjectDetail }) {
  const navigate = useNavigate();
  const setup = useRunSetup(project.id);
  // Once per visit to the step. A ref, not state, so StrictMode's second effect run does not post again.
  const started = useRef(false);
  const { mutate } = setup;
  useEffect(() => {
    if (started.current) return;
    started.current = true;
    mutate({});
  }, [mutate]);
  const steps = setup.data?.setup.steps;
  const checks = setup.data?.dns?.checks ?? project.dns_checks;

  return (
    <WizardFrame
      step={2}
      project={project}
      start={<CancelSetup project={project} />}
      end={
        <>
          <Button onClick={() => navigate(`/projects/${project.id}/setup/1`)}>Back</Button>
          <Button variant="filled" onClick={() => navigate(`/projects/${project.id}/setup/3`)}>
            Continue to addresses
          </Button>
        </>
      }
    >
      <section className="wizard-section-wide stack">
        <div className="spread align-end">
          <div className="stack-tight measure">
            <h2 className="section-title">Set up in Cloudflare</h2>
            <p className="muted small">
              Kite turns on Email Routing, onboards the domain for Email Sending and subscribes to its delivery events, with the API token you
              gave the Worker. It never deletes DNS records, never touches routing rules it did not create, and changes nothing when the domain’s
              mail goes elsewhere today.
            </p>
          </div>
          <Button onClick={() => setup.mutate({})} busy={setup.isPending}>
            Run again
          </Button>
        </div>
        {setup.isError && <Banner>{errorText(setup.error)} Setup is safe to run again.</Banner>}
        {setup.isPending && !steps && <Skeleton lines={5} label="Setting the domain up in Cloudflare" />}
        {steps && <SetupStepList steps={steps} />}
        {checks && checks.length > 0 && (
          <div className="stack">
            <h3 className="field-label">DNS records, as public DNS shows them</h3>
            <DnsRecordTable checks={checks} />
            {setup.data?.dns && <DnsCheckSummary dns={setup.data.dns} />}
            <p className="muted small measure">
              New records can take a few minutes to show. Records in place are necessary, not proof: receiving is proven when the test message
              in step 4 arrives.
            </p>
          </div>
        )}
      </section>
    </WizardFrame>
  );
}

function StepManualDns({ project }: { project: ProjectDetail }) {
  const navigate = useNavigate();
  const check = useDnsCheck(project.id);
  // Once per visit to the step. A ref, not state, so StrictMode's second effect run does not post again.
  const started = useRef(false);
  const { mutate } = check;
  useEffect(() => {
    if (started.current) return;
    started.current = true;
    mutate();
  }, [mutate]);
  const dns = check.data?.dns;

  return (
    <WizardFrame
      step={2}
      project={project}
      start={<CancelSetup project={project} />}
      end={
        <>
          <Button onClick={() => navigate(`/projects/${project.id}/setup/1`)}>Back</Button>
          <Button variant="filled" onClick={() => navigate(`/projects/${project.id}/setup/3`)}>
            Continue to addresses
          </Button>
        </>
      }
    >
      <section className="wizard-section-wide stack">
        <div className="spread align-end">
          <div className="stack-tight measure">
            <h2 className="section-title">DNS records</h2>
            <p className="muted small">
              Cloudflare adds these when the domain is set up for receiving and for sending. The domain must use Cloudflare DNS. Kite looks them
              up in public DNS and only checks that they are in place.
            </p>
          </div>
          <Button onClick={() => check.mutate()} busy={check.isPending}>
            Check again
          </Button>
        </div>
        {check.isError && !dns && <Banner>{errorText(check.error)} Nothing was checked.</Banner>}
        {check.isPending && !dns && <Skeleton lines={6} label="Checking DNS records" />}
        {dns && (
          <>
            {check.isError && <Banner>{errorText(check.error)} The results below are from the previous check.</Banner>}
            <DnsRecordTable checks={dns.checks} />
            <DnsCheckSummary dns={dns} />
            <p className="muted small measure">
              Records in place are necessary, not proof: receiving is proven when the test message in step 4 arrives.
            </p>
            <NotCheckedList items={dns.not_checked} />
          </>
        )}
        <EnableAutomationNote />
      </section>
    </WizardFrame>
  );
}

// ---- Step 3: addresses

function StepAddresses({ project }: { project: ProjectDetail }) {
  const [editing, setEditing] = useState<Address | "new" | null>(null);
  const { available: automated } = useSetupAvailable();
  const navigate = useNavigate();
  return (
    <WizardFrame
      step={3}
      project={project}
      start={<CancelSetup project={project} />}
      end={
        <>
          <Button onClick={() => navigate(`/projects/${project.id}/setup/2`)}>Back</Button>
          <Button variant="filled" onClick={() => navigate(`/projects/${project.id}/setup/4`)}>
            Continue to test
          </Button>
        </>
      }
    >
      <section className="wizard-section-wide stack">
        <div className="spread align-end">
          <div className="stack-tight measure">
            <h2 className="section-title">Addresses</h2>
            <p className="muted small">
              {automated
                ? "Each address becomes a routing rule in Cloudflare that delivers to Kite. You can add more later on the Projects screen."
                : "Each address is one Kite accepts mail for. Add a matching routing rule in Cloudflare that delivers to this Worker. You can add more later on the Projects screen."}
            </p>
          </div>
          <Button onClick={() => setEditing("new")}>Add address</Button>
        </div>
        <AddressTable domain={project.domain} addresses={project.addresses} onEdit={setEditing} />
      </section>
      {editing && (
        <AddressModal
          projectId={project.id}
          domain={project.domain}
          address={editing === "new" ? undefined : editing}
          onClose={() => setEditing(null)}
        />
      )}
    </WizardFrame>
  );
}

// ---- Step 4: send a test, and wait for one to arrive

function StepTest({ project }: { project: ProjectDetail }) {
  const owner = useOwner();
  const navigate = useNavigate();
  const senders = project.addresses.filter((address) => address.can_send === 1 && address.local_part !== "*");
  const [from, setFrom] = useState(senders[0] ? addressLabel(senders[0].local_part, project.domain) : "");
  const [to, setTo] = useState(owner.email);
  const [result, setResult] = useState<SendResponse | null>(null);
  const send = useSendMessage();
  // Anything that arrives for this project after the step opened counts as the inbound test.
  const [since] = useState(() => new Date().toISOString());
  const inbound = useMessages({ project_id: project.id, direction: "in", limit: 1 }, { refetchInterval: 5000 });
  const arrived = useMemo(() => {
    const latest = inbound.data?.messages[0];
    return latest && latest.created_at >= since ? latest : null;
  }, [inbound.data, since]);
  const receiveAt = project.addresses.find((address) => address.local_part !== "*");

  async function sendTest() {
    setResult(null);
    const response = await send.mutateAsync({
      mode: "send",
      project_id: project.id,
      from,
      to: [to.trim()],
      subject: `Kite test from ${project.domain}`,
      text: `This is a test message sent by Kite from ${from}. If you can read it, sending works for ${project.domain}.`,
    });
    setResult(response);
  }

  return (
    <WizardFrame
      step={4}
      project={project}
      start={<CancelSetup project={project} />}
      end={
        <>
          <Button onClick={() => navigate(`/projects/${project.id}/setup/3`)}>Back</Button>
          <Button variant="filled" onClick={() => navigate(`/projects/${project.id}`)}>
            Finish
          </Button>
        </>
      }
    >
      <section className="wizard-section-test stack">
        <div className="stack-tight">
          <h2 className="section-title">Send a test</h2>
          <p className="muted small">
            Checks both directions: Kite sends one message out from the new domain, and waits for one to arrive on it.
          </p>
        </div>
        {senders.length === 0 ? (
          <Banner tone="info">
            No address of this project can send yet. Go back and add one with “Can be used as a sender”, or skip the test.
          </Banner>
        ) : (
          <form
            className="form-row align-end"
            onSubmit={(event) => {
              event.preventDefault();
              void sendTest().catch(() => {});
            }}
          >
            <SelectField label="From" mono value={from} onChange={(event) => setFrom(event.target.value)} fieldClassName="grow-200">
              {senders.map((address) => {
                const value = addressLabel(address.local_part, project.domain);
                return (
                  <option key={address.id} value={value}>
                    {value}
                  </option>
                );
              })}
            </SelectField>
            <TextField
              label="To"
              mono
              type="email"
              value={to}
              onChange={(event) => setTo(event.target.value)}
              fieldClassName="grow-200"
              required
            />
            <Button type="submit" busy={send.isPending} disabled={!to.trim()}>
              Send test
            </Button>
          </form>
        )}
        <ul className="checklist">
          <li>
            {result?.sent ? (
              <Chip tone="solid">Done</Chip>
            ) : result && !result.sent ? (
              <Chip tone="danger">Failed</Chip>
            ) : (
              <Chip tone="waiting">Not sent</Chip>
            )}
            <span>
              {result?.sent ? (
                <>
                  Sent from <span className="mono">{from}</span> and accepted by Cloudflare
                </>
              ) : result ? (
                <>Cloudflare refused it: {result.error?.message ?? result.message.error ?? "no reason given"}</>
              ) : (
                "Send a test message out from the new domain"
              )}
            </span>
          </li>
          <li>
            {arrived ? <Chip tone="solid">Done</Chip> : <Chip tone="waiting">Waiting</Chip>}
            <span>
              {arrived ? (
                <>
                  Received from <span className="mono">{arrived.from_addr}</span>, {longDate(arrived.created_at)}
                </>
              ) : receiveAt ? (
                <>
                  Send any message to <span className="mono">{addressLabel(receiveAt.local_part, project.domain)}</span>; it will show up
                  here and in the inbox
                </>
              ) : (
                "Add an address to receive a test message"
              )}
            </span>
          </li>
        </ul>
        {send.isError && <Banner>{errorText(send.error)}</Banner>}
        {result && result.warnings.length > 0 && <Banner tone="warning">{result.warnings.join(" ")}</Banner>}
      </section>
    </WizardFrame>
  );
}
