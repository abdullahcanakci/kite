import { useState } from "react";
import { Link, useNavigate, useParams } from "react-router";
import { useDeleteProject, useProject, useProjects, useUpdateProject } from "../../api/hooks";
import type { Address, ProjectDetail } from "../../api/types";
import { Banner } from "../../components/Banner";
import { Button } from "../../components/Button";
import { ColorPicker } from "../../components/ColorPicker";
import { ConfirmDialog } from "../../components/ConfirmDialog";
import { EmptyState } from "../../components/EmptyState";
import { TextField } from "../../components/Field";
import { ProjectDot } from "../../components/ProjectDot";
import { Skeleton, SkeletonRows } from "../../components/Spinner";
import { useToast } from "../../components/Toast";
import { errorText, isNotFound } from "../../lib/errors";
import { PageHeader } from "../../shell/PageHeader";
import { AddressModal } from "./AddressModal";
import { isBroken, ProjectStatusChips, StatusChip } from "./status";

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
  const [editing, setEditing] = useState<Address | "new" | null>(null);
  const [removing, setRemoving] = useState(false);
  const update = useUpdateProject(project.id);
  const remove = useDeleteProject();
  const notify = useToast();
  const navigate = useNavigate();
  const dirty = name.trim() !== project.name || color.toUpperCase() !== project.color.toUpperCase();

  async function save() {
    await update.mutateAsync({ name: name.trim(), color });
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

        <section className="section" aria-labelledby="domain-heading">
          <div className="section-head">
            <h2 id="domain-heading" className="section-title">
              Domain
            </h2>
            {/* TODO(backend): "Check DNS again" needs a DNS check endpoint; left out until one exists. */}
          </div>
          {isBroken(project) && (
            <Banner title={`Something is not working for ${project.domain}`}>
              Kite marked this domain as broken. Check the domain's Email Routing and Email Sending settings in the Cloudflare dashboard.
            </Banner>
          )}
          <div className="table-wrap">
            <table className="table table-stack">
              <thead>
                <tr>
                  <th scope="col" className="w-22">
                    <span className="visually-hidden">Direction</span>
                  </th>
                  <th scope="col">What Cloudflare needs</th>
                  <th scope="col" className="w-18">
                    Status
                  </th>
                </tr>
              </thead>
              <tbody>
                <tr>
                  <th scope="row" className="strong">
                    Receiving
                  </th>
                  <td>
                    Email Routing on, MX and SPF on <span className="mono">{project.domain}</span>
                  </td>
                  <td className="stack-end">
                    <StatusChip status={project.receiving_status} />
                  </td>
                </tr>
                <tr>
                  <th scope="row" className="strong">
                    Sending
                  </th>
                  <td>Domain onboarded for Email Sending: bounce MX and SPF, DKIM, DMARC</td>
                  <td className="stack-end">
                    <StatusChip status={project.sending_status} />
                  </td>
                </tr>
              </tbody>
            </table>
          </div>
          <p className="muted small">Kite does not check DNS records yet, so the status stays “Not checked”.</p>
        </section>

        <section className="section" aria-labelledby="addresses-heading">
          <div className="section-head">
            <h2 id="addresses-heading" className="section-title">
              Addresses
            </h2>
            <Button onClick={() => setEditing("new")}>Add address</Button>
          </div>
          <AddressTable domain={project.domain} addresses={project.addresses} onEdit={setEditing} />
        </section>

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
          stored mail. Agents lose access to it. DNS records and routing rules in Cloudflare are left as they are. This can’t be undone.
        </ConfirmDialog>
      )}
    </>
  );
}

/** Addresses as a table on desktop and as stacked rows on a phone (CSS). */
export function AddressTable({ domain, addresses, onEdit }: { domain: string; addresses: Address[]; onEdit: (address: Address) => void }) {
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
