import { setTimeout } from "node:timers/promises";
import * as v from "valibot";
import { UUID_REGEX } from "../../lib/uuid.ts";
import { db } from "../config/db-sqlite.ts";
import type { YoutubeMatchesRow } from "../db/rows.ts";
import { handleYoutubeRateLimit } from "./apiClients/youtubeLimit.ts";
import { getDownloadClient } from "./download/downloadClientSettings.ts";
import { getRecordingVideos } from "./providers/metadataProvider.ts";
import { songUrl } from "./ytdlpClient.ts";
import type { YtdlpInfo } from "./ytdlpProcess.ts";

const KEEP_MS = 180 * 24 * 60 * 60 * 1000;
const PUBLISHED_TRIES = 2;
const PUBLISHED_WAIT_MS = 1500;

const youtubeSongSchema = v.looseObject({
  id: v.pipe(v.string(), v.minLength(1)),
  url: v.pipe(v.string(), v.url()),
  title: v.string(),
  channel: v.string(),
  artist: v.string(),
  artists: v.optional(v.array(v.string())),
  album: v.nullish(v.string()),
  cover: v.nullish(v.string()),
  durationSec: v.nullable(v.number()),
  durationMs: v.nullable(v.number()),
  song: v.optional(v.literal(true)),
});

export type YoutubeSong = v.InferOutput<typeof youtubeSongSchema>;

type MatchTrack = {
  artistName?: string | null;
  trackName?: string | null;
  albumName?: string | null;
  trackMbid?: string | null;
};

const read = db.prepare<[string, number], Pick<YoutubeMatchesRow, "result">>(
  "SELECT result FROM youtube_matches WHERE track_key = ? AND matched_at > ?",
);
const write = db.prepare<[string, string, number]>(
  `INSERT INTO youtube_matches (track_key, result, matched_at) VALUES (?, ?, ?)
   ON CONFLICT(track_key) DO UPDATE SET result = excluded.result, matched_at = excluded.matched_at`,
);
const forget = db.prepare<[string]>("DELETE FROM youtube_matches WHERE track_key = ?");
const forgetOld = db.prepare<[number]>("DELETE FROM youtube_matches WHERE matched_at <= ?");

function trackKey({ artistName, trackName, albumName, trackMbid }: MatchTrack) {
  if (trackMbid && UUID_REGEX.test(trackMbid)) return trackMbid.toLowerCase();
  return [artistName, trackName, albumName]
    .map((part) =>
      String(part ?? "")
        .trim()
        .toLowerCase(),
    )
    .join("\0");
}

function readSong(track: MatchTrack): YoutubeSong | null {
  const row = read.get(trackKey(track), Date.now() - KEEP_MS);
  if (!row) return null;
  try {
    const parsed = v.safeParse(youtubeSongSchema, JSON.parse(row.result));
    return parsed.success ? parsed.output : null;
  } catch {
    return null;
  }
}

export function saveYoutubeSong(track: MatchTrack, song: YoutubeSong) {
  const now = Date.now();
  forgetOld.run(now - KEEP_MS);
  write.run(trackKey(track), JSON.stringify(song), now);
}

export function forgetYoutubeSong(track: MatchTrack) {
  forget.run(trackKey(track));
}

export function clearYoutubeSongs() {
  db.prepare("DELETE FROM youtube_matches").run();
}

function toSong(id: string, info: YtdlpInfo): YoutubeSong {
  const artists = (info.artists ?? [info.artist ?? ""]).filter(Boolean);
  const channel = info.channel || info.uploader || "";
  const duration = info.duration ?? null;
  const shared = {
    id,
    cover: null,
    album: info.album ?? null,
    durationSec: duration,
    durationMs: duration ? duration * 1000 : null,
  };
  const [artist] = artists;
  return info.track && artist
    ? {
        ...shared,
        url: songUrl(id),
        title: info.track,
        channel: artist,
        artist,
        artists,
        song: true,
      }
    : {
        ...shared,
        url: `https://www.youtube.com/watch?v=${id}`,
        title: info.title ?? "",
        channel,
        artist: channel,
      };
}

type Fits = (song: YoutubeSong) => Promise<boolean>;

export async function savedYoutubeSong(track: MatchTrack, fits: Fits) {
  const saved = readSong(track);
  return saved && (await fits(saved)) ? saved : null;
}

async function publishedIds(recordingId: string) {
  const timer = new AbortController();
  try {
    return await Promise.race([
      getRecordingVideos(recordingId),
      setTimeout(PUBLISHED_WAIT_MS, [], { signal: timer.signal, ref: false }),
    ]);
  } catch {
    return [];
  } finally {
    timer.abort();
  }
}

/** Null when YouTube no longer has the video. */
export const videoAudio = (url: string) =>
  getDownloadClient("ytdlp")
    .audio(url)
    .catch((error) => {
      handleYoutubeRateLimit(error);
      return null;
    });

// The link already names the recording, so a song listed on another album only has to have the
// right title, artist and length, and an album that isn't live or a remix.
async function matchPublished(song: YoutubeSong, track: MatchTrack, fits: Fits) {
  if (await fits(song)) return song;
  const { song: isSong, ...upload } = song;
  if (!isSong || !(await fits({ ...song, album: track.albumName }))) return null;
  return (await fits(upload)) ? upload : null;
}

// MusicBrainz also links music videos and other cuts, so YouTube's own title, artist and
// length have to fit the track like those of a search result.
export async function publishedYoutubeSong(track: MatchTrack, fits: Fits, signal?: AbortSignal) {
  const recordingId = track.trackMbid?.toLowerCase() ?? "";
  if (!UUID_REGEX.test(recordingId)) return null;
  for (const id of (await publishedIds(recordingId)).slice(0, PUBLISHED_TRIES)) {
    if (signal?.aborted) return null;
    const audio = await videoAudio(songUrl(id));
    if (audio?.info.id !== id) continue;
    const song = toSong(id, audio.info);
    const match = await matchPublished(song, track, fits);
    if (match) return match;
  }
  return null;
}
