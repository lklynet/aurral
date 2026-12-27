import type { PipelinePayload } from "./downloadPipeline.ts";
import path from "path";
import { asAppError } from "../../lib/errors.ts";
import fs from "fs/promises";
import type { Dirent } from "fs";
import { db } from "../config/db-sqlite.ts";
import { getDownloadClient } from "./download/downloadClientSettings.ts";
import { wholePercent } from "./download/downloadSource.ts";
import { logger, safeLogDiagnostic } from "./logger.ts";
import {
  downloadTracker,
  type JobFields,
  type PipelineStep,
} from "./downloadJobs/downloadTracker.ts";
import {
  buildAlbumSearchTiers,
  buildTrackSearchTiers,
  collectBypassQueries,
  compareSoulseekPeers,
  selectRankedMatchAttempts,
  shouldTryBypassQuery,
} from "./downloadJobs/trackSearchQueries.ts";
import {
  buildSourceCandidates,
  DECISION_RANK,
  soulseekEntries,
  formatNoSuitableResultsReason,
  hasSoulseekMatches,
  toPipelineCandidate,
  usableEvaluationEntries,
  validateDownloadedTrackFile,
} from "./trackMatching/index.ts";
import { resolveDownloadRoot } from "./downloadPaths.ts";
import { getPathMappings, resolveLocalPath } from "./pathMappings.ts";
import {
  buildSlskdRankingHistoryOptions,
  markSlskdHistoryRowCleaned,
  recordSlskdTransferOutcome,
} from "./slskdTransferHistory.ts";
import type { JsonObject } from "./jobs/queue.ts";
import type { Move, Wake } from "./jobs/parkedJobs.ts";
import {
  isSoulseekLoggedOutError,
  SOULSEEK_LOGGED_OUT_MESSAGE,
  type SlskdDownloadEvent,
  type SlskdTransfer,
} from "./slskdClient.ts";
import {
  albumGrabJobs,
  continueAlbumGrab,
  deniedAlbumSources,
  finishAlbumGrab,
} from "./albumGrab.ts";
import { selectSoulseekAlbumFolder, soulseekReleaseCopies } from "./albumReleaseSearch.ts";
import { attemptTrackRequest } from "./releaseManifest.ts";
import { attemptRelease } from "./releaseResolver.ts";
import {
  commitDownloadedFile,
  joinUnderRoot,
  buildTrackFileName,
  writeImportedFileMetadata,
} from "./downloadUtils.ts";
import { downloadDestinationForJob } from "./downloadJobs/downloadOwnership.ts";
import {
  getPayloadCandidate,
  hasNextCandidate,
  buildNextCandidatePayload,
  mergeSearchResults,
  holdForReview,
  finalizePipelineJobSuccess,
  type PipelineSuccessJob,
  SEARCH_RESET,
} from "./pipelineHelpers.ts";
import {
  clearDownloadProviderWork,
  isPipelinePayloadActive,
  registerDownloadProviderWork,
  withPipelineCommitLock,
} from "./downloadJobs/downloadCancellation.ts";
import { deferForInactiveOwner } from "./downloadJobs/playlistOwnerStatus.ts";
import { createSearchResultCache, searchQueryKey } from "./downloadJobs/searchResultCache.ts";
import createCache from "./apiClients/simpleCache.ts";
import type { SoulseekSearchItem } from "./downloadJobs/trackSearchQueries.ts";
import {
  withRomanizedArtistAlias,
  type SearchTrackRequest,
} from "./trackMatching/trackIdentity.ts";
import {
  recordTrackJobMoving,
  recordTrackJobWaiting,
  recordTrackJobSearching,
  recordTrackJobDownloading,
  type HistoryJob,
} from "./aurralHistoryService.ts";

type SlskdBatch = { transfers?: SlskdTransfer[]; localFilename?: string };
type SlskdTransferRef = { id?: string | null; username?: string | null } | null | undefined;

type SlskdAlbumFile = { file?: string | null; size?: number | null; jobId?: string | null };

type SlskdCandidate = {
  raw: {
    user?: string | null;
    file?: string | null;
    size?: number | null;
    files?: SlskdAlbumFile[];
  };
  resolvedAlbumName?: string | null;
  releaseVerified?: boolean;
  evaluation?: { decision?: string | null };
  candidate?: unknown;
};

type SlskdPayload = PipelineStep & {
  source: "slskd";
  albumTransfers?: (SlskdTransfer | null)[] | null;
  albumFilenames?: Record<string, string> | null;
  searchQueries?: string[] | null;
  searchQueryIndex?: number;
  searchIds?: string[];
  searchId?: string | null;
  activeSearch?: { id: string; query: string; startedAt: number; queued?: boolean } | null;
  soulseekLoggedOutSince?: number | null;
  candidates?: SlskdCandidate[];
  candidate?: SlskdCandidate | null;
  candidateRetryCounts?: Record<number, number>;
  pollAttempts?: number;
  delaySeconds?: number;
  eventOffset?: number | null;
  finalizeWaits?: number | null;
  eventScan?: { offset: number; total: number } | null;
  eventCheckedAt?: number | null;
  legacyTransfer?: { id?: string; username?: string } | null;
  // The transfer a retry gave up on.
  replacedTransfer?: string | null;
  lastProgress?: string | null;
  lastProgressAt?: number | null;
  tailSince?: number | null;
  deadlineAt?: number | null;
  sweptTransfers?: SlskdTransfer[] | null;
  batch?: SlskdBatch | null;
  batchId?: string | null;
};

type SlskdJob = HistoryJob &
  JobFields<
    "remoteUsername" | "slskdSearchId" | "slskdBatchId" | "deniedRemoteSources" | "qualityTier"
  > &
  PipelineSuccessJob;

type SlskdHelpers = {
  failOrTryNextSource: (
    payload: SlskdPayload,
    job: SlskdJob,
    message: string,
    logDetails?: object,
  ) => Promise<PipelinePayload | null>;
};

type SearchStepFields = {
  cancelled?: undefined;
  loggedOut?: undefined;
  payload?: undefined;
  aggregated?: undefined;
  searchIds?: undefined;
  queryCount?: undefined;
  failure?: undefined;
};
type SearchStep<T> = T & Omit<SearchStepFields, keyof T>;
type SlskdSearchStep =
  | SearchStep<{ cancelled: true }>
  | SearchStep<{ payload: SlskdPayload }>
  | SearchStep<{ loggedOut: unknown; payload: SlskdPayload }>
  | SearchStep<{
      aggregated: SoulseekSearchItem[];
      searchIds: string[];
      queryCount: number;
      failure?: string;
    }>;
type FileMatch = { path: string; size: number; mtimeMs: number };

type SlskdSearchOptions = ReturnType<typeof buildSlskdRankingHistoryOptions> & {
  deniedSourceKeys: Set<string>;
  qualityProfile: ReturnType<typeof getQualityProfile>;
  currentTier: string | null | undefined;
  upgrade: boolean;
  albumJobs: SlskdJob[] | null;
  manifest: Awaited<ReturnType<typeof attemptRelease>>;
};

type PayloadOutcomeDetails = {
  candidate?: SlskdCandidate | { raw: { user?: string | null; file?: string | null } } | null;
  transfer?: SlskdTransfer | null;
  transferId?: string | null;
  batchId?: string | null;
  sourcePath?: string | null;
  finalPath?: string | null;
  validation?: unknown;
  cleaned?: boolean;
};

import { getQualityProfile } from "./qualityProfile.ts";
import {
  classifyAdvertisedQuality,
  isAdvertisedQualityEligible,
  isQualityUpgrade,
  normalizeQualityProfile,
} from "./qualityProfileModel.ts";

const searchResults = createSearchResultCache<SoulseekSearchItem>();
const slskdClient = getDownloadClient("slskd");

const updateSlskdMetaStmt = db.prepare(`
  UPDATE download_jobs
  SET slskd_search_id = COALESCE(?, slskd_search_id),
      slskd_batch_id = COALESCE(?, slskd_batch_id),
      remote_username = COALESCE(?, remote_username),
      remote_filename = COALESCE(?, remote_filename)
  WHERE id = ?
`);

const TRANSFER_RESET = Object.freeze({
  batch: null,
  eventScan: null,
  eventCheckedAt: null,
  batchId: null,
  legacyTransfer: null,
  lastProgress: null,
  lastProgressAt: null,
  progress: null,
  tailSince: null,
  deadlineAt: null,
  sweptTransfers: null,
  finalizeWaits: null,
});
const ALBUM_TRANSFER_RESET = Object.freeze({
  ...TRANSFER_RESET,
  albumTransfers: null,
  albumFilenames: null,
});
const STALLED_TRANSFER_MS = 30 * 60 * 1000;
const QUEUED_TRANSFER_MS = 10 * 60 * 1000;
const TAIL_ALBUM_TRANSFER_MS = 20 * 60 * 1000;
const searchMonitors = createCache<ReturnType<typeof slskdClient.monitorSearch>>(20 * 60, 100);
const MIN_SEARCH_CANDIDATES = 3;
const MAX_DOWNLOAD_CANDIDATES = 7;
const MAX_TRANSFER_RETRIES_PER_CANDIDATE = 1;
const MAX_EVENT_POLL_PAGES = 5;
const EVENT_POLL_PAGE_SIZE = 100;
const STALE_EVENT_CHECK_MS = 30_000;
const IN_FLIGHT_QUERY_TTL_SECONDS = 120;
const IN_FLIGHT_WAIT_DELAY_SECONDS = 2;
const SKIPPED_SCAN_DIRS = new Set([".aurral-slskd-shared", ".git", "node_modules"]);
const MAX_RECURSIVE_SCAN_DEPTH = 8;
const MAX_RECURSIVE_SCAN_DIRS = 500;
export const POLL_DELAY_SECONDS = 3;
// slskd can report a transfer complete before it has moved the file out of its
// incomplete folder. Its file event comes after the move, so a track without one
// is finalized late, and finalize checks the expected paths again before it
// searches the whole download folder.
const FINALIZE_WAIT_DELAY_SECONDS = 15;
const MAX_FINALIZE_WAITS = 6;
const SOULSEEK_LOGIN_RECHECK_SECONDS = 60;
const SOULSEEK_LOGIN_WAIT_LIMIT_MS = 45 * 60 * 1000;
// slskd runs a few searches at once and queues the rest. A search still queued
// after this long means slskd is stuck, so the step deletes it and moves to the
// next source instead of holding one of Aurral's slskd search slots forever.
// A search that runs is already bounded by its windows in slskdClient.
const SLSKD_QUEUED_SEARCH_LIMIT_MS = 15 * 60 * 1000;
export const SLSKD_NOT_CONFIGURED_MESSAGE =
  "slskd is not configured. Enable slskd and add its Server URL in Settings → Downloads to enable Soulseek downloads for flows and playlists.";

function isDeniedSoulseekFile(
  raw: { user?: unknown; file?: unknown } | null | undefined,
  deniedSourceKeys: ReadonlySet<string> | null | undefined,
) {
  const user = String(raw?.user || "")
    .trim()
    .toLowerCase();
  const file = String(raw?.file || "")
    .trim()
    .toLowerCase();
  return deniedSourceKeys?.has(`${user}\0${file}`) === true;
}

function selectAlbumFolders(
  aggregated: SoulseekSearchItem[],
  searchOptions: Partial<SlskdSearchOptions> & Pick<SlskdSearchOptions, "albumJobs">,
) {
  return selectSoulseekAlbumFolder(
    aggregated.filter(
      (raw) =>
        !isDeniedSoulseekFile(raw, searchOptions.deniedSourceKeys) &&
        !searchOptions.isUserBlacklisted?.(raw.user),
    ),
    searchOptions.albumJobs,
    {
      manifest: searchOptions.manifest,
      profile: searchOptions.qualityProfile || getQualityProfile(),
      getUserQueuePenalty: searchOptions.getUserQueuePenalty,
      currentTiers: searchOptions.upgrade
        ? new Map(
            (searchOptions.albumJobs ?? []).map((job) => [
              job.id,
              downloadTracker.getJob(job.upgradeForJobId)?.qualityTier,
            ]),
          )
        : null,
    },
  );
}

type QualityCandidateRaw = {
  file?: unknown;
  bitrate?: unknown;
  bitRate?: unknown;
  bitDepth?: unknown;
  sampleRate?: unknown;
};

function createQualityRanker(
  profile: unknown,
  currentTier: string | null | undefined,
  upgrade: boolean,
) {
  const normalized = normalizeQualityProfile(profile);
  const rankByTier = new Map<string, number>();
  for (const [index, tier] of normalized.order.entries()) {
    if (!normalized.enabled.includes(tier)) continue;
    if (upgrade && !isQualityUpgrade({ tier }, currentTier, normalized)) continue;
    rankByTier.set(tier, index);
  }
  return (raw: QualityCandidateRaw) => {
    const bitrate = raw.bitrate ?? raw.bitRate;
    const tier = classifyAdvertisedQuality(raw.file, bitrate, raw);
    if (tier !== null) return rankByTier.get(tier) ?? null;
    return isAdvertisedQualityEligible(raw.file, bitrate, {
      profile: normalized,
      currentTier: currentTier || null,
      upgrade,
      advertised: raw,
    })
      ? Number.MAX_SAFE_INTEGER
      : null;
  };
}

