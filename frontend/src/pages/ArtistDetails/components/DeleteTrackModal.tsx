import { useId } from "react";
import { DotLoader } from "../../../components/DotLoader";
import { useModalDialog } from "../../../hooks/useModalDialog.ts";
import { ModalBackdrop } from "../../../components/ModalBackdrop";

interface DeleteTrackModalProps {
  show: boolean;
  title?: string | null;
  hasFile?: boolean;
  onCancel: () => void;
  onConfirm: () => void;
  deleting?: boolean;
}

function getDeleteTrackLabel(deleting: boolean | undefined, hasFile: boolean | undefined) {
  if (deleting) return hasFile ? "Deleting..." : "Removing...";
  return hasFile ? "Delete track" : "Remove track";
}

export function DeleteTrackModal({
  show,
  title,
  hasFile = true,
  onCancel,
  onConfirm,
  deleting,
}: DeleteTrackModalProps) {
  const titleId = useId();
  const { dialogRef } = useModalDialog({
    open: show,
    onClose: onCancel,
    closeDisabled: Boolean(deleting),
  });

  if (!show) return null;
  return (
    <ModalBackdrop>
      <div
        ref={dialogRef}
        className="artist-modal"
        role="alertdialog"
        aria-modal="true"
        aria-labelledby={titleId}
        tabIndex={-1}
      >
        <h3 id={titleId} className="artist-modal__title">
          {hasFile ? "Delete track file" : "Remove track from library"}
        </h3>
        <p className="artist-modal__copy">
          {hasFile ? (
            <>
              Permanently delete <strong>{title || "this track"}</strong> from disk?
            </>
          ) : (
            <>
              Remove <strong>{title || "this track"}</strong> from the Library and stop future
              downloads?
            </>
          )}
        </p>
        <div className="artist-modal__actions">
          <button onClick={onCancel} disabled={deleting} className="btn btn-secondary">
            Cancel
          </button>
          <button onClick={onConfirm} disabled={deleting} className="btn btn-danger">
            {deleting ? <DotLoader size="sm" label={null} /> : null}
            {getDeleteTrackLabel(deleting, hasFile)}
          </button>
        </div>
      </div>
    </ModalBackdrop>
  );
}
