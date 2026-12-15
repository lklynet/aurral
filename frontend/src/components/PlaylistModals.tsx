import { useId, useState, type ReactNode, type RefObject } from "react";
import { Plus, X } from "./icons";
import { useModalDialog } from "../hooks/useModalDialog.ts";
import TooltipButton from "./TooltipButton";
import { ModalBackdrop } from "./ModalBackdrop";

interface ModalShellProps {
  open: boolean;
  initialFocusRef?: RefObject<HTMLElement | null>;
  title: string;
  description?: string;
  onClose: () => void;
  children: ReactNode;
  footer?: ReactNode;
  disableClose?: boolean;
  className?: string;
}

export function ModalShell({
  open,
  title,
  description = "",
  onClose,
  children,
  footer,
  initialFocusRef,
  disableClose = false,
  className = "",
}: ModalShellProps) {
  const titleId = useId();
  const descriptionId = useId();
  const { dialogRef, handleBackdropClick } = useModalDialog({
    open,
    onClose,
    initialFocusRef,
    closeDisabled: disableClose,
  });

  if (!open) return null;
  return (
    <ModalBackdrop className="playlist-modal-backdrop" onClick={handleBackdropClick}>
      <div
        ref={dialogRef}
        className={`playlist-modal${className ? ` ${className}` : ""}`}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        aria-describedby={description ? descriptionId : undefined}
        tabIndex={-1}
      >
        <div className="playlist-modal__header">
          <div className="playlist-modal__heading">
            <h3 id={titleId} className="playlist-modal__title">
              {title}
            </h3>
            {description ? (
              <p id={descriptionId} className="playlist-modal__description">
                {description}
              </p>
            ) : null}
          </div>
          <TooltipButton
            type="button"
            onClick={disableClose ? undefined : onClose}
            className="btn btn-ghost btn-icon-square"
            aria-label="Close"
            title="Close"
            disabled={disableClose}
          >
            <X className="artist-icon-md" aria-hidden="true" />
          </TooltipButton>
        </div>
        <div className="playlist-modal__body">{children}</div>
        {footer ? <div className="playlist-modal__footer">{footer}</div> : null}
      </div>
    </ModalBackdrop>
  );
}

export function PlaylistFields({
  creating = false,
  nameRef,
  name,
  description,
  onNameChange,
  onDescriptionChange,
  onSubmit,
  disabled,
}: {
  creating?: boolean;
  nameRef: RefObject<HTMLInputElement | null>;
  name: string;
  description: string;
  onNameChange: (name: string) => void;
  onDescriptionChange: (description: string) => void;
  onSubmit: () => void;
  disabled: boolean;
}) {
  const id = useId();
  const [showDescription, setShowDescription] = useState(!creating);
  return (
    <>
      <div>
        <label className="playlist-field__label" htmlFor={id}>
          {creating ? "Name" : "Playlist name"}
        </label>
        <input
          id={id}
          className="input input--tall"
          value={name}
          placeholder="Night Drive"
          onChange={(event) => onNameChange(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Enter" && !event.nativeEvent.isComposing) {
              event.preventDefault();
              onSubmit();
            }
          }}
          ref={nameRef}
          disabled={disabled}
        />
      </div>
      {showDescription ? (
        <div>
          <label className="playlist-field__label" htmlFor={`${id}-description`}>
            Description <span className="playlist-field__optional">(optional)</span>
          </label>
          <textarea
            id={`${id}-description`}
            autoFocus={creating}
            rows={creating ? 2 : 3}
            className="input playlist-field__description"
            value={description}
            onChange={(event) => onDescriptionChange(event.target.value)}
            disabled={disabled}
          />
        </div>
      ) : (
        <button
          type="button"
          className="btn btn-ghost btn-sm playlist-field__add-description"
          onClick={() => setShowDescription(true)}
          disabled={disabled}
        >
          <Plus aria-hidden="true" />
          Add description
        </button>
      )}
    </>
  );
}
