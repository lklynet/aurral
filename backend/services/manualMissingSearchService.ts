import {
  registerDownloadProviderWork,
  clearDownloadProviderWork,
} from "./downloadJobs/downloadCancellation.ts";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { db } from "../config/db-sqlite.ts";
import { getDownloadClient } from "./download/downloadClientSettings.ts";
import { sourcesFor } from "./downloadSourceService.ts";
import { downloadTracker, type DownloadJob } from "./downloadJobs/downloadTracker.ts";
import { withCompilationCredit } from "./downloadJobs/compilationCredit.ts";
import { fetchArtistAliases } from "./downloadJobs/trackSearchContext.ts";
import { trackSearchArtist } from "./downloadJobs/trackSearchQueries.ts";
import { buildUsenetSearchQueries } from "./downloadJobs/usenetReleaseSearch.ts";
import type { JsonObject } from "./jobs/queue.ts";
import { contractSource } from "./download/nativeSources.ts";
import { albumOf, isSourceContractId, resolveTrack } from "./download/sourcePipeline.ts";
import { attemptRelease } from "./releaseResolver.ts";
import type { DownloadSource } from "./download/downloadSource.ts";
import { classifyAdvertisedQuality } from "./qualityProfileModel.ts";
import { parseYoutubeVideoUrl } from "./ytdlpClient.ts";

const SESSION_TTL_MS = 10 * 60 * 1000;
const MAX_RESULTS = 100;
const MAX_SESSIONS = 250;
const sessions = new Map<string, ManualSearchSession>();
const AUDIO_EXTENSIONS = new Set([
  ".aac",
  ".aif",
  ".aiff",
  ".alac",
  ".ape",
  ".flac",
  ".m4a",
  ".mp3",
  ".ogg",
  ".opus",
  ".wav",
  ".wma",
]);
const ALBUM_ONLY_NATIVE_SOURCES = new Set(["usenet", "tidarr", "qbittorrent"]);
const URL_CAPABLE_SOURCES = new Set(["ytdlp", "deemix"]);
const SLSKD_MANUAL_INPUT = { label: "Search text", placeholder: "Artist and track" };
const DEEZER_NUMERIC_ID = /^\d{1,20}$/u;
const RELEASE_CODEC_PATTERN = /\b(flac|alac|wav|aiff|aif|ape|mp3|aac|m4a|opus|ogg|wma)\b/iu;

const siblingFailedAlbumCountStmt = db.prepare<[string, string, string], { total: number }>(
  `SELECT COUNT(*) AS total
     FROM download_jobs
    WHERE status = 'failed'
      AND album_mbid = ?
      AND request_group_id = ?
      AND id != ?`,
);

export type ManualSearchMode = "missing" | "replacement" | "review";
export type ManualSourceKind = "track" | "album";
export type ManualSource = {
  id: string;
  label: string;
  source: string;
  kind: ManualSourceKind;
  defaultQuery: string;
  supportsUrl: boolean;
  input: NonNullable<DownloadSource["manualInput"]> | null;
};
type StoreManualSourceOption = Pick<ManualSource, "id" | "label" | "source" | "input"> &
  Partial<Pick<ManualSource, "kind" | "defaultQuery" | "supportsUrl">>;

export type ManualSearchJob = Pick<DownloadJob, "id"> &
  Partial<
    Pick<
      DownloadJob,
      | "artistName"
      | "artistAliases"
      | "trackName"
      | "albumName"
      | "albumMbid"
      | "durationMs"
      | "requestKind"
      | "requestGroupId"
      | "completedAt"
      | "upgradeForJobId"
      | "status"
      | "finalPath"
      | "qualityTier"
      | "qualityFormat"
      | "qualityBitrateKbps"
      | "qualitySampleRate"
      | "qualityBitDepth"
    >
  >;
type ManualWorkContext = { jobId: string; playlistId: string | null };
type RawSearchResult = JsonObject;
type ManualResult = Awaited<ReturnType<typeof searchSource>>[number];
type ManualSearchSession = {
  actorId: string;
  jobId: string;
  mode: ManualSearchMode;
  blockedAt: number | null;
  playlistId: string;
  sourceId: string | undefined;
  results: Map<string, ManualResult["selection"]>;
  expiresAt: number;
};

