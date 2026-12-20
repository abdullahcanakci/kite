import { useMemo, useState } from "react";
import { useNavigate, useParams } from "react-router";
import { useApproveDraft, useDiscardDraft, useMessage, useTemplate, useUpdateDraft } from "../../api/hooks";
import type { MessageDetail, Template } from "../../api/types";
import { Banner } from "../../components/Banner";
import { Button } from "../../components/Button";
import { ConfirmDialog } from "../../components/ConfirmDialog";
import { Skeleton } from "../../components/Spinner";
import { useToast } from "../../components/Toast";
import { errorText, isNotFound } from "../../lib/errors";
import type { Sender } from "../../lib/senders";
import { PageHeader } from "../../shell/PageHeader";
import { ComposePage, useLeaveWarning } from "../compose/ComposePage";
import { type ComposeValues, composeFields, emptyValues, type SendFailure } from "../compose/composer";
import { SendFailedBanner, SendWarnings } from "../compose/parts";
import { useReplySenders } from "../compose/Reply";
import { isDraftChanged } from "./DraftView";

const BACK = { to: "/drafts", label: "Back to drafts" };

/** The values a stored draft starts the editor with. Its rendered subject and text come along, so removing the template keeps them. */
function draftValues(draft: MessageDetail, template: Template | null): ComposeValues {
  const variables: Record<string, string> = {};
  for (const [name, value] of Object.entries(draft.body?.variables ?? {})) variables[name] = String(value ?? "");
  return emptyValues({
    from: draft.from_addr,
    to: draft.to_addrs.join(", "),
    subject: draft.subject,
    text: draft.body?.text ?? "",
    html: template ? "" : (draft.body?.html ?? ""),
    template,
    variables: template ? variables : {},
    inReplyTo: draft.in_reply_to,
  });
}

/** Edit a draft (/drafts/:messageId/edit): save changes, approve and send, or discard. */
export function DraftEditScreen() {
  const { messageId = "" } = useParams();
  const message = useMessage(messageId);
  const draft = message.data;
  const template = useTemplate(draft?.template_id ? draft.project_id : undefined, draft?.template_id ?? undefined);
  const { projects, senders } = useReplySenders(draft?.project_id);
  const original = useMessage(draft?.in_reply_to ?? undefined);
  const [generation, setGeneration] = useState(0);

  const loading = message.isPending || (draft && (projects.isPending || (draft.template_id && template.isPending)));
  if (loading) {
    return (
      <div className="page">
        <PageHeader title="Edit draft" back={BACK} level="page" />
        <Skeleton lines={6} label="Loading draft" />
      </div>
    );
  }
  const error = message.error ?? projects.error ?? (draft?.template_id ? template.error : null);
  if (error || !draft) {
    return (
      <div className="page">
        <PageHeader title="Edit draft" back={BACK} level="page" />
        <Banner>{isNotFound(error) ? "This draft does not exist any more." : errorText(error)}</Banner>
      </div>
    );
  }
  if (draft.status !== "draft") {
    return (
      <div className="page">
        <PageHeader title="Edit draft" back={BACK} level="page" />
        <Banner tone="info">This message is no longer a draft: it was sent or discarded.</Banner>
      </div>
    );
  }
  return (
    <DraftEditor
      // Not keyed on the version: our own save changes it, and a remount would drop what is on screen
      // and any send in flight. An agent's edit meanwhile is caught by approve's 409 instead.
      key={`${draft.id}-${generation}`}
      draft={draft}
      initial={draftValues(draft, template.data ?? null)}
      senders={senders}
      replyTo={original.data}
      onReload={async () => {
        await message.refetch();
        setGeneration((value) => value + 1);
      }}
    />
  );
}

