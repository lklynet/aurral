import { useId, type ReactNode } from "react";
import { DotLoader } from "./DotLoader";
import { useModalDialog } from "../hooks/useModalDialog.ts";
import { ModalBackdrop } from "./ModalBackdrop";

interface ConfirmModalProps {
  open: boolean;
  title: string;
  body: string;
  children?: ReactNode;
  confirmLabel: string;
  cancelLabel?: string;
  tone?: "danger" | "primary";
  busyLabel: string;
  busy?: boolean;
  error?: string | null;
  onCancel: () => void;
  onConfirm: () => void;
}

export function ConfirmModal({
  open,
  title,
  body,
  children,
  confirmLabel,
  cancelLabel = "Cancel",
  tone = "danger",
  busyLabel,
  busy = false,
  error = null,
  onCancel,
  onConfirm,
}: ConfirmModalProps) {
  const titleId = useId();
  const bodyId = useId();
  const { dialogRef, handleBackdropClick } = useModalDialog({
    open,
    onClose: onCancel,
    closeDisabled: busy,
  });

  if (!open) return null;

  return (
    <ModalBackdrop onClick={handleBackdropClick}>
      <div
        ref={dialogRef}
        className="artist-modal"
        role="alertdialog"
        aria-modal="true"
        aria-labelledby={titleId}
        aria-describedby={bodyId}
        tabIndex={-1}
      >
        <h3 id={titleId} className="artist-modal__title">
          {title}
        </h3>
        <p id={bodyId} className="artist-modal__subcopy">
          {body}
        </p>
        {children}
        {error ? (
          <p className="artist-modal__error" role="alert">
            {error}
          </p>
        ) : null}
        <div className="artist-modal__actions">
          <button type="button" onClick={onCancel} className="btn btn-secondary" disabled={busy}>
            {cancelLabel}
          </button>
          <button type="button" onClick={onConfirm} className={`btn btn-${tone}`} disabled={busy}>
            {busy ? <DotLoader size="sm" label={null} /> : null}
            {busy ? busyLabel : confirmLabel}
          </button>
        </div>
      </div>
    </ModalBackdrop>
  );
}
