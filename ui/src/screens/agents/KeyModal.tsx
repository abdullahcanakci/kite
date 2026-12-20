import { useState } from "react";
import { Button } from "../../components/Button";
import { Modal } from "../../components/Modal";

/** The environment variable the config snippet reads the key from. The snippet never holds the key. */
export const KEY_ENV = "KITE_API_KEY";

/** An MCP client config for this Kite, ready to paste. The key comes from the environment. */
export function mcpConfig(origin: string): string {
  return JSON.stringify(
    { mcpServers: { kite: { type: "http", url: `${origin}/mcp`, headers: { Authorization: `Bearer \${${KEY_ENV}}` } } } },
    null,
    2,
  );
}

async function copy(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    return false;
  }
}

/**
 * The key, shown once after Add agent or Replace key. It lives only in this modal's props: closing
 * the modal drops it, and it is never cached or shown again.
 */
export function KeyModal({ agentName, secret, onClose }: { agentName: string; secret: string; onClose: () => void }) {
  const [copied, setCopied] = useState<"key" | "config" | "failed" | null>(null);
  const config = mcpConfig(window.location.origin);

  return (
    <Modal
      title={`Key for ${agentName}`}
      onClose={onClose}
      description="This is the only time the key is shown. Copy it into the agent's configuration now; Kite keeps only a fingerprint. You can replace or revoke it later."
      footer={
        <>
          <Button
            className="modal-foot-start"
            onClick={() => void copy(config).then((ok) => setCopied(ok ? "config" : "failed"))}
          >
            Copy MCP config
          </Button>
          <Button variant="filled" onClick={onClose}>
            I’ve copied it
          </Button>
        </>
      }
    >
      <div className="key-box">
        <span className="mono key-value" aria-label="The agent's key">
          {secret}
        </span>
        <Button onClick={() => void copy(secret).then((ok) => setCopied(ok ? "key" : "failed"))}>Copy key</Button>
      </div>
      <div className="stack-tight">
        <span className="field-label">
          MCP config. Set <span className="mono">{KEY_ENV}</span> to the key where the agent runs.
        </span>
        <pre className="code-block mono">{config}</pre>
      </div>
      <p className="small muted" role="status" aria-live="polite">
        {copied === "key" && "Key copied."}
        {copied === "config" && "MCP config copied."}
        {copied === "failed" && "The browser did not allow copying. Select the text and copy it by hand."}
      </p>
    </Modal>
  );
}
