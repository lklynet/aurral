import { useRef, type MouseEventHandler, type ReactNode } from "react";
import { createPortal } from "react-dom";

export function ModalBackdrop({
  className = "artist-modal-backdrop",
  onClick,
  children,
}: {
  className?: string;
  onClick?: MouseEventHandler<HTMLDivElement>;
  children: ReactNode;
}) {
  const pressedBackdrop = useRef(false);

  return createPortal(
    <div
      className={className}
      onPointerDownCapture={(event) => {
        pressedBackdrop.current = event.target === event.currentTarget;
      }}
      onClick={(event) => {
        // A drag from the dialog to the backdrop can produce a click on the backdrop.
        const startedOnBackdrop = pressedBackdrop.current;
        pressedBackdrop.current = false;
        if (startedOnBackdrop || event.detail === 0) onClick?.(event);
      }}
    >
      {children}
    </div>,
    document.body,
  );
}
