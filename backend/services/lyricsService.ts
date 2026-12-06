import { readFile, writeFile } from "node:fs/promises";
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
type LyricLine = { start?: number; value: string; words?: LyricWord[] };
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

function parseTimedLyrics(rawLines: string[], lines: string[]) {
  const timed: { start: number; value: string; words?: LyricWord[] }[] = [];
  let offset = 0;
  for (const [index, line] of lines.entries()) {
    const offsetTag = /\[offset:([+-]?\d+)\]/i.exec(line);
    if (offsetTag) offset = Number(offsetTag[1]);
    const timestamps = [...line.matchAll(/\[(\d+):([0-5]\d)(?:\.(\d{1,3}))?\]/g)];
    const value = line.replace(/\[(\d+):([0-5]\d)(?:\.(\d{1,3}))?\]/g, "").trim();
    // A line repeated under several timestamps can't share one word timing.
    const rawLine = rawLines[index] ?? "";
    const words =
      timestamps.length === 1
        ? lineWords(rawLine.replace(/\[(\d+):([0-5]\d)(?:\.(\d{1,3}))?\]/g, ""))
        : undefined;
    for (const match of timestamps) {
      timed.push({
        start: stampMs(match[1], match[2], match[3]),
        value,
        ...(words && { words }),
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
      const text = withoutWordTimestamps(entry.text);
      const words = synced ? lineWords(entry.text) : undefined;
      return {
        ...(synced && { start: entry.timestamp }),
        value: text === entry.text ? text : text.trim(),
        ...(words && { words }),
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
    lines: lyrics.line.map(({ start, value, words }) => ({
      start: start === undefined ? undefined : Math.max(0, start - offset),
      value,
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
