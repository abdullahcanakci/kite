import type { MessageSummary, Project } from "../../api/types";
import { ProjectLabel } from "../../components/ProjectDot";
import { StatusChip } from "../../components/StatusChip";
import { longDate } from "../../lib/format";

/** "You", or the agent's name. */
export function authorName(message: Pick<MessageSummary, "author_kind" | "author_name">): string {
  if (message.author_kind === "owner") return "You";
  return message.author_name || "An agent";
}

/** For a list chip: "billing-agent", "onboarding-agent, approved" or "You". */
export function authorChip(message: MessageSummary): string {
  const name = authorName(message);
  return message.author_kind === "agent" && message.approved_at ? `${name}, approved` : name;
}

/** The time a sent message went out, or was written. */
export const sentAt = (message: MessageSummary) => message.sent_at ?? message.approved_at ?? message.created_at;

/** Header facts of an outgoing message, as in the Sent and Agent drafts mockups. */
export function OutboundMeta({
  message,
  project,
  kind,
}: {
  message: MessageSummary;
  project: Project | undefined;
  kind: "sent" | "draft";
}) {
  const who = authorName(message);
  const approved = message.author_kind === "agent" && message.approved_at ? ", approved by you" : "";
  const when = longDate(kind === "draft" ? message.created_at : sentAt(message)).replace(/^(Today|Yesterday)/, (day) => day.toLowerCase());
  return (
    <dl className="facts">
      <dt className="muted">{kind === "draft" ? "Drafted by" : "Sent by"}</dt>
      <dd>
        {who}
        {approved}, {when}
      </dd>
      <dt className="muted">From</dt>
      <dd className="mono">{message.from_addr}</dd>
      <dt className="muted">To</dt>
      <dd className="mono">{message.to_addrs.join(", ")}</dd>
      {project && (
        <>
          <dt className="muted">Project</dt>
          <dd>
            <ProjectLabel color={project.color}>{project.name}</ProjectLabel>
          </dd>
        </>
      )}
      <dt className="muted">Template</dt>
      <dd>{message.template_name ? <span className="mono">{message.template_name}</span> : "None, written free-form"}</dd>
      {kind === "sent" && (
        <>
          <dt className="muted">Status</dt>
          <dd>
            <StatusChip status={message.status} />
          </dd>
        </>
      )}
    </dl>
  );
}
