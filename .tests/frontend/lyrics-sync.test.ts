import assert from "node:assert/strict";
import { test } from "vite-plus/test";
import {
  buildSyncedLrc,
  draftFromLines,
  markNext,
  releaseMark,
  projectWords,
  restartAt,
  skipLine,
  splitWords,
  undoMark,
  type SyncLine,
  type SyncState,
} from "../../frontend/src/utils/lyricsSync.ts";

const starts = (state: SyncState) =>
  state.lines.map((line) => line.words.map((word) => word.start));

const line = (overrides: Partial<SyncLine> & Pick<SyncLine, "words">): SyncLine => ({
  prefix: "",
  marked: false,
  secondary: [],
  ...overrides,
});

const word = (text: string, start: number | null = null, gap = "") => ({ text, gap, start });

test("text splits on spaces, and Japanese or Chinese without spaces splits per character with punctuation attached", () => {
  assert.deepEqual(
    splitWords(" Salt  on the window ").map((item) => [item.text, item.gap]),
    [
      ["Salt", " "],
      ["on", " "],
      ["the", " "],
      ["window", ""],
    ],
  );
  assert.deepEqual(
    splitWords("君の名は、きっと。").map((item) => item.text),
    ["君", "の", "名", "は、", "き", "っ", "と。"],
  );
  assert.deepEqual(splitWords("   "), []);
});

test("the draft keeps the line timestamp, the duet prefix and secondary lines without their prefix, and words start untimed", () => {
  const draft = draftFromLines([
    {
      start: 1000,
      value: "v1:Salt air",
      words: [
        { start: 1000, end: 1500, value: "Salt " },
        { start: 1500, value: "air" },
      ],
      secondary: ["v2:salt air"],
    },
    { start: 4000, value: "Tide line" },
    { value: "" },
  ]);
  assert.deepEqual(draft[0], {
    prefix: "v1:",
    start: 1000,
    marked: false,
    words: [word("Salt", null, " "), word("air")],
    secondary: ["salt air"],
  });
  assert.deepEqual(
    draft[1]?.words.map((item) => item.text),
    ["Tide", "line"],
  );
  assert.equal(draft[1]?.start, 4000);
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
  assert.deepEqual(
    state.lines.map((item) => item.marked),
    [true, false],
  );
  assert.equal(state.cursor, 2);

  state = undoMark(state);
  assert.deepEqual(starts(state), [[1234, null], [null]]);
  assert.equal(state.lines[0]?.marked, true);
  state = undoMark(state);
  assert.equal(state.lines[0]?.marked, false);
  assert.equal(state.cursor, 0);
  assert.equal(undoMark(state), state);
});

test("skipping untimes the rest of the line and restarting clears every mark from that line on", () => {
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
  assert.deepEqual(
    state.lines.map((item) => item.marked),
    [true, false, false],
  );
});

test("the saved LRC is enhanced: each word ends where the next starts, and the last word ends at the next line, at most 2 s in, or 0.6 s later", () => {
  const { lrc, timedLines, omitted } = buildSyncedLrc([
    line({
      start: 1000,
      marked: true,
      words: [word("Salt", 1000, " "), word("air", 1500)],
    }),
    line({
      prefix: "v1:",
      start: 4000,
      marked: true,
      words: [word("Tide", 4000, " "), word("line", 4500)],
    }),
    line({ start: 9000, marked: true, words: [word("Last", 9000)] }),
  ]);
  assert.equal(timedLines, 3);
  assert.equal(omitted, 0);
  assert.equal(
    lrc,
    [
      "[00:01.00]<00:01.00>Salt <00:01.50>air<00:03.50>",
      "[00:04.00]v1:<00:04.00>Tide <00:04.50>line<00:06.50>",
      "[00:09.00]<00:09.00>Last<00:09.60>",
      "",
    ].join("\n"),
  );
});

test("a line nobody marked keeps its original start, without word timings, and its secondary lines share that timestamp", () => {
  const { lrc, timedLines, omitted } = buildSyncedLrc([
    line({
      start: 56130,
      marked: true,
      words: [word("流", 56130), word("れ", 56400)],
      secondary: ["nagare"],
    }),
    line({
      start: 56800,
      words: [word("Next", null, " "), word("line")],
      secondary: ["tsugi"],
    }),
    line({ words: [word("Untimed")] }),
  ]);
  assert.equal(timedLines, 2);
  assert.equal(omitted, 1);
  assert.equal(
    lrc,
    [
      "[00:56.13]<00:56.13>流<00:56.40>れ<00:56.80>",
      "[00:56.13]nagare",
      "[00:56.80]Next line",
      "[00:56.80]tsugi",
      "",
    ].join("\n"),
  );
});

test("untimed words inside a marked line join the word before them", () => {
  const { lrc } = buildSyncedLrc([
    line({
      start: 1000,
      marked: true,
      words: [word("Salt", 1000, " "), word("on", null, " "), word("air", 2000)],
    }),
  ]);
  assert.equal(lrc, "[00:01.00]<00:01.00>Salt on <00:02.00>air<00:02.60>\n");
});

