import { type ReactNode, useEffect, useState } from "react";
import { useNavigate } from "react-router";
import { ApiRequestError } from "../../api/client";
import { useApproveDraft, useDiscardDraft, useMessage } from "../../api/hooks";
import type { MessageDetail, Project } from "../../api/types";
import { Banner } from "../../components/Banner";
import { Button } from "../../components/Button";
import { ConfirmDialog } from "../../components/ConfirmDialog";
import { StoredMessageFrame } from "../../components/StoredMessageFrame";
import { Skeleton } from "../../components/Spinner";
import { useToast } from "../../components/Toast";
import { errorText, isNotFound } from "../../lib/errors";
import { PageHeader } from "../../shell/PageHeader";
import type { SendFailure } from "../compose/composer";
import { BounceWarning, ReplyContext, SendFailedBanner } from "../compose/parts";
import { OutboundMeta } from "../sent/outbound";

/** True for the 409 the API gives when the draft changed since the version the owner approved. */
export const isDraftChanged = (error: unknown) => error instanceof ApiRequestError && error.code === "draft_changed";

interface DraftViewProps {
  messageId: string;
  projects: Map<string, Project>;
  backTo: string;
}

const CHANGED = "This draft changed since you opened it. Read it again before you approve it.";

/**
 * One draft, as the owner reads it before approving. The version on screen is pinned: if the
 * agent edits the draft meanwhile, a background refresh does not swap the text under the owner.
 * They are told, and Approve sends the version they are looking at, which the API refuses if it is
 * no longer current.
 */
export function DraftView({ messageId, projects, backTo }: DraftViewProps) {
  const message = useMessage(messageId);
  const [pinned, setPinned] = useState<MessageDetail | null>(null);
  const [changedNote, setChangedNote] = useState<string | null>(null);
  const back = { to: backTo, label: "Back to drafts" };

  useEffect(() => {
    if (!pinned && message.data) setPinned(message.data);
  }, [pinned, message.data]);

  const shown = pinned ?? message.data;
  if (!shown) {
    if (message.isError) {
      return (
        <div className="detail">
          <PageHeader title="Draft" back={back} level="page" />
          <Banner actions={isNotFound(message.error) ? undefined : <Button onClick={() => void message.refetch()}>Try again</Button>}>
            {isNotFound(message.error) ? "This draft does not exist any more." : errorText(message.error)}
          </Banner>
        </div>
      );
    }
    return (
      <div className="detail">
        <Skeleton lines={8} label="Loading draft" />
      </div>
    );
  }

  const fresh = message.data;
  const newer = fresh && fresh.version !== shown.version && fresh.status === "draft";

  async function reload() {
    const result = await message.refetch();
    if (result.data) setPinned(result.data);
  }

  return (
    <DraftBody
      key={shown.version ?? shown.id}
      draft={shown}
      project={projects.get(shown.project_id)}
      back={back}
      notice={
        newer || changedNote ? (
          <Banner tone="warning" title="The draft changed" actions={<Button onClick={() => void reload().then(() => setChangedNote(null))}>Show the new version</Button>}>
            {changedNote ?? "This draft was edited after you opened it. What you see is the older version."}
          </Banner>
        ) : null
      }
      onChanged={() => {
        setChangedNote(CHANGED);
        void message.refetch();
      }}
      stale={!!newer || !!changedNote}
      gone={(fresh !== undefined && fresh.status !== "draft") || isNotFound(message.error)}
    />
  );
}

function DraftBody({
  draft,
  project,
  back,
  notice,
  onChanged,
  stale,
  gone,
}: {
  draft: MessageDetail;
  project: Project | undefined;
  back: { to: string; label: string };
  notice: ReactNode;
  onChanged: () => void;
  stale: boolean;
  gone: boolean;
}) {
  const approve = useApproveDraft();
  const discard = useDiscardDraft();
  const navigate = useNavigate();
  const notify = useToast();
  const [confirmDiscard, setConfirmDiscard] = useState(false);
  const [failure, setFailure] = useState<SendFailure | null>(null);
  const [error, setError] = useState<string | null>(null);

  async function approveNow() {
    if (!draft.version) return;
    setError(null);
    try {
      const result = await approve.mutateAsync({ id: draft.id, version: draft.version });
      if (result.sent) {
        notify(result.warnings.length ? `Sent. ${result.warnings.join(" ")}` : draft.author_kind === "owner" ? "Sent" : "Approved and sent");
        navigate(back.to);
        return;
      }
      setFailure({ messageId: result.message.id, reason: result.error?.message ?? result.message.error ?? "Cloudflare refused it.", snapshot: "" });
    } catch (caught) {
      if (isDraftChanged(caught)) onChanged();
      else setError(errorText(caught));
    }
  }

  const blocked = gone || stale || !!failure || !draft.version;
  // The owner's own draft is simply sent; only an agent's needs approving.
  const own = draft.author_kind === "owner";

  return (
    <article className="detail reader" aria-label={draft.subject || "Draft"}>
      <PageHeader level="page" back={back} title={draft.subject || "(no subject)"} />
      <OutboundMeta message={draft} project={project} kind="draft" />
      {notice}
      <BounceWarning projectId={draft.project_id} to={draft.to_addrs.join(", ")} />
      {gone && !failure && <Banner tone="info">This draft was sent, discarded or deleted meanwhile.</Banner>}
      {!draft.version && <Banner tone="warning">The body of this draft is missing from storage, so it cannot be approved.</Banner>}
      {draft.body ? (
        <StoredMessageFrame message={{ ...draft, body: draft.body }} title={`Draft “${draft.subject || "message"}”`} size="fill" />
      ) : null}
      {draft.in_reply_to && <Answers messageId={draft.in_reply_to} color={project?.color} />}
      {failure && <SendFailedBanner failure={failure} changed={false} />}
      {error && <Banner title="Not sent">{error}</Banner>}
      <div className="reader-actions reader-actions-split">
        <Button variant="danger-text" onClick={() => setConfirmDiscard(true)} disabled={gone || !!failure}>
          Discard
        </Button>
        <div className="cluster">
          <Button onClick={() => navigate(`/drafts/${draft.id}/edit`)} disabled={gone || !!failure}>
            Edit
          </Button>
          <Button variant="filled" onClick={() => void approveNow()} busy={approve.isPending} disabled={blocked}>
            {own ? "Send" : "Approve and send"}
          </Button>
        </div>
      </div>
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
            navigate(back.to);
          }}
        >
          {draft.author_kind === "agent" ? `${draft.author_name ?? "The agent"} wrote it; it will not be sent.` : "It will not be sent."} This
          can’t be undone.
        </ConfirmDialog>
      )}
    </article>
  );
}

/** "Show the message this answers", loaded only when opened. */
function Answers({ messageId, color }: { messageId: string; color?: string }) {
  const [open, setOpen] = useState(false);
  const original = useMessage(open ? messageId : undefined);
  return (
    <details className="answers" onToggle={(event) => setOpen(event.currentTarget.open)}>
      <summary>Show the message this answers</summary>
      {open && original.isPending && <Skeleton lines={2} label="Loading the message" />}
      {open && original.isError && (
        isNotFound(original.error) ? <p className="muted small">That message was deleted.</p> : <Banner>{errorText(original.error)}</Banner>
      )}
      {open && original.data && <ReplyContext original={original.data} color={color} />}
    </details>
  );
}
