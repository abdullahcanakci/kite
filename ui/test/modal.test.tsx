import { fireEvent, render, screen } from "@testing-library/react";
import { useState } from "react";
import { describe, expect, it, vi } from "vitest";
import { Modal } from "../src/components/Modal";
import { ConfirmDialog } from "../src/components/ConfirmDialog";

function Harness({ onClose }: { onClose?: () => void }) {
  const [open, setOpen] = useState(false);
  return (
    <div>
      <button type="button" onClick={() => setOpen(true)}>
        Open
      </button>
      {open && (
        <Modal
          title="Add an address"
          onClose={() => {
            onClose?.();
            setOpen(false);
          }}
          footer={<button type="button">Save</button>}
        >
          <input aria-label="Local part" />
        </Modal>
      )}
    </div>
  );
}

describe("Modal", () => {
  it("is a labelled modal dialog and moves focus to its first field", () => {
    render(<Harness />);
    fireEvent.click(screen.getByText("Open"));
    const dialog = screen.getByRole("dialog");
    expect(dialog.getAttribute("aria-modal")).toBe("true");
    expect(dialog.getAttribute("aria-labelledby")).toBe(screen.getByText("Add an address").id);
    expect(document.activeElement).toBe(screen.getByLabelText("Local part"));
  });

  it("traps Tab inside: forward from the last control wraps to the first, and back", () => {
    render(<Harness />);
    fireEvent.click(screen.getByText("Open"));
    const close = screen.getByRole("button", { name: "Close" });
    const save = screen.getByRole("button", { name: "Save" });

    save.focus();
    fireEvent.keyDown(save, { key: "Tab" });
    expect(document.activeElement).toBe(close);

    close.focus();
    fireEvent.keyDown(close, { key: "Tab", shiftKey: true });
    expect(document.activeElement).toBe(save);
  });

  it("closes on Escape and gives focus back to what opened it", () => {
    const onClose = vi.fn();
    render(<Harness onClose={onClose} />);
    const opener = screen.getByText("Open");
    opener.focus();
    fireEvent.click(opener);
    fireEvent.keyDown(screen.getByLabelText("Local part"), { key: "Escape" });
    expect(onClose).toHaveBeenCalledOnce();
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(document.activeElement).toBe(opener);
  });

  it("makes the rest of the page inert while open, and undoes it after", () => {
    const { container } = render(<Harness />);
    fireEvent.click(screen.getByText("Open"));
    expect(container.hasAttribute("inert")).toBe(true);
    fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" });
    expect(container.hasAttribute("inert")).toBe(false);
  });
});

describe("ConfirmDialog", () => {
  it("keeps the confirm button disabled until the exact name is typed", () => {
    const onConfirm = vi.fn();
    render(
      <ConfirmDialog
        danger
        title="Remove Northwind?"
        confirmLabel="Remove project"
        typeToConfirm="Northwind"
        onConfirm={onConfirm}
        onCancel={() => {}}
      >
        This can’t be undone.
      </ConfirmDialog>,
    );
    expect(screen.getByRole("alertdialog")).toBeTruthy();
    const confirm = screen.getByRole("button", { name: "Remove project" }) as HTMLButtonElement;
    expect(confirm.disabled).toBe(true);
    fireEvent.change(screen.getByLabelText("Type the name to confirm"), { target: { value: "North" } });
    expect(confirm.disabled).toBe(true);
    fireEvent.change(screen.getByLabelText("Type the name to confirm"), { target: { value: "Northwind" } });
    expect(confirm.disabled).toBe(false);
    fireEvent.click(confirm);
    expect(onConfirm).toHaveBeenCalledOnce();
  });
});
