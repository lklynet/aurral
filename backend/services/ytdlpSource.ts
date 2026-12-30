import * as v from "valibot";
import { asAppError } from "../../lib/errors.ts";
import { trackSearchArtist } from "./downloadJobs/trackSearchQueries.ts";
import { youtubeSongSearch, type YoutubeSongResult } from "./apiClients/youtube.ts";
import {
  DownloadSourceError,
  SourceBusyError,
  type DownloadSource,
  type ResolvedTrack,
} from "./download/downloadSource.ts";
import { getDownloadClient } from "./download/downloadClientSettings.ts";
import { logger } from "./logger.ts";
import { mergeSearchResults } from "./pipelineHelpers.ts";
import { buildSourceCandidates, prefilterCandidates } from "./trackMatching/index.ts";
import type { SearchTrackRequest } from "./trackMatching/trackIdentity.ts";
import { isRequestedYoutubeAlbum, readYoutubeUpload } from "./trackMatching/youtubeEvidence.ts";
import { assertYoutubeReady } from "./apiClients/youtubeLimit.ts";
import {
  publishedYoutubeSong,
  savedYoutubeSong,
  videoAudio,
  type YoutubeSong,
} from "./youtubeMatches.ts";
import {
  looksLikeInputUrl,
  parseYoutubeVideoUrl,
  songUrl,
  type YtdlpClient,
} from "./ytdlpClient.ts";

const ytdlpClient = getDownloadClient("ytdlp");
const VIDEO_RESULTS = 5;
const MANUAL_RESULTS = 10;
const LIVE_STATUSES = new Set(["is_live", "was_live", "post_live", "is_upcoming"]);
const video = v.object({
  url: v.pipe(v.string(), v.minLength(1)),
  cover: v.nullish(v.string()),
});

type YtdlpVideo = Awaited<ReturnType<YtdlpClient["search"]>>[number];
type YtdlpSong = ReturnType<typeof mapYoutubeSongResults>[number];
type YtdlpResult = YtdlpVideo | YtdlpSong | YoutubeSong;

export function isYtdlpLiveResult(result: Pick<YtdlpVideo, "liveStatus">) {
  return LIVE_STATUSES.has(
    String(result.liveStatus || "")
      .trim()
      .toLowerCase(),
  );
}

export function mapYoutubeSongResults(
  songs: YoutubeSongResult[],
  keepCover: (song: YoutubeSongResult) => boolean = () => false,
) {
  return songs.map((song) => ({
    ...song,
    url: songUrl(song.id),
    channel: song.artists[0] ?? "",
    cover: keepCover(song) ? song.cover : null,
    song: true as const,
    artist: song.artists[0] || song.title,
    durationMs: song.durationSec ? song.durationSec * 1000 : null,
  }));
}

export function mapYoutubeVideoResults<Video extends YtdlpVideo>(videos: Video[]) {
  return videos
    .filter((entry) => !isYtdlpLiveResult(entry))
    .map((entry) => ({
      ...entry,
      artist: entry.channel || entry.title,
      durationMs: entry.durationSec ? entry.durationSec * 1000 : null,
    }));
}

// A cover inside the file outranks every other cover of its album, so a song
// keeps its own only when it is from the requested album and Aurral has no
// release group to find that album's cover by. A flow keeps it too: its files
// live outside the Library, so no album cover is written beside them.
const searchSongs = async (query: string, track: ResolvedTrack, ephemeral: boolean) =>
  mapYoutubeSongResults(
    await youtubeSongSearch.search(query),
    (song) => ephemeral || (!track.albumMbid && isRequestedYoutubeAlbum(track, song.album)),
  );

const COVER_CACHE_TTL_MS = 2 * 60 * 1000;
const COVER_CACHE_LIMIT = 32;

type CoverAsset = { data: Uint8Array; format: string };

const prefetchedCovers = new Map<
  string,
  { expiresAt: number; promise: Promise<CoverAsset | null> }
>();

