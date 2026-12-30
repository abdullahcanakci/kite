import { useState } from "react";
import { useNavigate } from "react-router";
import { api } from "../../api/client";
import { useMessage, useResolveMessage, useRetryMessage } from "../../api/hooks";
import type { DeliveryEventView, MessageDetail, Project } from "../../api/types";
import { Banner } from "../../components/Banner";
import { Button } from "../../components/Button";
import { ConfirmDialog } from "../../components/ConfirmDialog";
import { StoredMessageFrame } from "../../components/StoredMessageFrame";
import { Skeleton } from "../../components/Spinner";
import { useToast } from "../../components/Toast";
import { errorText, isNotFound } from "../../lib/errors";
import { longDate } from "../../lib/format";
import { PageHeader } from "../../shell/PageHeader";
import { DeleteMessage } from "../inbox/DeleteMessage";
import { OutboundMeta } from "./outbound";

/** Mirrors STUCK_AFTER_MS in src/services/outbound.ts: only then may the owner settle a send by hand. */
export const STUCK_AFTER_MS = 10 * 60 * 1000;

/** When the message last started sending; older rows fall back as the backend does. */
const sendingSince = (message: MessageDetail) => message.sending_at ?? message.approved_at ?? message.created_at;

export function isStuck(message: MessageDetail, now = Date.now()): boolean {
  return message.status === "sending" && now - new Date(sendingSince(message)).getTime() > STUCK_AFTER_MS;
}

interface SentViewProps {
  messageId: string;
  projects: Map<string, Project>;
  backTo: string;
}

/** A sent message: who sent it, how delivery went per recipient, the body, and what the owner can do. */
export function SentView({ messageId, projects, backTo }: SentViewProps) {
  const message = useMessage(messageId);
  const back = { to: backTo, label: "Back to Sent" };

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
  return (
    <article className="detail reader" aria-label={detail.subject || "Message"}>
      <PageHeader level="page" back={back} title={detail.subject || "(no subject)"} />
      <OutboundMeta message={detail} project={projects.get(detail.project_id)} kind="sent" />
      <StatusBanner message={detail} />
      <DeliveryEvents events={detail.delivery_events} status={detail.status} />
      {detail.body ? (
        <StoredMessageFrame message={{ ...detail, body: detail.body }} title={`Body of “${detail.subject || "message"}”`} size="fill" />
      ) : (
        <Banner tone="warning">The body of this message is missing from storage.</Banner>
      )}
      <SentActions message={detail} backTo={backTo} />
    </article>
  );
}

/** Explains failed, bounced and sending messages in plain words, with the owner's options. */
function StatusBanner({ message }: { message: MessageDetail }) {
  const retry = useRetryMessage();
  const notify = useToast();
  const [retryError, setRetryError] = useState<string | null>(null);

  async function retryNow() {
    setRetryError(null);
    try {
      const result = await retry.mutateAsync(message.id);
      if (result.sent) notify("Sent");
      else setRetryError(result.error?.message ?? result.message.error ?? "Cloudflare refused it again.");
    } catch (error) {
      setRetryError(errorText(error));
    }
  }

  if (message.status === "failed") {
    const retryable = !message.provider_id;
    return (
      <Banner
        title="This message was not sent"
        actions={
          retryable ? (
            <Button onClick={() => void retryNow()} busy={retry.isPending}>
              Retry
            </Button>
          ) : undefined
        }
      >
        <p>{message.error ?? "Cloudflare did not accept it."}</p>
        {retryable ? (
          <p className="muted small">Cloudflare never accepted it, so retrying cannot send it twice.</p>
        ) : (
          <p className="muted small">Cloudflare accepted it and then reported a failure, so Kite does not resend it. Use Send again to write a new one.</p>
        )}
        {retryError && <p className="field-error">Retry failed: {retryError}</p>}
      </Banner>
    );
  }
  if (message.status === "bounced") {
    const reasons = message.delivery_events.filter((event) => event.event === "bounced" && (event.reason || event.code));
    return (
      <Banner title="Could not be delivered">
        {reasons.length ? (
          <ul className="plain-list">
            {reasons.map((event) => (
              <li key={event.id}>
                {event.recipient && <span className="mono">{event.recipient}</span>}
                {event.recipient && ": "}
                {event.reason}
                {event.code && <span className="mono"> ({event.code})</span>}
              </li>
            ))}
          </ul>
        ) : (
          <p>The receiving server refused it.</p>
        )}
        <p className="muted small">Sending again to the same address will most likely bounce again.</p>
      </Banner>
    );
  }
  if (message.status === "sending") return isStuck(message) ? <StuckBanner message={message} /> : <Banner tone="info">Sending now.</Banner>;
  return null;
}

