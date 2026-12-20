import { type FormEvent, useEffect, useId, useMemo, useState } from "react";
import { useNavigate } from "react-router";
import {
  useCreateTemplate,
  useDeleteTemplate,
  useProject,
  useProjects,
  useSendMessage,
  useTemplate,
  useTemplatePreview,
  useTemplates,
  useUpdateTemplate,
} from "../../api/hooks";
import { ApiRequestError } from "../../api/client";
import type { Template } from "../../api/types";
import { Banner } from "../../components/Banner";
import { Button } from "../../components/Button";
import { ConfirmDialog } from "../../components/ConfirmDialog";
import { FieldShell, SelectField, TextField } from "../../components/Field";
import { Menu } from "../../components/Menu";
import { MessageFrame } from "../../components/MessageFrame";
import { Skeleton } from "../../components/Spinner";
import { useToast } from "../../components/Toast";
import { errorText, isNotFound } from "../../lib/errors";
import { addressLabel } from "../../lib/format";
import { useDebounced } from "../../lib/useDebounced";
import { variablesIn } from "../../lib/templateVars";
import { useOwner } from "../../shell/AuthGate";
import { PageHeader } from "../../shell/PageHeader";
import { nameProblem } from "./NewTemplateModal";

type EditorProps = { mode: "edit"; projectId: string; templateId: string } | { mode: "new"; projectId: string; initialName: string };

/** Loads the template (edit) or starts blank (new), then hands over to the form. */
export function TemplateEditor(props: EditorProps) {
  const template = useTemplate(props.mode === "edit" ? props.projectId : undefined, props.mode === "edit" ? props.templateId : undefined);
  if (props.mode === "new") return <EditorForm projectId={props.projectId} initialName={props.initialName} />;
  if (template.isPending) {
    return (
      <div className="detail">
        <Skeleton lines={8} label="Loading template" />
      </div>
    );
  }
  if (template.isError) {
    return (
      <div className="detail">
        <PageHeader title="Template" back={{ to: "/templates", label: "Back to Templates" }} level="page" />
        <Banner actions={isNotFound(template.error) ? undefined : <Button onClick={() => void template.refetch()}>Try again</Button>}>
          {isNotFound(template.error) ? "This template does not exist any more." : errorText(template.error)}
        </Banner>
      </div>
    );
  }
  return <EditorForm key={template.data.updated_at} projectId={props.projectId} template={template.data} />;
}

interface Draft {
  name: string;
  subject: string;
  html: string;
  text: string;
  default_sender: string;
  samples: Record<string, string>;
}

const fromTemplate = (template: Template | undefined, name = ""): Draft => ({
  name: template?.name ?? name,
  subject: template?.subject ?? "",
  html: template?.html ?? "",
  text: template?.text ?? "",
  default_sender: template?.default_sender ?? "",
  samples: { ...(template?.samples ?? {}) },
});

/** Samples for the variables in use, empty ones left out. */
function samplesFor(variables: string[], samples: Record<string, string>): Record<string, string> {
  const result: Record<string, string> = {};
  for (const name of variables) {
    const value = samples[name]?.trim();
    if (value) result[name] = value;
  }
  return result;
}

