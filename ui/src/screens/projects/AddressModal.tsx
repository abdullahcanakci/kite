import { type FormEvent, useId, useState } from "react";
import { useCreateAddress, useDeleteAddress, useSetupAvailable, useUpdateAddress } from "../../api/hooks";
import type { Address } from "../../api/types";
import { Banner } from "../../components/Banner";
import { Button } from "../../components/Button";
import { ConfirmDialog } from "../../components/ConfirmDialog";
import { Checkbox, FieldShell } from "../../components/Field";
import { Modal } from "../../components/Modal";
import { useToast } from "../../components/Toast";
import { addressLabel } from "../../lib/format";
import { errorText } from "../../lib/errors";
import { RuleCell, ruleToast } from "./setup";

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
 *
 * With Cloudflare setup automation, Kite also creates the address's routing rule. A catch-all then
 * takes over all mail for the domain, so the owner confirms it first.
 */
export function AddressModal({ projectId, domain, address, onClose }: AddressModalProps) {
  const editing = address !== undefined;
  const [local, setLocal] = useState(address && address.local_part !== "*" ? address.local_part : "");
  const [catchAll, setCatchAll] = useState(address?.local_part === "*");
  const [copy, setCopy] = useState(!!address?.copy_to);
  const [copyTo, setCopyTo] = useState(address?.copy_to ?? "");
  const [canSend, setCanSend] = useState(address ? address.can_send === 1 : true);
  const [confirmRemove, setConfirmRemove] = useState(false);
  const [confirmCatchAll, setConfirmCatchAll] = useState(false);
  const { available: automated } = useSetupAvailable();
  // Kite would point the domain's catch-all rule at itself: on create, or when saving retries a rule not yet in place.
  const needsCatchAllConfirm = automated && catchAll && (!editing || address.routing_rule_status !== "done");
  const notify = useToast();
  const formId = useId();

  const create = useCreateAddress(projectId);
  const update = useUpdateAddress(projectId);
  const remove = useDeleteAddress(projectId);
  const saving = create.isPending || update.isPending;
  const error = create.error ?? update.error;

  async function save(confirmed: boolean) {
    const copyValue = copy && copyTo.trim() ? copyTo.trim() : null;
    const confirm = confirmed ? { confirm_catch_all: true } : {};
    if (editing) {
      const saved = await update.mutateAsync({ id: address.id, body: { can_send: catchAll ? false : canSend, copy_to: copyValue, ...confirm } });
      notify(ruleToast(saved, "Address", "saved"));
    } else {
      const created = await create.mutateAsync({
        local_part: catchAll ? "*" : local.trim().toLowerCase(),
        can_send: catchAll ? false : canSend,
        copy_to: copyValue,
        ...confirm,
      });
      notify(ruleToast(created, addressLabel(created.local_part, domain), "added"));
    }
    onClose();
  }

  function submit(event: FormEvent) {
    event.preventDefault();
    if (needsCatchAllConfirm) {
      setConfirmCatchAll(true);
      return;
    }
    void save(false).catch(() => {});
  }

  if (confirmCatchAll) {
    return (
      <ConfirmDialog
        title={`Send all mail for ${domain} to Kite?`}
        confirmLabel="Use the catch-all"
        busy={saving}
        error={error ? errorText(error) : null}
        onCancel={() => setConfirmCatchAll(false)}
        onConfirm={() => save(true)}
      >
        Kite turns on the catch-all routing rule of <span className="mono">{domain}</span> in Cloudflare and points it at Kite. Then every
        address of the domain that has no rule of its own delivers to Kite, including addresses you never set up. Kite does this only if the
        catch-all is not already on for something else.
      </ConfirmDialog>
    );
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
          notify(address.routing_rule_id ? "Address and its routing rule removed" : "Address removed");
          onClose();
        }}
      >
        Mail to this address stops reaching Kite, and agents can no longer send from it. Mail already received is kept.
        {automated && address.routing_rule_id && (
          <>
            {" "}
            {address.local_part === "*"
              ? "Kite turns the domain's catch-all rule off again in Cloudflare."
              : "Kite removes the routing rule it created for it in Cloudflare."}
          </>
        )}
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
      <form id={formId} className="stack" onSubmit={submit}>
        {editing ? (
          <>
            <div className="field">
              <span className="field-label">Address</span>
              <span className="mono">{addressLabel(address.local_part, domain)}</span>
            </div>
            {address.routing_rule_status !== null && (
              <div className="field">
                <span className="field-label">Routing rule in Cloudflare</span>
                <RuleCell address={address} />
              </div>
            )}
          </>
        ) : (
          <FieldShell
            label="Address"
            hint={
              catchAll
                ? automated
                  ? "Every address of the domain that has no rule of its own. Kite asks before it takes over the domain's catch-all rule."
                  : "Every address of the domain that has no rule of its own."
                : automated
                  ? "Kite creates a routing rule for it in Cloudflare."
                  : undefined
            }
          >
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
