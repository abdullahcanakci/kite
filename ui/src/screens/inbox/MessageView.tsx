import { useState } from "react";
import { useLocation, useNavigate } from "react-router";
import { api } from "../../api/client";
import { useMessage, useMessages } from "../../api/hooks";
import type { AttachmentInfo, MessageDetail, MessageSummary, Project } from "../../api/types";
import { Banner } from "../../components/Banner";
import { Button } from "../../components/Button";
import { Chip } from "../../components/Chip";
import { FileIcon } from "../../components/Icons";
import { Menu } from "../../components/Menu";
import { StoredMessageFrame } from "../../components/StoredMessageFrame";
import { ProjectLabel } from "../../components/ProjectDot";
import { Skeleton } from "../../components/Spinner";
import { errorText, isNotFound } from "../../lib/errors";
import { fileSize, localPart, longDate } from "../../lib/format";
import { PageHeader } from "../../shell/PageHeader";
import { InlineReply } from "../compose/Reply";
import { authorName } from "../sent/outbound";
import { DeleteMessage } from "./DeleteMessage";

interface MessageViewProps {
  messageId: string;
  projects: Map<string, Project>;
  /** The list, with its search and filter, for the phone's back arrow. */
  backTo: string;
}

/** Statuses not worth showing in a conversation. */
const HIDDEN = new Set(["discarded"]);

/**
 * The reading pane. One message, or the whole conversation when its thread has more than one
 * message. The list API returns no bodies, so each expanded message is fetched on its own.
 */
export function MessageView({ messageId, projects, backTo }: MessageViewProps) {
  const message = useMessage(messageId);
  const threadId = message.data?.thread_id;
  const thread = useMessages({ thread_id: threadId ?? "", limit: 50 }, { enabled: !!threadId });
  const navigate = useNavigate();
  const location = useLocation();
  const back = { to: backTo, label: "Back to Inbox" };

  if (message.isPending) {
    return (
      <div className="detail">
        <Skeleton lines={8} label="Loading message" />
      </div>
    );
  }
  if (message.isError) {
    return (
      <div className="detail">
        <PageHeader title="Message" back={back} level="page" />
        <Banner actions={isNotFound(message.error) ? undefined : <Button onClick={() => void message.refetch()}>Try again</Button>}>
          {isNotFound(message.error) ? "This message does not exist any more." : errorText(message.error)}
        </Banner>
      </div>
    );
  }

  const detail = message.data;
  const project = projects.get(detail.project_id);
  const others = thread.data ? thread.data.messages.filter((item) => !HIDDEN.has(item.status)) : [];
  const conversation = others.length > 1 ? [...others].reverse() : null;
  const leave = () => navigate(backTo);

  return (
    <article className="detail reader" aria-label={detail.subject || "Message"}>
      <PageHeader
        level="page"
        back={back}
        title={detail.subject || "(no subject)"}
        actions={
          <>
            {/* In a conversation each message has its own. */}
            {!conversation && <DeleteMessage message={detail} onDeleted={leave} />}
            {detail.has_raw && (
              <Menu
                label="More actions for this message"
                items={[{ label: "Download original (.eml)", onSelect: () => window.location.assign(api.rawMessageUrl(detail.id)) }]}
              />
            )}
          </>
        }
      />
      {conversation ? (
        <Conversation items={conversation} openId={detail.id} project={project} onOpenDeleted={leave} />
      ) : (
        <>
          <MessageMeta message={detail} project={project} />
          <Attachments attachments={detail.body?.attachments} />
          <Body message={detail} size="fill" />
        </>
      )}
      <div className="reader-reply desktop-only-flex">
        <InlineReply message={detail} />
      </div>
      <div className="reader-actions phone-only">
        <Button variant="filled" onClick={() => navigate(`/inbox/${detail.id}/reply${location.search}`)}>
          Reply
        </Button>
      </div>
    </article>
  );
}

function MessageMeta({ message, project }: { message: MessageDetail; project?: Project }) {
  const to = message.envelope_to ?? message.to_addrs.join(", ");
  return (
    <dl className="meta">
      <div>
        <dt className="muted">From</dt>
        <dd className="mono">{message.from_addr}</dd>
      </div>
      {to && (
        <div>
          <dt className="muted">To</dt>
          <dd className="mono">{to}</dd>
        </div>
      )}
      <div className="meta-when">
        <dt className="muted">When</dt>
        <dd>
          <time dateTime={message.created_at}>{longDate(message.created_at)}</time>
        </dd>
      </div>
      {project && (
        <div>
          <dt className="muted">Project</dt>
          <dd>
            <ProjectLabel color={project.color}>{project.name}</ProjectLabel>
          </dd>
        </div>
      )}
    </dl>
  );
}