export function hasSlskdSearchCandidates(
  aggregated: SoulseekSearchItem[],
  resolvedTrack: SearchTrackRequest,
  searchOptions: Partial<SlskdSearchOptions> = {},
) {
  if (searchOptions.albumJobs) {
    return (
      selectAlbumFolders(aggregated, { ...searchOptions, albumJobs: searchOptions.albumJobs })
        .decision === "selectable"
    );
  }
  if (aggregated.length < MIN_SEARCH_CANDIDATES) return false;
  const rankQuality = createQualityRanker(
    searchOptions.qualityProfile || getQualityProfile(),
    searchOptions.currentTier || null,
    searchOptions.upgrade === true,
  );
  const listing = withRomanizedArtistAlias(resolvedTrack);
  return hasSoulseekMatches(
    listing,
    soulseekEntries(aggregated, listing, { ...searchOptions, plausibleOnly: true }),
    (raw) =>
      rankQuality(raw) !== null && !isDeniedSoulseekFile(raw, searchOptions.deniedSourceKeys),
    MIN_SEARCH_CANDIDATES,
  );
}

function classifyTransferState(state: string | null | undefined) {
  const normalized = String(state || "").toLowerCase();
  if (!normalized) return "pending";
  if (
    normalized.includes("error") ||
    normalized.includes("fail") ||
    normalized.includes("cancel") ||
    normalized.includes("abort") ||
    normalized.includes("reject") ||
    normalized.includes("timeout") ||
    normalized.includes("timedout")
  ) {
    return "failed";
  }
  if (normalized.includes("completed") || normalized.includes("succeeded")) {
    return "success";
  }
  return "pending";
}

function readTransferState(transfer: SlskdTransfer | null | undefined) {
  return transfer?.state || "";
}

function describeTransferFailure(transfer: SlskdTransfer | null | undefined) {
  const exception = transfer?.exception?.trim();
  return exception ? `slskd transfer failed: ${exception}` : "slskd transfer failed";
}

function readTransferId(transfer: SlskdTransferRef) {
  return String(transfer?.id || "").trim();
}

function getPayloadSearchIds(payload: SlskdPayload) {
  const ids: string[] = [];
  if (Array.isArray(payload.searchIds)) ids.push(...payload.searchIds);
  if (payload.searchId) ids.push(payload.searchId);
  return [...new Set(ids.map((entry) => String(entry || "").trim()).filter(Boolean))];
}

function normalizeRemotePath(value: unknown) {
  return String(value || "")
    .replace(/\\/g, "/")
    .toLowerCase();
}

function eventMatchesCandidate(event: SlskdDownloadEvent, candidate: SlskdCandidate) {
  const { raw } = candidate;
  const expectedUser = String(raw.user || "")
    .trim()
    .toLowerCase();
  const expectedFile = normalizeRemotePath(raw.file);
  if (!expectedUser || !expectedFile) return false;
  const { username } = event.type === "DownloadFileComplete" ? event.data.transfer : event.data;
  const eventUser = String(username || "")
    .trim()
    .toLowerCase();
  if (eventUser && eventUser !== expectedUser) return false;
  if (event.type === "DownloadFileComplete") {
    const eventFile = normalizeRemotePath(event.data.transfer.filename);
    return !!eventFile && eventFile === expectedFile;
  }
  const eventDir = normalizeRemotePath(event.data.remoteDirectoryName);
  const expectedParent = normalizeRemotePath(parseSlskdRemoteFile(raw.file).parentDir);
  return !!eventDir && !!expectedParent && eventDir.endsWith(expectedParent);
}

type FileCompletion = Extract<SlskdDownloadEvent, { type: "DownloadFileComplete" }>;

function fileBatch({ transfer, localFilename }: FileCompletion["data"]) {
  return { transfers: [toCompactTransfer(transfer)], ...(localFilename && { localFilename }) };
}

async function readCompletionPages(
  payload: SlskdPayload,
  collect: (events: SlskdDownloadEvent[]) => boolean,
  excludeHistory = false,
) {
  const since = payload.eventOffset ?? 0;
  let { offset = 0, total } = payload.eventScan ?? {};
  for (let page = 0; page < MAX_EVENT_POLL_PAGES; page++) {
    const result = await slskdClient.getEvents(
      offset,
      EVENT_POLL_PAGE_SIZE,
      excludeHistory ? since : 0,
    );
    total ??= result.totalCount;
    offset += result.count;
    if (collect(result.events) || !result.count || offset >= result.totalCount - since) {
      return { eventOffset: total, eventScan: null };
    }
  }
  return { eventOffset: since, eventScan: { offset, total: total ?? since } };
}

async function pollSlskdEventsForCandidate(payload: SlskdPayload) {
  const candidate = getPayloadCandidate(payload);
  if (!candidate) return null;
  const id = readTransferId(payload.legacyTransfer);
  let batch = payload.eventScan ? payload.batch : null;
  const cursor = await readCompletionPages(
    payload,
    (events) => {
      for (const event of events) {
        if (!eventMatchesCandidate(event, candidate)) continue;
        if (event.type === "DownloadDirectoryComplete") {
          if (!id) batch ??= { transfers: [] };
          continue;
        }
        if (id && event.data.transfer.id !== id) continue;
        batch = fileBatch(event.data);
        if (id || event.timestamp) return true;
      }
      return false;
    },
    !id,
  );
  return { ...cursor, batch };
}

async function readCurrentEventOffset() {
  try {
    const result = await slskdClient.getEvents(0, 1);
    return Math.max(result.totalCount, result.count);
  } catch {
    return null;
  }
}

function isPathInside(childPath: unknown, rootPath: unknown) {
  if (!String(childPath || "").trim() || !String(rootPath || "").trim()) {
    return false;
  }
  const child = path.resolve(String(childPath || ""));
  const root = path.resolve(String(rootPath || ""));
  return child === root || child.startsWith(`${root}${path.sep}`);
}

export function parseSlskdRemoteFile(remoteFile: unknown) {
  const normalized = String(remoteFile || "")
    .replace(/\\/g, "/")
    .trim();
  const parts = normalized.split("/").filter(Boolean);
  return { fileName: parts.at(-1) ?? "", parentDir: parts.at(-2) ?? "" };
}

export function predictSlskdLocalPathCandidates(
  root: string | null | undefined,
  remoteFile: string | null | undefined,
) {
  const base = String(root || "").trim();
  if (!base) return [];
  const { fileName, parentDir } = parseSlskdRemoteFile(remoteFile);
  if (!fileName) return [];
  const candidates = [];
  if (parentDir) {
    candidates.push(path.join(base, parentDir, fileName));
  }
  candidates.push(path.join(base, fileName));
  const seen = new Set();
  return candidates.filter((candidate) => {
    const resolved = path.resolve(candidate);
    if (seen.has(resolved)) return false;
    seen.add(resolved);
    return true;
  });
}

function readTransferFilename(transfer: Pick<SlskdTransfer, "filename"> | null | undefined) {
  return String(transfer?.filename || "").trim();
}

function resolveTransferLocalPath(
  transferFilename: string | null | undefined,
  slskdRoot: string | null | undefined,
) {
  const raw = String(transferFilename || "").trim();
  if (!raw) return null;
  const normalized = raw.replace(/\\/g, path.sep);
  const slskdMappings = getPathMappings("slskd");
  if (path.isAbsolute(normalized)) {
    return path.resolve(resolveLocalPath(normalized, slskdMappings));
  }
  const slskdBase = String(slskdRoot || "").trim();
  if (!slskdBase) return null;
  const resolvedBase = path.resolve(slskdBase);
  if (normalized === resolvedBase || normalized.startsWith(`${resolvedBase}${path.sep}`)) {
    return path.resolve(normalized);
  }
  return path.resolve(resolvedBase, normalized);
}

async function statMatchingFile(filePath: string, expectedSizeBytes: number | null | undefined) {
  try {
    const stat = await fs.stat(filePath);
    if (!stat.isFile()) return null;
    const expected = Number(expectedSizeBytes || 0);
    if (expected > 0 && stat.size !== expected) return null;
    return filePath;
  } catch {
    return null;
  }
}

async function collectDirectFileMatches(
  dir: string,
  entries: Dirent[],
  fileName: string,
  collected: FileMatch[],
) {
  for (const entry of entries) {
    if (!entry.isFile() || entry.name !== fileName) continue;
    const fullPath = path.join(dir, entry.name);
    const stat = await fs.stat(fullPath).catch(() => null);
    if (stat?.isFile()) {
      collected.push({ path: fullPath, size: stat.size, mtimeMs: stat.mtimeMs });
    }
  }
}

const isScannableSubdir = (entry: Dirent) =>
  entry.isDirectory() && !SKIPPED_SCAN_DIRS.has(entry.name);

function enqueueScannableSubdirs(
  queue: { dir: string; depth: number }[],
  dir: string,
  depth: number,
  entries: Dirent[],
  maxDirs: number,
) {
  if (depth >= MAX_RECURSIVE_SCAN_DEPTH) return;
  for (const entry of entries) {
    if (queue.length >= maxDirs) break;
    if (isScannableSubdir(entry)) {
      queue.push({ dir: path.join(dir, entry.name), depth: depth + 1 });
    }
  }
}

async function findFileRecursive(
  rootDir: string,
  fileName: string,
  expectedSizeBytes: number | null | undefined,
  maxDirs = MAX_RECURSIVE_SCAN_DIRS,
): Promise<string | null> {
  if (!fileName) return null;
  const collected: FileMatch[] = [];
  const queue: { dir: string; depth: number }[] = [{ dir: rootDir, depth: 0 }];
  let visited = 0;
  for (let index = 0; index < queue.length && visited < maxDirs; index += 1) {
    const current = queue[index];
    if (!current) continue;
    const entries = await fs.readdir(current.dir, { withFileTypes: true }).catch(() => null);
    if (!entries) continue;
    visited += 1;
    await collectDirectFileMatches(current.dir, entries, fileName, collected);
    enqueueScannableSubdirs(queue, current.dir, current.depth, entries, maxDirs);
  }
  return pickBestFileMatch(collected, expectedSizeBytes);
}

function pickBestFileMatch(matches: FileMatch[], expectedSizeBytes: number | null | undefined) {
  if (!Array.isArray(matches) || matches.length === 0) return null;
  const expected = Number(expectedSizeBytes || 0);
  const newest = (entries: FileMatch[]) =>
    entries.toSorted((left, right) => right.mtimeMs - left.mtimeMs)[0]?.path ?? null;
  return expected > 0
    ? newest(matches.filter((entry) => entry.size === expected))
    : newest(matches);
}

function buildDownloadSearchRoots(
  slskdRoot: string | null | undefined,
  playlistRoot: string | null | undefined,
) {
  const searchRoots: string[] = [];
  if (slskdRoot) searchRoots.push(slskdRoot);
  if (playlistRoot) {
    const resolvedPlaylist = path.resolve(playlistRoot);
    const trimmedSlskd = String(slskdRoot || "").trim();
    const resolvedSlskd = trimmedSlskd ? path.resolve(trimmedSlskd) : "";
    if (!resolvedSlskd || resolvedPlaylist !== resolvedSlskd) searchRoots.push(playlistRoot);
  }
  return searchRoots;
}

async function locateInRoots(
  searchRoots: string[],
  scanRoots: string[],
  remoteFile: string | null | undefined,
  expectedSizeBytes: number,
  hintDir?: string | null,
  scan = true,
) {
  for (const root of searchRoots) {
    for (const candidate of predictSlskdLocalPathCandidates(root, remoteFile)) {
      const matched = await statMatchingFile(candidate, expectedSizeBytes);
      if (matched) return matched;
    }
  }
  const { fileName } = parseSlskdRemoteFile(remoteFile);
  if (hintDir && fileName) {
    const hinted = await statMatchingFile(path.join(hintDir, fileName), expectedSizeBytes);
    if (hinted) return hinted;
  }
  if (!scan || !fileName) return null;
  for (const root of scanRoots) {
    const found = await findFileRecursive(root, fileName, expectedSizeBytes);
    if (found) return found;
  }
  return null;
}

export async function locateCompletedDownload(
  slskdRoot: string | null | undefined,
  playlistRoot: string | null | undefined,
  remoteFile: string | null | undefined,
  options: {
    expectedSizeBytes?: number | null;
    transfer?: Pick<SlskdTransfer, "filename"> | null;
    localFilename?: string | null;
    hintDir?: string | null;
    scan?: boolean;
  } = {},
) {
  const expectedSizeBytes = Number(options.expectedSizeBytes || 0);
  const saved = resolveTransferLocalPath(options.localFilename, slskdRoot);
  if (saved) {
    const matched = await statMatchingFile(saved, expectedSizeBytes);
    if (matched) return matched;
  }
  const renamed =
    options.localFilename &&
    parseSlskdRemoteFile(options.localFilename).fileName !==
      parseSlskdRemoteFile(remoteFile).fileName;
  if (!renamed) {
    const reported = resolveTransferLocalPath(readTransferFilename(options.transfer), slskdRoot);
    const matched = reported && (await statMatchingFile(reported, expectedSizeBytes));
    if (matched) return matched;
  }
  const searchRoots = buildDownloadSearchRoots(slskdRoot, playlistRoot);
  // Only fall back to walking slskd's download folder when it is configured, so
  // a missing download never triggers a recursive walk of the Library.
  const scanRoots = slskdRoot ? [slskdRoot] : searchRoots;
  return locateInRoots(
    searchRoots,
    scanRoots,
    renamed ? options.localFilename : remoteFile,
    expectedSizeBytes,
    options.hintDir,
    options.scan,
  );
}

