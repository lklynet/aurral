import type { LyricAgent, LyricWord } from "./lyricsGroups.ts";

// Draft for the word-sync editor. Times are milliseconds on the same clock as the player.
export interface SyncWord {
  text: string;
  // Separator written after the word: " " between spaced words, "" between CJK characters.
  gap: string;
  start: number | null;
  // When the key was let go: the word ends there. Without it the word runs to the next one.
  end?: number | null;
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
  // Set when the marks are taken on the romaji instead: `words` are then the romaji words and
  // these are the line's own words, which get their times from the romaji marks on save.
  primary?: SyncWord[];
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
  // The singer the server split off the line ("v1:" and so on are not in value then).
  agent?: LyricAgent;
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
const TAP_TAIL_MAX_MS = 2000;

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
// With `onRomaji`, a line that has a secondary line (its romaji) is marked on that text instead.
export function draftFromLines(
  lines: readonly SourceLine[],
  { onRomaji = false }: { onRomaji?: boolean } = {},
): SyncLine[] {
  return lines.flatMap((line) => {
    const prefix = line.agent ? `${line.agent}:` : (DUET_PREFIX.exec(line.value)?.[0] ?? "");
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
      : splitWords(line.value.replace(DUET_PREFIX, ""));
    if (!words.length && line.start === undefined && !secondary.length) return [];
    const guide = onRomaji && words.length && secondary[0] ? splitWords(secondary[0]) : [];
    if (guide.length) {
      return [
        { prefix, start: line.start, marked: false, words: guide, secondary, primary: words },
      ];
    }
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
      const word = line.words[position.wordIndex]!;
      word.start = Math.round(ms);
      word.end = null;
      line.marked = true;
    },
    state.cursor + 1,
  );
}

// A press shorter than this is a tap: the word runs on to the next mark, with no pause.
export const HOLD_MIN_MS = 200;

// Letting go of Space: the word marked last ends at `ms`, so a pause before the next word stays
// a pause. A tap, a release before the word started, or a second one changes nothing.
export function releaseMark(state: SyncState, ms: number): SyncState {
  if (state.cursor <= 0) return state;
  const position = locate(state.lines, state.cursor - 1);
  if (!position) return state;
  const word = state.lines[position.lineIndex]!.words[position.wordIndex]!;
  if (word.start == null || word.end != null || ms - word.start < HOLD_MIN_MS) return state;
  return withLines(
    state,
    (lines) => {
      lines[position.lineIndex]!.words[position.wordIndex]!.end = Math.round(ms);
    },
    state.cursor,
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
      const word = line.words[position.wordIndex]!;
      word.start = null;
      word.end = null;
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
      for (const word of line.words.slice(position.wordIndex)) {
        word.start = null;
        word.end = null;
      }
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
        for (const word of line.words) {
          word.start = null;
          word.end = null;
        }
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

// The weight a piece of text has when a line is shared out by characters, as the player does it.
const weightOf = (text: string) => Math.max(1, text.replace(/\s+/g, "").length);

// Times the line's own words from marks taken on its romaji. Both texts are counted in characters:
// a word starting a third into the line starts when a third of the romaji is sung, between the
// marks around it. The player fills the romaji with the same count, so it lands on the marks.
export function projectWords(
  own: readonly SyncWord[],
  marks: readonly LyricWord[],
  lineEnd: number,
): LyricWord[] {
  const ownTotal = own.reduce((sum, word) => sum + weightOf(word.text), 0);
  const shares: number[] = [];
  let ownBefore = 0;
  for (const word of own) {
    shares.push(ownBefore / ownTotal);
    ownBefore += weightOf(word.text);
  }
  shares.push(1);
  // A pause lands between two words of the original, at the boundary nearest to it.
  const nearestBoundary = (share: number) =>
    shares.reduce((best, at) => (Math.abs(at - share) < Math.abs(best - share) ? at : best));

  const total = marks.reduce((sum, mark) => sum + weightOf(mark.value), 0);
  // Points (share of the romaji, time). A pause after a mark adds its end at the same share as the
  // next start, so the original text waits there too.
  const anchors: { at: number; time: number }[] = [];
  let before = 0;
  marks.forEach((mark, index) => {
    const previous = marks[index - 1];
    const afterPause = previous?.end !== undefined && previous.end < mark.start;
    anchors.push({
      at: afterPause ? nearestBoundary(before / total) : before / total,
      time: mark.start,
    });
    before += weightOf(mark.value);
    const next = marks[index + 1];
    if (next && mark.end !== undefined && mark.end < next.start) {
      anchors.push({ at: nearestBoundary(before / total), time: mark.end });
    }
  });
  for (let index = 1; index < anchors.length; index += 1) {
    anchors[index]!.at = Math.max(anchors[index]!.at, anchors[index - 1]!.at);
  }
  const last = marks.at(-1);
  anchors.push({ at: 1, time: Math.max(last?.end ?? lineEnd, last?.start ?? lineEnd) });
  // `early` takes the end of a pause, otherwise the start after it.
  const timeAt = (share: number, early: boolean) => {
    const same = anchors.filter((anchor) => Math.abs(anchor.at - share) < 1e-9);
    if (same.length) return (early ? same[0] : same.at(-1))!.time;
    const index = anchors.findLastIndex((anchor) => anchor.at < share);
    const from = anchors[Math.max(0, index)]!;
    const to = anchors[Math.min(anchors.length - 1, index + 1)]!;
    if (to.at <= from.at) return from.time;
    return Math.round(from.time + ((share - from.at) / (to.at - from.at)) * (to.time - from.time));
  };
  return own.map((word, index) => ({
    start: timeAt(shares[index]!, false),
    end: timeAt(shares[index + 1]!, true),
    value: word.text + word.gap,
  }));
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
  type Segment = { text: string; gap: string; start: number; end: number | null };
  type Draft = {
    primary?: SyncWord[];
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
            // An untimed word sung inside the one before: that word now runs to the next mark.
            previous.text += previous.gap + word.text;
            previous.gap = word.gap;
            previous.end = null;
          }
          continue;
        }
        segments.push({ text: word.text, gap: word.gap, start: word.start, end: word.end ?? null });
      }
      drafts.push({
        primary: line.primary,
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
        text: plainText(line.primary ?? line.words),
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
    // A tapped last word runs to the next line, but not through a long instrumental. A held one
    // ends where it was let go, up to the next line.
    const lineEnd = Math.min(nextStart ?? lastStart + TAIL_MS, lastStart + TAP_TAIL_MAX_MS);
    const lineLimit = nextStart ?? Number.POSITIVE_INFINITY;
    const marked = segments.map((segment, wordIndex) => {
      const following = segments[wordIndex + 1]?.start;
      const next = following ?? Math.max(lineEnd, lastStart);
      const held = segment.end != null && segment.end > segment.start ? segment.end : null;
      return {
        start: segment.start,
        end: held === null ? next : Math.min(held, following ?? lineLimit),
        value: segment.text + segment.gap,
      };
    });
    const words = draft.primary ? projectWords(draft.primary, marked, lineEnd) : marked;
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
            .map((word, index) => {
              const next = line.words[index + 1];
              // A word that ends before the next starts closes with its own tag: a pause.
              const pause = next && word.end !== undefined && word.end < next.start;
              return `<${formatStamp(word.start)}>${word.value}${pause ? `<${formatStamp(word.end!)}>` : ""}`;
            })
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
