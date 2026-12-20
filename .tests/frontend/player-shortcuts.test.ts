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

type StubElement = {
  matches(selector: string): boolean;
  closest(selector: string): StubElement | null;
};

function stubElement(own: string[], parent?: StubElement): StubElement {
  const matches = (selector: string) =>
    selector.split(",").some((part) => own.includes(part.trim()));
  const self: StubElement = {
    matches,
    closest: (selector) => (matches(selector) ? self : (parent?.closest(selector) ?? null)),
  };
  return self;
}

test("Sliders keep their arrow keys while leaving other shortcuts active and respecting enclosing overlays", () => {
  const rangeInput = ["input", "input[type='range']"];
  const seekBar = stubElement(rangeInput);
  const weeklyPlays = stubElement(["[role='slider']"]);
  const textField = stubElement(["input", "input:not([type='range'])"]);
  const dialog = stubElement(["[role='dialog']"]);
  const sliderInDialog = stubElement(rangeInput, dialog);
  const menu = stubElement(["[role='menu']"]);
  const sliderInMenu = stubElement(["[role='slider']"], menu);
  const stage = stubElement(["[role='dialog']", "[data-player-stage]"]);
  const sliderInStage = stubElement(rangeInput, stage);
  const sliderInStageMenu = stubElement(rangeInput, stubElement(["[role='menu']"], stage));

  for (const slider of [seekBar, weeklyPlays, sliderInStage]) {
    for (const key of [" ", "m", "l", "f"]) {
      assert.equal(keyOwnedByTarget(key, slider), false);
    }
    assert.equal(keyOwnedByTarget("ArrowLeft", slider), true);
    assert.equal(keyOwnedByTarget("ArrowRight", slider), true);
  }

  for (const blocked of [textField, sliderInDialog, sliderInMenu, sliderInStageMenu]) {
    assert.equal(keyOwnedByTarget(" ", blocked), true);
    assert.equal(keyOwnedByTarget("m", blocked), true);
    assert.equal(keyOwnedByTarget("ArrowLeft", blocked), true);
  }

  assert.equal(keyOwnedByTarget(" ", stage), false);
  assert.equal(keyOwnedByTarget("m", stage), false);
  assert.equal(keyOwnedByTarget(" ", stubElement([])), false);
  assert.equal(keyOwnedByTarget(" ", null), false);
});
