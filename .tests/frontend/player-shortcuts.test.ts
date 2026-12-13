import assert from "node:assert/strict";
import { test } from "vite-plus/test";
import { spaceShortcutFor } from "../../frontend/src/hooks/usePlayerShortcuts.ts";

const space = { shiftKey: false, repeat: false };

test("Space runs play/pause on a pointer-focused button, but yields to a keyboard-focused one", () => {
  const clicked = { id: "next" };
  const other = { id: "shuffle" };

  assert.equal(spaceShortcutFor(space, { closest: () => clicked }, clicked), "playPause");
  assert.equal(spaceShortcutFor(space, { closest: () => clicked }, null), null);
  assert.equal(spaceShortcutFor(space, { closest: () => other }, clicked), null);
  assert.equal(spaceShortcutFor(space, { closest: () => null }, null), "playPause");
  assert.equal(
    spaceShortcutFor({ shiftKey: false, repeat: true }, { closest: () => clicked }, clicked),
    null,
  );
});
