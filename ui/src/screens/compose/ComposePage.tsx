import { type FormEvent, type ReactNode, useEffect, useId, useMemo, useState } from "react";
import type { MessageSummary, Template } from "../../api/types";
import { Banner } from "../../components/Banner";
import { TextAreaField, TextField } from "../../components/Field";
import { IconButton } from "../../components/IconButton";
import { ShrinkIcon } from "../../components/Icons";
import type { Sender } from "../../lib/senders";
import { PageHeader } from "../../shell/PageHeader";
import { type ComposeValues, composeProblem } from "./composer";
import { BounceWarning, ComposePreview, ReplyContext, SenderSelect, TemplateButton, TemplatePill, VariablesRow } from "./parts";
import { TemplatePicker } from "./TemplatePicker";

export interface ComposePageProps {
  title: string;
  back: { to: string; label: string };
  values: ComposeValues;
  onChange: (values: ComposeValues) => void;
  /** The addresses the From field offers. A reply or a draft offers its own project's only. */
  senders: Sender[];
  /** "Reply as" for a reply, "From" otherwise. */
  fromLabel?: string;
  /** Shown above the fields: who and what is being answered. */
  replyTo?: MessageSummary;
  /** Back to the inline reply, keeping what was written. */
  onShrink?: () => void;
  /** Banners about the last send or save, above the actions. */
  status?: ReactNode;
  /** Left of the footer, e.g. Discard draft. */
  secondary?: ReactNode;
  /** The footer's text buttons and the one filled button, right-aligned. */
  actions: (problem: string | null) => ReactNode;
  onSubmit: () => void;
}

/**
 * The full-screen composer: fields on the left, how it will arrive on the right. On a phone the
 * preview is a second view behind an Edit / Preview switch, and the actions stick to the bottom.
 */
export function ComposePage(props: ComposePageProps) {
  const { values, onChange, senders, replyTo } = props;
  const [picking, setPicking] = useState(false);
  const [phoneView, setPhoneView] = useState<"edit" | "preview">("edit");
  const formId = useId();
  const sender = senders.find((item) => item.address === values.from);
  const project = sender?.project ?? senders[0]?.project;
  const problem = composeProblem(values, sender);
  const set = (patch: Partial<ComposeValues>) => onChange({ ...values, ...patch });

  function chooseFrom(address: string) {
    const next = senders.find((item) => item.address === address);
    // A template belongs to one project: another project's sender drops it.
    const keepTemplate = values.template && next && values.template.project_id === next.project.id;
    set({ from: address, ...(keepTemplate ? {} : { template: null, variables: {} }) });
  }

  function pickTemplate(template: Template) {
    const variables: Record<string, string> = {};
    for (const name of template.variables) variables[name] = values.variables[name] ?? "";
    const from = values.from || template.default_sender || "";
    set({ template, variables, from });
    setPicking(false);
  }

  function submit(event: FormEvent) {
    event.preventDefault();
    props.onSubmit();
  }

  return (
    <div className="editor compose" data-phone-view={phoneView}>
      <form id={formId} className="editor-form" onSubmit={submit} aria-label={props.title} noValidate>
        <PageHeader
          level="page"
          back={props.back}
          title={props.title}
          actions={
            <>
              {values.template && <TemplatePill template={values.template} onRemove={() => set({ template: null, variables: {} })} />}
              <TemplateButton template={values.template} onClick={() => setPicking(true)} disabled={!project} />
              {props.onShrink && (
                <IconButton label="Shrink back to the inbox" className="desktop-only-flex" onClick={props.onShrink}>
                  <ShrinkIcon />
                </IconButton>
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

        <div className="editor-fields">
          {replyTo && <ReplyContext original={replyTo} color={project?.color} />}
          <div className="grid-auto grid-wide">
            <SenderSelect label={props.fromLabel ?? "From"} senders={senders} value={values.from} onChange={chooseFrom} />
            <TextField
              label="To"
              mono
              type="text"
              inputMode="email"
              autoComplete="off"
              spellCheck={false}
              value={values.to}
              onChange={(event) => set({ to: event.target.value })}
              hint="Separate several addresses with commas."
            />
          </div>
          <BounceWarning projectId={project?.id} to={values.to} />
          {values.template ? (
            <>
              <VariablesRow
                template={values.template}
                values={values.variables}
                onChange={(name, value) => set({ variables: { ...values.variables, [name]: value } })}
              />
              <p className="muted small">
                The subject and message come from the <span className="mono">{values.template.name}</span> template; see the preview. Remove the
                template to write your own.
              </p>
            </>
          ) : (
            <>
              <TextField label="Subject" value={values.subject} onChange={(event) => set({ subject: event.target.value })} />
              {values.html && (
                <Banner tone="info">
                  This message also has an HTML version, shown in the preview. It is sent as it is unless you edit the text below; then only
                  your plain text is sent.
                </Banner>
              )}
              <TextAreaField
                label={replyTo ? "Your reply" : "Message"}
                fieldClassName="compose-body"
                rows={10}
                value={values.text}
                onChange={(event) => set({ text: event.target.value, html: "" })}
              />
            </>
          )}
        </div>

        {props.status}
        <div className="compose-foot">
          <div className="cluster">{props.secondary}</div>
          <div className="cluster justify-end">
            {problem && <span className="muted small compose-problem">{problem}</span>}
            {props.actions(problem)}
          </div>
        </div>
      </form>

      <ComposePreview
        values={values}
        projectId={project?.id}
        projectName={project?.name}
        projectColor={project?.color}
        subject={values.subject}
      />

      {picking && project && (
        <TemplatePicker
          projectId={project.id}
          projectName={project.name}
          current={values.template}
          onPick={pickTemplate}
          onClose={() => setPicking(false)}
        />
      )}
    </div>
  );
}

/** Warns before closing the tab with unsaved writing. */
export function useLeaveWarning(active: boolean) {
  useEffect(() => {
    if (!active) return;
    const onBeforeUnload = (event: BeforeUnloadEvent) => event.preventDefault();
    window.addEventListener("beforeunload", onBeforeUnload);
    return () => window.removeEventListener("beforeunload", onBeforeUnload);
  }, [active]);
}

/** True once the values differ from where they started. */
export function useDirty(values: ComposeValues, initial: ComposeValues): boolean {
  const start = useMemo(() => JSON.stringify(initial), [initial]);
  return JSON.stringify(values) !== start;
}