export type ManualSearchResultView = {
  id: string;
  title: string;
  subtitle: string;
  details: string[];
  format: string | null;
  qualityRank: number;
  bitrate: number | null;
  bitDepth: number | null;
  sampleRate: number | null;
  durationMs: number | null;
  sizeBytes: number | null;
  seeders: number | null;
  speedBytes: number | null;
  freeSlot: boolean | null;
  queueLength: number | null;
  indexer: string | null;
  trackCount: number | null;
  kind: ManualSourceKind;
  badge: string | null;
  previewable: boolean;
  externalUrl: string | null;
};

function text(value: unknown) {
  return String(value ?? "").trim();
}

function positiveNumber(value: unknown): number | null {
  const num = Number(value);
  return Number.isFinite(num) && num > 0 ? num : null;
}

function nonNegativeInteger(value: unknown): number | null {
  if (value === null || value === undefined || value === "") return null;
  const num = Number(value);
  return Number.isFinite(num) && num >= 0 ? Math.trunc(num) : null;
}

function defaultQueryFor(source: string, job: ManualSearchJob) {
  if (source.startsWith("plugin:")) return "";
  if (ALBUM_ONLY_NATIVE_SOURCES.has(source)) {
    return (
      buildUsenetSearchQueries(job, { albumGrab: true })[0] ||
      [trackSearchArtist(job), job.albumName || job.trackName].map(text).filter(Boolean).join(" ")
    );
  }
  return [trackSearchArtist(job), job.trackName].map(text).filter(Boolean).join(" ");
}

function pruneSessions(now = Date.now()) {
  for (const [id, session] of sessions) {
    if (session.expiresAt <= now) sessions.delete(id);
  }
}

function formatBytes(value: unknown) {
  const bytes = Number(value || 0);
  if (!Number.isFinite(bytes) || bytes <= 0) return "";
  const units = ["B", "KB", "MB", "GB"];
  let amount = bytes;
  let unit = 0;
  while (amount >= 1024 && unit < units.length - 1) {
    amount /= 1024;
    unit += 1;
  }
  return `${amount >= 10 || unit === 0 ? Math.round(amount) : amount.toFixed(1)} ${units[unit]}`;
}

function formatDuration(value: unknown) {
  const seconds = Number(value || 0);
  if (!Number.isFinite(seconds) || seconds <= 0) return "";
  const whole = Math.round(seconds);
  return `${Math.floor(whole / 60)}:${String(whole % 60).padStart(2, "0")}`;
}

function formatSampleSpec(bitDepth: number | null, sampleRate: number | null) {
  const parts: string[] = [];
  if (bitDepth) parts.push(`${bitDepth}-bit`);
  if (sampleRate) {
    const khz = sampleRate >= 1000 ? sampleRate / 1000 : sampleRate;
    const formatted = Number.isInteger(khz) ? String(khz) : khz.toFixed(1).replace(/\.0$/, "");
    parts.push(`${formatted} kHz`);
  }
  return parts.join(" / ");
}

function fileFormat(filename: unknown) {
  return path.extname(text(filename)).replace(/^\./, "").toUpperCase();
}

const TIER_QUALITY_RANKS: Record<string, number> = {
  "flac-hires": 100,
  "flac-standard": 90,
  "mp3-320": 70,
  "m4a-320": 70,
  "mp3-256": 60,
  "m4a-256": 60,
  "mp3-192": 50,
  "m4a-192": 50,
  "mp3-128": 40,
  "m4a-128": 40,
};

const TIER_FORMAT_LABELS: Record<string, string> = {
  "flac-hires": "FLAC 24-bit",
  "flac-standard": "FLAC",
  "mp3-320": "MP3 320",
  "mp3-256": "MP3 256",
  "mp3-192": "MP3 192",
  "mp3-128": "MP3 128",
  "m4a-320": "AAC 320",
  "m4a-256": "AAC 256",
  "m4a-192": "AAC 192",
  "m4a-128": "AAC 128",
};

const LOSSLESS_FORMATS = new Set(["ALAC", "WAV", "AIF", "AIFF", "APE"]);
const LOSSY_FORMATS = new Set(["OPUS", "M4A", "AAC", "OGG", "MP3", "WMA"]);

function isHiResAudio(bitDepth: number | null, sampleRate: number | null) {
  return (bitDepth !== null && bitDepth > 16) || (sampleRate !== null && sampleRate > 48000);
}

