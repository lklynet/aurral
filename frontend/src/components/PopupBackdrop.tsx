import { useEffect, useRef, type RefObject } from "react";
import { dismissTooltips } from "./tooltip-interaction.ts";

const openBackdropStack: symbol[] = [];

export function PopupBackdrop({
  onClose,
  returnFocusTo,
  closeOnEscape = true,
}: {
  onClose: () => void;
  returnFocusTo?: RefObject<HTMLElement | null>;
  closeOnEscape?: boolean;
}) {
  const pressedBackdrop = useRef(false);
  const backdropIdRef = useRef(Symbol("popup-backdrop"));
  const onCloseRef = useRef(onClose);

  useEffect(() => {
    onCloseRef.current = onClose;
  });

  useEffect(() => {
    const id = backdropIdRef.current;
    openBackdropStack.push(id);
    dismissTooltips();

    const handleKeyDown = (event: KeyboardEvent) => {
      if (!closeOnEscape || openBackdropStack.at(-1) !== id) return;
      if (event.key !== "Escape" || event.defaultPrevented) return;
      event.preventDefault();
      event.stopPropagation();
      onCloseRef.current();
      returnFocusTo?.current?.focus({ preventScroll: true });
    };

    document.addEventListener("keydown", handleKeyDown, true);
    return () => {
      document.removeEventListener("keydown", handleKeyDown, true);
      const index = openBackdropStack.lastIndexOf(id);
      if (index >= 0) openBackdropStack.splice(index, 1);
    };
  }, [closeOnEscape, returnFocusTo]);

  return (
    <div
      className="popup-backdrop"
      aria-hidden="true"
      onPointerDown={(event) => {
        event.stopPropagation();
        pressedBackdrop.current = event.target === event.currentTarget;
      }}
      onMouseDown={(event) => {
        event.preventDefault();
        event.stopPropagation();
      }}
      onClick={(event) => {
        event.stopPropagation();
        const startedOnBackdrop = pressedBackdrop.current;
        pressedBackdrop.current = false;
        if (startedOnBackdrop || event.detail === 0) onClose();
      }}
      onContextMenu={(event) => {
        event.preventDefault();
        event.stopPropagation();
        onClose();
      }}
    />
  );
}
