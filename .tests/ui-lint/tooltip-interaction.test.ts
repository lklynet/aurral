import assert from "node:assert/strict";
import { test } from "vite-plus/test";

import {
  createTooltipInteractionState,
  dismissTooltips,
  isHoverPointer,
  subscribeToTooltipDismiss,
} from "../../frontend/src/components/tooltip-interaction.ts";

test("hover pointers can open tooltips while touch pointers cannot", () => {
  assert.equal(isHoverPointer("mouse"), true);
  assert.equal(isHoverPointer("pen"), true);
  assert.equal(isHoverPointer("touch"), false);
});

test("tooltip stays visible while either pointer or keyboard focus remains active", () => {
  const state = createTooltipInteractionState();

  state.enter("pointer");
  assert.equal(state.isVisible(), true);

  state.enter("focus");
  state.leave("pointer");
  assert.equal(state.isVisible(), true);

  state.enter("pointer");
  state.leave("focus");
  assert.equal(state.isVisible(), true);

  state.leave("pointer");
  assert.equal(state.isVisible(), false);
});

test("Escape dismisses the tooltip until the next pointer or focus entry", () => {
  const state = createTooltipInteractionState();

  state.enter("pointer");
  state.dismiss();
  assert.equal(state.isVisible(), false);

  state.leave("pointer");
  state.enter("focus");
  assert.equal(state.isVisible(), true);

  state.dismiss();
  state.leave("focus");
  assert.equal(state.isVisible(), false);
});

test("opening a modal dismisses every mounted tooltip until it unmounts", () => {
  let first = 0;
  let second = 0;
  const unsubscribeFirst = subscribeToTooltipDismiss(() => {
    first += 1;
  });
  const unsubscribeSecond = subscribeToTooltipDismiss(() => {
    second += 1;
  });

  dismissTooltips();
  assert.deepEqual([first, second], [1, 1]);

  unsubscribeFirst();
  dismissTooltips();
  assert.deepEqual([first, second], [1, 2]);

  unsubscribeSecond();
  dismissTooltips();
  assert.deepEqual([first, second], [1, 2]);
});
