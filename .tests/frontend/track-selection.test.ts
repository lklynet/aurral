import assert from "node:assert/strict";
import { test } from "vite-plus/test";
import {
  selectTracks,
  startTouchSelection,
  type TrackSelectionState,
} from "../../frontend/src/utils/trackSelection.ts";

const order = ["a", "b", "c", "d", "e"];
const state = (keys: string[], anchor: string | null): TrackSelectionState => ({
  keys: new Set(keys),
  anchor,
});

test.each([
  ["click selects only that track", state(["a", "c"], "a"), "d", {}, ["d"], "d"],
  ["ctrl-click adds a track", state(["a"], "a"), "c", { toggle: true }, ["a", "c"], "c"],
  [
    "ctrl-click removes a selected track",
    state(["a", "c"], "a"),
    "c",
    { toggle: true },
    ["a"],
    "c",
  ],
  [
    "shift-click selects down from the anchor",
    state(["b"], "b"),
    "d",
    { range: true },
    ["b", "c", "d"],
    "b",
  ],
  [
    "shift-click selects up from the anchor",
    state(["d"], "d"),
    "b",
    { range: true },
    ["b", "c", "d"],
    "d",
  ],
  [
    "shift-click replaces tracks outside the range",
    state(["a", "e"], "c"),
    "d",
    { range: true },
    ["c", "d"],
    "c",
  ],
  [
    "ctrl-shift-click adds the range",
    state(["a"], "c"),
    "d",
    { toggle: true, range: true },
    ["a", "c", "d"],
    "c",
  ],
  [
    "shift-click without an anchor selects one track",
    state([], null),
    "c",
    { range: true },
    ["c"],
    "c",
  ],
  [
    "shift-click after the anchor left the list starts over",
    state(["z"], "z"),
    "b",
    { range: true },
    ["b"],
    "b",
  ],
] as const)("%s", (_name, before, key, modifiers, keys, anchor) => {
  const after = selectTracks(before, order, key, modifiers);
  assert.deepEqual([...after.keys].sort(), [...keys]);
  assert.equal(after.anchor, anchor);
});

test("a track that is not in the list leaves the selection alone", () => {
  const before = state(["a"], "a");
  assert.equal(selectTracks(before, order, "z"), before);
});

test("touch taps toggle tracks until the mouse replaces the selection", () => {
  const first = startTouchSelection(state(["a"], "a"), "b");
  const pair = selectTracks(first, order, "d", { touch: first.touch });
  assert.deepEqual([...pair.keys], ["b", "d"]);
  const resumed = startTouchSelection(state(["b", "d"], "d"), "d");
  const single = selectTracks(resumed, order, "b", { touch: resumed.touch });
  assert.deepEqual([...single.keys], ["d"]);
  assert.ok(single.touch);
  const mouse = selectTracks(single, order, "c");
  assert.deepEqual([...mouse.keys], ["c"]);
  assert.ok(!mouse.touch);
});