async function removeRejectedSourceFile(
  sourcePath: string | null | undefined,
  slskdRoot: string | null | undefined,
  playlistRoot: string | null | undefined,
) {
  const safeSource = String(sourcePath || "").trim();
  const safeSlskdRoot = String(slskdRoot || "").trim();
  const safePlaylistRoot = String(playlistRoot || "").trim();
  if (
    !safeSource ||
    !safeSlskdRoot ||
    !isPathInside(safeSource, safeSlskdRoot) ||
    (safePlaylistRoot && isPathInside(safeSource, safePlaylistRoot))
  ) {
    return;
  }
  await fs.rm(safeSource, { force: true }).catch((err: unknown) => {
    logger.warn("slskd", "Failed to remove rejected download file", {
      sourcePath: safeSource,
      error: asAppError(err)?.message || String(err),
    });
  });
  await cleanupEmptyAncestors(path.dirname(safeSource), safeSlskdRoot).catch(() => {});
}

async function cleanupRejectedDownload({
  sourcePath,
  slskdRoot,
  playlistRoot,
  transfer,
  username,
}: {
  sourcePath?: string | null;
  slskdRoot?: string | null;
  playlistRoot?: string | null;
  transfer?: SlskdTransferRef;
  username?: string | null;
} = {}) {
  const transferId = readTransferId(transfer);
  const transferUser = String(username || transfer?.username || "").trim();
  let transferCleaned = true;
  if (transferUser && transferId) {
    transferCleaned = await slskdClient
      .deleteTransfer(transferUser, transferId, { remove: true })
      .catch((err: unknown) => {
        logger.warn("slskd", "Failed to clean up transfer", {
          transferId,
          error: asAppError(err)?.message || String(err),
        });
        return false;
      });
  }
  await removeRejectedSourceFile(sourcePath, slskdRoot, playlistRoot);
  return transferCleaned;
}

async function cleanupTransferForPayload(payload: SlskdPayload, transfer: SlskdTransferRef) {
  const transferId = readTransferId(transfer);
  if (!transferId) return true;
  const candidate = getPayloadCandidate(payload);
  const username = String(transfer?.username || candidate?.raw.user || "").trim();
  if (!username) return false;
  return slskdClient
    .deleteTransfer(username, transferId, { remove: true })
    .catch((err: unknown) => {
      logger.warn("slskd", "Failed to clean up transfer for payload", {
        transferId,
        error: asAppError(err)?.message || String(err),
      });
      return false;
    });
}

function clearTrackedSearches(searchIds: string[] | null | undefined = []) {
  const ids = Array.isArray(searchIds) ? searchIds : [];
  for (const searchId of new Set(ids.map((entry) => String(entry || "").trim()).filter(Boolean))) {
    clearDownloadProviderWork({ provider: "slskd-search", workId: searchId });
  }
}

async function cleanupRunArtifacts(
  payload: SlskdPayload,
  completed: SlskdTransferRef[],
  historyRowIds: (string | null)[],
) {
  const searchIds = getPayloadSearchIds(payload);
  const peer = getPayloadCandidate(payload)?.raw.user;
  const transfers = completed.flatMap((transfer) => {
    const transferId = readTransferId(transfer);
    const username = (transfer?.username || peer)?.trim();
    return username && transferId ? [{ username, transferId }] : [];
  });
  try {
    if (searchIds.length || transfers.length) {
      const result = await slskdClient.cleanupAfterRun({ searchIds, transfers });
      if (!("cleanedSearchIds" in result)) return;
      clearTrackedSearches(result.cleanedSearchIds);
      if (result.searchesRemoved < searchIds.length || result.transfersRemoved < transfers.length)
        return;
    }
    for (const id of historyRowIds) markSlskdHistoryRowCleaned(id);
  } catch (error) {
    logger.warn("slskd", "Failed to clean up slskd run", {
      jobId: payload.jobId,
      reason: safeLogDiagnostic(error),
    });
  }
}

async function cleanupEmptyAncestors(dir: string, rootBoundary: string | null | undefined) {
  const root = path.resolve(String(rootBoundary || "").trim());
  if (!root) return;
  let current = path.resolve(String(dir || "").trim());
  if (!current || current === root) return;
  while (current.startsWith(`${root}${path.sep}`)) {
    try {
      const entries = await fs.readdir(current);
      if (entries.length > 0) break;
      await fs.rmdir(current);
      current = path.dirname(current);
      if (current === root) break;
    } catch {
      break;
    }
  }
}

function recordPayloadOutcome(
  job: SlskdJob | null | undefined,
  payload: SlskdPayload,
  status: string,
  reason: string | null,
  details: PayloadOutcomeDetails = {},
) {
  return recordSlskdTransferOutcome({
    job,
    candidate: details.candidate || getPayloadCandidate(payload),
    status,
    reason,
    transfer: details.transfer || null,
    transferId: details.transferId || null,
    searchIds: getPayloadSearchIds(payload),
    batchId: details.batchId || payload.batchId || job?.slskdBatchId || null,
    sourcePath: details.sourcePath || null,
    finalPath: details.finalPath || null,
    validation: details.validation || null,
    cleaned: details.cleaned,
  });
}

function retrySameCandidateOrNext(
  payload: SlskdPayload,
  job: SlskdJob,
  status: string,
  reason: string,
  details: PayloadOutcomeDetails = {},
) {
  recordPayloadOutcome(job, payload, status, reason, details);
  const index = payload.candidateIndex ?? 0;
  const retries = Number(payload.candidateRetryCounts?.[index] ?? 0);
  if (!payload.manualSelection && retries < MAX_TRANSFER_RETRIES_PER_CANDIDATE) {
    return {
      ...payload,
      ...TRANSFER_RESET,
      replacedTransfer: readTransferId(payload.legacyTransfer ?? details.transfer),
      candidateRetryCounts: { ...payload.candidateRetryCounts, [index]: retries + 1 },
      phase: "download",
      candidate: null,
      pollAttempts: 0,
      delaySeconds: 5,
    };
  }
  if (hasNextCandidate(payload)) {
    return buildNextCandidatePayload(payload, TRANSFER_RESET);
  }
  return null;
}

async function isLoggedOut(options?: { force?: boolean }) {
  const status = await slskdClient.checkSoulseekLogin(options);
  return status.ok === true && status.connected !== true;
}

async function isStillLoggedOut(payload: SlskdPayload) {
  return Boolean(payload.soulseekLoggedOutSince) && isLoggedOut();
}

async function waitToRetryAfterLogin(
  payload: SlskdPayload,
  job: SlskdJob,
  helpers: SlskdHelpers,
  reason: string,
) {
  if (!(await isLoggedOut({ force: true }))) return null;
  return waitForSoulseekLogin(
    {
      ...payload,
      ...TRANSFER_RESET,
      replacedTransfer: readTransferId(payload.legacyTransfer),
      phase: "download",
      candidate: null,
      pollAttempts: 0,
    },
    job,
    helpers,
    reason,
  );
}

function waitForSoulseekLogin(
  payload: SlskdPayload,
  job: SlskdJob,
  helpers: SlskdHelpers,
  detail?: string,
) {
  const since = Number(payload.soulseekLoggedOutSince) || Date.now();
  if (Date.now() - since >= SOULSEEK_LOGIN_WAIT_LIMIT_MS) {
    return helpers.failOrTryNextSource(
      { ...payload, soulseekLoggedOutSince: null },
      job,
      `${SOULSEEK_LOGGED_OUT_MESSAGE} after waiting ${SOULSEEK_LOGIN_WAIT_LIMIT_MS / 60000} minutes`,
    );
  }
  if (!payload.soulseekLoggedOutSince) {
    logger.warn("slskd", "Soulseek is not logged in; waiting for slskd to log in", {
      jobId: job.id,
      phase: payload.phase,
      reason: detail,
    });
    recordTrackJobWaiting(job, `${SOULSEEK_LOGGED_OUT_MESSAGE}. Aurral continues when it logs in.`);
  }
  return {
    ...payload,
    soulseekLoggedOutSince: since,
    delaySeconds: SOULSEEK_LOGIN_RECHECK_SECONDS,
  };
}

function probeAggregatedResults(
  aggregated: SoulseekSearchItem[],
  queryResults: SoulseekSearchItem[],
  seen: Set<string>,
) {
  const probe = aggregated.slice();
  const probeSeen = new Set(seen);
  for (const result of queryResults) {
    const key = `${result.user}\0${result.file}`;
    if (probeSeen.has(key)) continue;
    probeSeen.add(key);
    probe.push(result);
  }
  return probe;
}

function trackSearchWork(payload: SlskdPayload) {
  return {
    onSearchCreated: (id: string) =>
      registerDownloadProviderWork({
        jobId: payload.jobId,
        playlistId: payload.playlistId,
        provider: "slskd-search",
        workId: id,
      }),
    onSearchSettled: (id: string) =>
      clearDownloadProviderWork({ provider: "slskd-search", workId: id }),
  };
}

function searchMonitorFor(
  payload: SlskdPayload,
  activeSearch: NonNullable<SlskdPayload["activeSearch"]>,
) {
  let monitor = searchMonitors.get(activeSearch.id);
  if (!monitor) {
    monitor = slskdClient.monitorSearch(activeSearch.id, {
      startedAt: activeSearch.startedAt,
      queued: activeSearch.queued,
      onSearchSettled: trackSearchWork(payload).onSearchSettled,
    });
    searchMonitors.set(activeSearch.id, monitor);
  }
  return monitor;
}

async function stopSearch(searchId: string) {
  const deleted = await slskdClient.deleteSearch(searchId, { timeoutMs: 20000 }).catch(() => false);
  if (deleted) clearDownloadProviderWork({ provider: "slskd-search", workId: searchId });
  return deleted;
}

type QueryOwner = Pick<
  SlskdPayload,
  "jobId" | "downloadAttemptId" | "playlistId" | "playlistGeneration"
>;
const inFlightQueries = createCache<QueryOwner & { searchId: string }>(IN_FLIGHT_QUERY_TTL_SECONDS);

function markQueryInFlight(
  query: string,
  searchId: string,
  { jobId, downloadAttemptId, playlistId, playlistGeneration }: QueryOwner,
) {
  inFlightQueries.set(searchQueryKey(query), {
    searchId,
    jobId,
    downloadAttemptId,
    playlistId,
    playlistGeneration,
  });
}

function clearQueryInFlight(query: string, searchId: string) {
  const key = searchQueryKey(query);
  if (inFlightQueries.get(key)?.searchId === searchId) inFlightQueries.delete(key);
}

function isQueryInFlightByOther(query: string, payload: SlskdPayload) {
  const owner = inFlightQueries.get(searchQueryKey(query));
  if (!owner || owner.jobId === payload.jobId) return false;
  const job = downloadTracker.getJob(owner.jobId);
  return job && job.status !== "failed" && job.status !== "done" && isPipelinePayloadActive(owner);
}

function removeSearchId(searchIds: string[] | undefined, targetId: string) {
  return (searchIds || []).filter((id) => id !== targetId);
}

const searchResultKey = (result: SoulseekSearchItem) => `${result.user}\0${result.file}`;

function loadAggregatedPriorQueries(queries: string[], endIndex: number) {
  const aggregated: SoulseekSearchItem[] = [];
  const seen = new Set<string>();
  for (let i = 0; i < endIndex; i += 1) {
    const query = queries[i];
    if (query === undefined) continue;
    const cached = searchResults.get(query);
    if (cached) mergeSearchResults(aggregated, seen, cached, searchResultKey);
  }
  return { aggregated, seen };
}

type SearchContext = Awaited<ReturnType<typeof prepareSlskdSearchContext>>;

async function buildQueuedSearchTimeoutStep(params: {
  payload: SlskdPayload;
  activeSearch: NonNullable<SlskdPayload["activeSearch"]>;
  activeIndex: number;
  ensurePrior: () => { aggregated: SoulseekSearchItem[]; seen: Set<string> };
}): Promise<{ step: SlskdSearchStep }> {
  const { payload, activeSearch, activeIndex, ensurePrior } = params;
  const failure = `slskd didn't start the search within ${SLSKD_QUEUED_SEARCH_LIMIT_MS / 60000} minutes`;
  logger.warn("slskd", `${failure}; deleting it and moving to the next source`, {
    jobId: payload.jobId,
    searchId: activeSearch.id,
    query: activeSearch.query,
  });
  searchMonitors.delete(activeSearch.id);
  clearQueryInFlight(activeSearch.query, activeSearch.id);
  const deleted = await stopSearch(activeSearch.id);
  const prior = ensurePrior();
  return {
    step: {
      aggregated: prior.aggregated,
      searchIds: deleted
        ? removeSearchId(payload.searchIds, activeSearch.id)
        : [...(payload.searchIds || [])],
      queryCount: activeIndex + 1,
      failure,
    },
  };
}

