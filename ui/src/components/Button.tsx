import type { ButtonHTMLAttributes, ReactNode } from "react";
import { Spinner } from "./Spinner";

/**
 * `filled` is the one main action of a screen; everything else is `text`. `danger` is the filled
 * button of a destructive confirmation; `danger-text` a destructive action that opens one.
 */
export type ButtonVariant = "filled" | "text" | "danger" | "danger-text";

interface ButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: ButtonVariant;
  /** Shows a spinner, sets aria-busy and blocks clicks; the label stays for screen readers. */
  busy?: boolean;
  children: ReactNode;
}

export function Button({ variant = "text", busy = false, type = "button", className, disabled, children, onClick, ...rest }: ButtonProps) {
  return (
    <button
      type={type}
      className={["btn", `btn-${variant}`, className].filter(Boolean).join(" ")}
      disabled={disabled}
      aria-busy={busy || undefined}
      onClick={busy ? (event) => event.preventDefault() : onClick}
      {...rest}
    >
      {busy && <Spinner size={14} />}
      {children}
    </button>
  );
}
