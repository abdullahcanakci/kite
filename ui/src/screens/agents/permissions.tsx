import { useId } from "react";
import type { AgentGrantRequest, AgentGrantView, Permission, PermissionFlags, ProjectDetail } from "../../api/types";
import { Checkbox } from "../../components/Field";
import { ChevronDownIcon, ChevronRightIcon } from "../../components/Icons";
import { ProjectDot } from "../../components/ProjectDot";
import { addressLabel } from "../../lib/format";

export const EMAIL_PERMISSIONS: { key: Permission; label: string; short: string }[] = [
  { key: "email_read", label: "Read", short: "read" },
  { key: "email_draft", label: "Draft", short: "draft" },
  { key: "email_send_template", label: "Send with templates", short: "send with templates" },
  { key: "email_send_free", label: "Send free-form", short: "send free-form" },
  { key: "email_delete", label: "Delete mail", short: "delete" },
];

export const TEMPLATE_PERMISSIONS: { key: Permission; label: string; short: string }[] = [
  { key: "templates_read", label: "Read", short: "read" },
  { key: "templates_write", label: "Write", short: "write" },
];

const NONE: PermissionFlags = {
  email_read: false,
  email_draft: false,
  email_send_template: false,
  email_send_free: false,
  email_delete: false,
  templates_read: false,
  templates_write: false,
};

/** One project's row in the editor. */
export interface GrantDraft {
  enabled: boolean;
  open: boolean;
  permissions: PermissionFlags;
  senders: string[];
}

export type GrantDrafts = Record<string, GrantDraft>;

/** Editor state for every project, from the agent's current grants (none for a new agent). */
export function grantDrafts(projects: ProjectDetail[], grants: AgentGrantView[] = []): GrantDrafts {
  const drafts: GrantDrafts = {};
  for (const project of projects) {
    const grant = grants.find((item) => item.project_id === project.id);
    drafts[project.id] = {
      enabled: !!grant,
      open: false,
      permissions: { ...NONE, ...grant?.permissions },
      // Only addresses that can still send: the API refuses the others, and the editor does not list them.
      senders: (grant?.sender_address_ids ?? []).filter((id) => sendersOfProject(project).some((address) => address.id === id)),
    };
  }
  return drafts;
}

/** The API body: every ticked project. Editing replaces all grants, so this is always the full list. */
export function grantRequests(drafts: GrantDrafts): AgentGrantRequest[] {
  return Object.entries(drafts)
    .filter(([, draft]) => draft.enabled)
    .map(([projectId, draft]) => ({ project_id: projectId, permissions: draft.permissions, sender_address_ids: draft.senders }));
}

/** "Email: read, draft from billing@", "Can delete mail" and "Templates: read", or nothing allowed. */
export function grantSummary(permissions: PermissionFlags, senderNames: string[]): string[] {
  const lines: string[] = [];
  const email = EMAIL_PERMISSIONS.filter((item) => item.key !== "email_delete" && permissions[item.key]).map((item) => item.short);
  if (email.length) {
    const writes = permissions.email_draft || permissions.email_send_template || permissions.email_send_free;
    const from = writes ? (senderNames.length ? ` from ${senderNames.join(", ")}` : ", but no sender address") : "";
    lines.push(`Email: ${email.join(", ")}${from}`);
  }
  // On its own line: "delete from billing@" would read as deleting only that address's mail.
  if (permissions.email_delete) lines.push("Can delete mail");
  const templates = TEMPLATE_PERMISSIONS.filter((item) => permissions[item.key]).map((item) => item.short);
  if (templates.length) lines.push(`Templates: ${templates.join(", ")}`);
  return lines.length ? lines : ["Nothing yet"];
}

const sendersOfProject = (project: ProjectDetail) =>
  project.addresses.filter((address) => address.can_send === 1 && address.local_part !== "*");

/**
 * Per-project permissions in expandable rows, as approved: tick a project to give access, open it
 * to choose what the agent may do there and which addresses it may send or draft as.
 */