function finishPolledSlskdSearch(params: {
  payload: SlskdPayload;
  activeSearch: NonNullable<SlskdPayload["activeSearch"]>;
  activeIndex: number;
  index: number;
  deleted: boolean;
  data: Parameters<typeof slskdClient.flattenSearchResults>[0];
  ensurePrior: () => { aggregated: SoulseekSearchItem[]; seen: Set<string> };
}) {
  const { payload, activeSearch, activeIndex, index, deleted, data, ensurePrior } = params;
  searchMonitors.delete(activeSearch.id);
  const results = slskdClient.flattenSearchResults(data);
  searchResults.set(activeSearch.query, results);
  clearQueryInFlight(activeSearch.query, activeSearch.id);
  const prior = ensurePrior();
  mergeSearchResults(prior.aggregated, prior.seen, results, searchResultKey);
  return {
    step: null,
    nextIndex: activeIndex === index ? index + 1 : index,
    searchIds: deleted
      ? removeSearchId(payload.searchIds, activeSearch.id)
      : [...(payload.searchIds || [])],
    searchId: deleted && payload.searchId === activeSearch.id ? null : (payload.searchId ?? null),
    aggregated: prior.aggregated,
    seen: prior.seen,
  };
}

async function pollActiveSlskdSearch(params: {
  payload: SlskdPayload;
  activeSearch: NonNullable<SlskdPayload["activeSearch"]>;
  activeIndex: number;
  index: number;
  queries: string[];
  getContext: () => Promise<SearchContext>;
  isCancelled: () => boolean;
}): Promise<
  | { step: SlskdSearchStep }
  | {
      step: null;
      nextIndex: number;
      searchIds: string[];
      searchId: string | null;
      aggregated: SoulseekSearchItem[];
      seen: Set<string>;
    }
> {
  const { payload, activeSearch, activeIndex, index, queries, getContext, isCancelled } = params;
  const monitor = searchMonitorFor(payload, activeSearch);
  let priorLoaded: { aggregated: SoulseekSearchItem[]; seen: Set<string> } | null = null;
  const ensurePrior = () => {
    if (!priorLoaded) priorLoaded = loadAggregatedPriorQueries(queries, index);
    return priorLoaded;
  };
  let result;
  try {
    result = await monitor.poll({
      shouldCancel: isCancelled,
      earlyExitWhen: async (data) => {
        const flattened = slskdClient.flattenSearchResults(data);
        if (flattened.length === 0) return false;
        const ctx = await getContext();
        const prior = ensurePrior();
        return hasSlskdSearchCandidates(
          probeAggregatedResults(prior.aggregated, flattened, prior.seen),
          ctx.resolvedTrack,
          ctx.searchOptions,
        );
      },
    });
  } catch (error) {
    logger.warn("slskd", "slskd search poll failed; moving to the next query", {
      jobId: payload.jobId,
      searchId: activeSearch.id,
      reason: safeLogDiagnostic(error),
    });
    result = { done: true, data: null } as const;
  }
  if (isCancelled()) {
    searchMonitors.delete(activeSearch.id);
    clearQueryInFlight(activeSearch.query, activeSearch.id);
    return { step: { cancelled: true } };
  }
  // While a search is queued, monitor.startedAt is when it was created.
  if (
    !result.done &&
    monitor.queued &&
    Date.now() - monitor.startedAt >= SLSKD_QUEUED_SEARCH_LIMIT_MS
  ) {
    return buildQueuedSearchTimeoutStep({ payload, activeSearch, activeIndex, ensurePrior });
  }
  if (!result.done) {
    markQueryInFlight(activeSearch.query, activeSearch.id, payload);
    return {
      step: {
        payload: {
          ...payload,
          searchQueryIndex: index,
          activeSearch: { ...activeSearch, startedAt: monitor.startedAt, queued: monitor.queued },
          delaySeconds: Math.max(1, Math.ceil(result.waitMs / 1000)),
        },
      },
    };
  }
  return finishPolledSlskdSearch({
    payload,
    activeSearch,
    activeIndex,
    index,
    deleted: monitor.deleted,
    data: result.data,
    ensurePrior,
  });
}

async function startNextSlskdQuery(params: {
  payload: SlskdPayload;
  job: SlskdJob;
  queries: string[];
  bypassQueries: ReadonlySet<string>;
  startIndex: number;
  searchIds: string[];
  searchId: string | null;
  aggregated: SoulseekSearchItem[];
  seen: Set<string>;
  isCancelled: () => boolean;
  enough: (results: SoulseekSearchItem[]) => boolean;
}): Promise<SlskdSearchStep> {
  const { payload, job, queries, bypassQueries, aggregated, seen, isCancelled, enough } = params;
  const searchIds = [...params.searchIds];
  let index = params.startIndex;
  const plainResultCount = () =>
    queries
      .slice(0, index)
      .filter((previous) => !bypassQueries.has(previous))
      .reduce((count, previous) => count + (searchResults.get(previous)?.length ?? 0), 0);
  while (index < queries.length && !enough(aggregated)) {
    const query = queries[index];
    if (query === undefined) break;
    // A cached query costs no slskd search, so its hits are still worth having.
    const cached = searchResults.get(query);
    if (cached) {
      mergeSearchResults(aggregated, seen, cached, searchResultKey);
      index += 1;
      continue;
    }
    if (!shouldTryBypassQuery(query, bypassQueries, plainResultCount())) {
      index += 1;
      continue;
    }
    if (isQueryInFlightByOther(query, payload)) {
      return {
        payload: {
          ...payload,
          searchQueryIndex: index,
          searchIds,
          searchId: params.searchId,
          activeSearch: null,
          delaySeconds: IN_FLIGHT_WAIT_DELAY_SECONDS,
        },
      };
    }
    const pendingToken = `pending:${payload.jobId}`;
    markQueryInFlight(query, pendingToken, payload);
    let created;
    try {
      created = await slskdClient.createSearch(query, {
        shouldCancel: isCancelled,
        ...trackSearchWork(payload),
      });
    } catch (error) {
      clearQueryInFlight(query, pendingToken);
      if (!isSoulseekLoggedOutError(error)) throw error;
      return {
        loggedOut: error,
        payload: {
          ...payload,
          searchQueryIndex: index,
          searchIds,
          searchId: params.searchId,
          activeSearch: null,
        },
      };
    }
    markQueryInFlight(query, created.id, payload);
    searchIds.push(created.id);
    if (!job.slskdSearchId) {
      updateSlskdMetaStmt.run(created.id, null, null, null, job.id);
      job.slskdSearchId = created.id;
    }
    if (isCancelled()) {
      clearQueryInFlight(query, created.id);
      await stopSearch(created.id);
      return { cancelled: true };
    }
    return {
      payload: {
        ...payload,
        searchQueryIndex: index,
        searchIds,
        searchId: params.searchId || created.id,
        activeSearch: { id: created.id, query, startedAt: Date.now() },
        delaySeconds: 1,
      },
    };
  }
  return { aggregated, searchIds, queryCount: index };
}

async function discardStaleActiveSearch(
  stale: NonNullable<SlskdPayload["activeSearch"]>,
  searchIds: string[],
  searchId: string | null,
) {
  searchMonitors.delete(stale.id);
  clearQueryInFlight(stale.query, stale.id);
  const deleted = await stopSearch(stale.id);
  if (!deleted) return { searchIds, searchId };
  return {
    searchIds: removeSearchId(searchIds, stale.id),
    searchId: searchId === stale.id ? null : searchId,
  };
}

function resolveActiveSearchMatch(payload: SlskdPayload, queries: string[], index: number) {
  const candidate = payload.activeSearch;
  if (!candidate) return { activeSearch: null, activeIndex: -1, stale: null };
  const activeIndex = queries.indexOf(candidate.query, index);
  return activeIndex >= 0
    ? { activeSearch: candidate, activeIndex, stale: null }
    : { activeSearch: null, activeIndex: -1, stale: candidate };
}

// One step of a search: either one poll of the running slskd search, or the
// start of the next query. Results of finished queries live in the shared
// search cache. A query whose results expired or were lost to a restart is
// never searched again: with many tracks waiting their turn, results expire
// before a track reaches its last query, and searching them again would keep
// those tracks searching forever.
async function advanceSlskdSearch(
  payload: SlskdPayload,
  job: SlskdJob,
  getContext: () => Promise<SearchContext>,
): Promise<SlskdSearchStep> {
  const isCancelled = () => !isPipelinePayloadActive(payload);
  let index = Number(payload.searchQueryIndex || 0);
  let searchIds = [...(payload.searchIds || [])];
  let searchId = payload.searchId ?? null;
  const queries = Array.isArray(payload.searchQueries)
    ? payload.searchQueries
    : (await getContext()).queries;
  const activePayload = payload.searchQueries ? payload : { ...payload, searchQueries: queries };
  const { activeSearch, activeIndex, stale } = resolveActiveSearchMatch(
    activePayload,
    queries,
    index,
  );
  if (stale) ({ searchIds, searchId } = await discardStaleActiveSearch(stale, searchIds, searchId));
  let prior: { aggregated: SoulseekSearchItem[]; seen: Set<string> } | null = null;
  if (activeSearch) {
    const polled = await pollActiveSlskdSearch({
      payload: activePayload,
      activeSearch,
      activeIndex,
      index,
      queries,
      getContext,
      isCancelled,
    });
    if (polled.step) return polled.step;
    index = polled.nextIndex;
    searchIds = polled.searchIds;
    searchId = polled.searchId;
    prior = { aggregated: polled.aggregated, seen: polled.seen };
  }
  const context = await getContext();
  const { aggregated, seen } = prior ?? loadAggregatedPriorQueries(queries, index);
  const enough = (results: SoulseekSearchItem[]) =>
    hasSlskdSearchCandidates(results, context.resolvedTrack, context.searchOptions);
  return startNextSlskdQuery({
    payload: activePayload,
    job,
    queries,
    bypassQueries: context.bypassQueries,
    startIndex: index,
    searchIds,
    searchId,
    aggregated,
    seen,
    isCancelled,
    enough,
  });
}

async function prepareSlskdSearchContext(payload: SlskdPayload, job: SlskdJob) {
  const release = await attemptRelease(payload, job);
  const resolvedTrack = attemptTrackRequest(job, release, payload.track);
  const albumJobs = payload.albumGrab === true ? albumGrabJobs(payload) : null;
  const tiers = albumJobs
    ? buildAlbumSearchTiers({ ...resolvedTrack, compilation: release?.compilation === true })
    : buildTrackSearchTiers(resolvedTrack);
  const queries = payload.searchQueries || tiers.flatMap((tier) => tier.queries);
  const currentTier = payload.upgradeForJobId
    ? downloadTracker.getJob(payload.upgradeForJobId)?.qualityTier
    : null;
  const deniedSources = Array.isArray(job.deniedRemoteSources) ? job.deniedRemoteSources : [];
  const deniedSourceKeys: Set<string> = albumJobs
    ? deniedAlbumSources([job, ...albumJobs], "slskd")
    : new Set(
        deniedSources
          .filter((entry) => Array.isArray(entry) && entry[0] === "slskd")
          .map((entry) =>
            String(entry[1] || "")
              .trim()
              .toLowerCase(),
          ),
      );
  const searchOptions = {
    deniedSourceKeys,
    ...buildSlskdRankingHistoryOptions(),
    qualityProfile: getQualityProfile(),
    currentTier,
    upgrade: payload.upgrade === true,
    albumJobs,
    manifest: release,
  };
  return {
    release,
    resolvedTrack,
    albumJobs,
    queries,
    bypassQueries: new Set(collectBypassQueries(tiers)),
    currentTier,
    deniedSourceKeys,
    searchOptions,
  };
}

function finalizeAlbumSearchStep(
  payload: SlskdPayload,
  job: SlskdJob,
  helpers: SlskdHelpers,
  aggregated: SoulseekSearchItem[],
  searchId: string | null,
  searchIds: string[],
  failure: string | undefined,
  searchOptions: SlskdSearchOptions,
) {
  const selection = selectAlbumFolders(aggregated, searchOptions);
  if (selection.decision !== "selectable") {
    return helpers.failOrTryNextSource(
      payload,
      job,
      failure ?? "No selectable Soulseek album folder",
    );
  }
  return {
    ...payload,
    ...SEARCH_RESET,
    phase: "download",
    source: "slskd" as const,
    searchId,
    searchIds: [...new Set(searchIds)],
    candidateIndex: 0,
    candidates: selection.candidates.map((candidate) => ({
      raw: { user: candidate.group.user, files: candidate.files },
      resolvedAlbumName: job.albumName,
      score: candidate.fit,
      releaseVerified: true,
    })),
    policyVersion: selection.policyVersion,
  };
}

type UsableTrackEntry = ReturnType<typeof usableEvaluationEntries<SoulseekSearchItem>>[number];
type RankedTrackItem = {
  entry: UsableTrackEntry;
  tierRank: number;
  decisionRank: number;
  queuePenalty: number;
  key: string;
};

