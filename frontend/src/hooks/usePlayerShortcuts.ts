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
const LYRICS_SYNC_EDITOR = "[data-lyrics-sync-editor]";

const KEY_HANDLERS = [
  "input:not([type='range'])",
  "textarea",
  "select",
  "[contenteditable]:not([contenteditable='false'])",
  "[role='dialog']",
  "[role='alertdialog']",
  "[role='menu']",
  "[role='menubar']",
  "[role='listbox']",
  "[role='combobox']",
  "[role='spinbutton']",
  "[role='tablist']",
  "[role='radiogroup']",
  "[role='tree']",
  "[aria-roledescription='sortable']",
].join(",");

const SLIDERS = "input[type='range'],[role='slider']";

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

type KeyTarget = { closest(selector: string): { matches(selector: string): boolean } | null };

export function keyOwnedByTarget(key: string, target: KeyTarget | null) {
  const handler = target?.closest(KEY_HANDLERS);
  if (handler && !handler.matches(PLAYER_STAGE)) return true;
  return (key === "ArrowLeft" || key === "ArrowRight") && Boolean(target?.closest(SLIDERS));
}

function isShortcutBlocked(event: KeyboardEvent, target: Element | null) {
  if (event.defaultPrevented || event.isComposing) return true;
  if (event.ctrlKey || event.metaKey || event.altKey) return true;
  if (keyOwnedByTarget(event.key, target)) return true;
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

type SpaceTarget = { closest(selector: string): unknown };

export function spaceShortcutFor(
  event: Pick<KeyboardEvent, "shiftKey" | "repeat">,
  target: SpaceTarget | null,
  pointerFocused: unknown,
) {
  if (event.shiftKey || event.repeat) return null;
  const control = target?.closest(SPACE_ACTIVATED);
  if (control && control !== pointerFocused) return null;
  return "playPause" as const;
}

type FocusTarget = { matches(selector: string): boolean; closest(selector: string): unknown };

export function focusedWithoutKeyboard(current: unknown, target: FocusTarget | null) {
  const control = target?.closest(SPACE_ACTIVATED) ?? null;
  if (!target || !control || control === current) return control;
  try {
    return target.matches(":focus-visible") ? null : control;
  } catch {
    return null;
  }
}

function shortcutFor(event: KeyboardEvent, pointerFocused: unknown) {
  const target = event.target instanceof Element ? event.target : null;
  if (isShortcutBlocked(event, target)) return null;
  if (event.key === " ") {
    // The lyrics sync editor uses Space to mark words while it is open.
    if (document.querySelector(LYRICS_SYNC_EDITOR)) return null;
    return spaceShortcutFor(event, target, pointerFocused);
  }
  if (event.key === "ArrowLeft" || event.key === "ArrowRight") {
    return arrowShortcutFor(event, target);
  }
  if (event.shiftKey || event.repeat) return null;
  return LETTER_SHORTCUTS[event.key.toLowerCase()] ?? null;
}

type PlayerShortcut = NonNullable<ReturnType<typeof shortcutFor>>;

export function usePlayerShortcuts(enabled: boolean, actions: Record<PlayerShortcut, () => void>) {
  const actionsRef = useRef(actions);
  const pointerFocusedRef = useRef<unknown>(null);
  useEffect(() => {
    actionsRef.current = actions;
  });

  useEffect(() => {
    if (!enabled) {
      pointerFocusedRef.current = null;
      return undefined;
    }
    const focused = (target: EventTarget | null) => (target instanceof Element ? target : null);
    pointerFocusedRef.current = focusedWithoutKeyboard(null, focused(document.activeElement));
    const handlePointerDown = (event: PointerEvent) => {
      pointerFocusedRef.current = focused(event.target)?.closest(SPACE_ACTIVATED) ?? null;
    };
    const handleFocusIn = (event: FocusEvent) => {
      pointerFocusedRef.current = focusedWithoutKeyboard(
        pointerFocusedRef.current,
        focused(event.target),
      );
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Tab") pointerFocusedRef.current = null;
      const shortcut = shortcutFor(event, pointerFocusedRef.current);
      if (!shortcut) return;
      event.preventDefault();
      actionsRef.current[shortcut]();
    };
    document.addEventListener("pointerdown", handlePointerDown, true);
    document.addEventListener("focusin", handleFocusIn, true);
    window.addEventListener("keydown", handleKeyDown);
    return () => {
      pointerFocusedRef.current = null;
      document.removeEventListener("pointerdown", handlePointerDown, true);
      document.removeEventListener("focusin", handleFocusIn, true);
      window.removeEventListener("keydown", handleKeyDown);
    };
  }, [enabled]);
}