function EditorForm({
  projectId: initialProjectId,
  template,
  initialName,
}: {
  projectId: string;
  template?: Template;
  initialName?: string;
}) {
  const isNew = !template;
  const [draft, setDraft] = useState<Draft>(() => fromTemplate(template, initialName));
  const [projectId, setProjectId] = useState(initialProjectId);
  const [bodyMode, setBodyMode] = useState<"html" | "text">(template && !template.html && template.text ? "text" : "html");
  const [phoneView, setPhoneView] = useState<"edit" | "preview">("edit");
  const [confirmDelete, setConfirmDelete] = useState(false);
  const saved = useMemo(() => fromTemplate(template, initialName), [template, initialName]);
  const formId = useId();

  const projects = useProjects();
  const project = useProject(projectId || undefined);
  const templates = useTemplates();
  const create = useCreateTemplate();
  const update = useUpdateTemplate(projectId, template?.id ?? "");
  const remove = useDeleteTemplate();
  const notify = useToast();
  const navigate = useNavigate();

  const variables = useMemo(() => variablesIn(draft.subject, draft.html, draft.text), [draft.subject, draft.html, draft.text]);
  const dirty =
    isNew ||
    JSON.stringify({ ...draft, samples: samplesFor(variables, draft.samples) }) !==
      JSON.stringify({ ...saved, samples: samplesFor(template?.variables ?? [], saved.samples) });
  const renamed = !isNew && draft.name.trim() !== template.name;
  const problem = nameProblem(draft.name.trim(), projectId, templates.data ?? [], template?.id);
  const senders = (project.data?.addresses ?? []).filter((address) => address.can_send === 1 && address.local_part !== "*");
  const saveError = create.error ?? update.error;

  // Warn before leaving the page with unsaved edits (closing the tab or reloading).
  useEffect(() => {
    if (!dirty || isNew) return;
    const onBeforeUnload = (event: BeforeUnloadEvent) => event.preventDefault();
    window.addEventListener("beforeunload", onBeforeUnload);
    return () => window.removeEventListener("beforeunload", onBeforeUnload);
  }, [dirty, isNew]);

  const set = <K extends keyof Draft>(key: K, value: Draft[K]) => setDraft((current) => ({ ...current, [key]: value }));

  async function save(event?: FormEvent) {
    event?.preventDefault();
    const body = {
      name: draft.name.trim(),
      subject: draft.subject,
      html: draft.html,
      text: draft.text,
      default_sender: draft.default_sender || null,
      samples: samplesFor(variables, draft.samples),
    };
    if (isNew) {
      const created = await create.mutateAsync({ projectId, body });
      notify(`Template ${created.name} created`);
      navigate(`/templates/${created.project_id}/${created.id}`, { replace: true });
    } else {
      await update.mutateAsync(body);
      notify("Template saved");
    }
  }

  async function duplicate() {
    if (!template) return;
    const taken = new Set((templates.data ?? []).filter((item) => item.project_id === projectId).map((item) => item.name));
    let name = `${template.name}-copy`.slice(0, 64);
    for (let n = 2; taken.has(name); n += 1) name = `${template.name}-copy-${n}`.slice(0, 64);
    try {
      const copy = await create.mutateAsync({
        projectId,
        body: {
          name,
          subject: template.subject,
          html: template.html,
          text: template.text,
          default_sender: template.default_sender,
          samples: template.samples,
        },
      });
      notify(`Duplicated as ${copy.name}`);
      navigate(`/templates/${copy.project_id}/${copy.id}`);
    } catch (error) {
      notify(errorText(error), "error");
    }
  }

  const title = draft.name.trim() || "New template";

  return (
    <div className="editor" data-phone-view={phoneView}>
      <form id={formId} className="editor-form" onSubmit={(event) => void save(event).catch(() => {})} aria-label={`Template ${title}`}>
        <PageHeader
          level="page"
          back={{ to: "/templates", label: "Back to Templates" }}
          title={title}
          titleClassName="mono"
          actions={
            <>
              {!isNew && (
                <Button onClick={() => void duplicate()} disabled={create.isPending}>
                  Duplicate
                </Button>
              )}
              <Button
                variant="filled"
                type="submit"
                busy={create.isPending || update.isPending}
                disabled={!dirty || !!problem || !draft.name.trim() || !projectId}
              >
                Save
              </Button>
              {!isNew && (
                <Menu
                  label={`More actions for ${template.name}`}
                  items={[{ label: "Delete", danger: true, onSelect: () => setConfirmDelete(true) }]}
                />
              )}
            </>
          }
        />
        <div role="group" aria-label="Show" className="segmented segmented-full phone-only">
          <button type="button" aria-pressed={phoneView === "edit"} onClick={() => setPhoneView("edit")}>
            Edit
          </button>
          <button type="button" aria-pressed={phoneView === "preview"} onClick={() => setPhoneView("preview")}>
            Preview
          </button>
        </div>
        {saveError && <Banner>{errorText(saveError)}</Banner>}

        <div className="editor-fields">
          <div className="grid-auto">
            <TextField
              label="Name, used by agents and the API"
              mono
              value={draft.name}
              onChange={(event) => set("name", event.target.value)}
              error={problem}
              autoComplete="off"
              spellCheck={false}
            />
            <SelectField
              label="Project"
              value={projectId}
              onChange={(event) => {
                setProjectId(event.target.value);
                set("default_sender", "");
              }}
              disabled={!isNew}
              hint={isNew ? undefined : "A template stays in its project."}
            >
              {(projects.data ?? []).map((item) => (
                <option key={item.id} value={item.id}>
                  {item.name}
                </option>
              ))}
            </SelectField>
            <SelectField
              label="Default sender"
              mono
              value={draft.default_sender}
              onChange={(event) => set("default_sender", event.target.value)}
            >
              <option value="">None</option>
              {draft.default_sender &&
                !senders.some((address) => addressLabel(address.local_part, project.data?.domain ?? "") === draft.default_sender) && (
                  <option value={draft.default_sender}>{draft.default_sender}</option>
                )}
              {senders.map((address) => {
                const value = addressLabel(address.local_part, project.data?.domain ?? "");
                return (
                  <option key={address.id} value={value}>
                    {value}
                  </option>
                );
              })}
            </SelectField>
          </div>
          {renamed && (
            <Banner tone="warning" title="Renaming this template">
              Agents that use the old name, <span className="mono">{template.name}</span>, will get an error until they use the new one.
            </Banner>
          )}
          <TextField
            label="Subject"
            value={draft.subject}
            onChange={(event) => set("subject", event.target.value)}
            placeholder="Your receipt for {{month}}"
          />

          <FieldShell
            label={bodyMode === "html" ? "Body, HTML" : "Body, plain text"}
            className="editor-body"
            hint={
              bodyMode === "html"
                ? draft.text.trim()
                  ? "A plain-text version is sent alongside. Switch to Plain text to see it."
                  : "The plain-text version is made from this HTML. Switch to Plain text to adjust it."
                : "Sent alongside the HTML. Leave it empty to let Kite make it from the HTML."
            }
          >
            {({ id, describedBy }) => (
              <>
                <div role="group" aria-label="Body format" className="segmented editor-body-switch">
                  <button type="button" aria-pressed={bodyMode === "html"} onClick={() => setBodyMode("html")}>
                    HTML
                  </button>
                  <button type="button" aria-pressed={bodyMode === "text"} onClick={() => setBodyMode("text")}>
                    Plain text
                  </button>
                </div>
                <textarea
                  id={id}
                  aria-describedby={describedBy}
                  className="control control-area mono code"
                  spellCheck={bodyMode === "text"}
                  value={bodyMode === "html" ? draft.html : draft.text}
                  onChange={(event) => set(bodyMode, event.target.value)}
                  placeholder={bodyMode === "html" ? "<p>Hi {{name}},</p>" : "Hi {{name}},"}
                />
              </>
            )}
          </FieldShell>
        </div>
      </form>

      <Preview
        projectId={projectId}
        template={template}
        dirty={dirty}
        content={{ subject: draft.subject, html: draft.html, text: draft.text }}
        defaultSender={draft.default_sender}
        variables={variables}
        samples={draft.samples}
        onSample={(name, value) => set("samples", { ...draft.samples, [name]: value })}
      />

      {confirmDelete && template && (
        <ConfirmDialog
          danger
          title={`Delete the ${template.name} template?`}
          confirmLabel="Delete template"
          busy={remove.isPending}
          error={remove.error ? errorText(remove.error) : null}
          onCancel={() => setConfirmDelete(false)}
          onConfirm={async () => {
            await remove.mutateAsync({ projectId, id: template.id });
            notify(`Template ${template.name} deleted`);
            navigate("/templates");
          }}
        >
          Agents that send or draft with <span className="mono">{template.name}</span> will get an error. Mail already sent with it is kept.
          This can’t be undone.
        </ConfirmDialog>
      )}
    </div>
  );
}