export function clearPrefetchedYtdlpCovers() {
  prefetchedCovers.clear();
}

async function fetchCover(url: string): Promise<CoverAsset | null> {
  try {
    const { fetchRemoteImage } = await import("./imageProxyService.ts");
    const { buffer, contentType } = await fetchRemoteImage(url);
    return { data: buffer, format: contentType };
  } catch (error) {
    logger.info("ytdlp", "Could not add the cover of a YouTube Music song", {
      url,
      error: asAppError(error)?.message || String(error),
    });
    return null;
  }
}

function prefetchCover(url: string) {
  const now = Date.now();
  const existing = prefetchedCovers.get(url);
  if (existing && existing.expiresAt > now) return existing.promise;
  if (prefetchedCovers.size >= COVER_CACHE_LIMIT) {
    const oldest = prefetchedCovers.keys().next().value;
    if (oldest !== undefined) prefetchedCovers.delete(oldest);
  }
  const promise = fetchCover(url);
  prefetchedCovers.set(url, { expiresAt: now + COVER_CACHE_TTL_MS, promise });
  return promise;
}

function releasePrefetchedCover(url: string, promise: Promise<CoverAsset | null>) {
  if (prefetchedCovers.get(url)?.promise === promise) {
    prefetchedCovers.delete(url);
  }
}

function consumeCover(url: string) {
  const entry = prefetchedCovers.get(url);
  prefetchedCovers.delete(url);
  if (entry && entry.expiresAt > Date.now()) return entry.promise;
  return fetchCover(url);
}

async function searchVideos(query: string, limit: number) {
  const videos = await ytdlpClient.search(query, { limit });
  return videos.filter((video) => !isYtdlpLiveResult(video));
}

// The release audio on the artist's channel is the copy to download, so the
// next query runs until a usable one turns up.
export function hasOfficialYoutubeAudio(
  aggregated: YtdlpVideo[],
  resolvedTrack: SearchTrackRequest,
) {
  const artistNames = [resolvedTrack.artistName, ...(resolvedTrack.artistAliases ?? [])].filter(
    Boolean,
  );
  return prefilterCandidates({
    source: "ytdlp",
    candidates: aggregated,
    request: resolvedTrack,
  }).some(
    (entry) =>
      !entry.rejected &&
      readYoutubeUpload(entry.candidate.title, entry.candidate.provider.uploader, artistNames)
        .officialAudio,
  );
}

const resultKey = (entry: YtdlpResult) =>
  String(entry.id || entry.url || "")
    .trim()
    .toLowerCase();

const toResults = (results: YtdlpResult[]) =>
  results.map((result) => ({
    ...result,
    artist: result.channel || result.title,
    durationMs: result.durationSec ? result.durationSec * 1000 : null,
  }));

export function primaryYtdlpSongQuery(
  track: Pick<ResolvedTrack, "artistName" | "trackName" | "artistAliases">,
) {
  const trackName = String(track.trackName || "").trim();
  if (!trackName) return null;
  const artistName = trackSearchArtist({
    artistName: String(track.artistName || "").trim(),
    artistAliases: track.artistAliases,
  });
  return artistName ? `${artistName} ${trackName}` : trackName;
}

function buildYtdlpSearchQueries(track: ResolvedTrack) {
  const trackName = String(track.trackName || "").trim();
  const artistName = trackSearchArtist({
    artistName: String(track.artistName || "").trim(),
    artistAliases: track.artistAliases,
  });
  if (!trackName) return { queries: [], fallbackQuery: null };
  const queries = artistName
    ? [`${artistName} ${trackName}`, `${artistName} ${trackName} official audio`]
    : [trackName];
  return { queries, fallbackQuery: artistName ? `${trackName} ${artistName}` : null };
}

