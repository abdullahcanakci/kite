import { type FormEvent, useMemo, useState } from "react";
import { useLocation, useNavigate, useParams } from "react-router";
import { useMessage, useProjectDetails } from "../../api/hooks";
import type { MessageDetail, MessageSummary, Template } from "../../api/types";
import { Banner } from "../../components/Banner";
import { Button } from "../../components/Button";
import { TextAreaField } from "../../components/Field";
import { IconButton } from "../../components/IconButton";
import { ExpandIcon } from "../../components/Icons";
import { Skeleton } from "../../components/Spinner";
import { useToast } from "../../components/Toast";
import { errorText, isNotFound } from "../../lib/errors";
import { replySubject, type Sender, sendersOf } from "../../lib/senders";
import { PageHeader } from "../../shell/PageHeader";
import { ComposePage, useDirty, useLeaveWarning } from "./ComposePage";
import { type ComposeValues, composeProblem, emptyValues, useSendFlow } from "./composer";
import { BounceWarning, SendFailedBanner, SendWarnings, SenderSelect, TemplateButton, TemplatePill, VariablesRow } from "./parts";
import { TemplatePicker } from "./TemplatePicker";

/** Router state that carries a reply between the inline box and the enlarged page. */
interface ReplyState {
  reply?: ComposeValues;
}

const replyFromState = (state: unknown, messageId: string): ComposeValues | undefined => {
  const reply = (state as ReplyState | null)?.reply;
  return reply && reply.inReplyTo === messageId ? reply : undefined;
};

/** The project's senders, for "Reply as". */
export function useReplySenders(projectId: string | undefined) {
  const projects = useProjectDetails();
  const senders = useMemo(() => sendersOf((projects.data ?? []).filter((project) => project.id === projectId)), [projects.data, projectId]);
  return { projects, senders };
}

/** A reply starts from the address the mail came to, back to whoever wrote it. */
export function replyValues(original: MessageSummary, senders: Sender[]): ComposeValues {
  const outbound = original.direction === "out";
  const cameTo = [original.envelope_to, ...original.to_addrs].filter((address): address is string => !!address);
  const from = outbound
    ? original.from_addr
    : (senders.find((sender) => cameTo.some((address) => address.toLowerCase() === sender.address))?.address ?? senders[0]?.address ?? "");
  return emptyValues({
    from,
    to: outbound ? original.to_addrs.join(", ") : original.from_addr,
    subject: replySubject(original.subject),
    inReplyTo: original.id,
  });
}

/**
 * The reply box under a message in the reading pane. Enlarge opens the full-screen reply with
 * what was written; Shrink there comes back here with it.
 */
export function InlineReply({ message }: { message: MessageDetail }) {
  const location = useLocation();
  const navigate = useNavigate();
  const notify = useToast();
  const { projects, senders } = useReplySenders(message.project_id);
  const restored = replyFromState(location.state, message.id);

  if (projects.isPending) return <Skeleton lines={3} label="Loading reply" />;
  if (projects.isError) return <Banner actions={<Button onClick={projects.refetch}>Try again</Button>}>{errorText(projects.error)}</Banner>;
  if (!senders.length) {
    return <p className="muted small">No address of this project can send, so you cannot reply from Kite yet. Turn on sending under Projects.</p>;
  }
  return (
    <InlineReplyForm
      key={message.id}
      message={message}
      senders={senders}
      initial={restored ?? replyValues(message, senders)}
      onEnlarge={(values) => navigate(`/inbox/${message.id}/reply${location.search}`, { state: { reply: values } satisfies ReplyState })}
      onSent={(warnings) => {
        notify(warnings.length ? `Reply sent. ${warnings.join(" ")}` : "Reply sent");
        navigate(`/inbox/${message.id}${location.search}`, { replace: true, state: null });
      }}
    />
  );
}

