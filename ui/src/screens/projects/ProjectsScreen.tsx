import { useState } from "react";
import { Link, useNavigate, useParams } from "react-router";
import {
  useDeleteProject,
  useDnsCheck,
  useImageSenders,
  useProject,
  useProjects,
  useProjectSetup,
  useRemoveImageSender,
  useRunSetup,
  useSetupAvailable,
  useUpdateProject,
} from "../../api/hooks";
import type { Address, ProjectDetail } from "../../api/types";
import { Banner } from "../../components/Banner";
import { Button } from "../../components/Button";
import { Chip } from "../../components/Chip";
import { ColorPicker } from "../../components/ColorPicker";
import { ConfirmDialog } from "../../components/ConfirmDialog";
import { EmptyState } from "../../components/EmptyState";
import { Checkbox, TextField } from "../../components/Field";
import { ProjectDot } from "../../components/ProjectDot";
import { Skeleton, SkeletonRows } from "../../components/Spinner";
import { useToast } from "../../components/Toast";
import { errorText, isNotFound } from "../../lib/errors";
import { longDate } from "../../lib/format";
import { PageHeader } from "../../shell/PageHeader";
import { AddressModal } from "./AddressModal";
import { foundText, problemText } from "./dns";
import { RuleCell, SetupStepList } from "./setup";
import { ProjectStatusChips, StatusChip } from "./status";

/** Projects: the list on the left, the chosen project on the right (one at a time on a phone). */
export function ProjectsScreen() {
  const { projectId } = useParams();
  const projects = useProjects();
  const navigate = useNavigate();

  if (projects.isSuccess && projects.data.length === 0) return <FirstRun />;

  return (
    <div className="split" data-detail-open={projectId ? "true" : "false"}>
      <section className="split-list" aria-label="Project list">
        <PageHeader
          title="Projects"
          actions={
            <Button variant="filled" onClick={() => navigate("/projects/new")}>
              Add project
            </Button>
          }
        />
        {projects.isPending && <SkeletonRows rows={3} label="Loading projects" />}
        {projects.isError && (
          <div className="pad">
            <Banner actions={<Button onClick={() => void projects.refetch()}>Try again</Button>}>{errorText(projects.error)}</Banner>
          </div>
        )}
        {projects.data && (
          <ul className="list" role="list">
            {projects.data.map((project) => (
              <li key={project.id}>
                <Link to={`/projects/${project.id}`} className="row" aria-current={project.id === projectId ? "true" : undefined}>
                  <span className="row-title">
                    <ProjectDot color={project.color} size={10} />
                    {project.name}
                  </span>
                  <span className="mono">{project.domain}</span>
                  <span className="row-chips">
                    <ProjectStatusChips project={project} />
                    {project.notifications_muted && <Chip>Muted</Chip>}
                  </span>
                </Link>
              </li>
            ))}
          </ul>
        )}
      </section>
      <div className="split-detail">
        {projectId ? (
          <ProjectDetailPane key={projectId} projectId={projectId} />
        ) : (
          <EmptyState title="Choose a project">
            <p>Pick a project on the left to change its name and colour, see its domain status and manage its addresses.</p>
          </EmptyState>
        )}
      </div>
    </div>
  );
}

function FirstRun() {
  const navigate = useNavigate();
  return (
    <div className="page page-center">
      <EmptyState
        title="Welcome to Kite"
        action={
          <Button variant="filled" onClick={() => navigate("/projects/new")}>
            Add your first project
          </Button>
        }
      >
        <p>Nothing is connected yet. Add a project to start receiving and sending mail for a domain.</p>
      </EmptyState>
    </div>
  );
}

function ProjectDetailPane({ projectId }: { projectId: string }) {
  const project = useProject(projectId);
  if (project.isPending) {
    return (
      <div className="detail">
        <Skeleton lines={6} label="Loading project" />
      </div>
    );
  }
  if (project.isError) {
    return (
      <div className="detail">
        <PageHeader title="Project" back={{ to: "/projects", label: "Back to Projects" }} level="page" />
        <Banner actions={isNotFound(project.error) ? undefined : <Button onClick={() => void project.refetch()}>Try again</Button>}>
          {isNotFound(project.error) ? "This project does not exist any more." : errorText(project.error)}
        </Banner>
      </div>
    );
  }
  return <ProjectForm project={project.data} />;
}

