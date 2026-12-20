import { type FormEvent, useId, useState } from "react";
import type { AgentView, ProjectDetail } from "../../api/types";
import { Banner } from "../../components/Banner";
import { Button } from "../../components/Button";
import { TextField } from "../../components/Field";
import { Modal } from "../../components/Modal";
import { type GrantDrafts, grantDrafts, grantRequests, PermissionsEditor } from "./permissions";

export interface AgentFormValues {
  name: string;
  grants: ReturnType<typeof grantRequests>;
}

interface AgentFormProps {
  projects: ProjectDetail[];
  /** Absent when adding. */
  agent?: AgentView;
  busy: boolean;
  error: string | null;
  onSubmit: (values: AgentFormValues) => void;
  onClose: () => void;
  /** Edit only: Replace key, in the footer's left corner. */
  onReplaceKey?: () => void;
}

/** Add an agent, or edit one: a name and per-project permissions. One layout for both, as approved. */
export function AgentForm({ projects, agent, busy, error, onSubmit, onClose, onReplaceKey }: AgentFormProps) {
  const [name, setName] = useState(agent?.name ?? "");
  const [grants, setGrants] = useState<GrantDrafts>(() => grantDrafts(projects, agent?.grants));
  const formId = useId();
  const adding = !agent;

  function submit(event: FormEvent) {
    event.preventDefault();
    if (!name.trim()) return;
    onSubmit({ name: name.trim(), grants: grantRequests(grants) });
  }

  return (
    <Modal
      title={adding ? "Add an agent" : `Edit ${agent.name}`}
      onClose={onClose}
      width="wide"
      description={
        adding
          ? "For a script or a server with nobody to sign in. Give the agent a name and limits. Kite creates its key when you save and shows it once. It can leave drafts for you to approve, send directly, or both."
          : undefined
      }
      footer={
        <>
          {onReplaceKey && !agent?.revoked_at && (
            <Button className="modal-foot-start" onClick={onReplaceKey}>
              Replace key
            </Button>
          )}
          {!adding && <Button onClick={onClose}>Cancel</Button>}
          <Button variant="filled" type="submit" form={formId} busy={busy} disabled={!name.trim()}>
            {adding ? "Add agent" : "Save"}
          </Button>
        </>
      }
    >
      <form id={formId} className="stack" onSubmit={submit}>
        <TextField label="Name" value={name} onChange={(event) => setName(event.target.value)} autoComplete="off" maxLength={80} />
        <PermissionsEditor projects={projects} value={grants} onChange={setGrants} />
        {error && <Banner>{error}</Banner>}
      </form>
    </Modal>
  );
}
