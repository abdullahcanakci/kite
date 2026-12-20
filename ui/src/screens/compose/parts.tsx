import { useMemo } from "react";
import { Link } from "react-router";
import { useBounced, useRenderedTemplate } from "../../api/hooks";
import type { MessageSummary, Template } from "../../api/types";
import { Banner } from "../../components/Banner";
import { Button } from "../../components/Button";
import { SelectField } from "../../components/Field";
import { CloseIcon } from "../../components/Icons";
import { MessageFrame } from "../../components/MessageFrame";
import { ProjectDot } from "../../components/ProjectDot";
import { Skeleton } from "../../components/Spinner";
import { errorText } from "../../lib/errors";
import { longDate } from "../../lib/format";
import { type Sender, splitAddresses } from "../../lib/senders";
import { useDebounced } from "../../lib/useDebounced";
import { type ComposeValues, isMissingVariables, type SendFailure } from "./composer";

/** The chosen template as a pill; the X goes back to writing free-form. */
export function TemplatePill({ template, onRemove }: { template: Template; onRemove: () => void }) {
  return (
    <span className="template-pill">
      <span className="mono">{template.name}</span>
      <button type="button" className="template-pill-x" aria-label={`Remove template ${template.name}`} title="Remove template" onClick={onRemove}>
        <CloseIcon size={10} />
      </button>
    </span>
  );
}

/** "Select template", or "Replace template" once one is chosen. */
export function TemplateButton({ template, onClick, disabled }: { template: Template | null; onClick: () => void; disabled?: boolean }) {
  return (
    <Button onClick={onClick} disabled={disabled}>
      {template ? "Replace template" : "Select template"}
    </Button>
  );
}

/** The slim row of template variables above the message. Every one is required by the API. */
export function VariablesRow({
  template,
  values,
  onChange,
}: {
  template: Template;
  values: Record<string, string>;
  onChange: (name: string, value: string) => void;
}) {
  if (!template.variables.length) return <p className="muted small">This template has no variables.</p>;
  return (
    <div role="group" aria-label="Template variables" className="vars-row">
      <span className="muted small vars-row-label">
        Variables <span className="visually-hidden">, all required</span>
      </span>
      {template.variables.map((name) => {
        const value = values[name] ?? "";
        return (
          <label key={name} className="var-field">
            <span className="mono muted var-field-name">
              {name}
              <span aria-hidden="true" className="var-required" title="Required">
                *
              </span>
            </span>
            <input
              value={value}
              onChange={(event) => onChange(name, event.target.value)}
              placeholder={template.samples[name] ?? ""}
              aria-required="true"
              aria-invalid={!value.trim() || undefined}
              size={Math.max(8, Math.min(24, (value || template.samples[name] || "").length + 2))}
            />
          </label>
        );
      })}
    </div>
  );
}

/** From / Reply as: the sending addresses, grouped by project when there are several. */
export function SenderSelect({
  label,
  senders,
  value,
  onChange,
  compact = false,
}: {
  label: string;
  senders: Sender[];
  value: string;
  onChange: (address: string) => void;
  compact?: boolean;
}) {
  const projects = [...new Map(senders.map((sender) => [sender.project.id, sender.project])).values()];
  const options =
    projects.length > 1
      ? projects.map((project) => (
          <optgroup key={project.id} label={project.name}>
            {senders
              .filter((sender) => sender.project.id === project.id)
              .map((sender) => (
                <option key={sender.addressId} value={sender.address}>
                  {sender.address}
                </option>
              ))}
          </optgroup>
        ))
      : senders.map((sender) => (
          <option key={sender.addressId} value={sender.address}>
            {sender.address}
          </option>
        ));
  const empty = senders.length === 0;
  return (
    <SelectField
      label={label}
      mono
      value={value}
      onChange={(event) => onChange(event.target.value)}
      disabled={empty}
      fieldClassName={compact ? "field-inline" : undefined}
      hint={empty ? "No address of this project can send yet. Turn on sending for one under Projects." : undefined}
    >
      {!value && <option value="">Choose an address</option>}
      {options}
    </SelectField>
  );
}

/** Who and what is being answered, above the reply. Text only: the preview is the API's extracted text. */
export function ReplyContext({ original, color }: { original: MessageSummary; color?: string }) {
  return (
    <section aria-label="Replying to" className="context-card" style={color ? { borderLeftColor: color } : undefined}>
      <div className="context-card-line small">
        <span>
          <span className="muted">Replying to</span> <span className="mono">{original.from_addr}</span>
        </span>
        <span className="muted">
          <time dateTime={original.created_at}>{longDate(original.created_at)}</time>
        </span>
      </div>
      <span className="strong">{original.subject || "(no subject)"}</span>
      {original.preview && <p className="muted small">{original.preview}</p>}
    </section>
  );
}