function ProjectForm({ project }: { project: ProjectDetail }) {
  const [name, setName] = useState(project.name);
  const [color, setColor] = useState(project.color);
  const [muted, setMuted] = useState(project.notifications_muted);
  const [editing, setEditing] = useState<Address | "new" | null>(null);
  const [removing, setRemoving] = useState(false);
  const update = useUpdateProject(project.id);
  const remove = useDeleteProject();
  const notify = useToast();
  const navigate = useNavigate();
  const { available: automated } = useSetupAvailable();
  const muteChanged = muted !== project.notifications_muted;
  const dirty = name.trim() !== project.name || color.toUpperCase() !== project.color.toUpperCase() || muteChanged;

  async function save() {
    await update.mutateAsync({ name: name.trim(), color, ...(muteChanged && { notifications_muted: muted }) });
    notify("Project saved");
  }

  return (
    <>
      <form
        className="detail"
        aria-label={`Project ${project.name}`}
        onSubmit={(event) => {
          event.preventDefault();
          void save().catch(() => {});
        }}
      >
        <PageHeader
          level="page"
          back={{ to: "/projects", label: "Back to Projects" }}
          title={
            <span className="title-with-dot">
              <ProjectDot color={color} size={12} />
              {project.name}
            </span>
          }
          subtitle={<span className="mono">{project.domain}</span>}
          actions={
            <Button variant="filled" type="submit" disabled={!dirty || !name.trim()} busy={update.isPending}>
              Save
            </Button>
          }
        />
        {update.isError && <Banner>{errorText(update.error)}</Banner>}

        <div className="form-row">
          <TextField label="Name" value={name} onChange={(event) => setName(event.target.value)} fieldClassName="grow-220" maxLength={80} />
          <div className="grow-260">
            <ColorPicker value={color} onChange={setColor} />
          </div>
        </div>

        <div className="project-mute">
          <Checkbox
            label="Mute notifications"
            aria-describedby="mute-hint"
            checked={muted}
            onChange={(event) => setMuted(event.target.checked)}
          />
          <p id="mute-hint" className="field-hint">
            No push notifications for this project’s mail, drafts or bounces.
          </p>
        </div>

        <DomainStatus project={project} />

        {automated && <CloudflareSetup project={project} />}

        <section className="section" aria-labelledby="addresses-heading">
          <div className="section-head">
            <h2 id="addresses-heading" className="section-title">
              Addresses
            </h2>
            <Button onClick={() => setEditing("new")}>Add address</Button>
          </div>
          <AddressTable domain={project.domain} addresses={project.addresses} onEdit={setEditing} />
        </section>

        <ImageSenders projectId={project.id} />

        <div className="detail-foot">
          <Button variant="danger-text" onClick={() => setRemoving(true)}>
            Remove project
          </Button>
        </div>
      </form>

      {editing && (
        <AddressModal
          projectId={project.id}
          domain={project.domain}
          address={editing === "new" ? undefined : editing}
          onClose={() => setEditing(null)}
        />
      )}
      {removing && (
        <ConfirmDialog
          danger
          title={`Remove ${project.name}?`}
          confirmLabel="Remove project"
          typeToConfirm={project.name}
          typeToConfirmLabel="Type the project name to confirm"
          busy={remove.isPending}
          error={remove.error ? errorText(remove.error) : null}
          onCancel={() => setRemoving(false)}
          onConfirm={async () => {
            await remove.mutateAsync(project.id);
            notify(`${project.name} removed`);
            navigate("/projects");
          }}
        >
          Kite stops receiving and sending for <span className="mono">{project.domain}</span> and deletes its addresses, templates and
          stored mail. Agents lose access to it.{" "}
          {automated
            ? "Kite removes the routing rules it created for it in Cloudflare; Email Routing stays on, and DNS records and any other rules are left as they are."
            : "DNS records and routing rules in Cloudflare are left as they are."}{" "}
          This can’t be undone.
        </ConfirmDialog>
      )}
    </>
  );
}

const sentence = (text: string) => text[0]!.toUpperCase() + text.slice(1);

