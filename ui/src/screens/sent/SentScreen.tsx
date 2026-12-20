import { useMemo } from "react";
import { Link, useNavigate, useParams, useSearchParams } from "react-router";
import { useMessagePages, useProjects } from "../../api/hooks";
import type { MessageSummary, Project } from "../../api/types";
import { Banner } from "../../components/Banner";
import { Button } from "../../components/Button";
import { Chip } from "../../components/Chip";
import { EmptyState } from "../../components/EmptyState";
import { SearchIcon } from "../../components/Icons";
import { ProjectDot } from "../../components/ProjectDot";
import { ProjectPills } from "../../components/ProjectPills";
import { SkeletonRows } from "../../components/Spinner";
import { StatusChip } from "../../components/StatusChip";
import { errorText } from "../../lib/errors";
import { shortDate } from "../../lib/format";
import { useDebounced } from "../../lib/useDebounced";
import { PageHeader } from "../../shell/PageHeader";
import { Highlight } from "../inbox/InboxScreen";
import { authorChip } from "./outbound";
import { SentView } from "./SentView";

/** Everything that went out or tried to: drafts and discarded messages are left out. */
export const SENT_STATUSES = "sending,sent,delivered,bounced,failed";

/** Sent: outgoing mail, newest first, with search and project pills, and the reading pane beside it. */
export function SentScreen() {
  const { messageId } = useParams();
  const [params, setParams] = useSearchParams();
  const navigate = useNavigate();
  const q = params.get("q") ?? "";
  const projectFilter = params.get("project");
  const debouncedQ = useDebounced(q.trim(), 300);
  const projects = useProjects();
  const pages = useMessagePages({
    direction: "out",
    status: SENT_STATUSES,
    project_id: projectFilter ?? undefined,
    q: debouncedQ || undefined,
    limit: 50,
  });
  const messages = useMemo(() => pages.data?.pages.flatMap((page) => page.messages) ?? [], [pages.data]);
  const byId = useMemo(() => new Map((projects.data ?? []).map((project) => [project.id, project])), [projects.data]);
  const search = params.toString() ? `?${params.toString()}` : "";
  const filtered = !!debouncedQ || !!projectFilter;

  const setParam = (key: string, value: string | null) => {
    const next = new URLSearchParams(params);
    if (value) next.set(key, value);
    else next.delete(key);
    setParams(next, { replace: true });
  };

  return (
    <div className="split split-inbox" data-detail-open={messageId ? "true" : "false"}>
      <section className="split-list" aria-label="Sent">
        <PageHeader
          title="Sent"
          actions={
            <Button variant="filled" className="fab-on-phone" onClick={() => navigate("/compose")}>
              New message
            </Button>
          }
        />
        <div className="list-tools">
          <label className="search">
            <SearchIcon />
            <input
              type="search"
              aria-label="Search sent mail"
              placeholder="To, subject or address"
              value={q}
              onChange={(event) => setParam("q", event.target.value || null)}
            />
          </label>
          <ProjectPills projects={projects.data ?? []} value={projectFilter} onChange={(id) => setParam("project", id)} />
        </div>
        {pages.isPending && <SkeletonRows rows={5} label="Loading sent mail" />}
        {pages.isError && (
          <div className="pad">
            <Banner actions={<Button onClick={() => void pages.refetch()}>Try again</Button>}>{errorText(pages.error)}</Banner>
          </div>
        )}
        {pages.isSuccess && messages.length === 0 && (
          <EmptyState title={filtered ? "Nothing matches" : "Nothing sent yet"}>
            {filtered ? (
              <p>
                No sent mail matches.{" "}
                <Button className="btn-inline" onClick={() => setParams(new URLSearchParams(), { replace: true })}>
                  Clear the search
                </Button>
              </p>
            ) : (
              <p>Mail you send, and mail your agents send or you approve, shows up here with its delivery status.</p>
            )}
          </EmptyState>
        )}
        {messages.length > 0 && (
          <ul className="list" role="list">
            {messages.map((message) => (
              <li key={message.id}>
                <SentRow
                  message={message}
                  project={byId.get(message.project_id)}
                  active={message.id === messageId}
                  to={`/sent/${message.id}${search}`}
                  highlight={debouncedQ}
                />
              </li>
            ))}
          </ul>
        )}
        {pages.hasNextPage && (
          <div className="pad">
            <Button onClick={() => void pages.fetchNextPage()} busy={pages.isFetchingNextPage}>
              Show older mail
            </Button>
          </div>
        )}
      </section>
      <div className="split-detail">
        {messageId ? (
          <SentView key={messageId} messageId={messageId} projects={byId} backTo={`/sent${search}`} />
        ) : (
          messages.length > 0 && (
            <EmptyState title="Choose a message">
              <p>Pick a message on the left to see how it went.</p>
            </EmptyState>
          )
        )}
      </div>
    </div>
  );
}

function SentRow({
  message,
  project,
  active,
  to,
  highlight,
}: {
  message: MessageSummary;
  project?: Project;
  active: boolean;
  to: string;
  highlight: string;
}) {
  return (
    <Link to={to} className="row" aria-current={active ? "true" : undefined}>
      <span className="row-line">
        <span className="row-from">
          To <Highlight text={message.to_addrs.join(", ")} term={highlight} />
        </span>
        {/* The list is ordered by when a message was written, so its row shows that time. */}
        <span className="muted small row-date">{shortDate(message.created_at)}</span>
      </span>
      <span className="row-subject">
        <Highlight text={message.subject || "(no subject)"} term={highlight} />
      </span>
      <span className="muted row-preview">
        <Highlight text={message.preview} term={highlight} />
      </span>
      <span className="row-chips">
        {project && (
          <Chip>
            <ProjectDot color={project.color} />
            {project.name}
          </Chip>
        )}
        <Chip>{authorChip(message)}</Chip>
        {message.template_name && <Chip mono>{message.template_name}</Chip>}
        {message.status !== "sent" && <StatusChip status={message.status} />}
      </span>
    </Link>
  );
}