function qualityRankFromBitrate(bitrate: number) {
  if (bitrate >= 320) return 70;
  if (bitrate >= 256) return 60;
  if (bitrate >= 192) return 50;
  if (bitrate >= 128) return 40;
  return 25;
}

function qualityRankFromAudio({
  format,
  bitrate,
  bitDepth,
  sampleRate,
  tier,
}: {
  format: string | null;
  bitrate: number | null;
  bitDepth: number | null;
  sampleRate: number | null;
  tier?: string | null;
}) {
  const fromTier = tier ? (TIER_QUALITY_RANKS[tier] ?? 0) : 0;
  if (fromTier > 0) return fromTier;
  const upper = (format || "").toUpperCase();
  if (upper === "FLAC") return isHiResAudio(bitDepth, sampleRate) ? 100 : 90;
  if (LOSSLESS_FORMATS.has(upper)) return isHiResAudio(bitDepth, sampleRate) ? 96 : 85;
  if (bitrate) return qualityRankFromBitrate(bitrate);
  return LOSSY_FORMATS.has(upper) ? 35 : 0;
}

function formatLabelFromTier(tier: string | null, fallbackTitle: string) {
  if (tier && TIER_FORMAT_LABELS[tier]) return TIER_FORMAT_LABELS[tier];
  const match = RELEASE_CODEC_PATTERN.exec(fallbackTitle);
  return match?.[1] ? match[1].toUpperCase() : "";
}

