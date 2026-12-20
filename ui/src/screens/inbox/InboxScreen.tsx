import { Fragment, useMemo } from "react";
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
import { errorText } from "../../lib/errors";
import { localPart, shortDate } from "../../lib/format";
import { useDebounced } from "../../lib/useDebounced";
import { DeviceLink } from "../../shell/Nav";
import { PageHeader } from "../../shell/PageHeader";
import { MessageView } from "./MessageView";

/**
 * Inbox: received mail, newest first, with search and project pills; the reading pane beside it
 * (on a phone, one or the other). Search and filter live in the URL so they survive opening a message.
 */
export function InboxScreen() {
  const { messageId } = useParams();
  const [params, setParams] = useSearchParams();
  const navigate = useNavigate();
  const q = params.get("q") ?? "";
  const projectFilter = params.get("project");
  const debouncedQ = useDebounced(q.trim(), 300);
  const projects = useProjects();
  const pages = useMessagePages({ direction: "in", project_id: projectFilter ?? undefined, q: debouncedQ || undefined, limit: 50 });
  const messages = useMemo(() => pages.data?.pages.flatMap((page) => page.messages) ?? [], [pages.data]);
  const byId = useMemo(() => new Map((projects.data ?? []).map((project) => [project.id, project])), [projects.data]);
  const search = params.toString() ? `?${params.toString()}` : "";

  const setParam = (key: string, value: string | null) => {
    const next = new URLSearchParams(params);
    if (value) next.set(key, value);
    else next.delete(key);
    setParams(next, { replace: true });
  };

  if (projects.isSuccess && projects.data.length === 0) {
    return (
      <div className="page page-center">
        <EmptyState
          title="Welcome to Kite"
          action={
            <Button variant="filled" onClick={() => navigate("/projects/new")}>
              Add your first project
            </Button>
          }
        >
          <p>Nothing is connected yet. Add a project to start receiving and sending mail for a domain.</p>
        </EmptyState>
      </div>
    );
  }

  const filtered = !!debouncedQ || !!projectFilter;
  const filterProject = projectFilter ? byId.get(projectFilter) : undefined;

  return (
    <div className="split split-inbox" data-detail-open={messageId ? "true" : "false"}>
      <section className="split-list" aria-label="Inbox">
        <PageHeader
          title="Inbox"
          actions={
            <>
              <Button variant="filled" className="fab-on-phone" onClick={() => navigate("/compose")}>
                New message
              </Button>
              <DeviceLink phone />
            </>
          }
        />
        <div className="list-tools">
          <label className="search search-labelled">
            <span className="search-label muted small desktop-only">Search mail</span>
            <span className="search-box">
              <SearchIcon />
              <input
                type="search"
                aria-label="Search mail"
                placeholder="From, subject or address"
                value={q}
                onChange={(event) => setParam("q", event.target.value || null)}
              />
            </span>
          </label>
          <ProjectPills projects={projects.data ?? []} value={projectFilter} onChange={(id) => setParam("project", id)} />
        </div>
        {filtered && pages.isSuccess && (
          <p className="list-summary muted small" aria-live="polite">
            {summaryText(messages.length, pages.hasNextPage, filterProject?.name, debouncedQ)}{" "}
            <Button className="btn-inline" onClick={() => setParams(new URLSearchParams(), { replace: true })}>
              Clear
            </Button>
          </p>
        )}
        {pages.isPending && <SkeletonRows rows={5} label="Loading mail" />}
        {pages.isError && (
          <div className="pad">
            <Banner actions={<Button onClick={() => void pages.refetch()}>Try again</Button>}>{errorText(pages.error)}</Banner>
          </div>
        )}
        {pages.isSuccess && messages.length === 0 && !filtered && (
          <EmptyState title="No mail yet">
            <p>
              Mail sent to your project addresses shows up here.
              {projects.data?.[0] && (
                <>
                  {" "}
                  To try it, send a message to an address of <span className="mono">{projects.data[0].domain}</span>.
                </>
              )}
            </p>
          </EmptyState>
        )}
        {messages.length > 0 && (
          <ul className="list" role="list">
            {messages.map((message) => (
              <li key={message.id}>
                <MessageRow
                  message={message}
                  project={byId.get(message.project_id)}
                  active={message.id === messageId}
                  to={`/inbox/${message.id}${search}`}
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
          <MessageView key={messageId} messageId={messageId} projects={byId} backTo={`/inbox${search}`} />
        ) : (
          messages.length > 0 && (
            <EmptyState title="Choose a message">
              <p>Pick a message on the left to read it.</p>
            </EmptyState>
          )
        )}
      </div>
    </div>
  );
}

function summaryText(count: number, more: boolean, projectName: string | undefined, q: string): string {
  const n = more ? `${count}+` : String(count);
  const noun = count === 1 && !more ? "message" : "messages";
  const where = projectName ? ` in ${projectName}` : "";
  return q ? `${n} ${noun}${where} match “${q}”` : `${n} ${noun}${where}`;
}

function MessageRow({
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
  const recipient = message.envelope_to ?? message.to_addrs[0] ?? "";
  return (
    <Link to={to} className="row" aria-current={active ? "true" : undefined}>
      <span className="row-line">
        <span className="row-from">
          <Highlight text={message.from_addr} term={highlight} />
        </span>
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
        {recipient && <Chip mono>{localPart(recipient)}</Chip>}
        {message.has_attachments && <Chip>Attachment</Chip>}
      </span>
    </Link>
  );
}

/** Marks the search term in plain text. React escapes every part: no HTML is built from mail. */
export function Highlight({ text, term }: { text: string; term: string }) {
  if (!term) return <>{text}</>;
  const lower = text.toLowerCase();
  const needle = term.toLowerCase();
  const parts: { text: string; hit: boolean }[] = [];
  let at = 0;
  for (let found = lower.indexOf(needle); found !== -1; found = lower.indexOf(needle, at)) {
    if (found > at) parts.push({ text: text.slice(at, found), hit: false });
    parts.push({ text: text.slice(found, found + needle.length), hit: true });
    at = found + needle.length;
  }
  if (at < text.length) parts.push({ text: text.slice(at), hit: false });
  return (
    <>
      {parts.map((part, index) => (
        <Fragment key={index}>{part.hit ? <mark>{part.text}</mark> : part.text}</Fragment>
      ))}
    </>
  );
}