function Body({ message, size }: { message: MessageDetail; size: "fill" | "fixed" }) {
  if (!message.body) return <Banner tone="warning">The body of this message is missing from storage.</Banner>;
  return <StoredMessageFrame message={{ ...message, body: message.body }} title={`Body of “${message.subject || "message"}”`} size={size} />;
}

/**
 * Attachment names and sizes. TODO(backend): there is no endpoint to download one attachment, so
 * they are not links; the whole message can be downloaded as .eml from the menu.
 */
function Attachments({ attachments }: { attachments: AttachmentInfo[] | undefined }) {
  if (!attachments?.length) return null;
  return (
    <ul className="attachments" aria-label="Attachments">
      {attachments.map((attachment, index) => (
        <li key={`${attachment.filename}-${index}`} className="attachment" title="Downloading single attachments is not available yet">
          <FileIcon />
          <span className="attachment-name">{attachment.filename || "Unnamed attachment"}</span>
          <span className="muted">{fileSize(attachment.size)}</span>
        </li>
      ))}
    </ul>
  );
}

function Conversation({
  items,
  openId,
  project,
  onOpenDeleted,
}: {
  items: MessageSummary[];
  openId: string;
  project?: Project;
  /** The message the page is about was deleted; deleting another one stays here. */
  onOpenDeleted: () => void;
}) {
  return (
    <div className="conversation">
      <div className="cluster small">
        {project && <ProjectLabel color={project.color}>{project.name}</ProjectLabel>}
        <span className="muted">{items.length} messages</span>
      </div>
      {items.map((item) => (
        <ConversationItem key={item.id} summary={item} initiallyOpen={item.id === openId} onDeleted={item.id === openId ? onOpenDeleted : undefined} />
      ))}
    </div>
  );
}

function ConversationItem({ summary, initiallyOpen, onDeleted }: { summary: MessageSummary; initiallyOpen: boolean; onDeleted?: () => void }) {
  const [open, setOpen] = useState(initiallyOpen);
  const detail = useMessage(open ? summary.id : undefined);
  const outbound = summary.direction === "out";
  // The author is the owner or the agent that wrote it: an agent's draft must never read as "You".
  const who = outbound ? `${authorName(summary)}, as ${localPart(summary.from_addr)}` : summary.from_addr;
  const to = outbound ? summary.to_addrs.join(", ") : (summary.envelope_to ?? summary.to_addrs.join(", "));

  return (
    <section
      className={["card", "conversation-item", outbound ? "conversation-item-out" : ""].filter(Boolean).join(" ")}
      aria-label={`From ${who}`}
    >
      <div className="conversation-head">
        <span>
          <span className="strong">{who}</span> <span className="muted">to</span> <span className="mono">{to}</span>
          {summary.status !== "received" && summary.status !== "sent" && summary.status !== "delivered" && (
            <>
              {" "}
              <Chip tone={summary.status === "failed" || summary.status === "bounced" ? "danger" : "waiting"}>{summary.status}</Chip>
            </>
          )}
        </span>
        <span className="muted">
          <time dateTime={summary.created_at}>{longDate(summary.created_at)}</time>
        </span>
      </div>
      {open ? (
        detail.isPending ? (
          <Skeleton lines={3} label="Loading message" />
        ) : detail.isError ? (
          <Banner>{errorText(detail.error)}</Banner>
        ) : (
          <>
            <Body message={detail.data} size="fixed" />
            <Attachments attachments={detail.data.body?.attachments} />
          </>
        )
      ) : (
        <>
          <p className="conversation-preview">{summary.preview}</p>
          <div>
            <Button className="btn-inline" onClick={() => setOpen(true)} aria-label={`Show the message from ${who}`}>
              Show message
            </Button>
          </div>
        </>
      )}
      <div className="conversation-actions">
        <DeleteMessage message={summary} label={`Delete the message from ${who}`} onDeleted={onDeleted} />
      </div>
    </section>
  );
}
