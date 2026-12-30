import { useState } from "react";
import { useDeleteMessage } from "../../api/hooks";
import type { MessageSummary } from "../../api/types";
import { Button } from "../../components/Button";
import { ConfirmDialog } from "../../components/ConfirmDialog";
import { useToast } from "../../components/Toast";
import { errorText } from "../../lib/errors";
import { authorName } from "../sent/outbound";

/**
 * Deletes one message, after a confirmation that names it. Nothing while it is being sent, which the
 * API refuses. `label` tells the buttons of a conversation apart for screen readers.
 */
export function DeleteMessage({ message, label, onDeleted }: { message: MessageSummary; label?: string; onDeleted?: () => void }) {
  const remove = useDeleteMessage();
  const notify = useToast();
  const [confirm, setConfirm] = useState(false);
  if (message.status === "sending") return null;

  const who = message.direction === "out" ? authorName(message) : message.from_addr;
  return (
    <>
      <Button variant="danger-text" aria-label={label} onClick={() => setConfirm(true)}>
        Delete
      </Button>
      {confirm && (
        <ConfirmDialog
          danger
          title="Delete this message?"
          confirmLabel="Delete message"
          busy={remove.isPending}
          error={remove.error ? errorText(remove.error) : null}
          onCancel={() => {
            setConfirm(false);
            remove.reset();
          }}
          onConfirm={async () => {
            await remove.mutateAsync(message.id);
            notify("Message deleted");
            setConfirm(false);
            onDeleted?.();
          }}
        >
          “{message.subject || "(no subject)"}”, from {who === "You" ? "you" : who}, is deleted from Kite for good, with its attachments.
          {message.status === "draft" && " It will not be sent."} There is no trash: this can’t be undone.
        </ConfirmDialog>
      )}
    </>
  );
}
