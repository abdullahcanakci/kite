import type { ButtonHTMLAttributes, ReactNode } from "react";

interface IconButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  /** Required: an icon button has no visible text. Also used as the tooltip. */
  label: string;
  /** `outlined` is the bordered square of modals and the back arrow; `plain` has no border. */
  look?: "outlined" | "plain";
  children: ReactNode;
}

export function IconButton({ label, look = "outlined", type = "button", className, children, ...rest }: IconButtonProps) {
  return (
    <button
      type={type}
      aria-label={label}
      title={label}
      className={["icon-btn", `icon-btn-${look}`, className].filter(Boolean).join(" ")}
      {...rest}
    >
      {children}
    </button>
  );
}
