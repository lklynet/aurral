import {
  prefetchYoutubeSongSearch,
  prefetchYoutubeWebVideoSearch,
  type YoutubeWebVideoResult,
} from "./apiClients/youtube.ts";
import { getDownloadClient } from "./download/downloadClientSettings.ts";
import { getRejectedSourcesForTarget } from "./downloadJobs/rejectedSources.ts";
import { getEnabledDownloadSources } from "./downloadSourceService.ts";
import { db } from "../config/db-sqlite.ts";
import { youtubeLimited } from "./apiClients/youtubeLimit.ts";
import { getLibraryTrackOwnership } from "./libraryQueryService.ts";
import { getCachedAlbumByMbidSync } from "./providers/metadataProvider.ts";
import { selectAlbumRelease } from "./providers/metadataRanking.ts";
import { buildSourceCandidates, usableEvaluationEntries } from "./trackMatching/index.ts";
import {
  forgetYoutubeSong,
  publishedYoutubeSong,
  savedYoutubeSong,
  saveYoutubeSong,
  type YoutubeSong,
} from "./youtubeMatches.ts";
import { parseYoutubeVideoUrl } from "./ytdlpClient.ts";
import {
  hasOfficialYoutubeAudio,
  isYtdlpLiveResult,
  mapYoutubeSongResults,
  mapYoutubeVideoResults,
  primaryYtdlpSongQuery,
} from "./ytdlpSource.ts";

export type FastYtdlpPrepareTrack = {
  artistName: string;
  trackName: string;
  albumName?: string | null;
  albumMbid?: string | null;
  artistMbid?: string | null;
  trackMbid?: string | null;
  releaseMbid?: string | null;
  durationMs?: number | null;
  artistAliases?: string[];
};

const PREPARE_COOLDOWN_MS = 5 * 60_000;
const MAX_PREPARED_ENTRIES = 64;
const MAX_CONCURRENT_PREPARES = 2;
const VIDEO_RESULTS = 5;
const ALBUM_LOOKAHEAD_DELAY_MS = 250;

const downloadsBusy = db.prepare<[number], { id: string }>(
  "SELECT id FROM download_jobs WHERE status = 'downloading' LIMIT 1 OFFSET ?",
);
const downloadsQueued = db.prepare<[], { id: string }>(
  "SELECT id FROM download_jobs WHERE status IN ('pending', 'downloading') LIMIT 1",
);
const preparedAt = new Map<string, number>();
let activePrepares = 0;

function normalizeKeyPart(value: string | null | undefined) {
  return String(value || "")
    .trim()
    .toLowerCase();
}

function prepareKey(track: FastYtdlpPrepareTrack) {
  return `${normalizeKeyPart(track.artistName)}\0${normalizeKeyPart(track.trackName)}\0${normalizeKeyPart(track.albumName)}`;
}

function canRunFastPrepare() {
  return !youtubeLimited() && getEnabledDownloadSources("track")[0]?.id === "ytdlp";
}

function prunePreparedHistory(now: number) {
  for (const [key, expiresAt] of preparedAt) {
    if (expiresAt <= now) preparedAt.delete(key);
  }
  while (preparedAt.size > MAX_PREPARED_ENTRIES) {
    const oldest = preparedAt.keys().next().value;
    if (!oldest) break;
    preparedAt.delete(oldest);
  }
}

function cleanOptional(value: string | null | undefined) {
  return String(value || "").trim() || null;
}

function cleanDuration(value: number | null | undefined) {
  const num = Number(value);
  return Number.isFinite(num) && num > 0 ? num : null;
}

function toEvalTrack(track: FastYtdlpPrepareTrack) {
  return {
    artistName: track.artistName.trim(),
    trackName: track.trackName.trim(),
    albumName: cleanOptional(track.albumName),
    artistMbid: cleanOptional(track.artistMbid),
    albumMbid: cleanOptional(track.albumMbid),
    trackMbid: cleanOptional(track.trackMbid),
    releaseMbid: cleanOptional(track.releaseMbid),
    recordingMbidAliases: [] as string[],
    releaseYear: null as string | null,
    durationMs: cleanDuration(track.durationMs),
    trackNumber: null as number | null,
    discNumber: null as number | null,
    albumTrackCount: null as number | null,
    albumTrackTitles: [] as string[],
    artistAliases: track.artistAliases ?? [],
    manualReplacementSearch: false,
    upgradeForJobId: null as string | null,
  };
}

async function fallbackVideos(
  request: ReturnType<typeof toEvalTrack>,
  query: string,
  signal: AbortSignal,
) {
  const combined: YoutubeWebVideoResult[] = [];
  const seen = new Set<string>();
  for (const candidateQuery of [query, `${query} official audio`]) {
    if (signal.aborted || youtubeLimited()) break;
    if (combined.length > 0 && hasOfficialYoutubeAudio(combined, request)) break;
    const found = await prefetchYoutubeWebVideoSearch(candidateQuery, VIDEO_RESULTS);
    for (const entry of found ?? []) {
      if (isYtdlpLiveResult(entry) || seen.has(entry.id)) continue;
      seen.add(entry.id);
      combined.push(entry);
    }
  }
  return mapYoutubeVideoResults(combined);
}

