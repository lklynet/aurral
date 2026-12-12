import { useEffect, useRef } from "react";

export const PLAYER_SHORTCUTS = {
  playPause: { keys: "Space", label: "Space" },
  previous: { keys: "Shift+ArrowLeft", label: "Shift+←" },
  next: { keys: "Shift+ArrowRight", label: "Shift+→" },
  seek: { keys: "ArrowLeft ArrowRight", label: "← →" },
  mute: { keys: "M", label: "M" },
  lyrics: { keys: "L", label: "L" },
  fullscreen: { keys: "F", label: "F" },
};

const PLAYER_STAGE = "[data-player-stage]";

const KEY_HANDLERS = [
  "input",
  "textarea",
  "select",
  "[contenteditable]:not([contenteditable='false'])",
  "[role='dialog']",
  "[role='alertdialog']",
  "[role='menu']",
  "[role='menubar']",
  "[role='listbox']",
  "[role='combobox']",
  "[role='slider']",
  "[role='spinbutton']",
  "[role='tablist']",
  "[role='radiogroup']",
  "[role='grid']",
  "[role='tree']",
  "[aria-roledescription='sortable']",
].join(",");

const SPACE_ACTIVATED = [
  "button",
  "a[href]",
  "summary",
  "[role='button']",
  "[role='link']",
  "[role='checkbox']",
  "[role='switch']",
  "[role='tab']",
  "[role='radio']",
  "[role='option']",
  "[role='menuitem']",
].join(",");

function scrollsSideways(element: Element | null) {
  if (!element || element === document.body || element === document.documentElement) return false;
  if (element.scrollWidth <= element.clientWidth) return false;
  return ["auto", "scroll"].includes(window.getComputedStyle(element).overflowX);
}

const LETTER_SHORTCUTS: Record<string, "mute" | "lyrics" | "fullscreen"> = {
  m: "mute",
  l: "lyrics",
  f: "fullscreen",
};

function isShortcutBlocked(event: KeyboardEvent, target: Element | null) {
  if (event.defaultPrevented || event.isComposing) return true;
  if (event.ctrlKey || event.metaKey || event.altKey) return true;
  const handler = target?.closest(KEY_HANDLERS);
  if (handler && !handler.matches(PLAYER_STAGE)) return true;
  return Boolean(document.querySelector(`[aria-modal='true']:not(${PLAYER_STAGE})`));
}

function arrowShortcutFor(event: KeyboardEvent, target: Element | null) {
  if (event.shiftKey) {
    if (event.repeat) return null;
    return event.key === "ArrowLeft" ? "previous" : "next";
  }
  if (scrollsSideways(target)) return null;
  return event.key === "ArrowLeft" ? "seekBack" : "seekForward";
}

function spaceShortcutFor(
  event: KeyboardEvent,
  target: Element | null,
  pointerFocused: Element | null,
) {
  if (event.shiftKey || event.repeat) return null;
  const control = target?.closest(SPACE_ACTIVATED);
  if (control && control !== pointerFocused) return null;
  return "playPause" as const;
}

function shortcutFor(event: KeyboardEvent, pointerFocused: Element | null) {
  const target = event.target instanceof Element ? event.target : null;
  if (isShortcutBlocked(event, target)) return null;
  if (event.key === " ") return spaceShortcutFor(event, target, pointerFocused);
  if (event.key === "ArrowLeft" || event.key === "ArrowRight") {
    return arrowShortcutFor(event, target);
  }
  if (event.shiftKey || event.repeat) return null;
  return LETTER_SHORTCUTS[event.key.toLowerCase()] ?? null;
}

type PlayerShortcut = NonNullable<ReturnType<typeof shortcutFor>>;

export function usePlayerShortcuts(enabled: boolean, actions: Record<PlayerShortcut, () => void>) {
  const actionsRef = useRef(actions);
  const pointerFocusedRef = useRef<Element | null>(null);
  useEffect(() => {
    actionsRef.current = actions;
  });

  useEffect(() => {
    if (!enabled) return undefined;
    const handlePointerDown = (event: PointerEvent) => {
      const target = event.target instanceof Element ? event.target : null;
      pointerFocusedRef.current = target?.closest(SPACE_ACTIVATED) ?? null;
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Tab") pointerFocusedRef.current = null;
      const shortcut = shortcutFor(event, pointerFocusedRef.current);
      if (!shortcut) return;
      event.preventDefault();
      actionsRef.current[shortcut]();
    };
    document.addEventListener("pointerdown", handlePointerDown, true);
    window.addEventListener("keydown", handleKeyDown);
    return () => {
      document.removeEventListener("pointerdown", handlePointerDown, true);
      window.removeEventListener("keydown", handleKeyDown);
    };
  }, [enabled]);
}
