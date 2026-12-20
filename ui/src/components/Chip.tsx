import type { ReactNode } from "react";

/**
 * A small rounded label. `solid` is a settled state (Ready, Found), `waiting` a dashed pending
 * state, `danger` a broken one.
 */
export function Chip({
  tone = "plain",
  mono = false,
  children,
}: {
  tone?: "plain" | "solid" | "waiting" | "danger";
  mono?: boolean;
  children: ReactNode;
}) {
  return <span className={["chip", `chip-${tone}`, mono ? "mono" : ""].filter(Boolean).join(" ")}>{children}</span>;
}
