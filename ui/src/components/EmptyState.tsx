import type { ReactNode } from "react";

/** Centered title, explanation and an optional action, for empty lists and first run. */
export function EmptyState({ title, children, action }: { title: string; children?: ReactNode; action?: ReactNode }) {
  return (
    <div className="empty">
      <div className="empty-inner">
        <h2 className="empty-title">{title}</h2>
        {children && <div className="muted empty-text">{children}</div>}
        {action && <div className="empty-action">{action}</div>}
      </div>
    </div>
  );
}