function normalizeWords(value: string) {
  return value
    .normalize("NFKD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter((word) => word.length > 1 || /\p{N}/u.test(word));
}

function scoreSlskdWordMatch(
  queryWords: string[],
  trackWords: string[],
  fileWords: Set<string>,
  pathWords: Set<string>,
) {
  let score = 0;
  if (queryWords.length > 0) {
    let hits = 0;
    for (const word of queryWords) {
      if (fileWords.has(word)) hits += 1;
      else if (pathWords.has(word)) hits += 0.6;
    }
    score += (hits / queryWords.length) * 40;
  }
  if (trackWords.length > 0) {
    let hits = 0;
    for (const word of trackWords) {
      if (fileWords.has(word)) hits += 1;
    }
    score += (hits / trackWords.length) * 20;
  }
  return score;
}

function scoreSlskdDuration(targetDurationSec: number | null, lengthSec: number | null) {
  if (!targetDurationSec || !lengthSec) return 0;
  const diff = Math.abs(lengthSec - targetDurationSec);
  if (diff <= 3) return 30;
  if (diff <= 8) return 20;
  if (diff <= 15) return 10;
  return diff > 45 ? -15 : 0;
}

function scoreSlskdAvailability(freeSlot: boolean, queueLength: number) {
  if (freeSlot) return 25;
  if (queueLength <= 5) return 12;
  if (queueLength <= 25) return 5;
  return queueLength > 100 ? -10 : 0;
}

function splitNormalizedFilePath(rawFile: unknown) {
  const normalized = text(rawFile).replace(/\\/g, "/");
  const slash = normalized.lastIndexOf("/");
  return {
    baseName: path.basename(normalized),
    parent: slash >= 0 ? normalized.slice(0, slash) : "",
  };
}

export function rankSlskdManualResults(
  entries: RawSearchResult[],
  job: ManualSearchJob,
  query: string,
) {
  const queryWords = [...new Set(normalizeWords(query))];
  const trackWords = [...new Set(normalizeWords(text(job.trackName)))];
  const targetDurationSec = job.durationMs ? job.durationMs / 1000 : null;

  const scoreEntry = (entry: RawSearchResult) => {
    const { baseName, parent } = splitNormalizedFilePath(entry.file);
    const freeSlot = Number(entry.slots) > 0;
    const queueLength = nonNegativeInteger(entry.queueLength) ?? 0;
    const qRank = qualityRankFromAudio({
      format: fileFormat(entry.file) || null,
      bitrate: positiveNumber(entry.bitrate ?? entry.bitRate),
      bitDepth: positiveNumber(entry.bitDepth),
      sampleRate: positiveNumber(entry.sampleRate),
    });
    const speed = positiveNumber(entry.speed) ?? 0;
    const score =
      scoreSlskdWordMatch(
        queryWords,
        trackWords,
        new Set(normalizeWords(baseName)),
        new Set(normalizeWords(parent)),
      ) +
      scoreSlskdDuration(targetDurationSec, positiveNumber(entry.length)) +
      scoreSlskdAvailability(freeSlot, queueLength) +
      qRank * 0.2 +
      (speed > 0 ? Math.min(5, Math.log10(Math.max(1, speed / 10_000))) : 0);
    return { entry, score, freeSlot, qRank, speed, baseName };
  };

  return entries
    .map(scoreEntry)
    .sort(
      (left, right) =>
        right.score - left.score ||
        Number(right.freeSlot) - Number(left.freeSlot) ||
        right.qRank - left.qRank ||
        right.speed - left.speed ||
        left.baseName.localeCompare(right.baseName),
    )
    .map((item) => item.entry);
}

function emptyResultExtras(
  kind: ManualSourceKind,
): Omit<ManualSearchResultView, "id" | "title" | "subtitle" | "details"> {
  return {
    format: null,
    qualityRank: 0,
    bitrate: null,
    bitDepth: null,
    sampleRate: null,
    durationMs: null,
    sizeBytes: null,
    seeders: null,
    speedBytes: null,
    freeSlot: null,
    queueLength: null,
    indexer: null,
    trackCount: null,
    kind,
    badge: null,
    previewable: false,
    externalUrl: null,
  };
}

function formatSlskdSlotLabel(freeSlot: boolean, queueLength: number | null) {
  if (freeSlot) return "Free slot";
  if (queueLength !== null && queueLength > 0) return `Queue: ${queueLength}`;
  return "Queued";
}

function slskdResultView(raw: Record<string, unknown>): Omit<ManualSearchResultView, "id"> {
  const { baseName, parent } = splitNormalizedFilePath(raw.file);
  const format = fileFormat(raw.file) || null;
  const bitrate = positiveNumber(raw.bitrate ?? raw.bitRate);
  const bitDepth = positiveNumber(raw.bitDepth);
  const sampleRate = positiveNumber(raw.sampleRate);
  const lengthSec = positiveNumber(raw.length);
  const sizeBytes = positiveNumber(raw.size);
  const freeSlot = Number(raw.slots) > 0;
  const queueLength = nonNegativeInteger(raw.queueLength);
  const speedBytes = positiveNumber(raw.speed);
  const qualityRank = qualityRankFromAudio({ format, bitrate, bitDepth, sampleRate });
  const sampleSpec = formatSampleSpec(bitDepth, sampleRate);
  const bitrateLabel = !sampleSpec && bitrate ? `${bitrate} kbps` : "";
  return {
    ...emptyResultExtras("track"),
    title: baseName || "Untitled file",
    subtitle: [text(raw.user), parent].filter(Boolean).join(" · "),
    details: [
      format || "",
      sampleSpec || bitrateLabel,
      formatDuration(lengthSec),
      formatBytes(sizeBytes),
      formatSlskdSlotLabel(freeSlot, queueLength),
      speedBytes ? `${formatBytes(speedBytes)}/s` : "",
    ].filter(Boolean),
    format,
    qualityRank,
    bitrate,
    bitDepth,
    sampleRate,
    durationMs: lengthSec ? Math.round(lengthSec * 1000) : null,
    sizeBytes,
    speedBytes,
    freeSlot,
    queueLength,
  };
}

function ytdlpResultView(raw: Record<string, unknown>): Omit<ManualSearchResultView, "id"> {
  const parsedUrl = parseYoutubeVideoUrl(text(raw.url));
  const durationMs =
    positiveNumber(raw.durationMs) ??
    (positiveNumber(raw.durationSec) ? Math.round(Number(raw.durationSec) * 1000) : null);
  const isSong = raw.song === true || parsedUrl?.isMusic === true;
  const badge = isSong ? "YouTube Music" : "YouTube";
  return {
    ...emptyResultExtras("track"),
    title: text(raw.title) || "Untitled result",
    subtitle: [text(raw.artist || raw.channel), text(raw.album)].filter(Boolean).join(" · "),
    details: [badge, formatDuration(durationMs ? durationMs / 1000 : 0)].filter(Boolean),
    format: "M4A",
    qualityRank: 45,
    durationMs,
    badge,
    previewable: Boolean(parsedUrl),
    externalUrl: parsedUrl?.url ?? null,
  };
}

function deemixResultView(raw: Record<string, unknown>): Omit<ManualSearchResultView, "id"> {
  const durationMs =
    positiveNumber(raw.durationMs) ??
    (positiveNumber(raw.durationSec) ? Math.round(Number(raw.durationSec) * 1000) : null);
  const id = text(raw.id);
  const numericId = DEEZER_NUMERIC_ID.test(id) ? id : null;
  const format = text(raw.format).toUpperCase() || null;
  const bitrate = positiveNumber(raw.bitrate);
  const qualityRank = qualityRankFromAudio({ format, bitrate, bitDepth: null, sampleRate: null });
  return {
    ...emptyResultExtras("track"),
    title: text(raw.title) || "Untitled result",
    subtitle: [text(raw.artist), text(raw.album), text(raw.year)].filter(Boolean).join(" · "),
    details: [
      format || "",
      bitrate ? `${bitrate} kbps` : "",
      formatDuration(durationMs ? durationMs / 1000 : 0),
    ].filter(Boolean),
    format,
    qualityRank,
    bitrate,
    durationMs,
    previewable: Boolean(numericId),
    externalUrl: numericId ? `https://www.deezer.com/track/${numericId}` : null,
  };
}

function formatSeederCount(seeders: number | null) {
  if (seeders === null) return "";
  return `${seeders} seeder${seeders === 1 ? "" : "s"}`;
}

function releaseResultView(
  source: string,
  raw: Record<string, unknown>,
): Omit<ManualSearchResultView, "id"> {
  const title = text(raw.title) || "Untitled release";
  const tier = text(raw.qualityTier) || classifyAdvertisedQuality(title);
  const formatLabel = formatLabelFromTier(tier, title);
  const format = text(raw.format).toUpperCase() || formatLabel.split(" ")[0] || null;
  const qualityRank = qualityRankFromAudio({
    format,
    bitrate: positiveNumber(raw.bitrate),
    bitDepth: null,
    sampleRate: null,
    tier,
  });
  const sizeBytes = positiveNumber(raw.size);
  const seeders = nonNegativeInteger(raw.seeders);
  const trackCount = positiveNumber(raw.trackCount);
  const indexer = text(raw.indexer) || null;
  const leadSubtitle = source === "tidarr" ? text(raw.artist) : indexer || text(raw.artist);
  return {
    ...emptyResultExtras("album"),
    title,
    subtitle: [leadSubtitle, text(raw.year)].filter(Boolean).join(" · "),
    details: [
      formatLabel,
      formatBytes(sizeBytes),
      formatSeederCount(seeders),
      trackCount ? `${trackCount} tracks` : "",
    ].filter(Boolean),
    format,
    qualityRank,
    sizeBytes,
    seeders,
    indexer,
    trackCount,
  };
}

function contractResultView(
  raw: Record<string, unknown>,
  kind: ManualSourceKind,
): Omit<ManualSearchResultView, "id"> {
  const format = text(raw.format).toUpperCase() || null;
  const bitrate = positiveNumber(raw.bitrate);
  const durationMs = positiveNumber(raw.durationMs);
  const trackCount = positiveNumber(raw.trackCount);
  const qualityRank = qualityRankFromAudio({ format, bitrate, bitDepth: null, sampleRate: null });
  return {
    ...emptyResultExtras(kind),
    title: text(raw.title) || "Untitled result",
    subtitle: [text(raw.artist), text(raw.album), text(raw.year)].filter(Boolean).join(" · "),
    details: [
      format || "",
      bitrate ? `${bitrate} kbps` : "",
      formatDuration(durationMs ? durationMs / 1000 : 0),
      trackCount ? `${trackCount} tracks` : "",
    ].filter(Boolean),
    format,
    qualityRank,
    bitrate,
    durationMs,
    trackCount,
  };
}

function resultView(
  source: string,
  raw: Record<string, unknown>,
  kind: ManualSourceKind,
): Omit<ManualSearchResultView, "id"> {
  if (source === "slskd") return slskdResultView(raw);
  if (source === "ytdlp") return ytdlpResultView(raw);
  if (source === "deemix") return deemixResultView(raw);
  if (ALBUM_ONLY_NATIVE_SOURCES.has(source)) return releaseResultView(source, raw);
  if (isSourceContractId(source)) return contractResultView(raw, kind);
  return {
    ...emptyResultExtras(kind),
    title: text(raw.title) || "Untitled result",
    subtitle: "",
    details: [],
  };
}

const manualResults = <Source extends string, Raw extends RawSearchResult>(
  source: Source,
  results: Raw[],
) => results.map((raw) => ({ raw, selection: { source, candidate: { raw } } }));

async function searchSlskd(query: string, job: ManualSearchJob, workContext: ManualWorkContext) {
  const results = await getDownloadClient("slskd").searchQuery(query, {
    fileLimit: 5000,
    responseLimit: 250,
    timeoutMs: 120000,
    emptyTimeoutMs: 120000,
    gracePeriodMs: 0,
    cleanupTimeoutMs: 20000,
    onSearchCreated: (id: string) =>
      registerDownloadProviderWork({ ...workContext, provider: "slskd-search", workId: id }),
    onSearchSettled: (id: string) =>
      clearDownloadProviderWork({ provider: "slskd-search", workId: id }),
  });
  const audio = results.filter((entry: RawSearchResult) => {
    if (entry.locked === true) return false;
    return AUDIO_EXTENSIONS.has(path.extname(text(entry.file)).toLowerCase());
  });
  return rankSlskdManualResults(audio, job, query);
}

// A track source lists the results for the track, and an album source the
// albums that hold it.
async function searchContractSource(source: DownloadSource, jobId: string, input?: string) {
  const job = downloadTracker.getJob(jobId);
  if (!job) throw new Error("This track is no longer tracked");
  if (source.tracks) {
    const baseTrack = resolveTrack({}, job);
    const track =
      !baseTrack.artistAliases.length && baseTrack.artistMbid
        ? { ...baseTrack, artistAliases: await fetchArtistAliases(baseTrack.artistMbid) }
        : baseTrack;
    const found = await (source.tracks.manualSearch?.(track, input) ??
      source.tracks.search(track, { upgrade: null, denied: new Set() }));
    return found.map((raw) => ({ raw, selection: { source: source.id, candidate: { raw } } }));
  }
  if (!source.albums) return [];
  const release = await attemptRelease({}, job);
  const album = albumOf(release, job);
  const track = resolveTrack({}, job);
  const found = await (source.albums.manualSearch?.(album, track, input) ??
    source.albums.search(album, { upgrade: null, track, denied: new Set(), release }));
  return found.map((raw) => ({
    raw,
    selection: {
      source: source.id,
      candidate: { raw, resolvedAlbumName: raw.title, releaseVerified: false },
    },
  }));
}

async function searchSource(
  source: string,
  query: string,
  job: ManualSearchJob,
  workContext: ManualWorkContext,
  input?: string,
) {
  if (source === "slskd") return manualResults(source, await searchSlskd(query, job, workContext));
  const contract = contractSource(source);
  if (contract) return searchContractSource(contract, workContext.jobId, input);
  throw new Error("Unknown manual search source");
}

export function countSiblingFailedAlbumTracks(job: ManualSearchJob, mode: ManualSearchMode) {
  if (mode !== "missing" || !job.albumMbid || !job.requestGroupId) return 0;
  return siblingFailedAlbumCountStmt.get(job.albumMbid, job.requestGroupId, job.id)?.total ?? 0;
}

export function getManualDownloadSources(job: ManualSearchJob, mode: ManualSearchMode) {
  const sources: ManualSource[] = [];
  for (const source of sourcesFor(mode === "replacement" || job.upgradeForJobId ? null : job)) {
    if (source.id === "slskd") {
      sources.unshift({
        id: source.id,
        label: source.label,
        source: source.id,
        kind: "track",
        defaultQuery: defaultQueryFor(source.id, job),
        supportsUrl: false,
        input: SLSKD_MANUAL_INPUT,
      });
      continue;
    }
    const contract = contractSource(source.id);
    if (contract) {
      sources.push({
        id: source.id,
        label: source.label,
        source: source.id,
        kind: contract.tracks ? "track" : "album",
        defaultQuery: defaultQueryFor(source.id, job),
        supportsUrl: URL_CAPABLE_SOURCES.has(source.id),
        input: contract.manualInput ?? null,
      });
    }
  }
  return sources;
}

export async function createManualMissingSearch({
  job,
  sourceId,
  actorId,
  mode = "missing",
  playlistId = null,
  input,
}: {
  job: ManualSearchJob;
  sourceId: string;
  actorId: string | number;
  mode?: ManualSearchMode;
  playlistId?: string | null;
  input?: string;
}) {
  pruneSessions();
  const resolvedJob = (await withCompilationCredit(job.id)) ?? job;
  const sourceOption = getManualDownloadSources(resolvedJob, mode).find(
    (entry) => entry.id === text(sourceId),
  );
  if (!sourceOption) throw new Error("That download client is not currently available");
  const typed = sourceOption.input ? text(input) : "";
  const query = typed || sourceOption.defaultQuery;
  if (!query && !sourceOption.source.startsWith("plugin:")) {
    throw new Error("Type a search query for this track");
  }
  const found = await searchSource(
    sourceOption.source,
    query,
    resolvedJob,
    { jobId: resolvedJob.id, playlistId },
    typed || undefined,
  );
  const displayQuery =
    query ||
    [trackSearchArtist(resolvedJob), resolvedJob.trackName, resolvedJob.albumName]
      .map(text)
      .filter(Boolean)
      .join(" ");
  return storeManualMissingSearch({
    jobId: resolvedJob.id,
    blockedAt: resolvedJob.completedAt,
    actorId,
    mode,
    playlistId,
    sourceOption,
    query: displayQuery,
    found,
  });
}

export function storeManualMissingSearch({
  jobId,
  blockedAt = null,
  actorId,
  mode = "missing",
  playlistId = null,
  sourceOption,
  query,
  found,
}: {
  jobId: string;
  blockedAt?: number | null;
  actorId: string | number;
  mode?: ManualSearchMode;
  playlistId?: string | null;
  sourceOption: StoreManualSourceOption;
  query: string;
  found: ManualResult[];
}) {
  pruneSessions();
  while (sessions.size >= MAX_SESSIONS) {
    const oldestKey = sessions.keys().next().value;
    if (oldestKey === undefined) break;
    sessions.delete(oldestKey);
  }
  const storedResults = new Map<string, ManualResult["selection"]>();
  const source = text(sourceOption.source);
  const kind: ManualSourceKind =
    sourceOption.kind ?? (ALBUM_ONLY_NATIVE_SOURCES.has(source) ? "album" : "track");
  const normalizedSource: ManualSource = {
    ...sourceOption,
    kind,
    defaultQuery: sourceOption.defaultQuery ?? "",
    supportsUrl: sourceOption.supportsUrl ?? URL_CAPABLE_SOURCES.has(source),
  };
  const results = found.slice(0, MAX_RESULTS).map(({ raw, selection }) => {
    const resultId = randomUUID();
    storedResults.set(resultId, selection);
    return { id: resultId, ...resultView(source, raw, kind) };
  });
  const sessionId = randomUUID();
  sessions.set(sessionId, {
    actorId: text(actorId),
    jobId: text(jobId),
    mode,
    blockedAt,
    playlistId: text(playlistId),
    sourceId: sourceOption.id,
    results: storedResults,
    expiresAt: Date.now() + SESSION_TTL_MS,
  });
  return {
    sessionId,
    source: normalizedSource,
    query,
    totalFound: found.length,
    results,
    expiresInMs: SESSION_TTL_MS,
  };
}

export function getManualMissingSelection({
  sessionId,
  resultId,
  jobId,
  actorId,
}: {
  sessionId: string;
  resultId: string;
  jobId: string;
  actorId: string | number;
}) {
  pruneSessions();
  const session = sessions.get(text(sessionId));
  if (!session || session.jobId !== text(jobId) || session.actorId !== text(actorId)) {
    throw new Error("This manual search has expired. Search again to refresh the results.");
  }
  const selection = session.results.get(text(resultId));
  if (!selection) throw new Error("That search result is no longer available");
  return {
    ...selection,
    sourceId: session.sourceId,
    mode: session.mode,
    blockedAt: session.blockedAt,
    playlistId: session.playlistId || null,
  };
}

export function consumeManualMissingSelection(sessionId: string) {
  return sessions.delete(text(sessionId));
}

export function clearManualMissingSearchSessions() {
  sessions.clear();
}
