import assert from "node:assert/strict";
import { test } from "vite-plus/test";
import { moveRovingFocus } from "../../frontend/src/utils/rovingFocus.ts";

const press = (
  key: string,
  from: number | null,
  axis: "horizontal" | "vertical",
  modifiers: { shiftKey?: boolean } = {},
) => {
  let focused: number | null = null;
  let handled = false;
  const items = [0, 1, 2].map((index) => ({ focus: () => void (focused = index) }));
  moveRovingFocus(
    {
      key,
      shiftKey: false,
      ctrlKey: false,
      metaKey: false,
      altKey: false,
      preventDefault: () => void (handled = true),
      stopPropagation: () => {},
      ...modifiers,
    },
    items,
    from === null ? undefined : items[from],
    axis,
  );
  assert.equal(handled, focused !== null);
  return focused;
};

test("arrow keys move along the axis and wrap at both ends", () => {
  assert.equal(press("ArrowRight", 0, "horizontal"), 1);
  assert.equal(press("ArrowRight", 2, "horizontal"), 0);
  assert.equal(press("ArrowLeft", 0, "horizontal"), 2);
  assert.equal(press("ArrowDown", 1, "vertical"), 2);
  assert.equal(press("Home", 2, "vertical"), 0);
  assert.equal(press("End", 0, "horizontal"), 2);
});

test("arrow keys enter the list from its nearest end when nothing is focused", () => {
  assert.equal(press("ArrowDown", null, "vertical"), 0);
  assert.equal(press("ArrowUp", null, "vertical"), 2);
});

test("other keys and player shortcuts pass through", () => {
  assert.equal(press("ArrowDown", 0, "horizontal"), null);
  assert.equal(press("ArrowRight", 0, "horizontal", { shiftKey: true }), null);
  assert.equal(press("Enter", 0, "vertical"), null);
});