function collectTiedReleaseCopies(
  activePool: RankedTrackItem[],
  aggregated: SoulseekSearchItem[],
  release: SearchContext["release"],
  job: SlskdJob,
): ReadonlySet<string> {
  if (!release || activePool.length <= 1) return new Set();
  const groups = Map.groupBy(activePool, (item) => `${item.tierRank}:${item.decisionRank}`);
  const tiedUsers = new Set<string>();
  const tiedKeys = new Set<string>();
  for (const group of groups.values()) {
    if (group.length < 2) continue;
    for (const { entry, key } of group) {
      const { user } = entry.candidate.raw;
      if (user) tiedUsers.add(user);
      tiedKeys.add(key);
    }
  }
  if (tiedUsers.size === 0) return new Set();
  const scoped = aggregated.filter((item) => Boolean(item.user && tiedUsers.has(item.user)));
  return soulseekReleaseCopies(scoped, release, job, tiedKeys);
}

function rankTrackCandidatePool(pool: RankedTrackItem[], releaseCopies: ReadonlySet<string>) {
  return pool
    .sort(
      (left, right) =>
        left.decisionRank - right.decisionRank ||
        left.tierRank - right.tierRank ||
        Number(releaseCopies.has(right.key)) - Number(releaseCopies.has(left.key)) ||
        left.entry.distance - right.entry.distance ||
        left.queuePenalty - right.queuePenalty ||
        compareSoulseekPeers(left.entry.candidate.raw, right.entry.candidate.raw),
    )
    .map(({ entry }) => toPipelineCandidate(entry));
}

async function finalizeTrackSearchStep(params: {
  payload: SlskdPayload;
  job: SlskdJob;
  helpers: SlskdHelpers;
  aggregated: SoulseekSearchItem[];
  searchId: string | null;
  searchIds: string[];
  queryCount: number;
  failure: string | undefined;
  context: Awaited<ReturnType<typeof prepareSlskdSearchContext>>;
}) {
  const { payload, job, helpers, aggregated, searchId, searchIds, queryCount, failure, context } =
    params;
  const { resolvedTrack, release, currentTier, deniedSourceKeys, searchOptions } = context;
  const evaluation = await buildSourceCandidates({
    source: "soulseek",
    results: aggregated,
    request: resolvedTrack,
    options: searchOptions,
  });
  const rankQuality = createQualityRanker(
    searchOptions.qualityProfile,
    currentTier,
    payload.upgrade === true,
  );
  const pool: RankedTrackItem[] = [];
  let eligibleCount = 0;
  for (const entry of usableEvaluationEntries(evaluation)) {
    const raw = entry.candidate.raw;
    const tierRank = rankQuality(raw);
    if (tierRank === null) continue;
    eligibleCount++;
    if (deniedSourceKeys.size && isDeniedSoulseekFile(raw, deniedSourceKeys)) continue;
    pool.push({
      entry,
      tierRank,
      decisionRank: DECISION_RANK[entry.decision],
      queuePenalty: searchOptions.getUserQueuePenalty(raw.user),
      key: `${raw.user}\0${raw.file}`,
    });
  }
  const releaseCopies = collectTiedReleaseCopies(pool, aggregated, release, job);
  const candidates = selectRankedMatchAttempts(
    rankTrackCandidatePool(pool, releaseCopies),
    MAX_DOWNLOAD_CANDIDATES,
  );
  if (candidates.length === 0) {
    logger.info("slskd", "No slskd download candidates after search", {
      jobId: job.id,
      artistName: job.artistName,
      trackName: job.trackName,
      queryCount,
      rawResultCount: aggregated.length,
      rankedCount: evaluation.evaluations.length,
      eligibleCount,
    });
    return helpers.failOrTryNextSource(
      payload,
      job,
      failure ??
        formatNoSuitableResultsReason(
          "No suitable slskd search results",
          evaluation,
          resolvedTrack.durationMs,
          deniedSourceKeys.size > 0
            ? (entry) => !isDeniedSoulseekFile(entry.candidate.raw, deniedSourceKeys)
            : undefined,
        ),
      {
        queryCount,
        rawResultCount: aggregated.length,
        rankedCount: evaluation.evaluations.length,
        eligibleCount,
      },
    );
  }
  return {
    ...payload,
    ...SEARCH_RESET,
    phase: "download",
    searchId,
    searchIds: [...new Set(searchIds)],
    candidates,
    candidateIndex: 0,
    candidateRetryCounts: {},
  };
}

async function beginSlskdSearchPayload(
  payload: SlskdPayload,
  job: SlskdJob,
  helpers: SlskdHelpers,
) {
  if (await isStillLoggedOut(payload)) {
    return { handled: true as const, next: await waitForSoulseekLogin(payload, job, helpers) };
  }
  let current = payload;
  if (current.soulseekLoggedOutSince) {
    current = { ...current, soulseekLoggedOutSince: null };
    recordTrackJobSearching(job);
  }
  if (!current.searchQueries) {
    downloadTracker.setDownloading(job.id);
    downloadTracker.updateDownloadMetadata(job.id, { downloadSource: "slskd" });
    recordTrackJobSearching(downloadTracker.getJob(job.id));
  }
  return { handled: false as const, payload: current };
}

async function dispatchSearchStepResult(params: {
  payload: SlskdPayload;
  job: SlskdJob;
  helpers: SlskdHelpers;
  step: Awaited<ReturnType<typeof advanceSlskdSearch>>;
  getContext: () => Promise<SearchContext>;
}) {
  const { payload, job, helpers, step, getContext } = params;
  if (step.cancelled || !isPipelinePayloadActive(payload)) return null;
  if (step.loggedOut && step.payload) {
    return waitForSoulseekLogin(step.payload, job, helpers, asAppError(step.loggedOut)?.message);
  }
  if (step.payload) return step.payload;
  const context = await getContext();
  const searchId = step.searchIds[0] || null;
  if (context.albumJobs) {
    return finalizeAlbumSearchStep(
      payload,
      job,
      helpers,
      step.aggregated,
      searchId,
      step.searchIds,
      step.failure,
      context.searchOptions,
    );
  }
  return finalizeTrackSearchStep({
    payload,
    job,
    helpers,
    aggregated: step.aggregated,
    searchId,
    searchIds: step.searchIds,
    queryCount: step.queryCount,
    failure: step.failure,
    context,
  });
}

async function handleSearch(payload: SlskdPayload, helpers: SlskdHelpers) {
  const job: SlskdJob | null = downloadTracker.getJob(payload.jobId);
  if (!job || job.status === "failed" || job.status === "done") return null;
  const started = await beginSlskdSearchPayload(payload, job, helpers);
  if (started.handled) return started.next;
  const activePayload = started.payload;
  let cachedContext: SearchContext | null = null;
  const getContext = async () => {
    if (!cachedContext) cachedContext = await prepareSlskdSearchContext(activePayload, job);
    return cachedContext;
  };
  const step = await advanceSlskdSearch(activePayload, job, getContext);
  return dispatchSearchStepResult({ payload: activePayload, job, helpers, step, getContext });
}

function saveTransfer(
  jobId: string,
  remoteUsername: string,
  remoteFilename: string | null | undefined,
  transferId?: string,
) {
  downloadTracker.updateDownloadMetadata(jobId, {
    downloadSource: "slskd",
    downloadClient: "slskd",
    downloadClientId: transferId ?? null,
    remoteUsername,
    remoteFilename: remoteFilename ?? null,
  });
}

// Asks a peer for files. A job that already names them was asking when Aurral
// stopped, so slskd may have them, unless a retry gave up on that transfer.
async function requestFiles(
  payload: SlskdPayload,
  job: SlskdJob,
  username: string,
  files: SlskdAlbumFile[],
) {
  const last = downloadTracker.getJob(files[0]?.jobId ?? job.id);
  const asked = last?.remoteUsername === username && last.remoteFilename === files[0]?.file;
  for (const { jobId, file } of files) saveTransfer(jobId ?? job.id, username, file);
  const known = asked
    ? (await slskdClient.listDownloads().catch(() => [])).filter(
        (transfer) =>
          transfer.username === username &&
          readTransferId(transfer) !== payload.replacedTransfer &&
          classifyTransferState(readTransferState(transfer)) !== "failed",
      )
    : [];
  const found = files.map(({ file }) => known.findLast(({ filename }) => filename === file));
  const missing = files.filter((_, index) => !found[index]);
  if (missing.length === 0) return found;
  const { transfers } = await slskdClient.enqueueBatch({
    username,
    files: missing.map(({ file, size }) => ({ filename: file, size: Number(size || 0) })),
  });
  const added = transfers.values();
  return found.map((transfer) => transfer ?? added.next().value);
}

async function enqueueAlbumTransfers(
  payload: SlskdPayload,
  job: SlskdJob,
  username: string,
  files: SlskdAlbumFile[],
) {
  return withPipelineCommitLock(payload, async () => {
    const requested = await requestFiles(payload, job, username, files);
    const transfers = requested.filter((transfer) => transfer !== undefined);
    if (
      transfers.length !== files.length ||
      transfers.some((transfer) => !readTransferId(transfer))
    ) {
      for (const transfer of transfers) {
        const id = readTransferId(transfer);
        if (id) await slskdClient.deleteTransfer(username, id, { remove: true }).catch(() => {});
      }
      throw new Error("slskd did not return a transfer ID for every album file");
    }
    saveTransfer(job.id, username, files[0]?.file, readTransferId(transfers[0]));
    for (const [index, { jobId, file }] of files.entries()) {
      if (jobId) saveTransfer(jobId, username, file, readTransferId(transfers[index]));
    }
    return transfers;
  });
}

function failOrContinueAlbumDownload(
  payload: SlskdPayload,
  job: SlskdJob,
  helpers: SlskdHelpers,
  reason: string,
) {
  return (
    continueAlbumGrab(payload, ALBUM_TRANSFER_RESET) ||
    helpers.failOrTryNextSource(payload, job, reason)
  );
}

async function handleAlbumDownload(
  payload: SlskdPayload,
  job: SlskdJob,
  candidate: NonNullable<SlskdPayload["candidates"]>[number] | undefined,
  helpers: SlskdHelpers,
) {
  const activeJobIds = new Set(albumGrabJobs(payload).map((entry: { id: string }) => entry.id));
  const files = (candidate?.raw.files || []).filter(
    (file) => !file.jobId || activeJobIds.has(file.jobId),
  );
  if (!candidate?.raw.user || files.length === 0) {
    return failOrContinueAlbumDownload(payload, job, helpers, "No Soulseek album files available");
  }
  const eventOffset = await readCurrentEventOffset();
  let submission;
  try {
    submission = await enqueueAlbumTransfers(payload, job, candidate.raw.user, files);
  } catch (error) {
    if (isSoulseekLoggedOutError(error)) {
      return waitForSoulseekLogin(payload, job, helpers, asAppError(error)?.message);
    }
    return failOrContinueAlbumDownload(payload, job, helpers, safeLogDiagnostic(error));
  }
  if (submission.cancelled || !isPipelinePayloadActive(payload)) return null;
  return {
    ...payload,
    phase: "poll",
    candidate: { ...candidate, raw: { ...candidate.raw, files } },
    albumTransfers: submission.result,
    eventOffset,
    deadlineAt: null,
    finalizeWaits: null,
    pollAttempts: 0,
  };
}

function handleSingleEnqueueError(params: {
  error: unknown;
  payload: SlskdPayload;
  job: SlskdJob;
  candidates: NonNullable<SlskdPayload["candidates"]>;
  index: number;
  candidate: NonNullable<SlskdPayload["candidates"]>[number];
  username: string;
  remoteFile: string;
  helpers: SlskdHelpers;
}) {
  const { error, payload, job, candidates, index, candidate, username, remoteFile, helpers } =
    params;
  if (isSoulseekLoggedOutError(error)) {
    return waitForSoulseekLogin(payload, job, helpers, asAppError(error)?.message);
  }
  const message = asAppError(error)?.message || String(error);
  recordPayloadOutcome(job, { ...payload, candidate }, "enqueue_failed", message, {
    candidate,
    cleaned: getPayloadSearchIds(payload).length === 0,
  });
  logger.info("slskd", "slskd batch enqueue failed for candidate", {
    jobId: job.id,
    username,
    file: remoteFile,
    candidateIndex: index,
    error: message,
  });
  const nextIndex = index + 1;
  if (nextIndex < candidates.length) {
    return { ...payload, phase: "download", candidateIndex: nextIndex, pollAttempts: 0 };
  }
  return helpers.failOrTryNextSource(payload, job, message);
}

async function handleSingleTrackDownload(
  payload: SlskdPayload,
  job: SlskdJob,
  candidates: NonNullable<SlskdPayload["candidates"]>,
  index: number,
  candidate: NonNullable<SlskdPayload["candidates"]>[number] | undefined,
  helpers: SlskdHelpers,
) {
  if (!candidate?.raw.user || !candidate.raw.file) {
    return helpers.failOrTryNextSource(payload, job, "No download candidate available");
  }
  const username = candidate.raw.user;
  const remoteFile = candidate.raw.file;
  const eventOffset = payload.eventOffset ?? (await readCurrentEventOffset());
  if (payload.searchId && !job.slskdSearchId) {
    updateSlskdMetaStmt.run(payload.searchId, null, null, null, job.id);
    job.slskdSearchId = payload.searchId;
  }
  let submission;
  try {
    submission = await withPipelineCommitLock(payload, async () => {
      const [transfer] = await requestFiles(payload, job, username, [
        { file: remoteFile, size: candidate.raw.size },
      ]);
      const transferId = readTransferId(transfer);
      const transferUsername = String(transfer?.username || username).trim();
      if (transferId) saveTransfer(job.id, transferUsername, remoteFile, transferId);
      return { transferId, username: transferUsername };
    });
  } catch (error) {
    return handleSingleEnqueueError({
      error,
      payload,
      job,
      candidates,
      index,
      candidate,
      username,
      remoteFile,
      helpers,
    });
  }
  if (submission.cancelled || !isPipelinePayloadActive(payload)) return null;
  const result = submission.result;
  return {
    ...payload,
    phase: "poll",
    legacyTransfer: result.transferId ? { id: result.transferId, username: result.username } : null,
    candidate,
    candidateIndex: index,
    eventOffset,
    deadlineAt: null,
    finalizeWaits: null,
    pollAttempts: 0,
  };
}