function InlineReplyForm({
  message,
  senders,
  initial,
  onEnlarge,
  onSent,
}: {
  message: MessageDetail;
  senders: Sender[];
  initial: ComposeValues;
  onEnlarge: (values: ComposeValues) => void;
  onSent: (warnings: string[]) => void;
}) {
  const [values, setValues] = useState(initial);
  const [picking, setPicking] = useState(false);
  const flow = useSendFlow(values, message.project_id);
  const sender = senders.find((item) => item.address === values.from);
  const project = senders[0]!.project;
  const problem = composeProblem(values, sender);
  const set = (patch: Partial<ComposeValues>) => setValues((current) => ({ ...current, ...patch }));
  useLeaveWarning(useDirty(values, initial));

  async function submit(event: FormEvent) {
    event.preventDefault();
    const outcome = await flow.sendNow();
    if (outcome.kind === "sent") {
      setValues(replyValues(message, senders));
      onSent(outcome.result.warnings);
    }
  }

  function pickTemplate(template: Template) {
    const variables: Record<string, string> = {};
    for (const name of template.variables) variables[name] = values.variables[name] ?? "";
    set({ template, variables });
    setPicking(false);
  }

  return (
    <form className="reply-box" aria-label="Reply" onSubmit={(event) => void submit(event)} noValidate>
      <div className="reply-box-top">
        <SenderSelect label="Reply as" compact senders={senders} value={values.from} onChange={(from) => set({ from })} />
        <IconButton label="Enlarge reply" className="reply-box-enlarge" onClick={() => onEnlarge(values)}>
          <ExpandIcon />
        </IconButton>
      </div>
      <BounceWarning projectId={message.project_id} to={values.to} />
      {values.template ? (
        <>
          <VariablesRow
            template={values.template}
            values={values.variables}
            onChange={(name, value) => set({ variables: { ...values.variables, [name]: value } })}
          />
          <p className="muted small">
            The message comes from the <span className="mono">{values.template.name}</span> template. Enlarge to see the preview.
          </p>
        </>
      ) : (
        <TextAreaField
          label="Your reply"
          rows={6}
          placeholder="Write a reply"
          value={values.text}
          onChange={(event) => set({ text: event.target.value })}
        />
      )}
      {flow.failure && <SendFailedBanner failure={flow.failure} changed={!flow.willRetry} />}
      {flow.error && <Banner title="Not sent">{flow.error}</Banner>}
      <SendWarnings warnings={flow.warnings} />
      <div className="reply-box-foot">
        <TemplateButton template={values.template} onClick={() => setPicking(true)} />
        {values.template && <TemplatePill template={values.template} onRemove={() => set({ template: null, variables: {} })} />}
        <div className="cluster justify-end reply-box-send">
          {problem && (values.template || values.text.trim() !== "") && <span className="muted small">{problem}</span>}
          <Button variant="filled" type="submit" busy={flow.sending} disabled={!!problem}>
            {flow.willRetry ? "Try again" : "Send reply"}
          </Button>
        </div>
      </div>
      {picking && (
        <TemplatePicker
          projectId={project.id}
          projectName={project.name}
          current={values.template}
          onPick={pickTemplate}
          onClose={() => setPicking(false)}
        />
      )}
    </form>
  );
}

/** The enlarged reply (/inbox/:messageId/reply), and the reply page on a phone. */
export function ReplyScreen() {
  const { messageId = "" } = useParams();
  const location = useLocation();
  const message = useMessage(messageId);
  const { projects, senders } = useReplySenders(message.data?.project_id);
  const back = { to: `/inbox/${messageId}${location.search}`, label: "Back to message" };

  if (message.isPending || (message.isSuccess && projects.isPending)) {
    return (
      <div className="page">
        <PageHeader title="Reply" back={back} level="page" />
        <Skeleton lines={6} label="Loading" />
      </div>
    );
  }
  if (message.isError || projects.isError) {
    const error = message.error ?? projects.error;
    return (
      <div className="page">
        <PageHeader title="Reply" back={back} level="page" />
        <Banner>{isNotFound(error) ? "This message does not exist any more." : errorText(error)}</Banner>
      </div>
    );
  }
  if (!senders.length) {
    return (
      <div className="page">
        <PageHeader title="Reply" back={back} level="page" />
        <Banner tone="warning">No address of this project can send, so you cannot reply from Kite yet. Turn on sending under Projects.</Banner>
      </div>
    );
  }
  const initial = replyFromState(location.state, messageId) ?? replyValues(message.data, senders);
  return <EnlargedReply key={messageId} original={message.data} senders={senders} initial={initial} back={back} />;
}

function EnlargedReply({
  original,
  senders,
  initial,
  back,
}: {
  original: MessageDetail;
  senders: Sender[];
  initial: ComposeValues;
  back: { to: string; label: string };
}) {
  const [values, setValues] = useState(initial);
  const flow = useSendFlow(values, original.project_id);
  const navigate = useNavigate();
  const notify = useToast();
  const dirty = useDirty(values, replyValues(original, senders));
  useLeaveWarning(dirty);

  async function send() {
    const outcome = await flow.sendNow();
    if (outcome.kind !== "sent") return;
    notify(outcome.result.warnings.length ? `Reply sent. ${outcome.result.warnings.join(" ")}` : "Reply sent");
    navigate(back.to, { replace: true, state: null });
  }

  async function saveDraft() {
    const result = await flow.saveDraft();
    if (!result) return;
    notify("Draft saved");
    navigate(`/drafts/${result.message.id}/edit`, { replace: true });
  }

  return (
    <ComposePage
      title="Reply"
      back={back}
      values={values}
      onChange={setValues}
      senders={senders}
      fromLabel="Reply as"
      replyTo={original}
      onShrink={() => navigate(back.to, { replace: true, state: { reply: values } satisfies ReplyState })}
      onSubmit={() => void send()}
      status={
        <>
          {flow.failure && <SendFailedBanner failure={flow.failure} changed={!flow.willRetry} />}
          {flow.error && <Banner title="Not sent">{flow.error}</Banner>}
          <SendWarnings warnings={flow.warnings} />
        </>
      }
      actions={(problem) => (
        <>
          <Button onClick={() => void saveDraft()} busy={flow.saving} disabled={!!problem || flow.sending}>
            Save draft
          </Button>
          <Button variant="filled" type="submit" busy={flow.sending} disabled={!!problem || flow.saving}>
            {flow.willRetry ? "Try again" : "Send reply"}
          </Button>
        </>
      )}
    />
  );
}
