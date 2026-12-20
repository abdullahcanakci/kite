import type { ReactNode } from "react";

/**
 * An inline message. `error` and `warning` use role="alert" so they are announced when they appear;
 * `info` is a quiet note.
 */
export function Banner({
  tone = "error",
  title,
  children,
  actions,
}: {
  tone?: "error" | "warning" | "info";
  title?: ReactNode;
  children?: ReactNode;
  actions?: ReactNode;
}) {
  return (
    <div className={`banner banner-${tone}`} role={tone === "info" ? "note" : "alert"}>
      {title && <span className="banner-title">{title}</span>}
      {children && <div className="banner-body">{children}</div>}
      {actions && <div className="banner-actions">{actions}</div>}
    </div>
  );
}
