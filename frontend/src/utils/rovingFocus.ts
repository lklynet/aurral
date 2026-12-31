const AXIS_KEYS = {
  horizontal: { previous: "ArrowLeft", next: "ArrowRight" },
  vertical: { previous: "ArrowUp", next: "ArrowDown" },
};

type RovingKeyEvent = {
  key: string;
  shiftKey: boolean;
  ctrlKey: boolean;
  metaKey: boolean;
  altKey: boolean;
  preventDefault: () => void;
  stopPropagation: () => void;
};

type RovingItem = { focus: (options?: FocusOptions) => void };

export function moveRovingFocus<T extends RovingItem>(
  event: RovingKeyEvent,
  items: readonly T[],
  current: T | undefined,
  axis: keyof typeof AXIS_KEYS,
) {
  if (event.shiftKey || event.ctrlKey || event.metaKey || event.altKey) return;
  const keys = AXIS_KEYS[axis];
  const index = current ? items.indexOf(current) : -1;
  const target = {
    [keys.next]: items[index + 1] ?? items[0],
    [keys.previous]: items[index - 1] ?? items.at(-1),
    Home: items[0],
    End: items.at(-1),
  }[event.key];
  if (!target) return;
  event.preventDefault();
  event.stopPropagation();
  target.focus({ preventScroll: axis === "vertical" });
}
