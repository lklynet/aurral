import {
  prefetchYoutubeSongSearch,
  prefetchYoutubeWebVideoSearch,
  type YoutubeSongResult,
  type YoutubeWebVideoResult,
} from "./apiClients/youtube.ts";
import { getDownloadClient } from "./download/downloadClientSettings.ts";
import { getEnabledDownloadSources } from "./downloadSourceService.ts";
import {
  isDownloadOwnerProcess,
  requestDownloadOwner,
} from "./downloadJobs/downloadOwnerClient.ts";
import { db } from "../config/db-sqlite.ts";
import { youtubeLimited } from "./apiClients/youtubeLimit.ts";
import { getLibraryTrackOwnership } from "./libraryQueryService.ts";
import { getCachedAlbumByMbidSync } from "./providers/metadataProvider.ts";
import { selectAlbumRelease } from "./providers/metadataRanking.ts";
import { buildSourceCandidates, usableEvaluationEntries } from "./trackMatching/index.ts";
import { forgetYtdlpExtraction } from "./ytdlpFast.ts";
import { songUrl } from "./ytdlpClient.ts";
import { primaryYtdlpSongQuery } from "./ytdlpSource.ts";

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
const WARMUP_COOLDOWN_MS = 5 * 60_000;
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
let lastWarmupRequestedAt = 0;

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

function mapSongsForMatching(songs: YoutubeSongResult[]) {
  return songs.map((song) => ({
    ...song,
    url: songUrl(song.id),
    channel: song.artists[0] ?? "",
    cover: null,
    song: true,
    artist: song.artists[0] || song.title,
    durationMs: song.durationSec ? song.durationSec * 1000 : null,
  }));
}

function mapVideosForMatching(videos: YoutubeWebVideoResult[]) {
  return videos
    .filter((entry) => entry.liveStatus !== "is_live")
    .map((entry) => ({
      ...entry,
      artist: entry.channel || entry.title,
      durationMs: entry.durationSec ? entry.durationSec * 1000 : null,
    }));
}

async function pickWinningSongFromResults(
  songs: YoutubeSongResult[],
  request: ReturnType<typeof toEvalTrack>,
): Promise<string | null> {
  if (songs.length === 0) return null;
  const evaluation = await buildSourceCandidates({
    source: "ytdlp",
    results: mapSongsForMatching(songs),
    request,
  });
  const winner = usableEvaluationEntries(evaluation).find(
    ({ decision }) => decision === "accept" || decision === "verify",
  )?.candidate.raw;
  return winner && "url" in winner && typeof winner.url === "string" ? winner.url : null;
}

async function pickWinningFallbackVideoUrl(
  query: string,
  request: ReturnType<typeof toEvalTrack>,
): Promise<string | null> {
  const [first, second] = await Promise.all([
    prefetchYoutubeWebVideoSearch(query, VIDEO_RESULTS),
    prefetchYoutubeWebVideoSearch(`${query} official audio`, VIDEO_RESULTS),
  ]);
  const combined: YoutubeWebVideoResult[] = [];
  const seen = new Set<string>();
  for (const entry of [...(first ?? []), ...(second ?? [])]) {
    if (seen.has(entry.id)) continue;
    seen.add(entry.id);
    combined.push(entry);
  }
  if (combined.length === 0) return null;
  const evaluation = await buildSourceCandidates({
    source: "ytdlp",
    results: mapVideosForMatching(combined),
    request,
  });
  const winner = usableEvaluationEntries(evaluation)[0]?.candidate.raw;
  return winner && "url" in winner && typeof winner.url === "string" ? winner.url : null;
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

async function findYoutubeSong(request: ReturnType<typeof toEvalTrack>, query: string) {
  const songs = (await prefetchYoutubeSongSearch(query)) ?? [];
  return youtubeLimited() ? null : pickWinningSongFromResults(songs, request);
}

export async function resolvePreviewHere(track: FastYtdlpPrepareTrack, expiredId?: string) {
  const client = getDownloadClient("ytdlp");
  if (!client.isConfigured() || youtubeLimited() || activePrepares >= MAX_CONCURRENT_PREPARES)
    return null;
  const request = toEvalTrack(track);
  const query = primaryYtdlpSongQuery(request);
  if (!query) return null;
  activePrepares++;
  try {
    client.warmUp();
    const url = await findYoutubeSong(request, query);
    if (!url) return null;
    if (expiredId) forgetYtdlpExtraction(expiredId);
    const audio = await client.previewAudio(url);
    if (!audio || !audio.info.id || songUrl(audio.info.id) !== url) return null;
    return { ...audio, info: { id: audio.info.id, ext: audio.info.ext } };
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
  const ytdlp = getDownloadClient("ytdlp");
  ytdlp.warmUp();
  activePrepares += 1;
  try {
    const song = await findYoutubeSong(request, query);
    if (youtubeLimited()) return false;
    const winnerUrl = song ?? (await pickWinningFallbackVideoUrl(query, request));
    if (winnerUrl) await ytdlp.prefetchAudio(winnerUrl);
    return Boolean(winnerUrl);
  } catch {
    return false;
  } finally {
    activePrepares -= 1;
  }
}

export function warmUpFastYtdlpHere() {
  if (process.env.NODE_ENV === "test" || process.env.EDEN_WORLD) return false;
  const ytdlp = getDownloadClient("ytdlp");
  if (!ytdlp.isEnabled() || !ytdlp.isConfigured()) return false;
  ytdlp.warmUp();
  return true;
}

export function requestFastYtdlpWarmUp({ force = false } = {}) {
  if (process.env.NODE_ENV === "test" || process.env.EDEN_WORLD) return;
  const ytdlp = getDownloadClient("ytdlp");
  if (!ytdlp.isEnabled() || !ytdlp.isConfigured()) return;
  const now = Date.now();
  if (!force && now - lastWarmupRequestedAt < WARMUP_COOLDOWN_MS) return;
  lastWarmupRequestedAt = now;
  if (isDownloadOwnerProcess()) {
    ytdlp.warmUp();
    return;
  }
  void requestDownloadOwner("warmUpYtdlp", [], { timeoutMs: 10_000 }).catch(() => undefined);
}

export function requestFastYtdlpPrepare(track: FastYtdlpPrepareTrack) {
  if (!track.artistName.trim() || !track.trackName.trim()) return;
  if (isDownloadOwnerProcess()) {
    void prepareFastYtdlpTrackHere(track).catch(() => undefined);
    return;
  }
  if (!canRunFastPrepare()) return;
  void requestDownloadOwner("prepareFastYtdlpTrack", [track], { timeoutMs: 15_000 }).catch(
    () => undefined,
  );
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
  lastWarmupRequestedAt = 0;
}