/** Warns about recipients that bounced before, while writing. The send itself is never blocked. */
export function BounceWarning({ projectId, to }: { projectId: string | undefined; to: string }) {
  const bounced = useBounced(projectId);
  const recipients = useMemo(() => new Set(splitAddresses(to).map((address) => address.toLowerCase())), [to]);
  const hits = (bounced.data ?? []).filter((entry) => recipients.has(entry.address.toLowerCase()));
  if (!hits.length) return null;
  return (
    <Banner tone="warning" title={hits.length === 1 ? "This address bounced before" : "These addresses bounced before"}>
      <ul className="plain-list">
        {hits.map((entry) => (
          <li key={entry.address}>
            <span className="mono">{entry.address}</span>
            {entry.reason ? `: ${entry.reason}` : ""}
          </li>
        ))}
      </ul>
      <p>The message may not arrive. You can still send it.</p>
    </Banner>
  );
}

/** What the API said after a send or save: recipients that bounced before, and the like. */
export function SendWarnings({ warnings }: { warnings: string[] }) {
  if (!warnings.length) return null;
  return (
    <Banner tone="warning" title="Kite warned about this message">
      <ul className="plain-list">
        {warnings.map((warning) => (
          <li key={warning}>{warning}</li>
        ))}
      </ul>
    </Banner>
  );
}

/** The "Send failed" board: what Cloudflare said, and that nothing on screen was lost. */
export function SendFailedBanner({ failure, changed }: { failure: SendFailure; changed: boolean }) {
  return (
    <Banner
      title="This message was not sent"
      actions={
        <Link className="btn btn-text" to={`/sent/${failure.messageId}`}>
          Open it in Sent
        </Link>
      }
    >
      <p>Cloudflare refused it: {failure.reason}</p>
      <p className="muted small">
        {changed
          ? "You changed the message since. Send goes out as a new message; the failed one stays in Sent."
          : "Everything you wrote is still here. Try again resends the same message, or change it first."}
      </p>
    </Banner>
  );
}

/** The "How it will arrive" column: the rendered template, or the text as written. */
export function ComposePreview({
  values,
  projectId,
  projectName,
  projectColor,
  subject,
}: {
  values: ComposeValues;
  projectId: string | undefined;
  projectName?: string;
  projectColor?: string;
  subject: string;
}) {
  // Empty fields are left out, so the preview shows the template's samples for them.
  const filled = useMemo(
    () => Object.fromEntries(Object.entries(values.variables).filter(([, value]) => value.trim() !== "")),
    [values.variables],
  );
  const variables = useDebounced(filled, 400);
  const rendered = useRenderedTemplate(projectId ?? "", values.template?.id, variables, values.template?.updated_at ?? "");
  const template = values.template;

  return (
    <aside className="editor-aside" aria-label="How it will arrive">
      <h2 className="aside-title">Preview</h2>
      <div className="preview">
        <div className="preview-head small">
          <span>
            <span className="muted">From</span> <span className="mono">{values.from || "…"}</span>
          </span>
          <span>
            <span className="muted">To</span> <span className="mono">{splitAddresses(values.to).join(", ") || "…"}</span>
          </span>
          <span className="preview-subject">{template ? (rendered.data?.subject ?? template.subject) : subject || "(no subject)"}</span>
        </div>
        {template ? (
          <>
            {rendered.isPending && <Skeleton lines={4} label="Rendering preview" />}
            {rendered.isError && (
              <Banner tone={isMissingVariables(rendered.error) ? "warning" : "error"}>
                {isMissingVariables(rendered.error) ? "Fill in every variable to see the preview." : errorText(rendered.error)}
              </Banner>
            )}
            {rendered.data && (
              <>
                <MessageFrame html={rendered.data.html} text={rendered.data.text} title="Preview of the message" size="fixed" />
                <p className="muted small">Empty variables show the template's sample values here.</p>
              </>
            )}
          </>
        ) : (
          <MessageFrame html={values.html} text={values.text} title="Preview of the message" size="fixed" />
        )}
      </div>
      {projectName && (
        <p className="muted small project-label">
          {projectColor && <ProjectDot color={projectColor} />}
          Sends from {projectName}
        </p>
      )}
    </aside>
  );
}
