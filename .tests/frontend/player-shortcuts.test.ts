import assert from "node:assert/strict";
import { test } from "vite-plus/test";
import {
  focusedWithoutKeyboard,
  keyOwnedByTarget,
  spaceShortcutFor,
} from "../../frontend/src/hooks/usePlayerShortcuts.ts";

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

test("A control keeps Space for play/pause while focus it gained without the keyboard stays on it", () => {
  const control = (focusVisible: boolean) => {
    const element = {
      matches: (selector: string) => selector === ":focus-visible" && focusVisible,
      closest: () => element,
    };
    return element;
  };
  const menuItem = control(false);
  const returnedTrigger = control(false);
  const tabbedButton = control(true);

  assert.equal(focusedWithoutKeyboard(null, menuItem), menuItem);
  assert.equal(focusedWithoutKeyboard(menuItem, returnedTrigger), returnedTrigger);
  assert.equal(focusedWithoutKeyboard(returnedTrigger, tabbedButton), null);
  assert.equal(focusedWithoutKeyboard(menuItem, control(true)), null);
  assert.equal(
    focusedWithoutKeyboard(returnedTrigger, { ...control(true), closest: () => returnedTrigger }),
    returnedTrigger,
  );
  assert.equal(
    focusedWithoutKeyboard(menuItem, { matches: () => false, closest: () => null }),
    null,
  );
  assert.equal(focusedWithoutKeyboard(menuItem, null), null);
});

test("Sliders keep their arrow keys but leave Space to play/pause", () => {
  const focusedOn = (own: string) => ({
    closest: () => ({
      matches: (selector: string) => selector.split(",").some((part) => part.trim() === own),
    }),
  });
  const seekBar = focusedOn("input[type='range']");
  const weeklyPlays = focusedOn("[role='slider']");
  const textField = focusedOn("input");
  const stage = focusedOn("[data-player-stage]");

  assert.equal(keyOwnedByTarget(" ", seekBar), false);
  assert.equal(keyOwnedByTarget(" ", weeklyPlays), false);
  assert.equal(keyOwnedByTarget("ArrowLeft", seekBar), true);
  assert.equal(keyOwnedByTarget("ArrowRight", weeklyPlays), true);
  assert.equal(keyOwnedByTarget(" ", textField), true);
  assert.equal(keyOwnedByTarget(" ", stage), false);
  assert.equal(keyOwnedByTarget(" ", { closest: () => null }), false);
  assert.equal(keyOwnedByTarget(" ", null), false);
});
