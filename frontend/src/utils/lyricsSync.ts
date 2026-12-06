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
  // The line's timestamp as loaded. An unmarked line is saved with it and no word timings.
  start?: number;
  // Session marks always fill a line from its first word, so a marked line has its first word timed.
  marked: boolean;
  words: SyncWord[];
  // Other lines under the same timestamp (romaji, translation). Saved as plain text.
  secondary: string[];
}

export interface SyncState {
  lines: SyncLine[];
  // Flat index of the word the next mark will time.
  cursor: number;
}

export interface SourceLine {
  start?: number;
  value: string;
  words?: readonly LyricWord[];
  secondary?: readonly string[];
}

export interface TimedLine {
  start: number;
  prefix: string;
  // Word-timed when non-empty; a plain line otherwise.
  words: LyricWord[];
  text: string;
  secondary: string[];
}

const DUET_PREFIX = /^v\d+:/;
const CJK = /[぀-ヿ㐀-鿿豈-﫿가-힯]/;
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

// Lines that carry only a timestamp and no text are kept when they have a start or secondary lines.
export function draftFromLines(lines: readonly SourceLine[]): SyncLine[] {
  return lines.flatMap((line) => {
    const prefix = DUET_PREFIX.exec(line.value)?.[0] ?? "";
    const secondary = (line.secondary ?? [])
      .map((text) => text.replace(DUET_PREFIX, "").trim())
      .filter(Boolean);
    const words = line.words?.length
      ? line.words.flatMap((word, index, all) => {
          const text = word.value.trim();
          if (!text) return [];
          const next = all[index + 1];
          const gap = /\s$/.test(word.value) || (next && /^\s/.test(next.value)) ? " " : "";
          return [{ text, gap, start: null }];
        })
      : splitWords(line.value.slice(prefix.length));
    if (!words.length && line.start === undefined && !secondary.length) return [];
    return [{ prefix, start: line.start, marked: false, words, secondary }];
  });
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
      const line = lines[position.lineIndex]!;
      line.words[position.wordIndex]!.start = Math.round(ms);
      line.marked = true;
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
      const line = lines[position.lineIndex]!;
      line.words[position.wordIndex]!.start = null;
      if (position.wordIndex === 0) line.marked = false;
    },
    cursor,
  );
}

// Skip: the rest of the current line stays untimed, and the editor moves to the next line.
export function skipLine(state: SyncState): SyncState {
  const position = locate(state.lines, state.cursor);
  if (!position) return state;
  return withLines(
    state,
    (lines) => {
      const line = lines[position.lineIndex]!;
      for (const word of line.words.slice(position.wordIndex)) word.start = null;
    },
    firstFlatOfLine(state.lines, position.lineIndex + 1),
  );
}

// Restart from a line: forget every mark from that line on and time it again.
export function restartAt(state: SyncState, lineIndex: number): SyncState {
  if (lineIndex < 0 || lineIndex >= state.lines.length) return state;
  const from = firstFlatOfLine(state.lines, lineIndex);
  return withLines(
    state,
    (lines) => {
      for (const line of lines.slice(lineIndex)) {
        line.marked = false;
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

const plainText = (words: readonly SyncWord[]) =>
  words
    .map((word) => `${word.text}${word.gap}`)
    .join("")
    .trim();

// Turns the draft into lines to save. A marked line gets word timings: unmarked words inside it
// join the word before them. A line nobody marked keeps its original start as a plain line. A line
// with no start and no mark is left out. Timed starts never go back in time. A word ends where the
// next word starts, and the last word ends where the next line starts or 0.6 s later.
export function timeDraft(lines: readonly SyncLine[]): { lines: TimedLine[]; omitted: number } {
  type Segment = { text: string; gap: string; start: number };
  type Draft = {
    prefix: string;
    secondary: string[];
    segments: Segment[] | null;
    start: number;
    text: string;
  };
  const drafts: Draft[] = [];
  for (const line of lines) {
    if (line.marked && line.words[0]?.start != null) {
      const segments: Segment[] = [];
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
      drafts.push({
        prefix: line.prefix,
        secondary: line.secondary,
        segments,
        start: segments[0]!.start,
        text: "",
      });
    } else if (line.start !== undefined) {
      drafts.push({
        prefix: line.prefix,
        secondary: line.secondary,
        segments: null,
        start: line.start,
        text: plainText(line.words),
      });
    }
  }

  let last = 0;
  for (const draft of drafts) {
    for (const segment of draft.segments ?? []) {
      segment.start = Math.max(segment.start, last);
      last = segment.start;
    }
    if (draft.segments) draft.start = draft.segments[0]!.start;
  }

  const timed: TimedLine[] = drafts.map((draft, index) => {
    if (!draft.segments) {
      return {
        start: draft.start,
        prefix: draft.prefix,
        words: [],
        text: draft.text,
        secondary: draft.secondary,
      };
    }
    const segments = draft.segments;
    const lastStart = segments.at(-1)!.start;
    const nextStart = drafts[index + 1]?.start;
    const lineEnd = nextStart ?? lastStart + TAIL_MS;
    const words = segments.map((segment, wordIndex) => ({
      start: segment.start,
      end: segments[wordIndex + 1]?.start ?? Math.max(lineEnd, lastStart),
      value: segment.text + segment.gap,
    }));
    return {
      start: draft.start,
      prefix: draft.prefix,
      words,
      text: words
        .map((word) => word.value)
        .join("")
        .trim(),
      secondary: draft.secondary,
    };
  });

  return { lines: timed, omitted: lines.length - timed.length };
}

// The LRC the sync editor saves. A word-timed line is "[mm:ss.xx]<mm:ss.xx>word <mm:ss.xx>word<mm:ss.xx>".
// Secondary lines repeat the line's timestamp, with plain text.
export function formatSyncedLrc(lines: readonly TimedLine[]) {
  return lines
    .flatMap((line) => {
      const stamp = `[${formatStamp(line.start)}]`;
      const body = line.words.length
        ? `${line.prefix}${line.words
            .map((word) => `<${formatStamp(word.start)}>${word.value}`)
            .join("")}<${formatStamp(line.words.at(-1)!.end ?? line.words.at(-1)!.start)}>`
        : `${line.prefix}${line.text}`;
      return [`${stamp}${body}`, ...line.secondary.map((text) => `${stamp}${text}`)];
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
