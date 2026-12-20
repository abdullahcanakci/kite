import { useState } from "react";
import {
  useAgents,
  useCreateAgent,
  useDeleteAgent,
  useProjectDetails,
  useRevokeAgent,
  useRotateAgentKey,
  useUpdateAgent,
} from "../../api/hooks";
import type { AgentView, ProjectDetail } from "../../api/types";
import { Banner } from "../../components/Banner";
import { Button } from "../../components/Button";
import { Chip } from "../../components/Chip";
import { ConfirmDialog } from "../../components/ConfirmDialog";
import { EmptyState } from "../../components/EmptyState";
import { Menu, type MenuItem } from "../../components/Menu";
import { ProjectLabel } from "../../components/ProjectDot";
import { Skeleton } from "../../components/Spinner";
import { useToast } from "../../components/Toast";
import { errorText } from "../../lib/errors";
import { longDate } from "../../lib/format";
import { PageHeader } from "../../shell/PageHeader";
import { AgentForm, type AgentFormValues } from "./AgentForm";
import { KeyModal } from "./KeyModal";
import { grantSummary, senderNames } from "./permissions";

type Dialog =
  | { kind: "add" }
  | { kind: "edit"; agent: AgentView }
  | { kind: "rotate"; agent: AgentView }
  | { kind: "revoke"; agent: AgentView }
  | { kind: "delete"; agent: AgentView }
  | { kind: "key"; name: string; secret: string };

const KIND_LABEL: Record<AgentView["kind"], string> = {
  headless: "Key from this page",
  oauth: "Approved in browser",
};

/**
 * Agents: who can reach Kite over MCP, with what, and from where. Adding a headless agent or
 * replacing a key shows the key once. A Claude app connects itself by URL and is approved in the
 * browser (ConnectScreen); it then shows here as an agent of kind 'oauth', with the same editor,
 * and Disconnect instead of a key.
 */
export function AgentsScreen() {
  const agents = useAgents();
  const projects = useProjectDetails();
  const [dialog, setDialog] = useState<Dialog | null>(null);
  const create = useCreateAgent();
  const update = useUpdateAgent();
  const rotate = useRotateAgentKey();
  const revoke = useRevokeAgent();
  const remove = useDeleteAgent();
  const notify = useToast();
  const close = () => setDialog(null);

  async function add(values: AgentFormValues) {
    try {
      const result = await create.mutateAsync({ name: values.name, kind: "headless", grants: values.grants });
      // The key goes to the modal's state only; nothing keeps it after the modal closes.
      create.reset();
      setDialog({ kind: "key", name: result.agent.name, secret: result.key });
    } catch {
      // Shown in the form from create.error.
    }
  }

  async function save(agent: AgentView, values: AgentFormValues) {
    try {
      await update.mutateAsync({ id: agent.id, body: { name: values.name, grants: values.grants } });
      notify(`${values.name} saved`);
      close();
    } catch {
      // Shown in the form from update.error.
    }
  }

  async function replaceKey(agent: AgentView) {
    const result = await rotate.mutateAsync(agent.id);
    rotate.reset();
    setDialog({ kind: "key", name: result.agent.name, secret: result.key });
  }

  const list = agents.data ?? [];
  const details = projects.data ?? [];
  const ready = agents.isSuccess && !!projects.data;

  return (
    <div className="page agents-page">
      <PageHeader
        title="Agents"
        subtitle="Every agent connects over MCP, limited to the projects and permissions you gave it: Claude apps by your approval in the browser, headless agents with a key."
        actions={
          list.length > 0 && (
            <Button variant="filled" className="fab-on-phone" onClick={() => setDialog({ kind: "add" })} disabled={!projects.data}>
              Add agent
            </Button>
          )
        }
      />
      {(agents.isPending || projects.isPending) && <Skeleton lines={4} label="Loading agents" />}
      {(agents.isError || projects.isError) && (
        <Banner
          actions={
            <Button
              onClick={() => {
                void agents.refetch();
                projects.refetch();
              }}
            >
              Try again
            </Button>
          }
        >
          {errorText(agents.error ?? projects.error)}
        </Banner>
      )}
      {ready && list.length === 0 && (
        <EmptyState
          title="No agents connected"
          action={
            <Button variant="filled" onClick={() => setDialog({ kind: "add" })}>
              Add agent
            </Button>
          }
        >
          <p>
            Connect a Claude app by Kite’s address and approve it in the browser, or give a headless agent its own key. Each is limited to
            the projects and permissions you choose.
          </p>
        </EmptyState>
      )}
      {ready && list.length > 0 && <AgentTable agents={list} projects={details} onAction={setDialog} />}

      {dialog?.kind === "add" && projects.data && (
        <AgentForm
          projects={projects.data}
          busy={create.isPending}
          error={create.error ? errorText(create.error) : null}
          onSubmit={(values) => void add(values)}
          onClose={() => {
            create.reset();
            close();
          }}
        />
      )}
      {dialog?.kind === "edit" && projects.data && (
        <AgentForm
          projects={projects.data}
          agent={dialog.agent}
          busy={update.isPending}
          error={update.error ? errorText(update.error) : null}
          onSubmit={(values) => void save(dialog.agent, values)}
          onReplaceKey={dialog.agent.client ? undefined : () => setDialog({ kind: "rotate", agent: dialog.agent })}
          onClose={() => {
            update.reset();
            close();
          }}
        />
      )}
      {dialog?.kind === "key" && <KeyModal agentName={dialog.name} secret={dialog.secret} onClose={close} />}
      {dialog?.kind === "rotate" && (
        <ConfirmDialog
          title={`Replace the key for ${dialog.agent.name}?`}
          confirmLabel="Replace key"
          busy={rotate.isPending}
          error={rotate.error ? errorText(rotate.error) : null}
          onCancel={() => {
            rotate.reset();
            close();
          }}
          onConfirm={() => replaceKey(dialog.agent)}
        >
          The current key stops working at once. Kite shows the new key once; put it in the agent’s configuration.
        </ConfirmDialog>
      )}
      {dialog?.kind === "revoke" && (
        <ConfirmDialog
          danger
          title={dialog.agent.client ? `Disconnect ${dialog.agent.name}?` : `Revoke ${dialog.agent.name}?`}
          confirmLabel={dialog.agent.client ? "Disconnect" : "Revoke"}
          busy={revoke.isPending}
          error={revoke.error ? errorText(revoke.error) : null}
          onCancel={() => {
            revoke.reset();
            close();
          }}
          onConfirm={async () => {
            await revoke.mutateAsync(dialog.agent.id);
            notify(`${dialog.agent.name} ${dialog.agent.client ? "disconnected" : "revoked"}`);
            close();
          }}
        >
          {dialog.agent.client
            ? "Its access stops at once, tokens included. To use it again, connect it again from the app; that adds a new entry. Its drafts and sent mail stay."
            : "Its key stops working at once and cannot be replaced; to connect it again, add a new agent. Its drafts and sent mail stay."}
        </ConfirmDialog>
      )}
      {dialog?.kind === "delete" && (
        <ConfirmDialog
          danger
          title={`Delete ${dialog.agent.name}?`}
          confirmLabel="Delete agent"
          busy={remove.isPending}
          error={remove.error ? errorText(remove.error) : null}
          onCancel={() => {
            remove.reset();
            close();
          }}
          onConfirm={async () => {
            await remove.mutateAsync(dialog.agent.id);
            notify(`${dialog.agent.name} deleted`);
            close();
          }}
        >
          {dialog.agent.client ? "Its access stops at once." : "Its key stops working at once."} Mail it already sent and drafts it
          left stay where they are. This can’t be undone.
        </ConfirmDialog>
      )}
    </div>
  );
}