async function handleDownload(payload: SlskdPayload, helpers: SlskdHelpers) {
  const job: SlskdJob | null = downloadTracker.getJob(payload.jobId);
  if (!job || job.status === "failed" || job.status === "done") return null;
  if (await isStillLoggedOut(payload)) return waitForSoulseekLogin(payload, job, helpers);
  if (payload.soulseekLoggedOutSince) payload = { ...payload, soulseekLoggedOutSince: null };
  recordTrackJobDownloading(job);
  const candidates = Array.isArray(payload.candidates) ? payload.candidates : [];
  const index = Number(payload.candidateIndex || 0);
  const candidate = candidates[index];
  if (payload.albumGrab === true) {
    return handleAlbumDownload(payload, job, candidate, helpers);
  }
  return handleSingleTrackDownload(payload, job, candidates, index, candidate, helpers);
}

// slskd re-requests a queued file now and then, which cycles its state
// through "Requested" and back without anything moving, so only the outcome,
// the bytes, and the queue position count as progress.
function readTransferProgress(transfer: SlskdTransfer | null | undefined) {
  if (!transfer) return "missing";
  return [
    classifyTransferState(readTransferState(transfer)),
    transfer.bytesTransferred ?? "",
    transfer.placeInQueue ?? "",
  ].join("|");
}

// A transfer times out only when nothing about it moves for a while, so a
// slow upload or a moving remote queue keeps going.
function trackTransferProgress(payload: SlskdPayload, progress: string, now = Date.now()) {
  const changed = progress !== payload.lastProgress;
  const lastProgressAt =
    changed || !Number(payload.lastProgressAt) ? now : Number(payload.lastProgressAt);
  return {
    lastProgress: progress,
    lastProgressAt,
    stalled: now - lastProgressAt > STALLED_TRANSFER_MS,
  };
}

// The share of the attempt's bytes that arrived, once slskd knows every file's size.
function transferPercent(transfers: (SlskdTransfer | null)[]) {
  let size = 0;
  let arrived = 0;
  for (const transfer of transfers) {
    const bytes = Number(transfer?.size);
    if (!(bytes > 0)) return null;
    size += bytes;
    arrived += Math.min(bytes, Math.max(0, Number(transfer?.bytesTransferred) || 0));
  }
  return wholePercent(arrived, size);
}

function isQueuedUntouched(transfer: SlskdTransfer) {
  return /queued/i.test(readTransferState(transfer)) && !Number(transfer.bytesTransferred);
}

// What a poll decides from the transfers it sees: the progress it records,
// the album's tail, and the first moment a window runs out. A parked poll and
// the poll that runs in its place both read it.
function transferWindow(payload: SlskdPayload, transfers: (SlskdTransfer | null)[], now: number) {
  const album = payload.albumGrab === true;
  const progress = trackTransferProgress(
    payload,
    album ? transfers.map(readTransferProgress).join(",") : readTransferProgress(transfers[0]),
    now,
  );
  // A folder whose files all still wait untouched in the uploader's queue
  // gets 10 minutes, as a single file does, before the next folder.
  const queued =
    transfers.every((transfer) => transfer && isQueuedUntouched(transfer)) &&
    (album || hasNextCandidate(payload));
  const tailWindow = album ? albumTailWindow(transfers) : null;
  const tailSince = tailWindow ? Number(payload.tailSince) || now : null;
  const deadline = Math.min(
    progress.lastProgressAt + STALLED_TRANSFER_MS,
    queued ? progress.lastProgressAt + QUEUED_TRANSFER_MS : Infinity,
    tailSince && tailWindow ? tailSince + tailWindow : Infinity,
  );
  return {
    progress,
    percent: transferPercent(transfers),
    tailSince,
    deadline,
    timedOut: now > deadline,
  };
}

const isPending = (transfer: SlskdTransfer | null) =>
  !transfer || classifyTransferState(readTransferState(transfer)) === "pending";

function toCompactTransfer(transfer: SlskdTransfer): SlskdTransfer & JsonObject {
  const compact: SlskdTransfer & JsonObject = { id: transfer.id };
  if (transfer.username !== undefined) compact.username = transfer.username;
  if (transfer.filename !== undefined) compact.filename = transfer.filename;
  if (transfer.state !== undefined) compact.state = transfer.state;
  if (transfer.exception !== undefined) compact.exception = transfer.exception;
  if (transfer.size !== undefined) compact.size = transfer.size;
  if (transfer.bytesTransferred !== undefined) compact.bytesTransferred = transfer.bytesTransferred;
  if (transfer.placeInQueue !== undefined) compact.placeInQueue = transfer.placeInQueue;
  return compact;
}

export async function checkStaleSlskdPolls(
  pending: (Move & { payload: SlskdPayload })[],
  now: number,
) {
  const moves: Move[] = [];
  const wakes: Wake[] = [];
  if (!pending.length) return { moves, wakes };
  const page = await slskdClient
    .getEvents(0, EVENT_POLL_PAGE_SIZE)
    .catch(() => ({ events: [], count: 0, totalCount: 0 }));
  const completions = new Map<string, FileCompletion>();
  for (const event of page.events) {
    if (event.type === "DownloadFileComplete") completions.set(event.data.transfer.id, event);
  }
  for (const { id, payload, runAt, patch } of pending) {
    const event = completions.get(readTransferId(payload.legacyTransfer));
    const candidate = getPayloadCandidate(payload);
    if (event && candidate && eventMatchesCandidate(event, candidate)) {
      wakes.push({ id, patch: { phase: "finalize", batch: fileBatch(event.data) } });
      continue;
    }
    if (page.count && page.count < page.totalCount - (payload.eventOffset ?? 0)) {
      wakes.push({ id, patch: { eventScan: { offset: page.count, total: page.totalCount } } });
      continue;
    }
    if (page.totalCount) patch.eventOffset = page.totalCount;
    patch.eventCheckedAt = now;
    moves.push({ id, runAt, patch });
  }
  return { moves, wakes };
}

export type SlskdSweepObservation =
  | {
      kind: "wait";
      checkEvents: boolean;
      patch: {
        lastProgress: string;
        lastProgressAt: number;
        progress: number | null;
        tailSince: number | null;
      };
      runAt: number;
    }
  | { kind: "wake"; patch?: { sweptTransfers: (SlskdTransfer & JsonObject)[] } };

export function observeSlskdPoll(
  payload: SlskdPayload,
  listed: ReadonlyMap<string, SlskdTransfer>,
  now: number,
): SlskdSweepObservation {
  const ids =
    payload.albumGrab === true
      ? (payload.albumTransfers ?? []).map(readTransferId)
      : [readTransferId(payload.legacyTransfer)];
  const transfers = ids.flatMap((id) => listed.get(id) ?? []);
  if (transfers.length < ids.length) return { kind: "wake" };
  if (!transfers.some(isPending)) {
    return { kind: "wake", patch: { sweptTransfers: transfers.map(toCompactTransfer) } };
  }
  const window = transferWindow(payload, transfers, now);
  if (window.timedOut) return { kind: "wake" };
  return {
    kind: "wait",
    checkEvents:
      payload.albumGrab !== true &&
      now - Math.max(window.progress.lastProgressAt, payload.eventCheckedAt ?? 0) >=
        STALE_EVENT_CHECK_MS,
    patch: {
      lastProgress: window.progress.lastProgress,
      lastProgressAt: window.progress.lastProgressAt,
      progress: window.percent,
      tailSince: window.tailSince,
    },
    runAt: window.deadline + 1,
  };
}

const watchesTransfers = (payload: SlskdPayload) =>
  payload.albumGrab === true
    ? Boolean(payload.albumTransfers?.length && payload.albumTransfers.every(readTransferId))
    : Boolean(payload.legacyTransfer?.id && payload.legacyTransfer.username);

// The deadline the poll that just ran computed. Right after `download` there
// is none, so the first park uses the earliest a window can run out, and a
// sweep makes it exact.
export function slskdPollDeadline(payload: SlskdPayload, now = Date.now()) {
  if (payload.phase !== "poll" || payload.eventScan || !watchesTransfers(payload)) return null;
  const stored = Number(payload.deadlineAt);
  if (stored > now) return stored;
  const progressAt = Number(payload.lastProgressAt) || now;
  const early = payload.albumGrab === true || hasNextCandidate(payload);
  const deadline =
    Math.min(
      progressAt + STALLED_TRANSFER_MS,
      early ? progressAt + QUEUED_TRANSFER_MS : Infinity,
      Number(payload.tailSince) ? Number(payload.tailSince) + QUEUED_TRANSFER_MS : Infinity,
    ) + 1;
  return deadline > now ? deadline : now + POLL_DELAY_SECONDS * 1000;
}

// Once every other file of the album finished or failed, the rest get a
// limited window: files still in the uploader's queue 10 minutes, a file
// still transferring 20. Then the album imports what finished and moves on.
function albumTailWindow(transfers: (SlskdTransfer | null)[]) {
  const pending = transfers.filter(
    (transfer) => !transfer || classifyTransferState(readTransferState(transfer)) === "pending",
  );
  if (
    pending.length === 0 ||
    pending.length === transfers.length ||
    pending.some((transfer) => !transfer)
  ) {
    return null;
  }
  return pending.every((transfer) => transfer && isQueuedUntouched(transfer))
    ? QUEUED_TRANSFER_MS
    : TAIL_ALBUM_TRANSFER_MS;
}

async function cancelPendingAlbumTransfers(
  settled: (SlskdTransfer | null)[],
  username: string | null | undefined,
  jobId: string,
) {
  const pendingIds = settled.flatMap((transfer) => {
    if (classifyTransferState(readTransferState(transfer)) !== "pending") return [];
    const id = readTransferId(transfer);
    return id ? [id] : [];
  });
  if (pendingIds.length === 0) return;
  await Promise.all(
    pendingIds.map((id) =>
      slskdClient.deleteTransfer(username, id, { remove: true }).catch((error: unknown) =>
        logger.warn("slskd", "Stalled album transfer cleanup failed", {
          jobId,
          transferId: id,
          reason: safeLogDiagnostic(error),
        }),
      ),
    ),
  );
}

function matchSweptAlbumTransfers(payload: SlskdPayload): SlskdTransfer[] | null {
  const swept = payload.sweptTransfers;
  const previous = payload.albumTransfers;
  if (!Array.isArray(swept) || !Array.isArray(previous) || previous.length === 0) return null;
  const byId = new Map(swept.map((transfer) => [readTransferId(transfer), transfer]));
  const matched: SlskdTransfer[] = [];
  for (const transfer of previous) {
    const found = byId.get(readTransferId(transfer));
    if (!found) return null;
    matched.push(found);
  }
  return matched.some(isPending) ? null : matched;
}

function matchSweptSingleTransfer(payload: SlskdPayload): SlskdTransfer | null {
  const id = readTransferId(payload.legacyTransfer);
  if (!id || !Array.isArray(payload.sweptTransfers)) return null;
  const found = payload.sweptTransfers.find((transfer) => readTransferId(transfer) === id) ?? null;
  return found && !isPending(found) ? found : null;
}

async function handleAlbumPoll(payload: SlskdPayload, job: SlskdJob, pollAttempts: number) {
  const cleanPayload = { ...payload, sweptTransfers: null };
  const swept = matchSweptAlbumTransfers(payload);
  if (swept) {
    return { ...cleanPayload, phase: "finalize", pollAttempts, albumTransfers: swept };
  }
  const username = payload.candidate?.raw.user;
  const previous = payload.albumTransfers || [];
  const transfers: (SlskdTransfer | null)[] = await Promise.all(
    previous.map(async (transfer) =>
      slskdClient.getTransfer(username, readTransferId(transfer)).catch(() => null),
    ),
  );
  if (!transfers.some(isPending)) {
    return { ...cleanPayload, phase: "finalize", pollAttempts, albumTransfers: transfers };
  }
  const window = transferWindow(cleanPayload, transfers, Date.now());
  if (!window.timedOut) {
    return {
      ...cleanPayload,
      phase: "poll",
      pollAttempts,
      delaySeconds: POLL_DELAY_SECONDS,
      lastProgress: window.progress.lastProgress,
      lastProgressAt: window.progress.lastProgressAt,
      progress: window.percent,
      tailSince: window.tailSince,
      deadlineAt: window.deadline + 1,
    };
  }
  // Keep the files that finished. The album attempt continues for the rest.
  const settled = transfers.map((transfer, index) => transfer || previous[index] || null);
  await cancelPendingAlbumTransfers(settled, username, job.id);
  return { ...cleanPayload, phase: "finalize", pollAttempts, albumTransfers: settled };
}

