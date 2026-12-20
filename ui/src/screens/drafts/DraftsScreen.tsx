import { useMemo } from "react";
import { Link, useParams, useSearchParams } from "react-router";
import { useMessagePages, useProjects } from "../../api/hooks";
import type { MessageListQuery, MessageSummary, Project } from "../../api/types";
import { Banner } from "../../components/Banner";
import { Button } from "../../components/Button";
import { Chip } from "../../components/Chip";
import { EmptyState } from "../../components/EmptyState";
import { ProjectDot } from "../../components/ProjectDot";
import { ProjectPills } from "../../components/ProjectPills";
import { SkeletonRows } from "../../components/Spinner";
import { errorText } from "../../lib/errors";
import { localPart, shortDate } from "../../lib/format";
import { PageHeader } from "../../shell/PageHeader";
import { authorName } from "../sent/outbound";
import { DraftView } from "./DraftView";

/**
 * Every draft, agents' and the owner's own. The owner's are labelled "You" and simply sent; the
 * rail badge counts only agents' drafts (GET /api/counts).
 */
export const DRAFTS: MessageListQuery = { status: "draft" };

/** Agent drafts: what agents wrote for the owner to approve, edit or discard, and the owner's own saved drafts. */
export function DraftsScreen() {
  const { messageId } = useParams();
  const [params, setParams] = useSearchParams();
  const projectFilter = params.get("project");
  const projects = useProjects();
  const pages = useMessagePages({ ...DRAFTS, project_id: projectFilter ?? undefined, limit: 50 });
  const drafts = useMemo(() => pages.data?.pages.flatMap((page) => page.messages) ?? [], [pages.data]);
  const byId = useMemo(() => new Map((projects.data ?? []).map((project) => [project.id, project])), [projects.data]);
  const search = params.toString() ? `?${params.toString()}` : "";

  const setProject = (id: string | null) => {
    const next = new URLSearchParams(params);
    if (id) next.set("project", id);
    else next.delete("project");
    setParams(next, { replace: true });
  };

  return (
    <div className="split split-inbox" data-detail-open={messageId ? "true" : "false"}>
      <section className="split-list" aria-label="Agent drafts">
        <PageHeader title="Agent drafts" />
        {(projects.data?.length ?? 0) > 1 && (
          <div className="list-tools">
            <ProjectPills projects={projects.data ?? []} value={projectFilter} onChange={setProject} />
          </div>
        )}
        {pages.isPending && <SkeletonRows rows={3} label="Loading drafts" />}
        {pages.isError && (
          <div className="pad">
            <Banner actions={<Button onClick={() => void pages.refetch()}>Try again</Button>}>{errorText(pages.error)}</Banner>
          </div>
        )}
        {pages.isSuccess && drafts.length === 0 && (
          <EmptyState title="Nothing waiting for approval">
            <p>
              {projectFilter
                ? "No drafts in this project."
                : "Drafts your agents write appear here for you to approve, edit or discard. Drafts you save wait here too."}
            </p>
          </EmptyState>
        )}
        {drafts.length > 0 && (
          <ul className="list" role="list">
            {drafts.map((draft) => (
              <li key={draft.id}>
                <DraftRow draft={draft} project={byId.get(draft.project_id)} active={draft.id === messageId} to={`/drafts/${draft.id}${search}`} />
              </li>
            ))}
          </ul>
        )}
        {pages.hasNextPage && (
          <div className="pad">
            <Button onClick={() => void pages.fetchNextPage()} busy={pages.isFetchingNextPage}>
              Show older drafts
            </Button>
          </div>
        )}
      </section>
      <div className="split-detail">
        {messageId ? (
          <DraftView key={messageId} messageId={messageId} projects={byId} backTo={`/drafts${search}`} />
        ) : (
          drafts.length > 0 && (
            <EmptyState title="Choose a draft">
              <p>Pick a draft on the left to read it before you approve it.</p>
            </EmptyState>
          )
        )}
      </div>
    </div>
  );
}

function DraftRow({ draft, project, active, to }: { draft: MessageSummary; project?: Project; active: boolean; to: string }) {
  return (
    <Link to={to} className="row" aria-current={active ? "true" : undefined}>
      <span className="row-line">
        <span className="row-from strong">{authorName(draft)}</span>
        <span className="muted small row-date">{shortDate(draft.created_at)}</span>
      </span>
      <span className="row-subject">{draft.subject || "(no subject)"}</span>
      <span className="muted row-preview">
        To {draft.to_addrs.join(", ")}. {draft.preview}
      </span>
      <span className="row-chips">
        {project && (
          <Chip>
            <ProjectDot color={project.color} />
            {project.name}
          </Chip>
        )}
        <Chip mono>{localPart(draft.from_addr)}</Chip>
        {draft.template_name && <Chip mono>{draft.template_name}</Chip>}
      </span>
    </Link>
  );
}
