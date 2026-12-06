import type { LyricWord } from "./lyricsGroups.ts";

// Draft for the word-sync editor. Times are milliseconds on the same clock as the player.
export interface SyncWord {
  text: string;
  // Separator written after the word: " " between spaced words, "" between CJK characters.
  gap: string;
  start: number | null;
}

export interface SyncLine {
  // A duet marker such as "v1:" that sits right after the line timestamp. Kept as written.
  prefix: string;
  words: SyncWord[];
}

export interface SyncState {
  lines: SyncLine[];
  // Flat index of the word the next mark will time.
  cursor: number;
}

export interface TimedLine {
  start: number;
  prefix: string;
  words: LyricWord[];
}

const DUET_PREFIX = /^v\d+:/;
const CJK = /[぀-ヿ㐀-鿿豈-﫿가-힯]/;
const CLOSING_PUNCTUATION = /[、。，．！？!?,.;:…」』）)\]]/;
const TAIL_MS = 600;

const pad = (value: number) => String(value).padStart(2, "0");

export function formatStamp(ms: number) {
  const centiseconds = Math.round(Math.max(0, ms) / 10);
  const minutes = Math.floor(centiseconds / 6000);
  const seconds = Math.floor(centiseconds / 100) % 60;
  return `${pad(minutes)}:${pad(seconds)}.${pad(centiseconds % 100)}`;
}

// Spaced text splits on spaces. Text without spaces in Japanese or Chinese splits per character,
// and closing punctuation sticks to the character before it.
export function splitWords(text: string): SyncWord[] {
  const clean = text.trim();
  if (!clean) return [];
  const spaced = clean.split(/\s+/);
  if (spaced.length > 1 || !CJK.test(clean)) {
    return spaced.map((word, index) => ({
      text: word,
      gap: index < spaced.length - 1 ? " " : "",
      start: null,
    }));
  }
  const characters: string[] = [];
  for (const character of clean) {
    if (characters.length && CLOSING_PUNCTUATION.test(character)) {
      characters[characters.length - 1] += character;
    } else {
      characters.push(character);
    }
  }
  return characters.map((word) => ({ text: word, gap: "", start: null }));
}

export function draftFromLines(
  lines: readonly { start?: number; value: string; words?: readonly LyricWord[] }[],
): SyncLine[] {
  return lines.flatMap((line) => {
    const prefix = DUET_PREFIX.exec(line.value)?.[0] ?? "";
    if (line.words?.length) {
      const words = line.words.flatMap((word, index, all) => {
        const text = word.value.trim();
        if (!text) return [];
        const next = all[index + 1];
        const gap = /\s$/.test(word.value) || (next && /^\s/.test(next.value)) ? " " : "";
        return [{ text, gap, start: word.start }];
      });
      return words.length ? [{ prefix, words }] : [];
    }
    const words = splitWords(line.value.slice(prefix.length));
    if (!words.length) return [];
    if (line.start !== undefined && words[0]) words[0].start = line.start;
    return [{ prefix, words }];
  });
}

export function flatWordCount(lines: readonly SyncLine[]) {
  return lines.reduce((total, line) => total + line.words.length, 0);
}

// Line index and word index of a flat position, or null past the end.
function locate(lines: readonly SyncLine[], flat: number) {
  let remaining = flat;
  for (const [lineIndex, line] of lines.entries()) {
    if (remaining < line.words.length) return { lineIndex, wordIndex: remaining };
    remaining -= line.words.length;
  }
  return null;
}

function firstFlatOfLine(lines: readonly SyncLine[], lineIndex: number) {
  return lines.slice(0, lineIndex).reduce((total, line) => total + line.words.length, 0);
}

function withLines(state: SyncState, edit: (lines: SyncLine[]) => void, cursor: number) {
  const lines = state.lines.map((line) => ({ ...line, words: line.words.map((w) => ({ ...w })) }));
  edit(lines);
  return { lines, cursor };
}

// Space: time the pending word at `ms` and move to the next one.
export function markNext(state: SyncState, ms: number): SyncState {
  const position = locate(state.lines, state.cursor);
  if (!position) return state;
  return withLines(
    state,
    (lines) => {
      lines[position.lineIndex]!.words[position.wordIndex]!.start = Math.round(ms);
    },
    state.cursor + 1,
  );
}