test("nothing to save gives an empty LRC, so the editor can't save it", () => {
  assert.deepEqual(buildSyncedLrc([line({ words: [word("Hi")] })]), {
    lrc: "",
    timedLines: 0,
    omitted: 1,
  });
});

test("the singer the server split off a duet line comes back as the prefix on save", () => {
  const lines = draftFromLines([
    { start: 1000, value: "Tell me something", agent: "v1" },
    { start: 3000, value: "I'm off the deep end", agent: "v2" },
  ]);
  assert.deepEqual(
    lines.map((line) => line.prefix),
    ["v1:", "v2:"],
  );
  assert.equal(
    buildSyncedLrc(lines).lrc,
    "[00:01.00]v1:Tell me something\n[00:03.00]v2:I'm off the deep end\n",
  );
});

test("marks on the romaji time the original line, which keeps its romaji under it", () => {
  let state: SyncState = {
    lines: draftFromLines([{ start: 1000, value: "悪魔です", secondary: ["akuma desu"] }], {
      onRomaji: true,
    }),
    cursor: 0,
  };
  assert.deepEqual(
    state.lines[0]!.words.map((word) => word.text),
    ["akuma", "desu"],
  );
  state = markNext(state, 1000);
  state = markNext(state, 2000);
  assert.equal(
    buildSyncedLrc(state.lines).lrc,
    "[00:01.00]<00:01.00>悪<00:01.45>魔<00:01.90>で<00:02.26>す<00:02.60>\n[00:01.00]akuma desu\n",
  );
});

test("an untouched line on the romaji is saved with its original text", () => {
  const lines = draftFromLines([{ start: 1000, value: "悪魔", secondary: ["akuma"] }], {
    onRomaji: true,
  });
  assert.equal(buildSyncedLrc(lines).lrc, "[00:01.00]悪魔\n[00:01.00]akuma\n");
});

test("projected words start at the share of the romaji sung by then", () => {
  const own = [
    { text: "a", gap: "", start: null },
    { text: "b", gap: "", start: null },
  ];
  const words = projectWords(
    own,
    [
      { start: 0, end: 1000, value: "xx " },
      { start: 1000, end: 3000, value: "yy" },
    ],
    3000,
  );
  assert.deepEqual(
    words.map((word) => [word.start, word.end]),
    [
      [0, 1000],
      [1000, 3000],
    ],
  );
});

test("holding Space times each word's end, and a pause before the next word is kept", () => {
  let state: SyncState = { lines: draftFromLines([{ value: "Salt air" }]), cursor: 0 };
  state = markNext(state, 1000);
  state = releaseMark(state, 1400);
  state = markNext(state, 2000);
  state = releaseMark(state, 2500);
  assert.equal(
    buildSyncedLrc(state.lines).lrc,
    "[00:01.00]<00:01.00>Salt <00:01.40><00:02.00>air<00:02.50>\n",
  );
});

test("a release after a word already ended, or before it starts, changes nothing", () => {
  let state: SyncState = { lines: draftFromLines([{ value: "Salt air" }]), cursor: 0 };
  assert.equal(releaseMark(state, 500), state);
  state = markNext(state, 1000);
  state = releaseMark(state, 1400);
  assert.equal(releaseMark(state, 1800), state);
  state = undoMark(state);
  assert.deepEqual(state.lines[0]!.words[0], { text: "Salt", gap: " ", start: null, end: null });
});

test("a pause held on the romaji is a pause in the original line too", () => {
  let state: SyncState = {
    lines: draftFromLines([{ start: 1000, value: "悪魔です", secondary: ["akuma desu"] }], {
      onRomaji: true,
    }),
    cursor: 0,
  };
  state = markNext(state, 1000);
  state = releaseMark(state, 1500);
  state = markNext(state, 2000);
  state = releaseMark(state, 2400);
  const lrc = buildSyncedLrc(state.lines).lrc;
  assert.match(lrc, /<00:01\.50><00:02\.00>で/);
  assert.match(lrc, /<00:02\.40>\n\[00:01\.00\]akuma desu\n$/);
});

test("a quick tap is not a hold: the word runs on to the next mark", () => {
  let state: SyncState = { lines: draftFromLines([{ value: "Salt air" }]), cursor: 0 };
  state = markNext(state, 1000);
  state = releaseMark(state, 1050);
  state = markNext(state, 2000);
  assert.equal(
    buildSyncedLrc(state.lines).lrc,
    "[00:01.00]<00:01.00>Salt <00:02.00>air<00:02.60>\n",
  );
});

test("a tapped last word stops 2 s in, a held one runs to where it was let go", () => {
  const lines = (): SyncState => ({
    lines: draftFromLines([{ value: "Salt" }, { start: 20000, value: "Tide" }]),
    cursor: 0,
  });
  const tapped = markNext(lines(), 1000);
  assert.match(buildSyncedLrc(tapped.lines).lrc, /^\[00:01\.00\]<00:01\.00>Salt<00:03\.00>\n/);
  const held = releaseMark(markNext(lines(), 1000), 6000);
  assert.match(buildSyncedLrc(held.lines).lrc, /^\[00:01\.00\]<00:01\.00>Salt<00:06\.00>\n/);
});
