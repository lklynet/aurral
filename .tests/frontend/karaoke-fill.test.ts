import assert from "node:assert/strict";
import { test } from "vite-plus/test";
import {
  followFills,
  followWords,
  lineFill,
  wordFill,
} from "../../frontend/src/utils/karaokeFill.ts";

const words = [
  { start: 0, end: 1000, value: "悪" },
  { start: 1000, end: 2000, value: "魔" },
];

test("a word fills between its start and end", () => {
  assert.equal(wordFill(words, 0, 500), 0.5);
  assert.equal(wordFill(words, 1, 500), 0);
  assert.equal(wordFill(words, 1, 5000), 1);
});

test("the line fill counts characters sung", () => {
  assert.equal(lineFill(words, 0), 0);
  assert.equal(lineFill(words, 1000), 0.5);
  assert.equal(lineFill(words, 2000), 1);
});

test("romaji follows the sung share of the line word by word", () => {
  const parts = followWords("akuma desu");
  assert.deepEqual(parts, ["akuma ", "desu"]);
  assert.deepEqual(followFills(parts, 0), [0, 0]);
  assert.deepEqual(followFills(parts, 5 / 9), [1, 0]);
  assert.deepEqual(followFills(parts, 1), [1, 1]);
});