function resolveFailedTransferNextPayload(
  basePayload: SlskdPayload,
  job: SlskdJob,
  transfer: SlskdTransfer | null,
  reason: string,
  cleaned: boolean,
) {
  // A rejection, such as a ban or a file no longer shared, fails again on
  // a retry, so the next user is tried at once.
  const rejected = /rejected/i.test(readTransferState(transfer));
  if (!rejected) {
    return retrySameCandidateOrNext(basePayload, job, "transfer_failed", reason, {
      transfer,
      cleaned,
    });
  }
  recordPayloadOutcome(job, basePayload, "transfer_failed", reason, { transfer, cleaned });
  return hasNextCandidate(basePayload)
    ? buildNextCandidatePayload(basePayload, TRANSFER_RESET)
    : null;
}

async function handleFailedLegacyTransfer(
  basePayload: SlskdPayload,
  job: SlskdJob,
  transfer: SlskdTransfer | null,
  helpers: SlskdHelpers,
) {
  const transferCleaned = await cleanupTransferForPayload(basePayload, transfer);
  const reason = describeTransferFailure(transfer);
  const waiting = await waitToRetryAfterLogin(basePayload, job, helpers, reason);
  if (waiting) return waiting;
  const cleaned = transferCleaned && getPayloadSearchIds(basePayload).length === 0;
  const nextPayload = resolveFailedTransferNextPayload(basePayload, job, transfer, reason, cleaned);
  return nextPayload ?? helpers.failOrTryNextSource(basePayload, job, reason);
}

async function handleStalledLegacyTransfer(
  basePayload: SlskdPayload,
  job: SlskdJob,
  transfer: SlskdTransfer | null,
  stalled: boolean,
  helpers: SlskdHelpers,
) {
  const transferCleaned = await cleanupTransferForPayload(
    basePayload,
    transfer ?? basePayload.legacyTransfer,
  );
  const waiting = await waitToRetryAfterLogin(basePayload, job, helpers, "slskd transfer stalled");
  if (waiting) return waiting;
  recordPayloadOutcome(
    job,
    basePayload,
    "transfer_timeout",
    stalled ? "slskd transfer stalled" : "slskd transfer stayed in the uploader's queue",
    {
      transfer,
      transferId: basePayload.legacyTransfer?.id,
      cleaned: transferCleaned && getPayloadSearchIds(basePayload).length === 0,
    },
  );
  if (hasNextCandidate(basePayload)) {
    return buildNextCandidatePayload(basePayload, TRANSFER_RESET);
  }
  return helpers.failOrTryNextSource(basePayload, job, "slskd transfer stalled");
}

async function readSingleTransfer({ legacyTransfer }: SlskdPayload) {
  const { id, username } = legacyTransfer ?? {};
  return id && username ? slskdClient.getTransfer(username, id) : null;
}

async function pollSingleTransfer(payload: SlskdPayload, job: SlskdJob, helpers: SlskdHelpers) {
  const swept = matchSweptSingleTransfer(payload);
  const base = { ...payload, sweptTransfers: null };
  if (swept && classifyTransferState(readTransferState(swept)) === "failed")
    return handleFailedLegacyTransfer(base, job, swept, helpers);

  const events = await pollSlskdEventsForCandidate(payload).catch(() => null);
  if (events?.eventScan) return { ...payload, ...events, delaySeconds: 1 };
  const current = { ...base, ...events };
  if (events?.batch)
    return { ...current, phase: "finalize", candidate: getPayloadCandidate(payload) };

  const transfer = swept ?? (await readSingleTransfer(payload));
  const state = classifyTransferState(readTransferState(transfer));
  if (state === "failed") return handleFailedLegacyTransfer(current, job, transfer, helpers);
  if (transfer && state === "success")
    return {
      ...current,
      phase: "finalize",
      batch: { transfers: [transfer] },
      delaySeconds: POLL_DELAY_SECONDS,
      candidate: getPayloadCandidate(payload),
    };
  return waitForSingleTransfer(current, job, transfer, helpers);
}

function waitForSingleTransfer(
  base: SlskdPayload,
  job: SlskdJob,
  transfer: SlskdTransfer | null,
  helpers: SlskdHelpers,
) {
  const window = transferWindow(base, [transfer], Date.now());
  if (window.timedOut)
    return handleStalledLegacyTransfer(base, job, transfer, window.progress.stalled, helpers);
  return {
    ...base,
    phase: "poll",
    delaySeconds: POLL_DELAY_SECONDS,
    lastProgress: window.progress.lastProgress,
    lastProgressAt: window.progress.lastProgressAt,
    progress: window.percent,
    deadlineAt: window.deadline + 1,
  };
}

async function handlePoll(payload: SlskdPayload, helpers: SlskdHelpers) {
  const job = downloadTracker.getJob(payload.jobId);
  if (!job || job.status === "failed" || job.status === "done") return null;
  const pollAttempts = Number(payload.pollAttempts || 0) + 1;
  if (payload.albumGrab === true) return handleAlbumPoll(payload, job, pollAttempts);

  return pollSingleTransfer({ ...payload, pollAttempts }, job, helpers);
}

const isPeerTransferFailure = (transfer: SlskdTransfer | null | undefined) => {
  const transferState = readTransferState(transfer);
  return classifyTransferState(transferState) === "failed" && !/cancel/i.test(transferState);
};

function recordAlbumPeerFailure(
  payload: SlskdPayload,
  job: SlskdJob,
  transfer: SlskdTransfer | null,
  remote: { jobId?: string | null; file?: string | null } | undefined,
) {
  return recordPayloadOutcome(
    downloadTracker.getJob(remote?.jobId) || job,
    payload,
    "transfer_failed",
    describeTransferFailure(transfer),
    {
      transfer,
      candidate: { raw: { user: payload.candidate?.raw.user, file: remote?.file } },
    },
  );
}

async function resolveCompletedAlbumTransferPath(
  transfer: SlskdTransfer | null,
  remote: { file?: string | null; size?: number | null } | undefined,
  slskdRoot: string | null | undefined,
  playlistRoot: string,
  hintDir: string | null,
  filenames: SlskdPayload["albumFilenames"],
  scan: boolean,
) {
  if (classifyTransferState(readTransferState(transfer)) !== "success") return null;
  return locateCompletedDownload(slskdRoot, playlistRoot, remote?.file, {
    expectedSizeBytes: Number(remote?.size || 0),
    transfer,
    localFilename: filenames?.[readTransferId(transfer)],
    hintDir,
    scan,
  });
}

// Where an earlier finalize put this track's file, when it moved the file and
// stopped before the job was marked done. An upgrade already has a file there,
// and a file older than the job came from somewhere else.
async function findImportedTrackFile(
  job: SlskdJob,
  destination: string,
  remoteFile: string | null | undefined,
) {
  if (job.upgradeForJobId) return null;
  const extension = path.extname(parseSlskdRemoteFile(remoteFile).fileName).toLowerCase();
  const target = path.join(
    joinUnderRoot(resolveDownloadRoot(), destination),
    buildTrackFileName(job, extension || ".mp3"),
  );
  const stat = await fs.stat(target).catch(() => null);
  return stat?.isFile() && stat.size > 0 && stat.mtimeMs >= Number(job.createdAt) ? target : null;
}

const WAIT_FOR_FILE = Symbol("wait for file");

// Looks for a finished transfer's file that is not at an expected path yet.
async function locateMissingAlbumFile(
  remote: { jobId?: string | null; file?: string | null } | undefined,
  lastLook: boolean,
  imported: Set<string>,
  search: () => Promise<string | null>,
) {
  const owner = remote?.jobId ? downloadTracker.getJob(remote.jobId) : null;
  // A finished track's file was already moved out, so it is not searched for.
  if (owner && !["pending", "downloading"].includes(owner.status)) return null;
  if (!lastLook) return WAIT_FOR_FILE;
  const moved = owner
    ? await findImportedTrackFile(owner, downloadDestinationForJob(owner), remote?.file)
    : null;
  if (!moved) return search();
  imported.add(moved);
  return moved;
}

async function blameAlbumPeer(payload: SlskdPayload, job: SlskdJob) {
  const albumTransfers = payload.albumTransfers || [];
  const historyRowIds: string[] = [];
  if (!albumTransfers.some(isPeerTransferFailure) || (await isLoggedOut({ force: true }))) {
    return historyRowIds;
  }
  for (const [index, transfer] of albumTransfers.entries()) {
    if (!isPeerTransferFailure(transfer)) continue;
    const rowId = recordAlbumPeerFailure(
      payload,
      job,
      transfer,
      payload.candidate?.raw.files?.[index],
    );
    if (rowId != null) historyRowIds.push(rowId);
  }
  return historyRowIds;
}

function isLastFinalizeLook(slskdRoot: string | null | undefined, payload: SlskdPayload) {
  return !slskdRoot || Number(payload.finalizeWaits || 0) >= MAX_FINALIZE_WAITS;
}

async function collectCompletedAlbumPaths(
  payload: SlskdPayload,
  job: SlskdJob,
  slskdRoot: string | null | undefined,
  playlistRoot: string,
) {
  const remoteFiles = payload.candidate?.raw.files || [];
  const lastLook = isLastFinalizeLook(slskdRoot, payload);
  const paths: string[] = [];
  const imported = new Set<string>();
  const directories = new Map<string, string>();
  for (const [index, transfer] of (payload.albumTransfers || []).entries()) {
    const remote = remoteFiles[index];
    const remoteDir = path.posix.dirname(normalizeRemotePath(remote?.file));
    const locate = (scan: boolean) =>
      resolveCompletedAlbumTransferPath(
        transfer,
        remote,
        slskdRoot,
        playlistRoot,
        directories.get(remoteDir) ?? null,
        payload.albumFilenames,
        scan,
      );
    let local: string | typeof WAIT_FOR_FILE | null = await locate(false);
    if (!local && classifyTransferState(readTransferState(transfer)) === "success") {
      local = await locateMissingAlbumFile(remote, lastLook, imported, () => locate(true));
    }
    if (local === WAIT_FOR_FILE) return { waiting: true, paths: [], imported, historyRowIds: [] };
    if (local) {
      if (!imported.has(local)) directories.set(remoteDir, path.dirname(local));
      paths.push(local);
    }
  }
  const historyRowIds = await blameAlbumPeer(payload, job);
  return { waiting: false, paths, imported, historyRowIds };
}

async function readAlbumFilenames(payload: SlskdPayload) {
  const albumFilenames = { ...payload.albumFilenames };
  const wanted = new Set(
    (payload.albumTransfers ?? [])
      .filter((transfer) => classifyTransferState(readTransferState(transfer)) === "success")
      .map(readTransferId)
      .filter((id) => id && !albumFilenames[id]),
  );
  if (!wanted.size) return null;
  const cursor = await readCompletionPages(payload, (events) => {
    for (const event of events) {
      if (event.type !== "DownloadFileComplete") continue;
      const { transfer, localFilename } = event.data;
      if (wanted.delete(transfer.id) && localFilename) albumFilenames[transfer.id] = localFilename;
    }
    return !wanted.size;
  });
  return { ...cursor, albumFilenames };
}

async function handleAlbumFinalize(payload: SlskdPayload, job: SlskdJob) {
  const events = await readAlbumFilenames(payload).catch(() => null);
  if (events?.eventScan) return { ...payload, ...events, delaySeconds: 1 };
  const slskdRoot = resolveLocalPath(
    await slskdClient.getDownloadDirectory(),
    getPathMappings("slskd"),
  );
  const playlistRoot = resolveDownloadRoot();
  const { waiting, paths, imported, historyRowIds } = await collectCompletedAlbumPaths(
    { ...payload, ...events },
    job,
    slskdRoot,
    playlistRoot,
  );
  if (waiting) {
    return {
      ...payload,
      ...events,
      finalizeWaits: Number(payload.finalizeWaits || 0) + 1,
      delaySeconds: FINALIZE_WAIT_DELAY_SECONDS,
    };
  }
  const next = await finishAlbumGrab(payload, {
    filePaths: paths,
    source: "soulseek",
    album: job.albumName,
    resetFields: ALBUM_TRANSFER_RESET,
  });
  // A file the album did not import, because it failed its check or no
  // track needed it, and the folders the imports emptied would otherwise
  // stay in slskd's download folder.
  const emptyDirsToClean = new Set<string>();
  for (const filePath of paths) {
    // Already in the Library, so never removed here.
    if (imported.has(filePath)) continue;
    if (await fs.stat(filePath).catch(() => null)) {
      await cleanupRejectedDownload({ sourcePath: filePath, slskdRoot, playlistRoot });
    } else if (slskdRoot) {
      emptyDirsToClean.add(path.dirname(filePath));
    }
  }
  if (slskdRoot) {
    for (const dir of emptyDirsToClean) {
      await cleanupEmptyAncestors(dir, slskdRoot).catch(() => {});
    }
  }
  await cleanupRunArtifacts(payload, payload.albumTransfers ?? [], historyRowIds);
  return next;
}

