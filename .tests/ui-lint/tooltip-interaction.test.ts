import assert from "node:assert/strict";
import { test } from "vite-plus/test";

import {
  createTooltipInteractionState,
  isHoverPointer,
  isTooltipTriggerInert,
  type TooltipTriggerNode,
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

test("tooltips whose trigger is in the inert modal background stay hidden", () => {
  let selector = "";
  const inert: TooltipTriggerNode = { closest: () => inert };
  const trigger: TooltipTriggerNode = {
    closest: (value) => {
      selector = value;
      return inert;
    },
  };

  assert.equal(isTooltipTriggerInert(trigger), true);
  assert.equal(selector, "[inert]");
  assert.equal(isTooltipTriggerInert({ closest: () => null }), false);
  assert.equal(isTooltipTriggerInert(null), true);
});