type Purpose = "hover" | "preview" | "prefetch";

async function pickSong(
  request: ReturnType<typeof toEvalTrack>,
  results: YoutubeSong[],
  purpose: Purpose,
  allowReview = false,
) {
  if (!results.length || youtubeLimited()) return null;
  const evaluation = await buildSourceCandidates({ source: "ytdlp", results, request });
  const picked = usableEvaluationEntries(evaluation).find((entry) => {
    if (allowReview || entry.decision !== "review") return true;
    // ListenBrainz top recordings omit length, so even an exact song scores below verify.
    return (
      purpose !== "prefetch" &&
      request.durationMs === null &&
      entry.songOnRequestedAlbum &&
      entry.titleSimilarity === 1 &&
      entry.artistSimilarity === 1
    );
  });
  return picked?.candidate.raw ?? null;
}

async function searchYoutube(
  request: ReturnType<typeof toEvalTrack>,
  query: string,
  purpose: Purpose,
  denied: ReadonlySet<string>,
  signal: AbortSignal,
) {
  const allowed = (found: YoutubeSong[]) => found.filter((song) => !denied.has(song.id));
  const songs = mapYoutubeSongResults((await prefetchYoutubeSongSearch(query)) ?? [], () => true);
  const song = await pickSong(request, allowed(songs), purpose);
  if (song || purpose === "hover" || youtubeLimited()) return song;
  const videos = allowed(await fallbackVideos(request, query, signal));
  return pickSong(request, videos, purpose, purpose === "prefetch");
}

const firstFound = <Found>(lookups: Promise<Found | null>[]) =>
  Promise.any(lookups.map(async (lookup) => (await lookup) ?? Promise.reject(new Error()))).catch(
    () => null,
  );

export const deniedVideos = (track: FastYtdlpPrepareTrack) =>
  getRejectedSourcesForTarget(track).flatMap(([source, id]) => (source === "ytdlp" ? [id] : []));

async function findYoutubeAudio(
  track: FastYtdlpPrepareTrack,
  query: string,
  purpose: Purpose,
  expiredId?: string,
) {
  const client = getDownloadClient("ytdlp");
  const request = toEvalTrack(track);
  const load = async (song: YoutubeSong) => {
    if (expiredId && song.id !== expiredId) return null;
    const audio = await (purpose === "prefetch"
      ? client.audio(song.url)
      : client.previewAudio(song.url, { refresh: Boolean(expiredId) }));
    return audio?.info.id === song.id ? { song, audio } : null;
  };
  const denied = new Set(deniedVideos(track));
  const fits = async (song: YoutubeSong) =>
    !denied.has(song.id) && Boolean(await pickSong(request, [song], purpose));
  const saved = await savedYoutubeSong(track, fits);
  const ready = saved && (await load(saved).catch(() => null));
  if (ready || youtubeLimited()) return ready && ready.audio;
  if (saved) forgetYoutubeSong(track);
  const stop = new AbortController();
  const loadFound = async (lookup: Promise<YoutubeSong | null>) => {
    const song = await lookup;
    return song && !stop.signal.aborted ? load(song) : null;
  };
  const published = loadFound(publishedYoutubeSong(track, fits, stop.signal));
  const searched = () => loadFound(searchYoutube(request, query, purpose, denied, stop.signal));
  // Someone is waiting to hear it, so whichever has the song first wins.
  const found = await (purpose === "prefetch"
    ? published.then((playable) => playable ?? searched())
    : firstFound([published, searched()]));
  stop.abort();
  if (found) saveYoutubeSong(track, found.song);
  return found && found.audio;
}

type PrepareFastYtdlpOptions = {
  bypassBusyCheck?: boolean;
};

function isPreparePoolBusy() {
  return (
    activePrepares >= MAX_CONCURRENT_PREPARES ||
    Boolean(downloadsBusy.get(MAX_CONCURRENT_PREPARES - 1))
  );
}

function claimPrepareSlot(
  request: ReturnType<typeof toEvalTrack>,
  { bypassBusyCheck = false }: PrepareFastYtdlpOptions = {},
) {
  if (!request.artistName || !request.trackName) return null;
  if (!bypassBusyCheck && isPreparePoolBusy()) return null;
  const now = Date.now();
  prunePreparedHistory(now);
  const key = prepareKey(request);
  const existing = preparedAt.get(key);
  if (existing && existing > now) return null;
  if (getLibraryTrackOwnership(request)) return null;
  const query = primaryYtdlpSongQuery(request);
  if (!query) return null;
  preparedAt.set(key, now + PREPARE_COOLDOWN_MS);
  return query;
}

