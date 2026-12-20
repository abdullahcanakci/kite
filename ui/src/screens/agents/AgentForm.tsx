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
  /** Edit only: Replace key, in the footer's left corner. Not offered for a connected app, which has no key. */
  onReplaceKey?: () => void;
}

type AddKind = "claude" | "headless";

async function copy(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    return false;
  }
}

/**
 * Add an agent, or edit one: a name and per-project permissions. One layout for both, as approved.
 * Adding offers two kinds: a Claude app, which connects itself by URL and is approved in the browser
 * (no form here, just how to start), and a headless agent, which gets a key.
 */
export function AgentForm({ projects, agent, busy, error, onSubmit, onClose, onReplaceKey }: AgentFormProps) {
  const [name, setName] = useState(agent?.name ?? "");
  const [grants, setGrants] = useState<GrantDrafts>(() => grantDrafts(projects, agent?.grants));
  const [kind, setKind] = useState<AddKind>("claude");
  const formId = useId();
  const adding = !agent;
  const claude = adding && kind === "claude";

  function submit(event: FormEvent) {
    event.preventDefault();
    if (!name.trim()) return;
    onSubmit({ name: name.trim(), grants: grantRequests(grants) });
  }

  let description: string | undefined;
  if (adding && !claude) {
    description =
      "For a script or a server with nobody to sign in. Give the agent a name and limits. Kite creates its key when you save and shows it once. It can leave drafts for you to approve, send directly, or both.";
  } else if (agent?.client) {
    description = `Connected app “${agent.client.name}”, approved in the browser; access goes to ${agent.client.redirect_host}. Changes apply to its next request.`;
  }

  return (
    <Modal
      title={adding ? "Add an agent" : `Edit ${agent.name}`}
      onClose={onClose}
      width="wide"
      description={description}
      footer={
        claude ? (
          <Button variant="filled" onClick={onClose}>
            Done
          </Button>
        ) : (
          <>
            {onReplaceKey && !agent?.client && !agent?.revoked_at && (
              <Button className="modal-foot-start" onClick={onReplaceKey}>
                Replace key
              </Button>
            )}
            {!adding && <Button onClick={onClose}>Cancel</Button>}
            <Button variant="filled" type="submit" form={formId} busy={busy} disabled={!name.trim()}>
              {adding ? "Add agent" : "Save"}
            </Button>
          </>
        )
      }
    >
      {adding && (
        <div role="group" aria-label="Kind of agent" className="segmented add-kind">
          <button type="button" aria-pressed={kind === "claude"} onClick={() => setKind("claude")}>
            Claude app
          </button>
          <button type="button" aria-pressed={kind === "headless"} onClick={() => setKind("headless")}>
            Headless agent
          </button>
        </div>
      )}
      {claude ? (
        <ClaudeAppSteps />
      ) : (
        <form id={formId} className="stack" onSubmit={submit}>
          <TextField label="Name" value={name} onChange={(event) => setName(event.target.value)} autoComplete="off" maxLength={80} />
          <PermissionsEditor projects={projects} value={grants} onChange={setGrants} />
          {error && <Banner>{error}</Banner>}
        </form>
      )}
    </Modal>
  );
}

/** How to connect a Claude app: there is no key, only Kite's MCP address and an approval in the browser. */
function ClaudeAppSteps() {
  const url = `${window.location.origin}/mcp`;
  const [copied, setCopied] = useState<"ok" | "failed" | null>(null);
  return (
    <div className="stack">
      <div className="mcp-url">
        <span className="muted small">MCP server</span>
        <span className="mono mcp-url-value">{url}</span>
        <Button onClick={() => void copy(url).then((ok) => setCopied(ok ? "ok" : "failed"))}>Copy</Button>
      </div>
      <p className="muted">Add the address as an MCP server or connector. The app opens Kite in your browser, where you pick what it may reach.</p>
      <div className="stack-tight">
        <span className="field-label">claude.ai and Claude Desktop</span>
        <p className="small">In the connector settings choose Add custom connector, paste the address, and leave the OAuth client choice at its default.</p>
      </div>
      <div className="stack-tight">
        <span className="field-label">Claude Code</span>
        <pre className="code-block mono">{`claude mcp add --transport http kite \\\n  ${url}`}</pre>
        <p className="small">Then run /mcp in Claude Code and choose kite to sign in.</p>
      </div>
      <ol className="app-steps small">
        <li>The app asks to connect and your browser opens Kite, behind Cloudflare Access.</li>
        <li>You choose its projects and permissions and allow the connection.</li>
        <li>The app appears in this list, limited to that choice. You can change or disconnect it here.</li>
      </ol>
      <p className="small muted" role="status" aria-live="polite">
        {copied === "ok" && "Address copied."}
        {copied === "failed" && "The browser did not allow copying. Select the address and copy it by hand."}
      </p>
    </div>
  );
}