interface PreviewProps {
  projectId: string;
  template: Template | undefined;
  /** Any unsaved change: blocks Send test, which sends the saved template. */
  dirty: boolean;
  /** Subject and bodies as typed, saved or not: the preview renders these. */
  content: { subject: string; html: string; text: string };
  defaultSender: string;
  variables: string[];
  samples: Record<string, string>;
  onSample: (name: string, value: string) => void;
}

/**
 * Sample values and the rendered preview. The preview endpoint renders the content as typed, so
 * unsaved edits show at once (debounced); nothing is stored until Save.
 */
function Preview({ projectId, template, dirty, content, defaultSender, variables, samples, onSample }: PreviewProps) {
  const owner = useOwner();
  const values = useMemo(() => samplesFor(variables, samples), [variables, samples]);
  const request = useDebounced(
    useMemo(
      () =>
        projectId && content.subject.trim() && (content.html.trim() || content.text.trim())
          ? { project_id: projectId, ...content, samples: values, use_samples: true }
          : null,
      [projectId, content.subject, content.html, content.text, values],
    ),
    400,
  );
  const rendered = useTemplatePreview(request);
  const send = useSendMessage();
  const notify = useToast();
  const [sendError, setSendError] = useState<string | null>(null);
  const missing = rendered.error instanceof ApiRequestError && rendered.error.code === "missing_variables";

  async function sendTest() {
    if (!template?.default_sender) return;
    setSendError(null);
    try {
      const result = await send.mutateAsync({
        mode: "send",
        project_id: projectId,
        template_id: template.id,
        from: template.default_sender,
        to: [owner.email],
        variables: { ...template.samples, ...values },
      });
      if (result.sent) notify(`Test sent to ${owner.email}`);
      else setSendError(result.error?.message ?? result.message.error ?? "Cloudflare did not accept the message.");
      if (result.warnings.length) notify(result.warnings.join(" "));
    } catch (error) {
      setSendError(errorText(error));
    }
  }

  const testBlocked = !template
    ? "Save the template first."
    : dirty
      ? "Save your changes first."
      : !template.default_sender
        ? "Choose a default sender and save."
        : null;

  return (
    <aside className="editor-aside" aria-label="Variables and preview">
      <section className="stack">
        <h2 className="aside-title">Variables</h2>
        {variables.length ? (
          <>
            <p className="muted small">Found in the subject and body. Sample values fill the preview and tell agents what to pass.</p>
            <div className="grid-vars">
              {variables.map((name) => (
                <TextField
                  key={name}
                  label={<span className="mono">{name}</span>}
                  value={samples[name] ?? ""}
                  onChange={(event) => onSample(name, event.target.value)}
                />
              ))}
            </div>
          </>
        ) : (
          <p className="muted small">
            None yet. Write <span className="mono var">{"{{name}}"}</span> in the subject or body to add one.
          </p>
        )}
      </section>

      <section className="stack">
        <h2 className="aside-title">Preview</h2>
        {!request ? (
          <p className="muted small">Write a subject and a body to see a preview.</p>
        ) : (
          <>
            {rendered.isPending && <Skeleton lines={4} label="Rendering preview" />}
            {rendered.isError && (
              <Banner tone={missing ? "warning" : "error"}>
                {missing ? "Give every variable a sample value to see the preview." : errorText(rendered.error)}
              </Banner>
            )}
            {rendered.data && (
              <div className="preview">
                <div className="preview-head">
                  {defaultSender && (
                    <span className="small">
                      <span className="muted">From</span> <span className="mono">{defaultSender}</span>
                    </span>
                  )}
                  <span className="preview-subject">{rendered.data.subject}</span>
                </div>
                <MessageFrame html={rendered.data.html} text={rendered.data.text} title="Rendered template" size="fixed" />
              </div>
            )}
          </>
        )}
      </section>

      <div className="aside-foot">
        {sendError && (
          <Banner title="The test was not sent">
            <p>{sendError}</p>
          </Banner>
        )}
        <div className="cluster justify-end">
          <span className="muted small">
            {testBlocked ?? (
              <>
                Goes to <span className="mono">{owner.email}</span>
              </>
            )}
          </span>
          <Button onClick={() => void sendTest()} busy={send.isPending} disabled={!!testBlocked}>
            Send test to me
          </Button>
        </div>
      </div>
    </aside>
  );
}