export function PermissionsEditor({
  projects,
  value,
  onChange,
}: {
  projects: ProjectDetail[];
  value: GrantDrafts;
  onChange: (value: GrantDrafts) => void;
}) {
  const labelId = useId();
  const update = (projectId: string, patch: Partial<GrantDraft>) => onChange({ ...value, [projectId]: { ...value[projectId]!, ...patch } });

  if (!projects.length) return <p className="muted small">Add a project first; an agent is given access per project.</p>;

  return (
    <div role="group" aria-labelledby={labelId} className="field">
      <span id={labelId} className="field-label">
        Projects
      </span>
      <div className="grants">
        {projects.map((project) => {
          const draft = value[project.id];
          if (!draft) return null;
          const senders = sendersOfProject(project);
          const names = senders.filter((address) => draft.senders.includes(address.id)).map((address) => `${address.local_part}@`);
          const bodyId = `${labelId}-${project.id}`;
          return (
            <div key={project.id} className="grant">
              <div className="grant-head">
                <Checkbox
                  className={draft.enabled ? "strong" : undefined}
                  label={
                    <span className="project-label">
                      <ProjectDot color={project.color} />
                      {project.name}
                    </span>
                  }
                  checked={draft.enabled}
                  onChange={(event) => update(project.id, { enabled: event.target.checked, open: event.target.checked })}
                />
                <span className="muted small grant-summary">
                  {draft.enabled ? (draft.open ? "" : grantSummary(draft.permissions, names).join(" · ")) : "No access"}
                </span>
                {draft.enabled && (
                  <button
                    type="button"
                    className="icon-btn icon-btn-plain grant-toggle"
                    aria-expanded={draft.open}
                    aria-controls={bodyId}
                    aria-label={`${draft.open ? "Collapse" : "Expand"} ${project.name}`}
                    onClick={() => update(project.id, { open: !draft.open })}
                  >
                    {draft.open ? <ChevronDownIcon /> : <ChevronRightIcon />}
                  </button>
                )}
              </div>
              {draft.enabled && draft.open && (
                <div id={bodyId} className="grant-body">
                  <fieldset className="grant-set">
                    <legend className="muted small">Email</legend>
                    {EMAIL_PERMISSIONS.map((item) => (
                      <Checkbox
                        key={item.key}
                        label={item.label}
                        checked={draft.permissions[item.key]}
                        onChange={(event) => update(project.id, { permissions: { ...draft.permissions, [item.key]: event.target.checked } })}
                      />
                    ))}
                  </fieldset>
                  <fieldset className="grant-set">
                    <legend className="muted small">Templates</legend>
                    {TEMPLATE_PERMISSIONS.map((item) => (
                      <Checkbox
                        key={item.key}
                        label={item.label}
                        checked={draft.permissions[item.key]}
                        onChange={(event) => update(project.id, { permissions: { ...draft.permissions, [item.key]: event.target.checked } })}
                      />
                    ))}
                  </fieldset>
                  <fieldset className="grant-set">
                    <legend className="muted small">Can send or draft as</legend>
                    {senders.length ? (
                      senders.map((address) => (
                        <Checkbox
                          key={address.id}
                          label={<span className="mono">{addressLabel(address.local_part, project.domain)}</span>}
                          checked={draft.senders.includes(address.id)}
                          onChange={(event) =>
                            update(project.id, {
                              senders: event.target.checked
                                ? [...draft.senders, address.id]
                                : draft.senders.filter((id) => id !== address.id),
                            })
                          }
                        />
                      ))
                    ) : (
                      <span className="muted small">No address of {project.name} can send yet.</span>
                    )}
                  </fieldset>
                </div>
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}

/** Sender local parts of a grant, for the list's summary: "billing@". */
export function senderNames(grant: AgentGrantView, projects: ProjectDetail[]): string[] {
  const project = projects.find((item) => item.id === grant.project_id);
  return grant.sender_address_ids.map((id) => {
    const address = project?.addresses.find((item) => item.id === id);
    return address ? `${address.local_part}@` : "an address no longer listed";
  });
}
