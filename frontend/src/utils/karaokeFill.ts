import type { LyricWord } from "./lyricsGroups.ts";

const clamp01 = (value: number) => Math.min(1, Math.max(0, value));
const weight = (text: string) => Math.max(1, text.trim().length);

// How far a word is sung at a position, 0 to 1. A word with no end runs until the next one starts.
export function wordFill(words: readonly LyricWord[], index: number, positionMs: number) {
  const word = words[index]!;
  const end = word.end ?? words[index + 1]?.start ?? word.start + 400;
  return clamp01((positionMs - word.start) / Math.max(1, end - word.start));
}

// The share of a word-timed line that is sung, counted in characters so a long word weighs more.
export function lineFill(words: readonly LyricWord[], positionMs: number) {
  let total = 0;
  let sung = 0;
  words.forEach((word, index) => {
    const size = weight(word.value);
    total += size;
    sung += size * wordFill(words, index, positionMs);
  });
  return total ? sung / total : 0;
}

// Splits a line with no timings of its own (romaji, a translation) into words that keep their
// trailing spaces, so the words joined give the text back.
export function followWords(text: string) {
  return text.match(/\S+\s*/g) ?? [];
}

// Fill of each follow word when the line it follows is `fill` sung, again counted in characters.
export function followFills(parts: readonly string[], fill: number) {
  const sizes = parts.map(weight);
  const total = sizes.reduce((sum, size) => sum + size, 0);
  let before = 0;
  return sizes.map((size) => {
    const value = clamp01((fill * total - before) / size);
    before += size;
    return value;
  });
}
