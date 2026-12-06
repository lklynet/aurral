import { randomUUID } from "node:crypto";
import { readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import type { ILyricsTag } from "music-metadata";
import { parseFile } from "./musicMetadata.ts";
import type { RequestUser } from "../middleware/requestUser.ts";
import { asAppError } from "../../lib/errors.ts";
import { getSong, resolveStreamPath } from "./subsonicLibraryService.ts";
import { lrclibGetLyrics } from "./apiClients/lrclib.ts";
import { parseFriendMediaPath } from "./friendLibraries/friendLibraryStore.ts";
import { libraryFolderOwner } from "./libraryFolders.ts";

type LyricWord = { start: number; end?: number; value: string };
type LyricAgent = "v1" | "v2" | "v1000";
type LyricLine = { start?: number; value: string; words?: LyricWord[]; agent?: LyricAgent };
type Lyrics = { lang: string; synced: boolean; offset?: number; line: LyricLine[] };
type LyricsLookup = {
  filePath?: string | null;
  artist: string;
  title: string;
  album?: string | null;
  durationSec?: number | null;
};

const WORD_TIMESTAMP = / ?<\d+:[0-5]\d(?:\.\d{1,3})?> ?/g;
const withoutWordTimestamps = (text: string) =>
  text.replace(WORD_TIMESTAMP, (stamp) => (stamp.trim() === stamp ? "" : " "));

const WORD_STAMP_SPLIT = /<(\d+):([0-5]\d)(?:\.(\d{1,3}))?>/;
const stampMs = (minutes: string | undefined, seconds: string | undefined, fraction = "") =>
  (Number(minutes) * 60 + Number(seconds)) * 1000 + Number(fraction.padEnd(3, "0"));

// Enhanced LRC: "<00:01.00>Is <00:01.50>this<00:02.00>". A stamp with no text after it ends the
// word before it. Lines without word stamps get no words.
function lineWords(text: string): LyricWord[] | undefined {
  const parts = text.split(WORD_STAMP_SPLIT);
  if (parts.length < 5) return undefined;
  const words: LyricWord[] = [];
  for (let index = 1; index < parts.length; index += 4) {
    const start = stampMs(parts[index], parts[index + 1], parts[index + 2]);
    const value = parts[index + 3] ?? "";
    const previous = words.at(-1);
    if (previous && previous.end === undefined) previous.end = start;
    if (value.trim()) words.push({ start, value: words.length ? value : value.trimStart() });
  }
  const last = words.at(-1);
  if (last) last.value = last.value.trimEnd();
  return words.length ? words : undefined;
}

// Singer prefix right after a line's timestamp: "v1:", "v2: ", "v1000:" (any case). v1 is the
// lead singer, v2 a second singer, v1000 everyone together.
const AGENT_PREFIX = /^v(1000|1|2)\s*:\s*/i;
function splitAgent(text: string): { agent?: LyricAgent; text: string } {
  const match = AGENT_PREFIX.exec(text);
  if (!match) return { text };
  return { agent: `v${match[1]}` as LyricAgent, text: text.slice(match[0].length) };
}

// Word timings keep the prefix only when it landed inside the first word's text.
function withoutAgentPrefix(words: LyricWord[] | undefined, agent?: LyricAgent) {
  const [first, ...rest] = words ?? [];
  if (!agent || !first) return words;
  const value = first.value.replace(AGENT_PREFIX, "");
  if (value === first.value) return words;
  const kept = value.trim() ? [{ ...first, value }, ...rest] : rest;
  return kept.length ? kept : undefined;
}

function parseTimedLyrics(rawLines: string[], lines: string[]) {
  const timed: { start: number; value: string; words?: LyricWord[]; agent?: LyricAgent }[] = [];
  let offset = 0;
  for (const [index, line] of lines.entries()) {
    const offsetTag = /\[offset:([+-]?\d+)\]/i.exec(line);
    if (offsetTag) offset = Number(offsetTag[1]);
    const timestamps = [...line.matchAll(/\[(\d+):([0-5]\d)(?:\.(\d{1,3}))?\]/g)];
    const { agent, text: value } = splitAgent(
      line.replace(/\[(\d+):([0-5]\d)(?:\.(\d{1,3}))?\]/g, "").trim(),
    );
    // A line repeated under several timestamps can't share one word timing.
    const rawLine = rawLines[index] ?? "";
    const words =
      timestamps.length === 1
        ? withoutAgentPrefix(
            lineWords(rawLine.replace(/\[(\d+):([0-5]\d)(?:\.(\d{1,3}))?\]/g, "")),
            agent,
          )
        : undefined;
    for (const match of timestamps) {
      timed.push({
        start: stampMs(match[1], match[2], match[3]),
        value,
        ...(words && { words }),
        ...(agent && { agent }),
      });
    }
  }
  return timed.length ? { offset, line: timed.sort((a, b) => a.start - b.start) } : null;
}

function textLyrics(text: string | undefined): Omit<Lyrics, "lang"> | null {
  const rawLines = String(text || "")
    .replace(/^\uFEFF/, "")
    .split(/\r?\n/);
  const lines = rawLines.map(withoutWordTimestamps);
  const timed = parseTimedLyrics(rawLines, lines);
  if (timed) return { synced: true, ...timed };
  const line = lines
    .filter((value) => !/^\s*\[[a-z]+:.*\]\s*$/i.test(value))
    .map((value) => ({ value: value.trim() }));
  while (line.length && !line[0]?.value) line.shift();
  while (line.length && !line.at(-1)?.value) line.pop();
  return line.length ? { synced: false, line } : null;
}

function embeddedLyrics(tag: ILyricsTag): Omit<Lyrics, "lang"> | null {
  const synchronized = Array.isArray(tag.syncText) ? tag.syncText : [];
  if (synchronized.length) {
    const synced =
      tag.timeStampFormat === 2 &&
      synchronized.every(
        (entry) =>
          typeof entry.timestamp === "number" &&
          Number.isFinite(entry.timestamp) &&
          entry.timestamp >= 0,
      );
    const line: LyricLine[] = synchronized.map((entry) => {
      const plain = withoutWordTimestamps(entry.text);
      const { agent, text } = synced ? splitAgent(plain) : { text: plain };
      const words = synced ? withoutAgentPrefix(lineWords(entry.text), agent) : undefined;
      return {
        ...(synced && { start: entry.timestamp }),
        value: text === plain && plain === entry.text ? text : text.trim(),
        ...(words && { words }),
        ...(agent && { agent }),
      };
    });
    if (synced) line.sort((a, b) => (a.start ?? 0) - (b.start ?? 0));
    return { synced, line };
  }
  return textLyrics(tag.text);
}

const sidecarPathOf = (filePath: string) =>
  path.join(path.dirname(filePath), `${path.parse(filePath).name}.lrc`);

async function localLyrics(filePath: string): Promise<Lyrics[]> {
  if (parseFriendMediaPath(filePath)) return [];
  const sidecarPath = sidecarPathOf(filePath);
  try {
    const lyrics = textLyrics(await readFile(sidecarPath, "utf8"));
    if (lyrics) return [{ lang: "und", ...lyrics }];
  } catch (error) {
    const code = asAppError(error)?.code;
    if (code !== "ENOENT" && code !== "ENOTDIR") throw error;
  }
  return parseFile(filePath, { skipCovers: true })
    .then((metadata) =>
      (metadata.common.lyrics || []).flatMap((tag) => {
        const lyrics = embeddedLyrics(tag);
        return lyrics ? [{ lang: tag.language || "und", ...lyrics }] : [];
      }),
    )
    .catch(() => []);
}

async function findLyrics({ filePath, ...track }: LyricsLookup): Promise<Lyrics[]> {
  const local = filePath ? await localLyrics(filePath) : [];
  if (local.length) return local;
  const online = textLyrics((await lrclibGetLyrics(track)) || "");
  return online ? [{ lang: "und", ...online }] : [];
}

export async function findTrackLyrics(lookup: LyricsLookup) {
  const found = await findLyrics(lookup);
  const lyrics = found.find((entry) => entry.synced) ?? found[0];
  if (!lyrics) return null;
  const offset = lyrics.offset ?? 0;
  return {
    synced: lyrics.synced,
    lines: lyrics.line.map(({ start, value, words, agent }) => ({
      start: start === undefined ? undefined : Math.max(0, start - offset),
      value,
      ...(agent && { agent }),
      ...(words && {
        words: words.map((word) => ({
          start: Math.max(0, word.start - offset),
          ...(word.end !== undefined && { end: Math.max(0, word.end - offset) }),
          value: word.value,
        })),
      }),
    })),
  };
}

export async function getLyricsBySongId(id: string, user: RequestUser) {
  const song = getSong(id, user);
  const filePath = song && resolveStreamPath(id, user);
  if (!filePath) return [];
  const lyrics = await findLyrics({
    filePath,
    artist: song.artist,
    title: song.title || "",
    album: song.album,
    durationSec: song.duration,
  });
  return lyrics.map((entry) => ({
    displayArtist: song.artist,
    displayTitle: song.title,
    ...entry,
    line: entry.line.map(({ start, value }) => ({ start, value })),
  }));
}

// Other players reading the Library (Plex, Jellyfin, Navidrome) only see lyrics in files.
// A plugin can file a download in a read-only folder, which Aurral never writes to.
export async function saveSidecarLyrics(
  filePath: string,
  track: { artist?: string | null; title?: string | null; album?: string | null },
) {
  if (!track.artist?.trim() || !track.title?.trim()) return false;
  if (libraryFolderOwner(filePath) !== "aurral") return false;
  if ((await localLyrics(filePath)).length) return false;
  const durationSec = await parseFile(filePath, { duration: true, skipCovers: true })
    .then((metadata) => metadata.format.duration ?? null)
    .catch(() => null);
  const text = await lrclibGetLyrics({
    artist: track.artist,
    title: track.title,
    album: track.album,
    durationSec,
  });
  if (!text || !textLyrics(text)) return false;
  try {
    await writeFile(sidecarPathOf(filePath), `${text.trim()}\n`, { flag: "wx" });
  } catch (error) {
    if (asAppError(error)?.code === "EEXIST") return false;
    throw error;
  }
  return true;
}

export const SYNC_EDITOR_TAG = "[re:aurral-sync-editor]";
export const MAX_SYNCED_LRC_BYTES = 512 * 1024;

const HEADER_LINE = /^\s*\[([a-z]+):[^\]]*\]\s*$/i;

