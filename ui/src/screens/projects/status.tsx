import type { Project, ProjectStatus } from "../../api/types";
import { Chip } from "../../components/Chip";

/*
 * Domain status. The backend stores receiving_status and sending_status as "unknown", "working" or
 * "broken", but nothing sets them yet: Kite has no DNS check (TODO, backend). Until it does every
 * project shows "Not checked", and the UI never claims a domain works.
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

export const isBroken = (project: Project) => project.receiving_status === "broken" || project.sending_status === "broken";
