import React from "react";
import { ModalFrame } from "./chrome.js";
import { Button } from "./components/ui/button.js";
import { Input } from "./components/ui/input.js";

/** The panel every Kairo dialog shares; `new-session-dialog` is also a hook for the verify scripts. */
const panel =
  "new-session-dialog max-h-[85vh] overflow-auto dialog-glass rounded-2xl border p-[22px]";
const title = "mb-4 text-[17px] font-semibold";
const actions = "mt-5 flex justify-end gap-2";

export function RenameDialog({
  noun,
  value,
  pending,
  onChange,
  onClose,
  onSubmit,
}: {
  noun: string;
  value: string;
  pending: boolean;
  onChange(value: string): void;
  onClose(): void;
  onSubmit(): void;
}): React.JSX.Element {
  return (
    <ModalFrame labelledBy="rename-title" blocked={pending} onDismiss={onClose}>
      <form
        className={panel}
        onSubmit={(event) => {
          event.preventDefault();
          onSubmit();
        }}
      >
        <h2 id="rename-title" className={title}>
          Rename {noun}
        </h2>
        <Input
          autoFocus
          aria-label="Name"
          maxLength={200}
          value={value}
          onChange={(event) => onChange(event.target.value)}
        />
        <div className={actions}>
          <Button variant="outline" type="button" disabled={pending} onClick={onClose}>
            Cancel
          </Button>
          <Button className="primary" disabled={pending || !value.trim()}>
            Save name
          </Button>
        </div>
      </form>
    </ModalFrame>
  );
}

export function ConfirmDialog({
  title: heading,
  description,
  error,
  pending,
  onClose,
  onConfirm,
}: {
  title: string;
  description: string;
  error: string;
  pending: boolean;
  onClose(): void;
  onConfirm(): void;
}): React.JSX.Element {
  return (
    <ModalFrame labelledBy="confirm-title" blocked={pending} onDismiss={onClose}>
      <div className={panel}>
        <h2 id="confirm-title" className={title}>
          {heading}
        </h2>
        <p>{description}</p>
        {error && (
          <p className="file-error" role="alert">
            {error}
          </p>
        )}
        <div className={actions}>
          <Button variant="outline" disabled={pending} onClick={onClose}>
            Cancel
          </Button>
          <Button className="primary" disabled={pending} onClick={onConfirm}>
            {pending ? "Working…" : "Confirm"}
          </Button>
        </div>
      </div>
    </ModalFrame>
  );
}
