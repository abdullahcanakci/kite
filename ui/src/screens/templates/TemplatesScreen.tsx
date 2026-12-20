import { useMemo, useState } from "react";
import { Link, useLocation, useNavigate, useParams, useSearchParams } from "react-router";
import { useProjects, useTemplates } from "../../api/hooks";
import type { Project, Template } from "../../api/types";
import { Banner } from "../../components/Banner";
import { Button } from "../../components/Button";
import { EmptyState } from "../../components/EmptyState";
import { ChevronRightIcon, SearchIcon } from "../../components/Icons";
import { ProjectDot } from "../../components/ProjectDot";
import { ProjectPills } from "../../components/ProjectPills";
import { SkeletonRows } from "../../components/Spinner";
import { errorText } from "../../lib/errors";
import { PageHeader } from "../../shell/PageHeader";
import { NewTemplateModal } from "./NewTemplateModal";
import { TemplateEditor } from "./TemplateEditor";

/** Templates: list (search, project pills, grouped by project) and the editor beside it. */
export function TemplatesScreen() {
  const { projectId, templateId } = useParams();
  const location = useLocation();
  const [search] = useSearchParams();
  const creating = location.pathname === "/templates/new";
  const projects = useProjects();
  const templates = useTemplates();
  const [filter, setFilter] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const [showNew, setShowNew] = useState(false);
  const detailOpen = creating || !!templateId;

  const groups = useMemo(
    () => groupTemplates(projects.data ?? [], templates.data ?? [], filter, query),
    [projects.data, templates.data, filter, query],
  );
  const isEmpty = templates.isSuccess && templates.data.length === 0;
  const noProjects = projects.isSuccess && projects.data.length === 0;

  if (noProjects) {
    return (
      <div className="page page-center">
        <EmptyState title="No projects yet" action={<Link to="/projects/new">Add a project</Link>}>
          <p>Templates belong to a project. Add a project first.</p>
        </EmptyState>
      </div>
    );
  }

  return (
    <div className="split split-templates" data-detail-open={detailOpen ? "true" : "false"}>
      <section className="split-list" aria-label="Template list">
        <PageHeader title="Templates" actions={!isEmpty && <Button onClick={() => setShowNew(true)}>New</Button>} />
        {!isEmpty && (
          <div className="list-tools">
            <label className="search">
              <SearchIcon />
              <input
                type="search"
                aria-label="Search templates"
                placeholder="Search"
                value={query}
                onChange={(event) => setQuery(event.target.value)}
              />
            </label>
            <ProjectPills projects={projects.data ?? []} value={filter} onChange={setFilter} />
          </div>
        )}
        {(templates.isPending || projects.isPending) && <SkeletonRows rows={3} label="Loading templates" />}
        {templates.isError && (
          <div className="pad">
            <Banner actions={<Button onClick={() => void templates.refetch()}>Try again</Button>}>{errorText(templates.error)}</Banner>
          </div>
        )}
        {isEmpty && (
          <EmptyState
            title="No templates yet"
            action={
              <Button variant="filled" onClick={() => setShowNew(true)}>
                New template
              </Button>
            }
          >
            <p>A template is a reusable message with variables. You and your agents can send or draft with it.</p>
          </EmptyState>
        )}
        {templates.isSuccess && !isEmpty && groups.length === 0 && <p className="muted small pad">No templates match.</p>}
        {groups.map(({ project, items }) => (
          <section key={project.id} className="group" aria-label={project.name}>
            <h2 className="group-title">
              <ProjectDot color={project.color} size={8} />
              {project.name}
            </h2>
            <ul className="list" role="list">
              {items.map((template) => (
                <li key={template.id}>
                  <Link
                    to={`/templates/${template.project_id}/${template.id}`}
                    className="item"
                    aria-current={template.id === templateId ? "true" : undefined}
                  >
                    <span className="item-text">
                      <span className="item-title mono">{template.name}</span>
                      <span className="muted small item-sub">{template.subject}</span>
                    </span>
                    <span className="item-chevron phone-only">
                      <ChevronRightIcon />
                    </span>
                  </Link>
                </li>
              ))}
            </ul>
          </section>
        ))}
      </section>
      <div className="split-detail">
        {creating ? (
          <TemplateEditor
            key={`new-${search.get("project")}-${search.get("name")}`}
            mode="new"
            projectId={search.get("project") ?? ""}
            initialName={search.get("name") ?? ""}
          />
        ) : projectId && templateId ? (
          <TemplateEditor key={templateId} mode="edit" projectId={projectId} templateId={templateId} />
        ) : (
          !isEmpty && (
            <EmptyState title="Choose a template">
              <p>Pick a template on the left to edit it and see a preview.</p>
            </EmptyState>
          )
        )}
      </div>
      {showNew && (
        <NewTemplateModal
          projects={projects.data ?? []}
          templates={templates.data ?? []}
          defaultProject={filter}
          onClose={() => setShowNew(false)}
        />
      )}
    </div>
  );
}

function groupTemplates(projects: Project[], templates: Template[], filter: string | null, query: string) {
  const needle = query.trim().toLowerCase();
  const matches = (template: Template) =>
    !needle || template.name.toLowerCase().includes(needle) || template.subject.toLowerCase().includes(needle);
  return projects
    .filter((project) => filter === null || project.id === filter)
    .map((project) => ({ project, items: templates.filter((template) => template.project_id === project.id && matches(template)) }))
    .filter((group) => group.items.length > 0);
}

/** Template routes: /templates, /templates/new, /templates/:projectId/:templateId. */
export function useTemplateNavigate() {
  const navigate = useNavigate();
  return {
    toList: () => navigate("/templates"),
    toTemplate: (template: Pick<Template, "project_id" | "id">, replace = false) =>
      navigate(`/templates/${template.project_id}/${template.id}`, { replace }),
  };
}
