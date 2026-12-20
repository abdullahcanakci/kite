import { type FormEvent, useId, useState } from "react";
import { useCreateAddress, useDeleteAddress, useUpdateAddress } from "../../api/hooks";
import type { Address } from "../../api/types";
import { Banner } from "../../components/Banner";
import { Button } from "../../components/Button";
import { ConfirmDialog } from "../../components/ConfirmDialog";
import { Checkbox, FieldShell } from "../../components/Field";
import { Modal } from "../../components/Modal";
import { useToast } from "../../components/Toast";
import { addressLabel } from "../../lib/format";
import { errorText } from "../../lib/errors";

interface AddressModalProps {
  projectId: string;
  domain: string;
  /** Editing this address; adding a new one when absent. */
  address?: Address;
  onClose: () => void;
}

/**
 * Add or edit an address. The local part cannot change after creation (the API has no rename), so
 * editing shows it as text. A catch-all ("*") can never send.
 */
export function AddressModal({ projectId, domain, address, onClose }: AddressModalProps) {
  const editing = address !== undefined;
  const [local, setLocal] = useState(address && address.local_part !== "*" ? address.local_part : "");
  const [catchAll, setCatchAll] = useState(address?.local_part === "*");
  const [copy, setCopy] = useState(!!address?.copy_to);
  const [copyTo, setCopyTo] = useState(address?.copy_to ?? "");
  const [canSend, setCanSend] = useState(address ? address.can_send === 1 : true);
  const [confirmRemove, setConfirmRemove] = useState(false);
  const notify = useToast();
  const formId = useId();

  const create = useCreateAddress(projectId);
  const update = useUpdateAddress(projectId);
  const remove = useDeleteAddress(projectId);
  const saving = create.isPending || update.isPending;
  const error = create.error ?? update.error;

  async function submit(event: FormEvent) {
    event.preventDefault();
    const copyValue = copy && copyTo.trim() ? copyTo.trim() : null;
    if (editing) {
      await update.mutateAsync({ id: address.id, body: { can_send: catchAll ? false : canSend, copy_to: copyValue } });
      notify("Address saved");
    } else {
      const created = await create.mutateAsync({
        local_part: catchAll ? "*" : local.trim().toLowerCase(),
        can_send: catchAll ? false : canSend,
        copy_to: copyValue,
      });
      notify(`${addressLabel(created.local_part, domain)} added`);
    }
    onClose();
  }

  if (confirmRemove && address) {
    return (
      <ConfirmDialog
        danger
        title={`Remove ${addressLabel(address.local_part, domain)}?`}
        confirmLabel="Remove address"
        busy={remove.isPending}
        error={remove.error ? errorText(remove.error) : null}
        onCancel={() => setConfirmRemove(false)}
        onConfirm={async () => {
          await remove.mutateAsync(address.id);
          notify("Address removed");
          onClose();
        }}
      >
        Mail to this address stops reaching Kite, and agents can no longer send from it. Mail already received is kept.
      </ConfirmDialog>
    );
  }

  return (
    <Modal
      title={editing ? "Edit address" : "Add an address"}
      onClose={onClose}
      footer={
        <>
          {editing && (
            <Button variant="danger-text" className="modal-foot-start" onClick={() => setConfirmRemove(true)}>
              Remove address
            </Button>
          )}
          <Button onClick={onClose}>Cancel</Button>
          <Button variant="filled" type="submit" form={formId} busy={saving} disabled={!editing && !catchAll && !local.trim()}>
            {editing ? "Save address" : "Add address"}
          </Button>
        </>
      }
    >
      <form id={formId} className="stack" onSubmit={(event) => void submit(event).catch(() => {})}>
        {editing ? (
          <div className="field">
            <span className="field-label">Address</span>
            <span className="mono">{addressLabel(address.local_part, domain)}</span>
          </div>
        ) : (
          <FieldShell label="Address" hint={catchAll ? "Every address of the domain that has no rule of its own." : undefined}>
            {({ id, describedBy }) => (
              <div className="address-input">
                <input
                  id={id}
                  className="control mono"
                  aria-describedby={describedBy}
                  value={catchAll ? "*" : local}
                  disabled={catchAll}
                  onChange={(event) => setLocal(event.target.value)}
                  autoComplete="off"
                  spellCheck={false}
                  placeholder="support"
                />
                <span className="mono">@{domain}</span>
              </div>
            )}
          </FieldShell>
        )}
        {!editing && (
          <Checkbox
            label="Catch-all: every address without a rule of its own"
            checked={catchAll}
            onChange={(event) => setCatchAll(event.target.checked)}
          />
        )}
        <fieldset className="fieldset">
          <legend className="field-label">Incoming mail</legend>
          <Checkbox label="Keep in the hub inbox" checked disabled />
          <Checkbox label="Also send a copy to" checked={copy} onChange={(event) => setCopy(event.target.checked)} />
          {copy && (
            <input
              className="control mono"
              type="email"
              aria-label="Copy to"
              value={copyTo}
              onChange={(event) => setCopyTo(event.target.value)}
              placeholder="you@yourdomain.example"
            />
          )}
        </fieldset>
        <Checkbox
          label={catchAll ? "Can be used as a sender (not for a catch-all)" : "Can be used as a sender"}
          checked={!catchAll && canSend}
          disabled={catchAll}
          onChange={(event) => setCanSend(event.target.checked)}
        />
        {error && <Banner>{errorText(error)}</Banner>}
      </form>
    </Modal>
  );
}