function DraftEditor({
  draft,
  initial,
  senders,
  replyTo,
  onReload,
}: {
  draft: MessageDetail;
  initial: ComposeValues;
  senders: Sender[];
  replyTo: MessageDetail | undefined;
  onReload: () => Promise<void>;
}) {
  const [values, setValues] = useState(initial);
  const [saved, setSaved] = useState({ fields: JSON.stringify(composeFields(initial)), version: draft.version });
  const [failure, setFailure] = useState<SendFailure | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [changed, setChanged] = useState(false);
  const [warnings, setWarnings] = useState<string[]>([]);
  const [confirmDiscard, setConfirmDiscard] = useState(false);
  const update = useUpdateDraft();
  const approve = useApproveDraft();
  const discard = useDiscardDraft();
  const navigate = useNavigate();
  const notify = useToast();
  const fields = useMemo(() => JSON.stringify(composeFields(values)), [values]);
  const dirty = fields !== saved.fields;
  useLeaveWarning(dirty);

  /** Saves if needed; the version that is now stored, or null when saving failed. */
  async function save(): Promise<string | null> {
    if (!dirty) return saved.version;
    const result = await update.mutateAsync({ id: draft.id, body: composeFields(values) });
    setSaved({ fields, version: result.message.version });
    setWarnings(result.warnings);
    return result.message.version;
  }

  async function saveChanges() {
    setError(null);
    try {
      await save();
      notify("Draft saved");
    } catch (caught) {
      setError(errorText(caught));
    }
  }

  async function approveNow() {
    setError(null);
    try {
      const version = await save();
      if (!version) return;
      const result = await approve.mutateAsync({ id: draft.id, version });
      setWarnings(result.warnings);
      if (result.sent) {
        notify(draft.author_kind === "owner" ? "Sent" : "Approved and sent");
        navigate(`/sent/${draft.id}`);
        return;
      }
      setFailure({ messageId: draft.id, reason: result.error?.message ?? result.message.error ?? "Cloudflare refused it.", snapshot: "" });
    } catch (caught) {
      if (isDraftChanged(caught)) setChanged(true);
      else setError(errorText(caught));
    }
  }

  const busy = update.isPending || approve.isPending;
  const done = !!failure;

  return (
    <>
      <ComposePage
        title="Edit draft"
        back={BACK}
        values={values}
        onChange={setValues}
        senders={senders}
        replyTo={replyTo}
        onSubmit={() => void approveNow()}
        status={
          <>
            {draft.author_kind === "agent" && (
              <p className="muted small">
                Drafted by <span className="strong">{draft.author_name ?? "an agent"}</span>. Your changes replace the agent’s version.
              </p>
            )}
            {changed && (
              <Banner tone="warning" title="The draft changed" actions={<Button onClick={() => void onReload()}>Load the new version</Button>}>
                Someone edited this draft while you had it open. Load the new version and read it again; your changes here are not saved.
              </Banner>
            )}
            {failure && <SendFailedBanner failure={failure} changed={false} />}
            {error && <Banner>{error}</Banner>}
            <SendWarnings warnings={warnings} />
          </>
        }
        secondary={
          <Button variant="danger-text" onClick={() => setConfirmDiscard(true)} disabled={busy || done}>
            Discard draft
          </Button>
        }
        actions={(problem) => (
          <>
            <Button onClick={() => void saveChanges()} busy={update.isPending && !approve.isPending} disabled={!dirty || !!problem || busy || done || changed}>
              Save changes
            </Button>
            <Button variant="filled" type="submit" busy={approve.isPending} disabled={!!problem || busy || done || changed}>
              {draft.author_kind === "owner" ? "Send" : "Approve and send"}
            </Button>
          </>
        )}
      />
      {confirmDiscard && (
        <ConfirmDialog
          danger
          title="Discard this draft?"
          confirmLabel="Discard draft"
          busy={discard.isPending}
          error={discard.error ? errorText(discard.error) : null}
          onCancel={() => setConfirmDiscard(false)}
          onConfirm={async () => {
            await discard.mutateAsync(draft.id);
            notify("Draft discarded");
            navigate(BACK.to);
          }}
        >
          It will not be sent. This can’t be undone.
        </ConfirmDialog>
      )}
    </>
  );
}
