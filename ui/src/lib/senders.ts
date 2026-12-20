import type { ProjectDetail } from "../api/types";
import { addressLabel } from "./format";

/** An address Kite can send as: one that can send, never the catch-all. */
export interface Sender {
  address: string;
  addressId: string;
  project: ProjectDetail;
}

export function sendersOf(projects: ProjectDetail[]): Sender[] {
  return projects.flatMap((project) =>
    project.addresses
      .filter((address) => address.can_send === 1 && address.local_part !== "*")
      .map((address) => ({ address: addressLabel(address.local_part, project.domain), addressId: address.id, project })),
  );
}

/** Splits "a@x.example, b@y.example" into addresses. The API checks each one. */
export function splitAddresses(value: string): string[] {
  return value
    .split(/[,;\s]+/)
    .map((part) => part.trim())
    .filter(Boolean);
}

/** As the backend words it: "Re: " once, never twice. */
export function replySubject(original: string): string {
  const subject = original.replace(/\s+/g, " ").trim();
  return /^re:/i.test(subject) ? subject : `Re: ${subject}`.trim();
}