function AgentTable({ agents, projects, onAction }: { agents: AgentView[]; projects: ProjectDetail[]; onAction: (dialog: Dialog) => void }) {
  const colorOf = (projectId: string) => projects.find((project) => project.id === projectId)?.color ?? "var(--c-muted)";
  return (
    <div className="table-wrap">
      <table className="table table-stack agents-table">
        <thead>
          <tr>
            <th scope="col" className="w-18">
              Agent
            </th>
            <th scope="col" className="w-14">
              Gets in with
            </th>
            <th scope="col">Projects and permissions</th>
            <th scope="col" className="w-14">
              Last used
            </th>
            <th scope="col" className="w-10">
              <span className="visually-hidden">Actions</span>
            </th>
          </tr>
        </thead>
        <tbody>
          {agents.map((agent) => {
            const items: MenuItem[] = [{ label: "Edit", onSelect: () => onAction({ kind: "edit", agent }) }];
            const app = !!agent.client;
            if (!agent.revoked_at) {
              if (!app) items.push({ label: "Replace key", onSelect: () => onAction({ kind: "rotate", agent }) });
              items.push({ label: app ? "Disconnect" : "Revoke", danger: true, onSelect: () => onAction({ kind: "revoke", agent }) });
            }
            items.push({ label: "Delete", danger: true, onSelect: () => onAction({ kind: "delete", agent }) });
            return (
              <tr key={agent.id}>
                <th scope="row" className="strong">
                  <span className="stack-tight">
                    <span>{agent.name}</span>
                    {app && agent.client ? (
                      <span className="muted small agent-client">
                        {agent.client.verified_domain ? `${agent.client.name} · ${agent.client.verified_domain}` : agent.client.name}
                        {" · connected "}
                        {longDate(agent.created_at)}
                      </span>
                    ) : (
                      <span className="mono muted small" title="The key's last four characters">
                        kite_…{agent.key_hint}
                      </span>
                    )}
                    {agent.revoked_at && (
                      <span>
                        <Chip tone="danger">{app ? "Disconnected" : "Revoked"}</Chip>
                      </span>
                    )}
                    {app && !agent.revoked_at && agent.connected === false && (
                      <span title="The app no longer holds access: it signed out, or its access expired. Connect it again from the app.">
                        <Chip>Not connected</Chip>
                      </span>
                    )}
                  </span>
                </th>
                <td>{KIND_LABEL[agent.kind]}</td>
                <td>
                  {agent.grants.length ? (
                    <ul className="plain-list grant-list">
                      {agent.grants.map((grant) => (
                        <li key={grant.project_id}>
                          <ProjectLabel color={colorOf(grant.project_id)}>{grant.project_name}</ProjectLabel>
                          {grantSummary(grant.permissions, senderNames(grant, projects)).map((line) => (
                            <span key={line} className="grant-line">
                              {line}
                            </span>
                          ))}
                        </li>
                      ))}
                    </ul>
                  ) : (
                    <span className="muted">No projects yet</span>
                  )}
                </td>
                <td className="muted">
                  <span className="table-stack-label">Last used </span>
                  {agent.last_used_at ? longDate(agent.last_used_at) : "Never"}
                </td>
                <td className="align-end">
                  <Menu label={`More actions for ${agent.name}`} items={items} />
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}
