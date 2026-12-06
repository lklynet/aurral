import assert from "node:assert/strict";
import { test } from "vite-plus/test";
import { groupLyricLines, isDuetLyrics } from "../../frontend/src/utils/lyricsGroups.ts";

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

test("a line's word timings stay with its group, even when a blank line came first", () => {
  const words = [
    { start: 1000, end: 1400, value: "Hello " },
    { start: 1400, value: "there" },
  ];
  assert.deepEqual(
    groupLyricLines(
      [
        { start: 1000, value: "" },
        { start: 1000, value: "Hello there", words },
        { start: 1000, value: "Hola" },
      ],
      true,
    ),
    [{ start: 1000, value: "Hello there", words, secondary: ["Hola"] }],
  );
});

test("a group takes its singer from the primary line, and its secondary lines inherit it", () => {
  assert.deepEqual(
    groupLyricLines(
      [
        { start: 1000, value: "君の名は", agent: "v2" },
        { start: 1000, value: "Kimi no na wa" },
        { start: 2000, value: "Lead line", agent: "v1" },
        { start: 3000, value: "Both", agent: "v1000" },
        { start: 4000, value: "Plain" },
      ],
      true,
    ),
    [
      { start: 1000, value: "君の名は", agent: "v2", secondary: ["Kimi no na wa"] },
      { start: 2000, value: "Lead line", agent: "v1", secondary: [] },
      { start: 3000, value: "Both", agent: "v1000", secondary: [] },
      { start: 4000, value: "Plain", secondary: [] },
    ],
  );
});

test("a promoted line brings its own singer", () => {
  assert.deepEqual(
    groupLyricLines(
      [
        { start: 1000, value: "", agent: "v2" },
        { start: 1000, value: "Hello", agent: "v2" },
        { start: 2000, value: "" },
        { start: 2000, value: "World", agent: "v1000" },
      ],
      true,
    ),
    [
      { start: 1000, value: "Hello", agent: "v2", secondary: [] },
      { start: 2000, value: "World", agent: "v1000", secondary: [] },
    ],
  );
});

test("a letter is a duet only when some line is sung by v2 or v1000", () => {
  assert.equal(isDuetLyrics([{ agent: "v1" }, {}]), false);
  assert.equal(isDuetLyrics([{ agent: "v1" }, { agent: "v2" }]), true);
  assert.equal(isDuetLyrics([{ agent: "v1000" }]), true);
  assert.equal(isDuetLyrics([]), false);
});
