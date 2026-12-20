import type { ReactNode } from "react";
import { useNavigate } from "react-router";
import { BackIcon } from "../components/Icons";
import { IconButton } from "../components/IconButton";

interface PageHeaderProps {
  title: ReactNode;
  /** A line under the title, e.g. the domain. */
  subtitle?: ReactNode;
  /** Pages without a navigation entry get a back arrow to this path. */
  back?: { to: string; label: string };
  /** Usually the screen's one filled button and maybe a text button. */
  actions?: ReactNode;
  /** `pane` for a list column, `page` for a detail or full page (bigger title). */
  level?: "pane" | "page";
  titleClassName?: string;
}

/** A screen's title row. Under 640px it becomes the phone's top bar (CSS). */
export function PageHeader({ title, subtitle, back, actions, level = "pane", titleClassName }: PageHeaderProps) {
  return (
    <header className={`page-header page-header-${level}`}>
      {back && <BackButton to={back.to} label={back.label} />}
      <div className="page-header-titles">
        <h1 className={["page-title", titleClassName].filter(Boolean).join(" ")}>{title}</h1>
        {subtitle && <div className="page-subtitle muted">{subtitle}</div>}
      </div>
      {actions && <div className="page-header-actions">{actions}</div>}
    </header>
  );
}

export function BackButton({ to, label }: { to: string; label: string }) {
  const navigate = useNavigate();
  return (
    <IconButton label={label} className="back-btn" onClick={() => navigate(to)}>
      <BackIcon />
    </IconButton>
  );
}