// Header tags of the .lrc being replaced ([re:], [ar:], [ti:] ...). [offset:] is left out because
// the saved times already have it applied. The editor's own tag is added when it isn't there.
function sidecarText(previous: string | null, lrc: string) {
  const headers = [
    ...new Set(
      (previous ?? "")
        .replace(/^\uFEFF/, "")
        .split(/\r?\n/)
        .filter((line) => {
          const match = HEADER_LINE.exec(line);
          return match !== null && match[1]!.toLowerCase() !== "offset";
        })
        .map((line) => line.trim()),
    ),
  ];
  if (!headers.includes(SYNC_EDITOR_TAG)) headers.push(SYNC_EDITOR_TAG);
  const body = lrc.replace(/^\uFEFF/, "").trimEnd();
  return `${[...headers, body].join("\n")}\n`;
}

// Admin edits from the player's sync editor. Writes only inside the Library folder, keeps the
// previous .lrc as .lrc.bak, and swaps the file in with a rename so a reader never sees half of it.
export async function saveSyncedSidecar(filePath: string, lrc: string): Promise<boolean> {
  if (libraryFolderOwner(filePath) !== "aurral") return false;
  const sidecar = sidecarPathOf(filePath);
  const previous = await readFile(sidecar, "utf8").catch((error) => {
    if (asAppError(error)?.code === "ENOENT") return null;
    throw error;
  });
  if (previous !== null) await writeFile(`${sidecar}.bak`, previous);
  const temp = `${sidecar}.${randomUUID()}.tmp`;
  try {
    await writeFile(temp, sidecarText(previous, lrc));
    await rename(temp, sidecar);
  } catch (error) {
    await rm(temp, { force: true });
    throw error;
  }
  return true;
}
