import { useEffect, useRef, type MouseEvent as ReactMouseEvent, type RefObject } from "react";
import { dismissTooltips } from "../utils/tooltipDismiss.ts";

export const MODAL_INITIAL_FOCUS_ATTRIBUTE = "data-modal-initial-focus";

const FOCUSABLE_SELECTOR = [
  "a[href]",
  "button:not([disabled])",
  "input:not([disabled]):not([type='hidden'])",
  "select:not([disabled])",
  "textarea:not([disabled])",
  "[contenteditable='true']",
  "[tabindex]:not([tabindex='-1'])",
].join(",");

let bodyScrollLockCount = 0;
let previousBodyOverflow = "";
type InertableElement = Element & { inert?: boolean };

interface IsolatedElementState {
  count: number;
  hadInertAttribute: boolean;
  inert?: boolean;
  ariaHidden: string | null;
}

const openDialogStack: symbol[] = [];
const isolatedElementState = new WeakMap<Element, IsolatedElementState>();

function getFocusableElements(container: HTMLElement | null) {
  if (!container) return [];
  return Array.from(container.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)).filter(
    (element) =>
      element.getClientRects().length > 0 && element.getAttribute("aria-hidden") !== "true",
  );
}

function lockBodyScroll() {
  if (bodyScrollLockCount === 0) {
    previousBodyOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
  }
  bodyScrollLockCount += 1;
}

function unlockBodyScroll() {
  bodyScrollLockCount = Math.max(0, bodyScrollLockCount - 1);
  if (bodyScrollLockCount === 0) {
    document.body.style.overflow = previousBodyOverflow;
  }
}

function isolateElement(element: InertableElement) {
  const current = isolatedElementState.get(element);
  if (current) {
    current.count += 1;
    return;
  }

  isolatedElementState.set(element, {
    count: 1,
    hadInertAttribute: element.hasAttribute("inert"),
    inert: element.inert,
    ariaHidden: element.getAttribute("aria-hidden"),
  });
  element.inert = true;
  element.setAttribute("aria-hidden", "true");
}

function restoreElement(element: InertableElement) {
  const state = isolatedElementState.get(element);
  if (!state) return;
  state.count -= 1;
  if (state.count > 0) return;

  if (state.hadInertAttribute) {
    element.setAttribute("inert", "");
  } else {
    element.removeAttribute("inert");
  }
  element.inert = state.inert;
  if (state.ariaHidden === null) {
    element.removeAttribute("aria-hidden");
  } else {
    element.setAttribute("aria-hidden", state.ariaHidden);
  }
  isolatedElementState.delete(element);
}

function isolateDialogBackground(dialog: HTMLElement) {
  const isolated: InertableElement[] = [];
  let branch = dialog;

  while (branch.parentElement && branch.parentElement !== document.body) {
    const parent = branch.parentElement;
    for (const sibling of parent.children) {
      if (sibling === branch || sibling.contains(dialog)) continue;
      isolateElement(sibling);
      isolated.push(sibling);
    }
    branch = parent;
  }

  if (branch.parentElement === document.body) {
    for (const sibling of document.body.children) {
      if (
        sibling === branch ||
        sibling.contains(dialog) ||
        sibling.classList.contains("app-toast-container") ||
        sibling.classList.contains("aurral-tooltip")
      ) {
        continue;
      }
      isolateElement(sibling);
      isolated.push(sibling);
    }
  }

  return () => {
    for (const element of isolated.reverse()) restoreElement(element);
  };
}

interface ModalDialogOptions {
  open: boolean;
  onClose?: () => void;
  closeDisabled?: boolean;
  initialFocusRef?: RefObject<HTMLElement | null>;
}

function trapFocusInDialog(dialog: HTMLElement, event: KeyboardEvent) {
  const toastContainer = document.querySelector<HTMLElement>(".app-toast-container");
  const focusable = [
    ...getFocusableElements(dialog),
    ...(toastContainer ? getFocusableElements(toastContainer) : []),
  ];
  const first = focusable[0];
  const last = focusable.at(-1);
  if (!first || !last) {
    event.preventDefault();
    dialog.focus({ preventScroll: true });
    return;
  }
  const activeElement =
    document.activeElement instanceof HTMLElement ? document.activeElement : null;
  const activeIndex = activeElement ? focusable.indexOf(activeElement) : -1;
  event.preventDefault();
  if (activeIndex < 0) {
    (event.shiftKey ? last : first).focus();
    return;
  }
  const nextIndex = (activeIndex + (event.shiftKey ? -1 : 1) + focusable.length) % focusable.length;
  focusable[nextIndex]?.focus();
}

export function useModalDialog({
  open,
  onClose,
  closeDisabled = false,
  initialFocusRef,
}: ModalDialogOptions) {
  const dialogRef = useRef<HTMLDivElement>(null);
  const dialogIdRef = useRef(Symbol("modal-dialog"));
  const onCloseRef = useRef(onClose);
  const closeDisabledRef = useRef(closeDisabled);

  useEffect(() => {
    onCloseRef.current = onClose;
    closeDisabledRef.current = closeDisabled;
  });

  useEffect(() => {
    if (!open) return undefined;

    const previouslyFocused = document.activeElement;
    const dialogId = dialogIdRef.current;
    openDialogStack.push(dialogId);
    lockBodyScroll();
    dismissTooltips();

    let restoreBackground: (() => void) | null = null;
    const focusTimer = window.setTimeout(() => {
      const dialog = dialogRef.current;
      if (!dialog || openDialogStack[openDialogStack.length - 1] !== dialogId) return;
      const preferredFocus =
        initialFocusRef?.current || dialog.querySelector<HTMLElement>("[autofocus]");
      const nextFocus = preferredFocus || getFocusableElements(dialog)[0] || dialog;
      // The initial focus is programmatic, so a tooltip trigger must not open its tooltip.
      nextFocus.setAttribute(MODAL_INITIAL_FOCUS_ATTRIBUTE, "");
      nextFocus.focus({ preventScroll: true });
      nextFocus.removeAttribute(MODAL_INITIAL_FOCUS_ATTRIBUTE);
      restoreBackground = isolateDialogBackground(dialog);
    }, 0);

    const handleKeyDown = (event: KeyboardEvent) => {
      const dialog = dialogRef.current;
      if (!dialog || openDialogStack[openDialogStack.length - 1] !== dialogId) return;

      if (event.key === "Escape" && !closeDisabledRef.current) {
        event.preventDefault();
        event.stopPropagation();
        onCloseRef.current?.();
        return;
      }

      if (event.key === "Tab") trapFocusInDialog(dialog, event);
    };

    document.addEventListener("keydown", handleKeyDown);
    return () => {
      window.clearTimeout(focusTimer);
      document.removeEventListener("keydown", handleKeyDown);
      const stackIndex = openDialogStack.lastIndexOf(dialogId);
      if (stackIndex >= 0) openDialogStack.splice(stackIndex, 1);
      unlockBodyScroll();
      restoreBackground?.();
      if (previouslyFocused instanceof HTMLElement && previouslyFocused.isConnected) {
        previouslyFocused.focus({ preventScroll: true });
      }
    };
  }, [initialFocusRef, open]);

  const handleBackdropClick = (event: ReactMouseEvent) => {
    const isTopmost = openDialogStack[openDialogStack.length - 1] === dialogIdRef.current;
    if (event.target === event.currentTarget && isTopmost && !closeDisabledRef.current) {
      onCloseRef.current?.();
    }
  };

  return { dialogRef, handleBackdropClick };
}
