import assert from "node:assert/strict";
import { test } from "vite-plus/test";
import {
  buildSyncedLrc,
  draftFromLines,
  markNext,
  restartAt,
  skipLine,
  splitWords,
  timeDraft,
  undoMark,
  type SyncState,
} from "../../frontend/src/utils/lyricsSync.ts";

const starts = (state: SyncState) =>
  state.lines.map((line) => line.words.map((word) => word.start));

test("text splits on spaces, and Japanese or Chinese without spaces splits per character with punctuation attached", () => {
  assert.deepEqual(
    splitWords(" Salt  on the window ").map((word) => [word.text, word.gap]),
    [
      ["Salt", " "],
      ["on", " "],
      ["the", " "],
      ["window", ""],
    ],
  );
  assert.deepEqual(
    splitWords("君の名は、きっと。").map((word) => word.text),
    ["君", "の", "名", "は、", "き", "っ", "と。"],
  );
  assert.deepEqual(splitWords("   "), []);
});

test("the draft keeps existing word timings, the duet prefix, and a line start for untimed text", () => {
  const draft = draftFromLines([
    {
      start: 1000,
      value: "v1:Salt air",
      words: [
        { start: 1000, end: 1500, value: "Salt " },
        { start: 1500, value: "air" },
      ],
    },
    { start: 4000, value: "Tide line" },
    { value: "" },
  ]);
  assert.deepEqual(draft[0], {
    prefix: "v1:",
    words: [
      { text: "Salt", gap: " ", start: 1000 },
      { text: "air", gap: "", start: 1500 },
    ],
  });
  assert.deepEqual(
    draft[1]?.words.map((word) => [word.text, word.start]),
    [
      ["Tide", 4000],
      ["line", null],
    ],
  );
  assert.equal(draft.length, 2);
});

test("marking times the pending word and moves on, and undo takes the last mark back", () => {
  let state: SyncState = {
    lines: draftFromLines([{ value: "Salt air" }, { value: "Tide" }]),
    cursor: 0,
  };
  state = markNext(state, 1234.4);
  state = markNext(state, 2000);
  assert.deepEqual(starts(state), [[1234, 2000], [null]]);
  assert.equal(state.cursor, 2);

  state = undoMark(state);
  assert.deepEqual(starts(state), [[1234, null], [null]]);
  assert.equal(state.cursor, 1);

  state = undoMark(undoMark(state));
  assert.equal(state.cursor, 0);
  assert.equal(undoMark(state), state);
});

test("skipping leaves the rest of the line untimed and restarting clears every mark from that line on", () => {
  let state: SyncState = {
    lines: draftFromLines([{ value: "One two" }, { value: "Three" }, { value: "Four" }]),
    cursor: 0,
  };
  state = markNext(state, 1000);
  state = skipLine(state);
  assert.equal(state.cursor, 2);
  state = markNext(state, 3000);
  assert.deepEqual(starts(state), [[1000, null], [3000], [null]]);

  state = restartAt(state, 1);
  assert.equal(state.cursor, 2);
  assert.deepEqual(starts(state), [[1000, null], [null], [null]]);
});

test("the saved LRC is enhanced: each word ends where the next starts, and the last word ends at the next line or 0.6 s later", () => {
  const { lrc, timedLines, omitted } = buildSyncedLrc([
    {
      prefix: "",
      words: [
        { text: "Salt", gap: " ", start: 1000 },
        { text: "air", gap: "", start: 1500 },
      ],
    },
    {
      prefix: "v1:",
      words: [
        { text: "Tide", gap: " ", start: 4000 },
        { text: "line", gap: "", start: 4500 },
      ],
    },
    { prefix: "", words: [{ text: "Last", gap: "", start: 9000 }] },
  ]);
  assert.equal(timedLines, 3);
  assert.equal(omitted, 0);
  assert.equal(
    lrc,
    [
      "[00:01.00]<00:01.00>Salt <00:01.50>air<00:04.00>",
      "[00:04.00]v1:<00:04.00>Tide <00:04.50>line<00:09.00>",
      "[00:09.00]<00:09.00>Last<00:09.60>",
      "",
    ].join("\n"),
  );
});

test("untimed lines are left out and counted, and a start that goes back in time is pulled forward", () => {
  const result = timeDraft([
    { prefix: "", words: [{ text: "Early", gap: "", start: 5000 }] },
    { prefix: "", words: [{ text: "Untimed", gap: "", start: null }] },
    { prefix: "", words: [{ text: "Late", gap: "", start: 2000 }] },
  ]);
  assert.equal(result.omitted, 1);
  assert.deepEqual(
    result.lines.map((line) => line.start),
    [5000, 5000],
  );
});

test("a line whose later words are untimed keeps its text, joined to the word before", () => {
  const { lrc } = buildSyncedLrc([
    {
      prefix: "",
      words: [
        { text: "Salt", gap: " ", start: 1000 },
        { text: "on", gap: " ", start: null },
        { text: "air", gap: "", start: 2000 },
      ],
    },
  ]);
  assert.equal(lrc, "[00:01.00]<00:01.00>Salt on <00:02.00>air<00:02.60>\n");
});

test("nothing timed gives an empty LRC, so the editor can't save it", () => {
  assert.deepEqual(
    buildSyncedLrc([{ prefix: "", words: [{ text: "Hi", gap: "", start: null }] }]),
    {
      lrc: "",
      timedLines: 0,
      omitted: 1,
    },
  );
});
