import type { MessageStatus } from "../api/types";
import { Chip } from "./Chip";

const LABEL: Record<MessageStatus, string> = {
  received: "Received",
  draft: "Draft",
  sending: "Sending",
  sent: "Sent",
  delivered: "Delivered",
  bounced: "Bounced",
  failed: "Failed",
  discarded: "Discarded",
};

const TONE: Record<MessageStatus, "plain" | "solid" | "waiting" | "danger"> = {
  received: "plain",
  draft: "waiting",
  sending: "waiting",
  sent: "plain",
  delivered: "solid",
  bounced: "danger",
  failed: "danger",
  discarded: "plain",
};

/** A message's delivery state as a chip: settled, waiting (dashed) or broken. */
export function StatusChip({ status }: { status: MessageStatus }) {
  return <Chip tone={TONE[status]}>{LABEL[status]}</Chip>;
}
