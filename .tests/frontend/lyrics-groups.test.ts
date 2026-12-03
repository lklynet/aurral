import assert from "node:assert/strict";
import { test } from "vite-plus/test";
import { groupLyricLines } from "../../frontend/src/utils/lyricsGroups.ts";

test("groups consecutive synced lines sharing a timestamp into primary and secondary lines", () => {
  const result = groupLyricLines(
    [
      { start: 1000, value: "君の名は" },
      { start: 1000, value: "Kimi no na wa" },
      { start: 1000, value: "Your Name" },
      { start: 5000, value: "次の行" },
      { start: 5000, value: "Tsugi no gyou" },
    ],
    true,
  );

  assert.deepEqual(result, [
    { start: 1000, value: "君の名は", secondary: ["Kimi no na wa", "Your Name"] },
    { start: 5000, value: "次の行", secondary: ["Tsugi no gyou"] },
  ]);
});

test("skips blank secondary lines and promotes text when the first line at a timestamp is blank", () => {
  const result = groupLyricLines(
    [
      { start: 1000, value: "Hello" },
      { start: 1000, value: "   " },
      { start: 2000, value: "" },
      { start: 2000, value: "World" },
    ],
    true,
  );

  assert.deepEqual(result, [
    { start: 1000, value: "Hello", secondary: [] },
    { start: 2000, value: "World", secondary: [] },
  ]);
});

test("leaves unsynced lyrics ungrouped", () => {
  const result = groupLyricLines([{ value: "Line 1" }, { value: "Line 2" }], false);

  assert.deepEqual(result, [
    { start: undefined, value: "Line 1", secondary: [] },
    { start: undefined, value: "Line 2", secondary: [] },
  ]);
});