// Backspace: step back and forget the last mark.
export function undoMark(state: SyncState): SyncState {
  if (state.cursor <= 0) return state;
  const cursor = state.cursor - 1;
  const position = locate(state.lines, cursor);
  if (!position) return state;
  return withLines(
    state,
    (lines) => {
      lines[position.lineIndex]!.words[position.wordIndex]!.start = null;
    },
    cursor,
  );
}

// Skip: leave the rest of the current line untimed and move to the next line.
export function skipLine(state: SyncState): SyncState {
  const position = locate(state.lines, state.cursor);
  if (!position) return state;
  return { lines: state.lines, cursor: firstFlatOfLine(state.lines, position.lineIndex + 1) };
}

// Restart from a line: forget every mark from that line on and time it again.
export function restartAt(state: SyncState, lineIndex: number): SyncState {
  if (lineIndex < 0 || lineIndex >= state.lines.length) return state;
  const from = firstFlatOfLine(state.lines, lineIndex);
  return withLines(
    state,
    (lines) => {
      for (const line of lines.slice(lineIndex)) {
        for (const word of line.words) word.start = null;
      }
    },
    from,
  );
}

export function pendingWord(state: SyncState): SyncWord | null {
  const position = locate(state.lines, state.cursor);
  return position ? state.lines[position.lineIndex]!.words[position.wordIndex]! : null;
}

export function lineIndexOfCursor(state: SyncState) {
  return locate(state.lines, state.cursor)?.lineIndex ?? -1;
}

export function isLineTimed(line: SyncLine) {
  return line.words[0]?.start != null;
}

// Turns the draft into timed lines. A line with no timed first word is left out. Unmarked words
// inside a timed line join the word before them. Starts never go back in time. A word ends where
// the next word starts, and the last word ends where the next line starts or 0.6 s later.
export function timeDraft(lines: readonly SyncLine[]): { lines: TimedLine[]; omitted: number } {
  const segmented = lines.flatMap((line) => {
    if (!isLineTimed(line)) return [];
    const segments: { text: string; gap: string; start: number }[] = [];
    for (const word of line.words) {
      const previous = segments.at(-1);
      if (word.start == null) {
        if (previous) {
          previous.text += previous.gap + word.text;
          previous.gap = word.gap;
        }
        continue;
      }
      segments.push({ text: word.text, gap: word.gap, start: word.start });
    }
    return [{ prefix: line.prefix, segments }];
  });

  let last = 0;
  for (const line of segmented) {
    for (const segment of line.segments) {
      segment.start = Math.max(segment.start, last);
      last = segment.start;
    }
  }

  const timed: TimedLine[] = segmented.map((line, index) => {
    const lineStart = line.segments[0]!.start;
    const nextStart = segmented[index + 1]?.segments[0]?.start;
    const lineEnd = nextStart ?? line.segments.at(-1)!.start + TAIL_MS;
    return {
      start: lineStart,
      prefix: line.prefix,
      words: line.segments.map((segment, wordIndex) => ({
        start: segment.start,
        end: line.segments[wordIndex + 1]?.start ?? Math.max(lineEnd, line.segments.at(-1)!.start),
        value: segment.text + segment.gap,
      })),
    };
  });

  return { lines: timed, omitted: lines.length - timed.length };
}

// The enhanced LRC the sync editor saves: "[mm:ss.xx]<mm:ss.xx>word <mm:ss.xx>word<mm:ss.xx>".
export function formatSyncedLrc(lines: readonly TimedLine[]) {
  return lines
    .map((line) => {
      const words = line.words.map((word) => `<${formatStamp(word.start)}>${word.value}`);
      const end = line.words.at(-1)!.end ?? line.words.at(-1)!.start;
      return `[${formatStamp(line.start)}]${line.prefix}${words.join("")}<${formatStamp(end)}>`;
    })
    .join("\n");
}

export function buildSyncedLrc(lines: readonly SyncLine[]) {
  const { lines: timed, omitted } = timeDraft(lines);
  return {
    lrc: timed.length ? `${formatSyncedLrc(timed)}\n` : "",
    timedLines: timed.length,
    omitted,
  };
}
