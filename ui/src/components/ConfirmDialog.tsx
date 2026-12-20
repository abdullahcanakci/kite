import { type ReactNode, useState } from "react";
import { Button } from "./Button";
import { Modal } from "./Modal";
import { TextField } from "./Field";
import { Banner } from "./Banner";

interface ConfirmDialogProps {
  title: ReactNode;
  children: ReactNode;
  confirmLabel: string;
  /** May be async; a rejection is swallowed here and should be shown through `error`. */
  onConfirm: () => void | Promise<void>;
  onCancel: () => void;
  /** Destructive actions get the danger button. */
  danger?: boolean;
  busy?: boolean;
  /** When set, the confirm button stays disabled until this exact text is typed. */
  typeToConfirm?: string;
  typeToConfirmLabel?: string;
  error?: string | null;
}

/** Are you sure? Esc or Cancel backs out. Cancel has the first focus, so Enter never destroys by accident. */
export function ConfirmDialog({
  title,
  children,
  confirmLabel,
  onConfirm,
  onCancel,
  danger = false,
  busy = false,
  typeToConfirm,
  typeToConfirmLabel = "Type the name to confirm",
  error,
}: ConfirmDialogProps) {
  const [typed, setTyped] = useState("");
  const blocked = typeToConfirm !== undefined && typed.trim() !== typeToConfirm;
  return (
    <Modal
      role="alertdialog"
      title={title}
      description={children}
      onClose={onCancel}
      width="narrow"
      footer={
        <>
          <Button onClick={onCancel}>Cancel</Button>
          <Button
            variant={danger ? "danger" : "filled"}
            onClick={() => void Promise.resolve(onConfirm()).catch(() => {})}
            disabled={blocked}
            busy={busy}
          >
            {confirmLabel}
          </Button>
        </>
      }
    >
      {typeToConfirm !== undefined && (
        <TextField
          label={typeToConfirmLabel}
          placeholder={typeToConfirm}
          value={typed}
          onChange={(event) => setTyped(event.target.value)}
          autoComplete="off"
          spellCheck={false}
        />
      )}
      {error && <Banner>{error}</Banner>}
    </Modal>
  );
}
