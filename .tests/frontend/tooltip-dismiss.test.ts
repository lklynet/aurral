import assert from "node:assert/strict";
import { test } from "vite-plus/test";

import {
  dismissTooltips,
  subscribeToTooltipDismiss,
} from "../../frontend/src/utils/tooltipDismiss.ts";

test("dismisses every mounted tooltip and stops after unsubscribe", () => {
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
