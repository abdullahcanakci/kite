import type { Project } from "../api/types";
import { ProjectDot } from "./ProjectDot";

interface ProjectPillsProps {
  projects: Project[];
  /** The chosen project id, or null for All. */
  value: string | null;
  onChange: (projectId: string | null) => void;
  label?: string;
}

/** Filter a list by project. There is no global project switcher; every list has these. */
export function ProjectPills({ projects, value, onChange, label = "Filter by project" }: ProjectPillsProps) {
  if (projects.length < 2) return null;
  return (
    <div role="group" aria-label={label} className="pills">
      <button type="button" className="pill" aria-pressed={value === null} onClick={() => onChange(null)}>
        All
      </button>
      {projects.map((project) => (
        <button key={project.id} type="button" className="pill" aria-pressed={value === project.id} onClick={() => onChange(project.id)}>
          <ProjectDot color={project.color} size={8} />
          {project.name}
        </button>
      ))}
    </div>
  );
}