async function searchSourceVideo(
  sourceVideoId: string | null | undefined,
  denied: ReadonlySet<string>,
) {
  if (!sourceVideoId || denied.has(sourceVideoId)) return null;
  assertYoutubeReady();
  try {
    const found = await ytdlpClient.lookupVideo(songUrl(sourceVideoId), { timeoutMs: 30_000 });
    if (!found || isYtdlpLiveResult(found)) return null;
    return toResults([found]);
  } catch (error) {
    if (error instanceof SourceBusyError) throw error;
    logger.info("ytdlp", "Playlist video is unavailable; searching by text", {
      videoId: sourceVideoId,
      error: asAppError(error)?.message || String(error),
    });
    return null;
  }
}

const couldBeTrack = async (
  track: ResolvedTrack,
  results: YtdlpResult[],
  decisions = ["accept", "verify"],
) =>
  (await buildSourceCandidates({ source: "ytdlp", results, request: track })).evaluations.some(
    ({ decision }) => decisions.includes(decision),
  );

async function knownSong(track: ResolvedTrack, denied: ReadonlySet<string>, ephemeral: boolean) {
  // A search may still find a better copy than one that only could be the track.
  const fits = async (song: YoutubeSong) =>
    !denied.has(song.id) &&
    Boolean(song.cover || !ephemeral) &&
    couldBeTrack(track, [song], ["accept"]);
  // YouTube may have removed the saved video. The download uses the same link right after.
  const saved = await savedYoutubeSong(track, fits);
  const playable = saved && (await videoAudio(saved.url)) ? saved : null;
  // Published videos come without a cover, which a flow needs.
  const known = playable ?? (ephemeral ? null : await publishedYoutubeSong(track, fits));
  if (!known) return null;
  const keepCover = ephemeral || (!track.albumMbid && isRequestedYoutubeAlbum(track, known.album));
  return { ...known, cover: keepCover ? known.cover : null };
}

async function searchTrack(
  track: ResolvedTrack,
  { denied, ephemeral = false }: { denied: ReadonlySet<string>; ephemeral?: boolean },
) {
  const exact = await searchSourceVideo(track.sourceVideoId, denied);
  if (exact) return exact;
  assertYoutubeReady();
  ytdlpClient.keepRunning();
  const { queries, fallbackQuery } = buildYtdlpSearchQueries(track);
  let lastError = "";
  const searchOnce = async <Result extends YtdlpResult>(
    query: string,
    search: (query: string) => Promise<Result[]>,
    retryRefused = false,
  ) => {
    try {
      return (await search(query)).filter((result) => !denied.has(result.id));
    } catch (error) {
      if (error instanceof SourceBusyError) throw error;
      lastError = asAppError(error)?.message || String(error);
      logger.warn("ytdlp", "yt-dlp search failed", { query, error: lastError });
      if (retryRefused && /connection refused|ECONNREFUSED/i.test(lastError)) {
        throw new SourceBusyError("YouTube refused the connection", Date.now() + 60_000, 120_000);
      }
      return [];
    }
  };

  const known = await knownSong(track, denied, ephemeral);
  if (known) return toResults([known]);

  // YouTube Music lists the release audio with its artists, album, and length,
  // so one request judges every copy. Videos are searched only when none of
  // its songs could be the track, and the title-first query only when none of
  // the videos could be either.
  const songs = queries[0]
    ? await searchOnce(queries[0], (query) => searchSongs(query, track, ephemeral))
    : [];
  const videos: YtdlpVideo[] = [];
  if (!(await couldBeTrack(track, songs))) {
    const seen = new Set<string>();
    for (const query of [...queries, fallbackQuery].filter((value): value is string =>
      Boolean(value),
    )) {
      if (hasOfficialYoutubeAudio(videos, track)) break;
      if (query === fallbackQuery && (await couldBeTrack(track, videos))) break;
      const found = await searchOnce(
        query,
        (text) => searchVideos(text, VIDEO_RESULTS),
        videos.length + songs.length === 0,
      );
      mergeSearchResults(videos, seen, found, resultKey);
    }
  }
  // A song id is also a video id. A video replaces the song with its id, so a
  // song judged off the requested album can still win as the artist's own
  // upload.
  const videoKeys = new Set(videos.map(resultKey));
  const results = [...songs.filter((song) => !videoKeys.has(resultKey(song))), ...videos];
  if (lastError && results.length === 0) throw new DownloadSourceError(lastError);
  return toResults(results);
}

