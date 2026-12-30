import { useMemo, useState } from "react";
import { Link, useNavigate, useSearchParams } from "react-router";
import { useMessage, useProjectDetails, useTemplate } from "../../api/hooks";
import type { MessageDetail, Template } from "../../api/types";
import { Banner } from "../../components/Banner";
import { Button } from "../../components/Button";
import { EmptyState } from "../../components/EmptyState";
import { Skeleton } from "../../components/Spinner";
import { useToast } from "../../components/Toast";
import { errorText, isNotFound } from "../../lib/errors";
import { type Sender, sendersOf } from "../../lib/senders";
import { PageHeader } from "../../shell/PageHeader";
import { ComposePage, useDirty, useLeaveWarning } from "./ComposePage";
import { type ComposeValues, emptyValues, useSendFlow } from "./composer";
import { SendFailedBanner, SendWarnings } from "./parts";

const BACK = { to: "/inbox", label: "Back to Inbox" };

/**
 * New message. `?project=<id>` starts from that project's first sender. `?copy=<id>` starts from a
 * sent message ("Send again"); with `&to=` empty it leaves the recipient for the owner to fill in.
 */
export function ComposeScreen() {
  const [params] = useSearchParams();
  const projects = useProjectDetails();
  const copyId = params.get("copy") ?? undefined;
  const copy = useMessage(copyId);
  const copyTemplate = useTemplate(copy.data?.template_id ? copy.data.project_id : undefined, copy.data?.template_id ?? undefined);
  // The copied message may be a reply to one that was deleted since: then there is nothing to answer.
  const answers = useMessage(copy.data?.in_reply_to ?? undefined);
  const senders = useMemo(() => sendersOf(projects.data ?? []), [projects.data]);

  if (projects.isPending || (copyId && (copy.isPending || (copy.data?.in_reply_to && answers.isPending) || (copy.data?.template_id && copyTemplate.isPending)))) {
    return (
      <div className="page">
        <PageHeader title="New message" back={BACK} level="page" />
        <Skeleton lines={6} label="Loading" />
      </div>
    );
  }
  const failed = projects.isError ? projects.error : copy.isError ? copy.error : null;
  if (failed) {
    return (
      <div className="page">
        <PageHeader title="New message" back={BACK} level="page" />
        <Banner actions={<Button onClick={() => (projects.isError ? projects.refetch() : void copy.refetch())}>Try again</Button>}>
          {errorText(failed)}
        </Banner>
      </div>
    );
  }
  if (!senders.length) {
    return (
      <div className="page">
        <PageHeader title="New message" back={BACK} level="page" />
        <EmptyState title="No address can send yet" action={<Link to="/projects">Open Projects</Link>}>
          <p>Kite sends as an address of one of your projects. Turn on sending for an address first.</p>
        </EmptyState>
      </div>
    );
  }

  const initial = copy.data
    ? fromSentMessage(isNotFound(answers.error) ? { ...copy.data, in_reply_to: null } : copy.data, copyTemplate.data ?? null, params.has("to") ? (params.get("to") ?? "") : undefined)
    : emptyValues({ from: (senders.find((sender) => sender.project.id === params.get("project")) ?? senders[0]!).address });
  return <NewMessage initial={initial} senders={senders} />;
}

/** "Send again": the same sender, recipients and content, as a new message. */
function fromSentMessage(message: MessageDetail, template: Template | null, to: string | undefined): ComposeValues {
  const variables: Record<string, string> = {};
  for (const [name, value] of Object.entries(message.body?.variables ?? {})) variables[name] = String(value ?? "");
  return emptyValues({
    from: message.from_addr,
    to: to ?? message.to_addrs.join(", "),
    subject: message.subject,
    text: message.body?.text ?? "",
    html: template ? "" : (message.body?.html ?? ""),
    template,
    variables: template ? variables : {},
    inReplyTo: message.in_reply_to,
  });
}

function NewMessage({ initial, senders }: { initial: ComposeValues; senders: Sender[] }) {
  const [values, setValues] = useState(initial);
  const projectId = senders.find((sender) => sender.address === values.from)?.project.id;
  const flow = useSendFlow(values, projectId);
  const dirty = useDirty(values, initial);
  const navigate = useNavigate();
  const notify = useToast();
  useLeaveWarning(dirty);

  async function send() {
    const outcome = await flow.sendNow();
    if (outcome.kind !== "sent") return;
    notify(outcome.result.warnings.length ? `Sent. ${outcome.result.warnings.join(" ")}` : "Sent");
    navigate(`/sent/${outcome.result.message.id}`);
  }

  async function saveDraft() {
    const result = await flow.saveDraft();
    if (!result) return;
    notify("Draft saved");
    navigate(`/drafts/${result.message.id}/edit`, { replace: true });
  }

  return (
    <ComposePage
      title="New message"
      back={BACK}
      values={values}
      onChange={setValues}
      senders={senders}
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
            {flow.willRetry ? "Try again" : "Send"}
          </Button>
        </>
      )}
    />
  );
}
