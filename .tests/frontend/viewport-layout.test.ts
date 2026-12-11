import assert from "node:assert/strict";
import { test } from "vite-plus/test";

import { shouldClosePlayerSheet } from "../../frontend/src/utils/viewportLayout.ts";

test("keeps the open player sheet when a phone rotates into the desktop-width landscape", () => {
  assert.equal(shouldClosePlayerSheet(true, true), false);
});

test("still closes the player sheet when a desktop viewport replaces the phone layout", () => {
  assert.equal(shouldClosePlayerSheet(true, false), true);
  assert.equal(shouldClosePlayerSheet(false, false), false);
});
