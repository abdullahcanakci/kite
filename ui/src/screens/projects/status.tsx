import type { Project, ProjectStatus } from "../../api/types";
import { Chip } from "../../components/Chip";

/*
 * Domain status: "unknown", "working" or "broken", stored by the DNS check (see dns.tsx) and by
 * nothing else. "Working" means the required records were in place at the last check.
 */
const asStatus = (value: string): ProjectStatus => (value === "working" || value === "broken" ? value : "unknown");

export function StatusChip({ status }: { status: string }) {
  const value = asStatus(status);
  if (value === "working") return <Chip tone="solid">Working</Chip>;
  if (value === "broken") return <Chip tone="danger">Broken</Chip>;
  return <Chip tone="waiting">Not checked</Chip>;
}

/** The chips under a project in the list. */
export function ProjectStatusChips({ project }: { project: Project }) {
  const receiving = asStatus(project.receiving_status);
  const sending = asStatus(project.sending_status);
  if (receiving === "unknown" && sending === "unknown") return <Chip tone="waiting">DNS not checked</Chip>;
  const one = (label: string, value: ProjectStatus) =>
    value === "working" ? (
      <Chip>{label}</Chip>
    ) : value === "broken" ? (
      <Chip tone="danger">{label}: broken</Chip>
    ) : (
      <Chip tone="waiting">{label}: not checked</Chip>
    );
  return (
    <>
      {one("Receiving", receiving)}
      {one("Sending", sending)}
    </>
  );
}