function holdBlockedSlskdFile(params: {
  payload: SlskdPayload;
  job: SlskdJob;
  helpers: SlskdHelpers;
  candidate: SlskdCandidate | null;
  validation: Awaited<ReturnType<typeof validateDownloadedTrackFile>>;
  sourcePath: string;
  transfer: SlskdTransfer | null;
}) {
  const { payload, job, helpers, candidate, validation, sourcePath, transfer } = params;
  recordPayloadOutcome(job, payload, "held_for_review", validation.reason || "Held for review", {
    transfer,
    sourcePath,
    validation,
  });
  const heldPayload = {
    ...payload,
    heldForReview: holdForReview(job, {
      source: "slskd",
      sourcePath,
      reason: validation.reason,
      username: candidate?.raw.user || null,
      transferId: readTransferId(transfer) || null,
    }),
  };
  return hasNextCandidate(payload)
    ? buildNextCandidatePayload(heldPayload, TRANSFER_RESET)
    : helpers.failOrTryNextSource(heldPayload, job, heldPayload.heldForReview.reason);
}

async function recordAndCleanupRejectedSlskdFile(params: {
  payload: SlskdPayload;
  job: SlskdJob;
  candidate: SlskdCandidate | null;
  validation: Awaited<ReturnType<typeof validateDownloadedTrackFile>>;
  remoteFile: string;
  sourcePath: string;
  slskdRoot: string | null | undefined;
  playlistRoot: string;
  transfer: SlskdTransfer | null;
  reason: string;
}) {
  const {
    payload,
    job,
    candidate,
    validation,
    remoteFile,
    sourcePath,
    slskdRoot,
    playlistRoot,
    transfer,
    reason,
  } = params;
  const historyRowId = recordPayloadOutcome(job, payload, "validation_failed", reason, {
    transfer,
    sourcePath,
    validation,
  });
  downloadTracker.recordDeniedSource(job.id, "slskd", `${candidate?.raw.user}\0${remoteFile}`);
  const transferCleaned = await cleanupRejectedDownload({
    sourcePath,
    slskdRoot,
    playlistRoot,
    transfer,
    username: candidate?.raw.user,
  });
  if (historyRowId && transferCleaned && getPayloadSearchIds(payload).length === 0) {
    markSlskdHistoryRowCleaned(historyRowId);
  }
}

async function handleRejectedSlskdFile(params: {
  payload: SlskdPayload;
  job: SlskdJob;
  helpers: SlskdHelpers;
  candidate: SlskdCandidate | null;
  candidateIndex: number;
  resolvedTrack: SearchTrackRequest & { upgradeForJobId: string | null };
  validation: Awaited<ReturnType<typeof validateDownloadedTrackFile>>;
  remoteFile: string;
  sourcePath: string;
  slskdRoot: string | null | undefined;
  playlistRoot: string;
  transfer: SlskdTransfer | null;
}) {
  const {
    payload,
    job,
    helpers,
    candidate,
    candidateIndex,
    resolvedTrack,
    validation,
    remoteFile,
    sourcePath,
    slskdRoot,
    playlistRoot,
    transfer,
  } = params;
  logger.info("slskd", "slskd download validation failed", {
    jobId: job.id,
    artistName: job.artistName,
    trackName: job.trackName,
    candidateIndex,
    decision: candidate?.evaluation?.decision || null,
    expectedDurationMs: resolvedTrack.durationMs,
    actualDurationMs: validation.actualDurationMs ?? null,
    reason: validation.reason,
    remoteFile,
    sourcePath,
  });
  if (validation.blocked && !payload.heldForReview) {
    return holdBlockedSlskdFile({
      payload,
      job,
      helpers,
      candidate,
      validation,
      sourcePath,
      transfer,
    });
  }
  const reason = validation.reason || "Download validation failed";
  await recordAndCleanupRejectedSlskdFile({
    payload,
    job,
    candidate,
    validation,
    remoteFile,
    sourcePath,
    slskdRoot,
    playlistRoot,
    transfer,
    reason,
  });
  return hasNextCandidate(payload)
    ? buildNextCandidatePayload(payload, TRANSFER_RESET)
    : helpers.failOrTryNextSource(payload, job, reason);
}

async function commitValidatedSlskdFile(params: {
  payload: SlskdPayload;
  job: SlskdJob;
  candidate: SlskdCandidate | null;
  resolvedTrack: SearchTrackRequest & { upgradeForJobId: string | null };
  validation: Awaited<ReturnType<typeof validateDownloadedTrackFile>>;
  sourcePath: string;
  finalPath: string;
  slskdRoot: string | null | undefined;
  playlistRoot: string;
  transfer: SlskdTransfer | null;
}) {
  const {
    payload,
    job,
    candidate,
    resolvedTrack,
    validation,
    sourcePath,
    finalPath,
    slskdRoot,
    playlistRoot,
    transfer,
  } = params;
  const committed = await withPipelineCommitLock(payload, async () => {
    recordTrackJobMoving(job);
    const committedFinalPath = await commitDownloadedFile(sourcePath, finalPath, {
      job,
    });
    await writeImportedFileMetadata(committedFinalPath, resolvedTrack, {
      source: "slskd",
      jobId: job.id,
    });
    if (slskdRoot) {
      await cleanupEmptyAncestors(path.dirname(sourcePath), slskdRoot).catch(() => {});
    }
    const historyRowId = recordPayloadOutcome(job, payload, "success", null, {
      transfer,
      sourcePath,
      finalPath: committedFinalPath,
      validation,
    });
    return finalizePipelineJobSuccess({
      downloadTracker,
      job,
      committedFinalPath,
      album: candidate?.resolvedAlbumName,
      quality: validation.quality,
      onSuccess: () => cleanupRunArtifacts(payload, [transfer], [historyRowId]),
    });
  });
  if (committed.cancelled) {
    await cleanupRejectedDownload({
      sourcePath,
      slskdRoot,
      playlistRoot,
      transfer,
      username: candidate?.raw.user,
    });
    return null;
  }
  return committed.result;
}

function handleMissingFinalizedFile(
  payload: SlskdPayload,
  job: SlskdJob,
  helpers: SlskdHelpers,
  slskdRoot: string | null | undefined,
  remoteFile: string,
  transfer: SlskdTransfer | null,
) {
  const { fileName } = parseSlskdRemoteFile(remoteFile);
  const reason = slskdRoot
    ? `Downloaded file missing: ${predictSlskdLocalPathCandidates(slskdRoot, remoteFile)[0] || fileName}`
    : "Aurral doesn't know slskd's download folder. Check slskd under Settings → Status → Storage.";
  return (
    retrySameCandidateOrNext(payload, job, "missing_file", reason, { transfer }) ??
    helpers.failOrTryNextSource(payload, job, reason)
  );
}

// The whole folder is searched only on the last look, after the Library.
async function locateSingleTrackFile(
  payload: SlskdPayload,
  job: SlskdJob,
  slskdRoot: string | null | undefined,
  file: { expectedSizeBytes: number; transfer: SlskdTransfer | null; remoteFile: string },
) {
  const locate = (scan: boolean) =>
    locateCompletedDownload(slskdRoot, resolveDownloadRoot(), file.remoteFile, {
      expectedSizeBytes: file.expectedSizeBytes,
      transfer: file.transfer,
      localFilename: payload.batch?.localFilename,
      scan,
    });
  const found = await locate(false);
  if (found || !isLastFinalizeLook(slskdRoot, payload)) return found;
  const destination = String(payload.destination || "").trim();
  return (await findImportedTrackFile(job, destination, file.remoteFile)) ?? (await locate(true));
}

async function resolveSingleTrackFinalizeContext(payload: SlskdPayload, job: SlskdJob) {
  const playlistRoot = resolveDownloadRoot();
  const slskdRoot = resolveLocalPath(
    await slskdClient.getDownloadDirectory(),
    getPathMappings("slskd"),
  );
  const candidateIndex = Number(payload.candidateIndex || 0);
  const candidate = getPayloadCandidate(payload) ?? null;
  const remoteFile = String(candidate?.raw.file || "");
  const transfer = (payload.batch?.transfers ?? [])[0] || null;
  const sourcePath = await locateSingleTrackFile(payload, job, slskdRoot, {
    expectedSizeBytes: Number(candidate?.raw.size || 0),
    transfer,
    remoteFile,
  });
  return {
    playlistRoot,
    slskdRoot,
    candidateIndex,
    candidate,
    remoteFile,
    transfer,
    sourcePath,
    job,
  };
}

async function buildFinalizeValidation(
  payload: SlskdPayload,
  job: SlskdJob,
  candidate: SlskdCandidate | null,
  sourcePath: string,
) {
  const resolvedTrack = {
    ...attemptTrackRequest(job, await attemptRelease(payload, job), payload.track),
    upgradeForJobId: payload.upgradeForJobId || null,
  };
  const validation = await validateDownloadedTrackFile({
    request: resolvedTrack,
    candidate: candidate?.candidate || candidate,
    filePath: sourcePath,
    source: "soulseek",
    options: {
      strict: candidate?.evaluation?.decision !== "accept",
      manualSelection: payload.manualSelection === true,
    },
  });
  return { resolvedTrack, validation };
}

async function handleSingleTrackFinalize(
  payload: SlskdPayload,
  job: SlskdJob,
  helpers: SlskdHelpers,
) {
  const ctx = await resolveSingleTrackFinalizeContext(payload, job);
  if (typeof ctx.sourcePath !== "string" || !ctx.sourcePath.trim()) {
    const waits = Number(payload.finalizeWaits || 0);
    if (ctx.slskdRoot && waits < MAX_FINALIZE_WAITS) {
      return { ...payload, finalizeWaits: waits + 1, delaySeconds: FINALIZE_WAIT_DELAY_SECONDS };
    }
    return handleMissingFinalizedFile(
      payload,
      job,
      helpers,
      ctx.slskdRoot,
      ctx.remoteFile,
      ctx.transfer,
    );
  }
  const finalDir = joinUnderRoot(ctx.playlistRoot, String(payload.destination || "").trim());
  const finalPath = path.join(
    finalDir,
    buildTrackFileName(job, path.extname(ctx.sourcePath).toLowerCase() || ".mp3"),
  );
  const { resolvedTrack, validation } = await buildFinalizeValidation(
    payload,
    job,
    ctx.candidate,
    ctx.sourcePath,
  );
  if (!isPipelinePayloadActive(payload)) {
    await cleanupRejectedDownload({
      sourcePath: ctx.sourcePath,
      slskdRoot: ctx.slskdRoot,
      playlistRoot: ctx.playlistRoot,
      transfer: ctx.transfer,
      username: ctx.candidate?.raw.user,
    });
    return null;
  }
  if (!validation.valid) {
    return handleRejectedSlskdFile({
      payload,
      job,
      helpers,
      candidate: ctx.candidate,
      candidateIndex: ctx.candidateIndex,
      resolvedTrack,
      validation,
      remoteFile: ctx.remoteFile,
      sourcePath: ctx.sourcePath,
      slskdRoot: ctx.slskdRoot,
      playlistRoot: ctx.playlistRoot,
      transfer: ctx.transfer,
    });
  }
  const inactiveOwner = deferForInactiveOwner(payload, job);
  if (inactiveOwner) return inactiveOwner;
  return commitValidatedSlskdFile({
    payload,
    job,
    candidate: ctx.candidate,
    resolvedTrack,
    validation,
    sourcePath: ctx.sourcePath,
    finalPath,
    slskdRoot: ctx.slskdRoot,
    playlistRoot: ctx.playlistRoot,
    transfer: ctx.transfer,
  });
}

async function handleFinalize(payload: SlskdPayload, helpers: SlskdHelpers) {
  const job: SlskdJob | null = downloadTracker.getJob(payload.jobId);
  if (!job || job.status === "failed" || job.status === "done") return null;
  if (payload.albumGrab === true) return handleAlbumFinalize(payload, job);
  return handleSingleTrackFinalize(payload, job, helpers);
}

export async function discardSlskdSearch(payload: Pick<SlskdPayload, "jobId" | "activeSearch">) {
  if (!payload.activeSearch?.id || !slskdClient.isConfigured()) return;
  searchMonitors.delete(payload.activeSearch.id);
  clearQueryInFlight(payload.activeSearch.query, payload.activeSearch.id);
  await stopSearch(payload.activeSearch.id);
}

// The running search and queued transfers of a payload dropped before its
// step finished with them.
export async function discardSlskdWork(payload: SlskdPayload) {
  if (!slskdClient.isConfigured()) return;
  await discardSlskdSearch(payload);
  for (const transfer of [...(payload.albumTransfers || []), payload.legacyTransfer].filter(
    Boolean,
  )) {
    await cleanupTransferForPayload(payload, transfer);
  }
}

export async function discardSlskdDownload({
  sourcePath,
  transferId,
  username,
}: {
  sourcePath: string;
  transferId?: string | number | null;
  username?: string | null;
}) {
  await cleanupRejectedDownload({
    sourcePath,
    slskdRoot: resolveLocalPath(await slskdClient.getDownloadDirectory(), getPathMappings("slskd")),
    playlistRoot: resolveDownloadRoot(),
    transfer: transferId ? { id: String(transferId) } : null,
    username,
  });
}

export function processSlskdPipelinePayload(payload: SlskdPayload, helpers: SlskdHelpers) {
  switch (payload.phase) {
    case "search":
      return handleSearch(payload, helpers);
    case "download":
      return handleDownload(payload, helpers);
    case "poll":
      return handlePoll(payload, helpers);
    case "finalize":
      return handleFinalize(payload, helpers);
    default:
      throw new Error(`Unknown pipeline phase: ${payload.phase}`);
  }
}
