import type { ReactNode } from "react";

/** The project's colour as a dot. Decorative: the project's name is always next to it. */
export function ProjectDot({ color, size = 9 }: { color: string; size?: number }) {
  return <span className="project-dot" aria-hidden="true" style={{ width: size, height: size, background: color }} />;
}

/** Dot and name, the usual way a project is shown inline. */
export function ProjectLabel({ color, children, size }: { color: string; children: ReactNode; size?: number }) {
  return (
    <span className="project-label">
      <ProjectDot color={color} size={size} />
      {children}
    </span>
  );
}