async function manualLookupYoutubeUrl(input: string) {
  const parsed = parseYoutubeVideoUrl(input);
  if (!parsed) {
    throw new DownloadSourceError(
      "Paste a single YouTube or YouTube Music video link, or type a search query.",
    );
  }
  let found;
  try {
    found = await ytdlpClient.lookupVideo(parsed.url);
  } catch (error) {
    if (error instanceof DownloadSourceError || error instanceof SourceBusyError) throw error;
    throw new DownloadSourceError(
      asAppError(error)?.message || "Could not load that YouTube video.",
    );
  }
  if (!found) throw new DownloadSourceError("Could not load that YouTube video.");
  if (isYtdlpLiveResult(found)) {
    throw new DownloadSourceError("Live streams cannot be downloaded.");
  }
  return toResults([found]);
}

function throwFirstManualFailure(outcomes: PromiseSettledResult<YtdlpResult[]>[]) {
  for (const outcome of outcomes) {
    if (outcome.status !== "rejected") continue;
    if (outcome.reason instanceof SourceBusyError) throw outcome.reason;
    throw new DownloadSourceError(asAppError(outcome.reason)?.message || String(outcome.reason));
  }
}

async function manualSearchYoutubeText(track: ResolvedTrack, query: string) {
  assertYoutubeReady();
  const [songsOutcome, videosOutcome] = await Promise.allSettled([
    searchSongs(query, track, false),
    searchVideos(query, MANUAL_RESULTS),
  ]);
  const songs = songsOutcome.status === "fulfilled" ? songsOutcome.value : [];
  const videos = videosOutcome.status === "fulfilled" ? videosOutcome.value : [];
  if (songs.length === 0 && videos.length === 0) {
    throwFirstManualFailure([videosOutcome, songsOutcome]);
    return [];
  }
  const combined: YtdlpResult[] = [];
  const seen = new Set<string>();
  mergeSearchResults(combined, seen, songs.slice(0, MANUAL_RESULTS), resultKey);
  mergeSearchResults(combined, seen, videos.slice(0, MANUAL_RESULTS), resultKey);
  return toResults(combined);
}

export const ytdlpSource = {
  id: "ytdlp",
  get staging() {
    return ytdlpClient.stagingRoot();
  },
  manualInput: {
    label: "Search or YouTube link",
    placeholder: "Artist and track, or paste a YouTube link",
  },
  tracks: {
    search: (track, { denied, ephemeral }) => searchTrack(track, { denied, ephemeral }),
    async manualSearch(track, input?: string) {
      const trimmed = String(input ?? "").trim();
      if (trimmed && looksLikeInputUrl(trimmed)) return manualLookupYoutubeUrl(trimmed);
      const query = trimmed || primaryYtdlpSongQuery(track) || "";
      if (!query) throw new DownloadSourceError("Type a search query or paste a YouTube link.");
      return manualSearchYoutubeText(track, query);
    },
    async download({ result, directory, signal }) {
      if (!v.is(video, result)) throw new DownloadSourceError("No yt-dlp video URL available");
      const coverUrl = result.cover ?? null;
      const prefetched = coverUrl ? prefetchCover(coverUrl) : null;
      try {
        const downloaded = await ytdlpClient.downloadAudio(result.url, { directory, signal });
        return typeof downloaded === "string" ? { path: downloaded } : downloaded;
      } catch (error) {
        if (coverUrl && prefetched) releasePrefetchedCover(coverUrl, prefetched);
        if (error instanceof DownloadSourceError || error instanceof SourceBusyError) throw error;
        throw new DownloadSourceError(asAppError(error)?.message || String(error));
      }
    },
    async cover(result) {
      if (!v.is(video, result) || !result.cover) return null;
      return consumeCover(result.cover);
    },
  },
} satisfies DownloadSource;