/**
 * A message left in "sending": the Worker stopped mid-send, so Kite does not know whether
 * Cloudflare took it. Only the owner can tell, by checking with the recipient or Cloudflare.
 */
function StuckBanner({ message }: { message: MessageDetail }) {
  const resolve = useResolveMessage();
  const notify = useToast();
  const [confirm, setConfirm] = useState<"sent" | "failed" | null>(null);

  return (
    <>
      <Banner
        tone="warning"
        title="Kite does not know whether this went out"
        actions={
          <>
            <Button onClick={() => setConfirm("sent")}>It was sent</Button>
            <Button onClick={() => setConfirm("failed")}>It was not sent</Button>
          </>
        }
      >
        <p>
          Sending started {longDate(sendingSince(message)).replace(/^(Today|Yesterday)/, (day) => day.toLowerCase())} and never finished,
          so Kite cannot tell whether Cloudflare accepted it. Check with the recipient, or in Cloudflare's Email Sending logs, and tell Kite
          what happened.
        </p>
      </Banner>
      {confirm && (
        <ConfirmDialog
          title={confirm === "sent" ? "Mark as sent?" : "Mark as not sent?"}
          confirmLabel={confirm === "sent" ? "Mark as sent" : "Mark as not sent"}
          busy={resolve.isPending}
          error={resolve.error ? errorText(resolve.error) : null}
          onCancel={() => setConfirm(null)}
          onConfirm={async () => {
            await resolve.mutateAsync({ id: message.id, outcome: confirm });
            notify(confirm === "sent" ? "Marked as sent" : "Marked as not sent. You can retry it now.");
            setConfirm(null);
          }}
        >
          {confirm === "sent"
            ? "Kite records it as sent now and will not offer to send it again."
            : "Kite records it as failed, and you can retry it. If the recipient did get it, retrying sends it a second time."}
        </ConfirmDialog>
      )}
    </>
  );
}

const EVENT_LABEL: Record<string, string> = {
  delivered: "Delivered",
  deferred: "Delayed, still trying",
  bounced: "Bounced",
  failed: "Failed",
  rejected: "Rejected",
  complained: "Marked as spam",
};

/** What Cloudflare reported per recipient, in order. */
function DeliveryEvents({ events, status }: { events: DeliveryEventView[]; status: MessageDetail["status"] }) {
  if (!events.length) {
    return status === "sent" ? <p className="muted small">No delivery report yet. Cloudflare reports delivery and bounces as they happen.</p> : null;
  }
  const sorted = [...events].sort(
    (a, b) => (a.recipient ?? "").localeCompare(b.recipient ?? "") || a.occurred_at.localeCompare(b.occurred_at),
  );
  return (
    <section className="section" aria-label="Delivery">
      <h2 className="section-title">Delivery</h2>
      <div className="table-wrap">
        <table className="table table-stack">
          <thead>
            <tr>
              <th scope="col" className="w-30">
                Recipient
              </th>
              <th scope="col" className="w-18">
                Event
              </th>
              <th scope="col">Detail</th>
              <th scope="col" className="w-18">
                When
              </th>
            </tr>
          </thead>
          <tbody>
            {sorted.map((event) => (
              <tr key={event.id}>
                <th scope="row" className="mono">
                  {event.recipient ?? "All recipients"}
                </th>
                <td>{EVENT_LABEL[event.event] ?? event.event}</td>
                <td>
                  {event.reason ?? ""}
                  {event.code && <span className="mono"> {event.code}</span>}
                </td>
                <td>
                  <time dateTime={event.occurred_at}>{longDate(event.occurred_at)}</time>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </section>
  );
}

/** Send again copies the message into a new one; a bounced one starts with the recipient empty. */
function SentActions({ message, backTo }: { message: MessageDetail; backTo: string }) {
  const navigate = useNavigate();
  const copy = `/compose?copy=${encodeURIComponent(message.id)}`;
  return (
    <div className="reader-actions reader-actions-text">
      <DeleteMessage message={message} onDeleted={() => navigate(backTo)} />
      {message.has_raw && (
        <Button onClick={() => window.location.assign(api.rawMessageUrl(message.id))}>Download original (.eml)</Button>
      )}
      {message.status === "bounced" && <Button onClick={() => navigate(`${copy}&to=`)}>Send to another address</Button>}
      {/* While a send is unsettled, or can still be retried, a copy could reach the recipient twice. */}
      {message.status !== "bounced" && message.status !== "sending" && !(message.status === "failed" && !message.provider_id) && (
        <Button onClick={() => navigate(copy)}>Send again</Button>
      )}
    </div>
  );
}