/** The domain's receiving and sending status, as the last DNS check stored it, with a way to check again. */
function DomainStatus({ project }: { project: ProjectDetail }) {
  const check = useDnsCheck(project.id);
  const notify = useToast();
  const receivingBroken = project.receiving_status === "broken";
  const sendingBroken = project.sending_status === "broken";
  const problems = [receivingBroken && problemText(project, "receiving"), sendingBroken && problemText(project, "sending")]
    .filter(Boolean)
    .join(", ");

  async function checkAgain() {
    await check.mutateAsync();
    notify("DNS checked");
  }
  const checkButton = (label: string) => (
    <Button onClick={() => void checkAgain().catch(() => {})} busy={check.isPending}>
      {label}
    </Button>
  );

  return (
    <section className="section" aria-labelledby="domain-heading">
      <div className="section-head">
        <h2 id="domain-heading" className="section-title">
          Domain status
        </h2>
        {!(receivingBroken || sendingBroken) && checkButton("Check DNS again")}
      </div>
      {check.isError && <Banner>{errorText(check.error)} Nothing was checked; the status below is unchanged.</Banner>}
      {(receivingBroken || sendingBroken) && (
        <Banner
          title={`${receivingBroken && sendingBroken ? "Receiving and sending are" : receivingBroken ? "Receiving is" : "Sending is"} not working for ${project.domain}`}
          actions={
            <>
              {checkButton("Check again")}
              <a className="btn btn-text" href="https://dash.cloudflare.com/" target="_blank" rel="noopener noreferrer">
                Open in Cloudflare
              </a>
            </>
          }
        >
          {problems
            ? `${sentence(problems)}${project.dns_checked_at ? ` (last check: ${longDate(project.dns_checked_at)})` : ""}.`
            : "An earlier check found records missing or wrong; the last check could not look every record up."}{" "}
          {receivingBroken
            ? "Mail for this domain may not reach Kite."
            : project.receiving_status === "working"
              ? "Receiving records were in place at the last check."
              : ""}
          {sendingBroken && " Sending from this project may fail until the records are fixed."}
        </Banner>
      )}
      <div className="table-wrap">
        <table className="table table-stack">
          <thead>
            <tr>
              <th scope="col" className="w-22">
                Direction
              </th>
              <th scope="col">What Kite found</th>
              <th scope="col" className="w-18">
                Status
              </th>
            </tr>
          </thead>
          <tbody>
            {(["receiving", "sending"] as const).map((purpose) => (
              <tr key={purpose}>
                <th scope="row" className="strong">
                  {purpose === "receiving" ? "Receiving" : "Sending"}
                </th>
                <td>{foundText(project, purpose)}</td>
                <td className="stack-end">
                  <StatusChip status={purpose === "receiving" ? project.receiving_status : project.sending_status} />
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <p className="muted small">
        {project.dns_checked_at ? `DNS last checked ${longDate(project.dns_checked_at)}. ` : "DNS not checked yet. "}
        Kite looks the records up in public DNS. Whether mail really arrives shows only when it does: a DNS check cannot see routing rules.
      </p>
    </section>
  );
}

/** What Kite's setup automation last did for this project, with a way to run it again. */
function CloudflareSetup({ project }: { project: ProjectDetail }) {
  const setup = useProjectSetup(project.id);
  const runSetup = useRunSetup(project.id);
  const notify = useToast();

  async function runAgain() {
    const result = await runSetup.mutateAsync({});
    const problems = result.setup.steps.filter((step) => step.status === "failed" || step.status === "needs_action").length;
    notify(problems ? `Setup ran; ${problems} step${problems === 1 ? " needs" : "s need"} attention` : "Setup ran; everything is in place");
  }

  return (
    <section className="section" aria-labelledby="setup-heading">
      <div className="section-head">
        <h2 id="setup-heading" className="section-title">
          Cloudflare setup
        </h2>
        <Button onClick={() => void runAgain().catch(() => {})} busy={runSetup.isPending}>
          Run setup again
        </Button>
      </div>
      {runSetup.isError && <Banner>{errorText(runSetup.error)} Setup is safe to run again.</Banner>}
      {setup.isPending && <Skeleton lines={3} label="Loading setup" />}
      {setup.isError && (
        <Banner actions={<Button onClick={() => void setup.refetch()}>Try again</Button>}>{errorText(setup.error)}</Banner>
      )}
      {setup.data &&
        (setup.data.steps.length ? (
          <>
            <SetupStepList steps={setup.data.steps} compact />
            {setup.data.ran_at && <p className="muted small">Last run {longDate(setup.data.ran_at)}.</p>}
          </>
        ) : (
          <p className="muted small">
            Kite has not set this domain up in Cloudflare yet. Run setup to turn on Email Routing, create the routing rules and onboard the domain
            for sending.
          </p>
        ))}
    </section>
  );
}

/** Addresses as a table on desktop and as stacked rows on a phone (CSS). */
/** Senders whose remote images load without the click. Added from a message ("Always show images from ..."). */
function ImageSenders({ projectId }: { projectId: string }) {
  const senders = useImageSenders(projectId);
  const remove = useRemoveImageSender(projectId);
  const notify = useToast();
  return (
    <section className="section" aria-labelledby="image-senders-heading">
      <div className="section-head">
        <h2 id="image-senders-heading" className="section-title">
          Senders whose images load automatically
        </h2>
      </div>
      <p className="muted small">
        Remote images in mail from these addresses load without asking, which tells the sender you opened it. Anyone can write a
        From address, so a message that only claims to be from one of them loads its images too.
      </p>
      {senders.isPending ? (
        <SkeletonRows rows={2} />
      ) : senders.isError ? (
        <Banner actions={<Button onClick={() => void senders.refetch()}>Try again</Button>}>{errorText(senders.error)}</Banner>
      ) : senders.data.length === 0 ? (
        <p className="muted small">None. Choose “Always show images” on a message to add its sender.</p>
      ) : (
        <ul className="plain-list" aria-label="Senders whose images load automatically">
          {senders.data.map((sender) => (
            <li key={sender.address} className="plain-list-row">
              <span className="mono">{sender.address}</span>
              <Button
                className="btn-inline"
                aria-label={`Stop loading images from ${sender.address} automatically`}
                busy={remove.isPending && remove.variables === sender.address}
                onClick={() =>
                  remove.mutate(sender.address, {
                    onSuccess: () => notify(`Images from ${sender.address} no longer load automatically`),
                    onError: (error) => notify(errorText(error), "error"),
                  })
                }
              >
                Remove
              </Button>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

export function AddressTable({ domain, addresses, onEdit }: { domain: string; addresses: Address[]; onEdit: (address: Address) => void }) {
  const { available: automated } = useSetupAvailable();
  if (!addresses.length) {
    return <p className="muted small">No addresses yet. Mail reaches Kite only for addresses listed here.</p>;
  }
  return (
    <div className="table-wrap">
      <table className="table table-stack">
        <thead>
          <tr>
            <th scope="col" className="w-30">
              Address
            </th>
            <th scope="col">Incoming mail goes to</th>
            <th scope="col" className="w-14">
              Can send
            </th>
            {automated && (
              <th scope="col" className="w-18">
                Routing rule
              </th>
            )}
            <th scope="col" className="w-10">
              <span className="visually-hidden">Actions</span>
            </th>
          </tr>
        </thead>
        <tbody>
          {addresses.map((address) => (
            <tr key={address.id}>
              <th scope="row" className="mono">
                {address.local_part === "*" ? (
                  <>
                    *@ <span className="muted font-ui">catch-all</span>
                  </>
                ) : (
                  `${address.local_part}@`
                )}
              </th>
              <td>
                Hub inbox
                {address.copy_to && (
                  <>
                    , copy to <span className="mono">{address.copy_to}</span>
                  </>
                )}
              </td>
              <td>
                <span className="table-stack-label muted">Can send: </span>
                {address.can_send ? "Yes" : "No"}
              </td>
              {automated && (
                <td>
                  <span className="table-stack-label muted">Routing rule: </span>
                  <RuleCell address={address} />
                </td>
              )}
              <td className="align-end">
                <Button
                  onClick={() => onEdit(address)}
                  aria-label={`Edit ${address.local_part === "*" ? "catch-all" : `${address.local_part}@${domain}`}`}
                >
                  Edit
                </Button>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