export async function resolvePreviewHere(
  track: FastYtdlpPrepareTrack,
  expiredId?: string,
  purpose: "hover" | "preview" = "preview",
) {
  const client = getDownloadClient("ytdlp");
  if (!client.isConfigured() || youtubeLimited()) return null;
  if (purpose === "hover" && activePrepares >= MAX_CONCURRENT_PREPARES) return null;
  const query = primaryYtdlpSongQuery(toEvalTrack(track));
  if (!query) return null;
  activePrepares++;
  try {
    client.keepRunning();
    return await findYoutubeAudio(track, query, purpose, expiredId);
  } finally {
    activePrepares--;
  }
}

export async function resolvePreviewUrlHere(videoUrl: string, expiredId?: string) {
  const client = getDownloadClient("ytdlp");
  const parsed = parseYoutubeVideoUrl(videoUrl);
  if (!parsed || !client.isConfigured() || youtubeLimited()) return null;
  activePrepares++;
  try {
    client.keepRunning();
    const audio = await client.previewAudio(parsed.url, { refresh: Boolean(expiredId) });
    return audio?.info.id === parsed.id ? audio : null;
  } finally {
    activePrepares--;
  }
}

export async function prepareFastYtdlpTrackHere(
  track: FastYtdlpPrepareTrack,
  options: PrepareFastYtdlpOptions = {},
) {
  if (!canRunFastPrepare()) return false;
  const request = toEvalTrack(track);
  const query = claimPrepareSlot(request, options);
  if (!query) return false;
  getDownloadClient("ytdlp").keepRunning();
  activePrepares += 1;
  try {
    return Boolean(await findYoutubeAudio(track, query, "prefetch"));
  } catch {
    return false;
  } finally {
    activePrepares -= 1;
  }
}

export function requestFastYtdlpPrepare(track: FastYtdlpPrepareTrack) {
  if (!track.artistName.trim() || !track.trackName.trim()) return;
  void prepareFastYtdlpTrackHere(track).catch(() => undefined);
}

function selectCachedRelease(
  album: NonNullable<ReturnType<typeof getCachedAlbumByMbidSync>>,
  releaseMbid: string | null | undefined,
) {
  const wanted = cleanOptional(releaseMbid)?.toLowerCase();
  const exact = wanted
    ? album.releases.find((entry) => entry.id.toLowerCase() === wanted)
    : undefined;
  return exact ?? selectAlbumRelease(album);
}

function matchesReleaseTrack(
  entry: NonNullable<ReturnType<typeof selectAlbumRelease>>["tracks"][number],
  wantedId: string | null,
  wantedTitle: string,
) {
  if (!wantedId) return normalizeKeyPart(entry.title) === wantedTitle;
  return entry.recordingId.toLowerCase() === wantedId || entry.id.toLowerCase() === wantedId;
}

function buildNextPrepareTrack(
  track: FastYtdlpPrepareTrack,
  album: NonNullable<ReturnType<typeof getCachedAlbumByMbidSync>>,
  release: NonNullable<ReturnType<typeof selectAlbumRelease>>,
  next: NonNullable<ReturnType<typeof selectAlbumRelease>>["tracks"][number],
): FastYtdlpPrepareTrack {
  return {
    artistName: track.artistName,
    artistMbid: track.artistMbid,
    albumName: album.title || track.albumName,
    albumMbid: album.id || track.albumMbid,
    releaseMbid: release.id,
    trackName: next.title,
    trackMbid: next.recordingId || next.id || null,
    durationMs: next.durationMs ?? null,
    artistAliases: track.artistAliases,
  };
}

function findNextAlbumTrack(track: FastYtdlpPrepareTrack): FastYtdlpPrepareTrack | null {
  const albumMbid = cleanOptional(track.albumMbid);
  const album = albumMbid ? getCachedAlbumByMbidSync(albumMbid) : null;
  const release = album?.releases.length ? selectCachedRelease(album, track.releaseMbid) : null;
  if (!album || !release || release.tracks.length < 2) return null;
  const wantedId = cleanOptional(track.trackMbid)?.toLowerCase() ?? null;
  const wantedTitle = normalizeKeyPart(track.trackName);
  const index = release.tracks.findIndex((entry) =>
    matchesReleaseTrack(entry, wantedId, wantedTitle),
  );
  const next = index >= 0 ? release.tracks[index + 1] : undefined;
  return next?.title ? buildNextPrepareTrack(track, album, release, next) : null;
}

export function prepareNextAlbumTrackForFastYtdlp(track: FastYtdlpPrepareTrack) {
  if (process.env.NODE_ENV === "test" || !canRunFastPrepare()) return;
  const next = findNextAlbumTrack(track);
  if (!next) return;
  const timer = setTimeout(() => {
    if (downloadsQueued.get()) return;
    void prepareFastYtdlpTrackHere(next).catch(() => undefined);
  }, ALBUM_LOOKAHEAD_DELAY_MS);
  timer.unref();
}

export function resetFastYtdlpPrepareState() {
  preparedAt.clear();
  activePrepares = 0;
}
