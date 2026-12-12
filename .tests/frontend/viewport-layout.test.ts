import assert from "node:assert/strict";
import { test } from "vite-plus/test";

import {
  isDesktopPlayerLayout,
  shouldClosePlayerSheet,
} from "../../frontend/src/utils/viewportLayout.ts";

test("keeps the open player sheet when a phone rotates into the desktop-width landscape", () => {
  assert.equal(shouldClosePlayerSheet(true, true), false);
});

test("still closes the player sheet when a desktop viewport replaces the phone layout", () => {
  assert.equal(shouldClosePlayerSheet(true, false), true);
  assert.equal(shouldClosePlayerSheet(false, false), false);
});

test("the desktop rail is not the phone landscape surface", () => {
  assert.equal(isDesktopPlayerLayout(true, true), false);
  assert.equal(isDesktopPlayerLayout(true, false), true);
  assert.equal(isDesktopPlayerLayout(false, false), false);
});
