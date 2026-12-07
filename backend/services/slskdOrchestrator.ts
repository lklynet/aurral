import type { PipelinePayload } from "./downloadPipeline.ts";
import path from "path";
import { asAppError } from "../../lib/errors.ts";
import fs from "fs/promises";
import type { Dirent } from "fs";
import { db } from "../config/db-sqlite.ts";
import { getDownloadClient } from "./download/downloadClientSettings.ts";
import { logger, safeLogDiagnostic } from "./logger.ts";
import {
  downloadTracker,
  type JobFields,
  type PipelineStep,
} from "./downloadJobs/downloadTracker.ts";
import {
  buildAlbumSearchTiers,
  buildTrackSearchTiers,
  selectRankedMatchAttempts,
} from "./downloadJobs/trackSearchQueries.ts";
import {
  buildSourceCandidates,
  buildSoulseekCandidates,
  formatNoSuitableResultsReason,
  prefilterCandidates,
  toPipelineCandidate,
  usableEvaluationEntries,
  validateDownloadedTrackFile,
} from "./trackMatching/index.ts";
import { resolveDownloadRoot } from "./downloadPaths.ts";
import { getPathMappings, resolveLocalPath } from "./pathMappings.ts";
import {
  buildSlskdRankingHistoryOptions,
  recordSlskdTransferOutcome,
} from "./slskdTransferHistory.ts";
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
import { createSearchResultCache } from "./downloadJobs/searchResultCache.ts";
import createCache from "./apiClients/simpleCache.ts";
import type { SoulseekSearchItem, TrackSearchContext } from "./downloadJobs/trackSearchQueries.ts";
import type { SearchTrackRequest } from "./trackMatching/trackIdentity.ts";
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
  legacyTransfer?: { id?: string; username?: string } | null;
  lastProgress?: string | null;
  lastProgressAt?: number | null;
  tailSince?: number | null;
  deadlineAt?: number | null;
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

type SlskdSearchOptions = Awaited<ReturnType<typeof getWorkerSearchOptions>> & {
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
};

import { getQualityProfile } from "./qualityProfile.ts";
import {
  getAdvertisedQualityRank,
  getQualityTier,
  orderAdvertisedQualityCandidates,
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

const DECISION_RANKS: Partial<
  Record<ReturnType<typeof usableEvaluationEntries>[number]["decision"], number>
> = { accept: 0, verify: 1, review: 2 };

const TRANSFER_RESET = Object.freeze({
  batchId: null,
  legacyTransfer: null,
  lastProgress: null,
  lastProgressAt: null,
  tailSince: null,
  deadlineAt: null,
});
const ALBUM_TRANSFER_RESET = Object.freeze({ ...TRANSFER_RESET, albumTransfers: null });
const STALLED_TRANSFER_MS = 30 * 60 * 1000;
const QUEUED_TRANSFER_MS = 10 * 60 * 1000;
const TAIL_ALBUM_TRANSFER_MS = 20 * 60 * 1000;
const searchMonitors = createCache<ReturnType<typeof slskdClient.monitorSearch>>(10 * 60, 100);
const MIN_SEARCH_CANDIDATES = 3;
const MAX_DOWNLOAD_CANDIDATES = 7;
const MAX_TRANSFER_RETRIES_PER_CANDIDATE = 1;
export const POLL_DELAY_SECONDS = 3;
const SOULSEEK_LOGIN_RECHECK_SECONDS = 60;
const SOULSEEK_LOGIN_WAIT_LIMIT_MS = 45 * 60 * 1000;
// slskd runs a few searches at once and queues the rest. A search still queued
// after this long means slskd is stuck, so the step deletes it and moves to the
// next source instead of holding one of Aurral's slskd search slots forever.
// A search that runs is already bounded by its windows in slskdClient.
const SLSKD_QUEUED_SEARCH_LIMIT_MS = 15 * 60 * 1000;
export const SLSKD_NOT_CONFIGURED_MESSAGE =
  "slskd is not configured. Enable slskd and add its Server URL in Settings → Downloads to enable Soulseek downloads for flows and playlists.";

export function buildSlskdSearchTierGroups(resolvedTrack: TrackSearchContext) {
  return buildTrackSearchTiers(resolvedTrack);
}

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

export function hasSlskdSearchCandidates(
  aggregated: SoulseekSearchItem[],
  resolvedTrack: SearchTrackRequest,
  searchOptions: Partial<SlskdSearchOptions> | undefined,
) {
  if (searchOptions?.albumJobs) {
    return (
      selectAlbumFolders(aggregated, { ...searchOptions, albumJobs: searchOptions.albumJobs })
        .decision === "selectable"
    );
  }
  // Node-only pre-filter: no matcher process is spawned during searches.
  // Soulseek folder plausibility is source evidence, not a fuzzy identity
  // score; use it here so an early exit cannot be triggered by unrelated
  // same-format files before the shared title and artist matcher runs.
  const built = buildSoulseekCandidates(aggregated, resolvedTrack, searchOptions);
  const prefiltered = prefilterCandidates({
    request: resolvedTrack,
    source: "soulseek",
    candidates: built.candidates,
  })
    .filter(
      (entry, index) =>
        !entry.rejected &&
        built.providerEvidence[index]?.folder?.plausible &&
        !isDeniedSoulseekFile(entry.candidate.raw, searchOptions?.deniedSourceKeys),
    )
    .map((entry) => entry.candidate);
  const eligible = orderAdvertisedQualityCandidates(prefiltered, {
    profile: searchOptions?.qualityProfile || getQualityProfile(),
    currentTier: searchOptions?.currentTier || null,
    upgrade: searchOptions?.upgrade === true,
    readName: (entry) => entry?.raw?.file,
    readBitrate: (entry) => entry?.raw?.bitrate ?? entry?.raw?.bitRate,
    readAdvertised: (entry) => entry?.raw,
  });
  return eligible.length >= MIN_SEARCH_CANDIDATES;
}

async function getWorkerSearchOptions() {
  const profile = getQualityProfile();
  const firstEnabled = profile.order.find((id) => profile.enabled.includes(id));
  return {
    preferredFormat: getQualityTier(firstEnabled)?.family || "flac",
    strictFormat: false,
    ...buildSlskdRankingHistoryOptions(),
  };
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
  if (Array.isArray(payload?.searchIds)) ids.push(...payload.searchIds);
  if (payload?.searchId) ids.push(payload.searchId);
  return [...new Set(ids.map((entry) => String(entry || "").trim()).filter(Boolean))];
}

function getCandidateRetryCount(payload: SlskdPayload, candidateIndex: number | null = null) {
  const index =
    candidateIndex == null ? Number(payload?.candidateIndex || 0) : Number(candidateIndex || 0);
  const counts: Record<number, number> =
    payload?.candidateRetryCounts && typeof payload.candidateRetryCounts === "object"
      ? payload.candidateRetryCounts
      : {};
  return Number(counts[index] || 0);
}

function withCandidateRetryCount(
  payload: SlskdPayload,
  candidateIndex: number,
  retryCount: number,
) {
  return {
    ...payload,
    candidateRetryCounts: {
      ...(payload?.candidateRetryCounts || {}),
      [Number(candidateIndex || 0)]: Number(retryCount || 0),
    },
  };
}

function buildRetrySameCandidatePayload(payload: SlskdPayload, delaySeconds = 5) {
  const candidateIndex = Number(payload?.candidateIndex || 0);
  const retryCount = getCandidateRetryCount(payload, candidateIndex) + 1;
  return {
    ...withCandidateRetryCount(payload, candidateIndex, retryCount),
    ...TRANSFER_RESET,
    phase: "download",
    candidate: null,
    pollAttempts: 0,
    delaySeconds,
  };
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

async function pollSlskdEventsForCandidate(payload: SlskdPayload) {
  const offset = Number(payload?.eventOffset);
  if (!Number.isFinite(offset) || offset < 0) {
    return { eventOffset: payload?.eventOffset ?? null, completion: null };
  }
  const candidate = getPayloadCandidate(payload);
  if (!candidate) {
    return { eventOffset: offset, completion: null };
  }
  const result = await slskdClient.getEvents(offset, 50);
  const nextOffset = Math.max(offset + result.count, result.totalCount);
  let completion: { transfer: SlskdTransfer | null; localFilename?: string } | null = null;
  for (const event of result.events) {
    if (!eventMatchesCandidate(event, candidate)) continue;
    if (event.type === "DownloadFileComplete") {
      completion = { transfer: event.data.transfer, localFilename: event.data.localFilename };
    } else if (!completion?.transfer) {
      completion = { transfer: null };
    }
  }
  return { eventOffset: nextOffset, completion };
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

async function findFileRecursive(
  dir: string,
  fileName: string,
  expectedSizeBytes: number | null | undefined,
  depth = 0,
  matches: FileMatch[] | null = null,
): Promise<string | FileMatch[] | null> {
  if (depth > 8) return matches;
  const collected = matches || [];
  let entries: Dirent[] = [];
  try {
    entries = await fs.readdir(dir, { withFileTypes: true });
  } catch {
    return depth > 0 || matches !== null ? collected : null;
  }
  for (const entry of entries) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isFile() && entry.name === fileName) {
      const stat = await fs.stat(fullPath).catch(() => null);
      if (stat?.isFile()) {
        collected.push({ path: fullPath, size: stat.size, mtimeMs: stat.mtimeMs });
      }
    }
  }
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    await findFileRecursive(
      path.join(dir, entry.name),
      fileName,
      expectedSizeBytes,
      depth + 1,
      collected,
    );
  }
  if (depth > 0 || matches) return collected;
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

export async function locateCompletedDownload(
  slskdRoot: string | null | undefined,
  playlistRoot: string | null | undefined,
  remoteFile: string | null | undefined,
  options: {
    expectedSizeBytes?: number | null;
    transfer?: Pick<SlskdTransfer, "filename"> | null;
    localFilename?: string | null;
  } = {},
) {
  const expectedSizeBytes = Number(options.expectedSizeBytes || 0);
  const localPath = resolveTransferLocalPath(options.localFilename, slskdRoot);
  if (localPath) {
    const reported = await statMatchingFile(localPath, expectedSizeBytes);
    if (reported) return reported;
  }
  const transferFilename = readTransferFilename(options.transfer);
  const transferPath = resolveTransferLocalPath(transferFilename, slskdRoot);
  if (transferPath) {
    const directTransfer = await statMatchingFile(transferPath, expectedSizeBytes);
    if (directTransfer) return directTransfer;
  }

  const searchRoots: string[] = [];
  if (slskdRoot) searchRoots.push(slskdRoot);
  if (playlistRoot) {
    const resolvedPlaylist = path.resolve(playlistRoot);
    const resolvedSlskd = String(slskdRoot || "").trim()
      ? path.resolve(String(slskdRoot || "").trim())
      : "";
    if (!resolvedSlskd || resolvedPlaylist !== resolvedSlskd) {
      searchRoots.push(playlistRoot);
    }
  }

  for (const root of searchRoots) {
    for (const candidate of predictSlskdLocalPathCandidates(root, remoteFile)) {
      const matched = await statMatchingFile(candidate, expectedSizeBytes);
      if (matched) return matched;
    }
  }

  for (const root of searchRoots) {
    const found = await findFileRecursive(
      root,
      parseSlskdRemoteFile(remoteFile).fileName,
      expectedSizeBytes,
    );
    if (typeof found === "string" && found) return found;
  }
  return null;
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
  if (transferUser && transferId) {
    await slskdClient
      .deleteTransfer(transferUser, transferId, { remove: true })
      .catch((err: unknown) => {
        logger.warn("slskd", "Failed to clean up transfer", {
          transferId,
          error: asAppError(err)?.message || String(err),
        });
      });
  }
  const safeSource = String(sourcePath || "").trim();
  const safeSlskdRoot = String(slskdRoot || "").trim();
  const safePlaylistRoot = String(playlistRoot || "").trim();
  if (
    safeSource &&
    safeSlskdRoot &&
    isPathInside(safeSource, safeSlskdRoot) &&
    (!safePlaylistRoot || !isPathInside(safeSource, safePlaylistRoot))
  ) {
    await fs.rm(safeSource, { force: true }).catch((err: unknown) => {
      logger.warn("slskd", "Failed to remove rejected download file", {
        sourcePath: safeSource,
        error: asAppError(err)?.message || String(err),
      });
    });
    await cleanupEmptyAncestors(path.dirname(safeSource), safeSlskdRoot).catch(() => {});
  }
}

async function cleanupTransferForPayload(payload: SlskdPayload, transfer: SlskdTransferRef) {
  const transferId = readTransferId(transfer);
  if (!transferId) return;
  const candidate = getPayloadCandidate(payload);
  const username = String(transfer?.username || candidate?.raw?.user || "").trim();
  if (!username) return;
  await slskdClient.deleteTransfer(username, transferId, { remove: true }).catch((err: unknown) => {
    logger.warn("slskd", "Failed to clean up transfer for payload", {
      transferId,
      error: asAppError(err)?.message || String(err),
    });
  });
}

function clearTrackedSearches(searchIds: string[] | null | undefined = []) {
  const ids = Array.isArray(searchIds) ? searchIds : [];
  for (const searchId of new Set(ids.map((entry) => String(entry || "").trim()).filter(Boolean))) {
    clearDownloadProviderWork({ provider: "slskd-search", workId: searchId });
  }
}

async function cleanupSuccessfulRunArtifacts(
  payload: SlskdPayload,
  transfer: SlskdTransfer | null | undefined,
) {
  const searchIds = getPayloadSearchIds(payload);
  const transferId = readTransferId(transfer);
  const candidate = getPayloadCandidate(payload);
  const username = String(transfer?.username || candidate?.raw?.user || "").trim();
  const transfers =
    username && transferId
      ? [
          {
            username,
            transferId,
          },
        ]
      : [];
  if (searchIds.length === 0 && transfers.length === 0) return;
  try {
    const result = await slskdClient.cleanupAfterRun({ searchIds, transfers });
    clearTrackedSearches(
      result && "cleanedSearchIds" in result ? result.cleanedSearchIds : undefined,
    );
  } catch (error) {
    logger.warn("slskd", "Failed to clean up successful slskd run", {
      error: asAppError(error)?.message || String(error),
      searchIds,
      transferCount: transfers.length,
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
  recordSlskdTransferOutcome({
    job,
    candidate: details.candidate || getPayloadCandidate(payload),
    status,
    reason,
    transfer: details.transfer || null,
    transferId: details.transferId || null,
    searchIds: getPayloadSearchIds(payload),
    batchId: details.batchId || payload?.batchId || job?.slskdBatchId || null,
    sourcePath: details.sourcePath || null,
    finalPath: details.finalPath || null,
    validation: details.validation || null,
  });
}

function retrySameCandidateAllowed(payload: SlskdPayload) {
  if (payload?.manualSelection === true) return false;
  return (
    getCandidateRetryCount(payload, Number(payload?.candidateIndex || 0)) <
    MAX_TRANSFER_RETRIES_PER_CANDIDATE
  );
}

function retrySameCandidateOrNext(
  payload: SlskdPayload,
  job: SlskdJob,
  status: string,
  reason: string,
  details: PayloadOutcomeDetails = {},
) {
  recordPayloadOutcome(job, payload, status, reason, details);
  if (retrySameCandidateAllowed(payload)) {
    return buildRetrySameCandidatePayload(payload, 5);
  }
  if (hasNextCandidate(payload)) {
    return buildNextCandidatePayload(payload, TRANSFER_RESET);
  }
  return null;
}

async function isLoggedOut(options?: { force?: boolean }) {
  const status = await slskdClient.testConnection(options);
  return status?.ok === true && status.connected !== true;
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
    { ...payload, ...TRANSFER_RESET, phase: "download", candidate: null, pollAttempts: 0 },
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
}

const searchResultKey = (result: SoulseekSearchItem) => `${result.user}\0${result.file}`;

// One step of a search: either one poll of the running slskd search, or the
// start of the next query. Results of finished queries live in the shared
// search cache. A query whose results expired or were lost to a restart is
// never searched again: with many tracks waiting their turn, results expire
// before a track reaches its last query, and searching them again would keep
// those tracks searching forever.
async function advanceSlskdSearch(
  payload: SlskdPayload,
  job: SlskdJob,
  queries: string[],
  resolvedTrack: SearchTrackRequest,
  searchOptions: SlskdSearchOptions,
): Promise<SlskdSearchStep> {
  const aggregated: SoulseekSearchItem[] = [];
  const seen = new Set<string>();
  let index = Number(payload.searchQueryIndex || 0);
  for (const query of queries.slice(0, index)) {
    const cached = searchResults.get(query);
    if (cached) mergeSearchResults(aggregated, seen, cached, searchResultKey);
  }
  const isCancelled = () => !isPipelinePayloadActive(payload);
  const enough = (results: SoulseekSearchItem[]) =>
    hasSlskdSearchCandidates(results, resolvedTrack, searchOptions);
  const activeIndex = payload.activeSearch
    ? queries.indexOf(payload.activeSearch.query, index)
    : -1;
  const activeSearch = activeIndex >= 0 ? payload.activeSearch : null;
  if (payload.activeSearch && !activeSearch) {
    searchMonitors.delete(payload.activeSearch.id);
    await stopSearch(payload.activeSearch.id);
  }
  if (activeSearch) {
    const monitor = searchMonitorFor(payload, activeSearch);
    let result;
    try {
      result = await monitor.poll({
        shouldCancel: isCancelled,
        earlyExitWhen: (data) =>
          enough(probeAggregatedResults(aggregated, slskdClient.flattenSearchResults(data), seen)),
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
      return { cancelled: true };
    }
    // While a search is queued, monitor.startedAt is when it was created.
    const queuedMs = Date.now() - monitor.startedAt;
    if (!result.done && monitor.queued && queuedMs >= SLSKD_QUEUED_SEARCH_LIMIT_MS) {
      const failure = `slskd didn't start the search within ${SLSKD_QUEUED_SEARCH_LIMIT_MS / 60000} minutes`;
      logger.warn("slskd", `${failure}; deleting it and moving to the next source`, {
        jobId: payload.jobId,
        searchId: activeSearch.id,
        query: activeSearch.query,
      });
      searchMonitors.delete(activeSearch.id);
      await stopSearch(activeSearch.id);
      return {
        aggregated,
        searchIds: [...(payload.searchIds || [])],
        queryCount: activeIndex + 1,
        failure,
      };
    }
    if (!result.done) {
      return {
        payload: {
          ...payload,
          searchQueryIndex: index,
          activeSearch: { ...activeSearch, startedAt: monitor.startedAt, queued: monitor.queued },
          delaySeconds: Math.max(1, Math.ceil(result.waitMs / 1000)),
        },
      };
    }
    searchMonitors.delete(activeSearch.id);
    const results = slskdClient.flattenSearchResults(result.data);
    searchResults.set(activeSearch.query, results);
    mergeSearchResults(aggregated, seen, results, searchResultKey);
    if (activeIndex === index) index += 1;
  }
  const searchIds = [...(payload.searchIds || [])];
  while (index < queries.length && !enough(aggregated)) {
    const query = queries[index];
    if (query === undefined) break;
    const cached = searchResults.get(query);
    if (cached) {
      mergeSearchResults(aggregated, seen, cached, searchResultKey);
      index += 1;
      continue;
    }
    let created;
    try {
      created = await slskdClient.createSearch(query, {
        shouldCancel: isCancelled,
        ...trackSearchWork(payload),
      });
    } catch (error) {
      if (!isSoulseekLoggedOutError(error)) throw error;
      return {
        loggedOut: error,
        payload: { ...payload, searchQueryIndex: index, searchIds, activeSearch: null },
      };
    }
    searchIds.push(created.id);
    if (!job.slskdSearchId) {
      updateSlskdMetaStmt.run(created.id, null, null, null, job.id);
      job.slskdSearchId = created.id;
    }
    if (isCancelled()) {
      await stopSearch(created.id);
      return { cancelled: true };
    }
    return {
      payload: {
        ...payload,
        searchQueryIndex: index,
        searchIds,
        searchId: payload.searchId || created.id,
        activeSearch: { id: created.id, query, startedAt: Date.now() },
        delaySeconds: 1,
      },
    };
  }
  return { aggregated, searchIds, queryCount: index };
}

async function handleSearch(payload: SlskdPayload, helpers: SlskdHelpers) {
  const job: SlskdJob | null = downloadTracker.getJob(payload.jobId);
  if (!job) return null;
  if (job.status === "failed" || job.status === "done") return null;
  if (await isStillLoggedOut(payload)) return waitForSoulseekLogin(payload, job, helpers);
  if (payload.soulseekLoggedOutSince) {
    payload = { ...payload, soulseekLoggedOutSince: null };
    recordTrackJobSearching(job);
  }
  if (!payload.searchQueries) {
    downloadTracker.setDownloading(job.id);
    downloadTracker.updateDownloadMetadata(job.id, {
      downloadSource: "slskd",
    });
    recordTrackJobSearching(downloadTracker.getJob(job.id));
  }
  const release = await attemptRelease(payload, job);
  const resolvedTrack = attemptTrackRequest(job, release, payload.track);
  const albumJobs = payload.albumGrab === true ? albumGrabJobs(payload) : null;
  const queries =
    payload.searchQueries ||
    (albumJobs
      ? buildAlbumSearchTiers({ ...resolvedTrack, compilation: release?.compilation === true })
      : buildSlskdSearchTierGroups(resolvedTrack)
    ).flatMap((tier) => tier.queries);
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
    ...(await getWorkerSearchOptions()),
    qualityProfile: getQualityProfile(),
    currentTier,
    upgrade: payload.upgrade === true,
    albumJobs,
    manifest: release,
  };
  const step = await advanceSlskdSearch(
    { ...payload, searchQueries: queries },
    job,
    queries,
    resolvedTrack,
    searchOptions,
  );
  if (step.cancelled || !isPipelinePayloadActive(payload)) return null;
  if (step.loggedOut)
    return waitForSoulseekLogin(step.payload!, job, helpers, asAppError(step.loggedOut)?.message);
  if (step.payload) return step.payload;
  const { aggregated, searchIds, queryCount, failure } = step;
  const searchId = payload.searchId || searchIds[0] || null;
  if (albumJobs) {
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
  const evaluation = await buildSourceCandidates({
    source: "soulseek",
    results: aggregated,
    request: resolvedTrack,
    options: { ...searchOptions },
  });
  // Quality profile preference is primary here. Preserve the matcher decision
  // and distance order within each quality tier; queue history only breaks a
  // true identity tie and must never move review candidates ahead of accepts.
  const qualityOrdered = orderAdvertisedQualityCandidates(usableEvaluationEntries(evaluation), {
    profile: getQualityProfile(),
    currentTier,
    upgrade: payload.upgrade === true,
    readName: (entry) => entry.candidate?.raw?.file,
    readBitrate: (entry) => entry.candidate?.raw?.bitrate ?? entry.candidate?.raw?.bitRate,
    readAdvertised: (entry) => entry.candidate?.raw,
  });
  const profile = getQualityProfile();
  // A copy from a folder of the pinned release is that recording, so it goes
  // ahead of an equally good copy from anywhere else.
  const releaseCopies = soulseekReleaseCopies(aggregated, release, job);
  const ordered = qualityOrdered
    .map((entry, index) => ({
      entry,
      originalOrder: index,
      tierRank: getAdvertisedQualityRank(
        entry.candidate?.raw?.file,
        entry.candidate?.raw?.bitrate ?? entry.candidate?.raw?.bitRate,
        {
          profile,
          advertised: entry.candidate?.raw,
        },
      ),
      decisionRank: DECISION_RANKS[entry.decision] ?? 3,
      releaseRank: releaseCopies.has(`${entry.candidate?.raw?.user}\0${entry.candidate?.raw?.file}`)
        ? 0
        : 1,
      distance: Number.isFinite(entry.distance) ? entry.distance : Number.POSITIVE_INFINITY,
      queuePenalty: Number(searchOptions.getUserQueuePenalty?.(entry.candidate?.raw?.user) || 0),
    }))
    .sort(
      (left, right) =>
        left.tierRank - right.tierRank ||
        left.decisionRank - right.decisionRank ||
        left.releaseRank - right.releaseRank ||
        left.distance - right.distance ||
        left.queuePenalty - right.queuePenalty ||
        left.originalOrder - right.originalOrder,
    )
    .map(({ entry }) => entry);
  const filteredPool =
    deniedSourceKeys.size > 0
      ? ordered.filter((entry) => !isDeniedSoulseekFile(entry.candidate.raw, deniedSourceKeys))
      : ordered;
  const candidates = selectRankedMatchAttempts(
    filteredPool.map(toPipelineCandidate),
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
      eligibleCount: ordered.length,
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
        eligibleCount: ordered.length,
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

async function handleDownload(payload: SlskdPayload, helpers: SlskdHelpers) {
  const job: SlskdJob | null = downloadTracker.getJob(payload.jobId);
  if (!job) return null;
  if (job.status === "failed" || job.status === "done") return null;
  if (await isStillLoggedOut(payload)) return waitForSoulseekLogin(payload, job, helpers);
  if (payload.soulseekLoggedOutSince) payload = { ...payload, soulseekLoggedOutSince: null };
  recordTrackJobDownloading(job);
  const candidates = Array.isArray(payload.candidates) ? payload.candidates : [];
  const index = Number(payload.candidateIndex || 0);
  const candidate = candidates[index];
  if (payload.albumGrab === true) {
    const activeJobIds = new Set(albumGrabJobs(payload).map((entry: { id: string }) => entry.id));
    const files = (candidate?.raw?.files || []).filter(
      (file) => !file.jobId || activeJobIds.has(file.jobId),
    );
    if (!candidate?.raw?.user || files.length === 0) {
      return (
        continueAlbumGrab(payload, ALBUM_TRANSFER_RESET) ||
        helpers.failOrTryNextSource(payload, job, "No Soulseek album files available")
      );
    }
    const username = candidate.raw.user;
    let submission;
    try {
      submission = await withPipelineCommitLock(payload, async () => {
        const result = await slskdClient.enqueueBatch({
          username,
          files: files.map((file) => ({ filename: file.file, size: Number(file.size || 0) })),
        });
        const transfers: SlskdTransfer[] = Array.isArray(result.transfers) ? result.transfers : [];
        if (
          transfers.length !== files.length ||
          transfers.some((transfer) => !readTransferId(transfer))
        ) {
          for (const transfer of transfers) {
            const id = readTransferId(transfer);
            if (id)
              await slskdClient.deleteTransfer(username, id, { remove: true }).catch(() => {});
          }
          throw new Error("slskd did not return a transfer ID for every album file");
        }
        downloadTracker.updateDownloadMetadata(job.id, {
          downloadSource: "slskd",
          downloadClient: "slskd",
          downloadClientId: readTransferId(transfers[0]),
          remoteUsername: username,
          remoteFilename: files[0]?.file,
        });
        for (const [index, file] of files.entries()) {
          if (!file.jobId) continue;
          downloadTracker.updateDownloadMetadata(file.jobId, {
            downloadSource: "slskd",
            downloadClient: "slskd",
            downloadClientId: readTransferId(transfers[index]),
            remoteUsername: username,
            remoteFilename: file.file,
          });
        }
        return transfers;
      });
    } catch (error) {
      if (isSoulseekLoggedOutError(error))
        return waitForSoulseekLogin(payload, job, helpers, asAppError(error)?.message);
      return (
        continueAlbumGrab(payload, ALBUM_TRANSFER_RESET) ||
        helpers.failOrTryNextSource(payload, job, safeLogDiagnostic(error))
      );
    }
    if (submission.cancelled || !isPipelinePayloadActive(payload)) return null;
    return {
      ...payload,
      phase: "poll",
      candidate: { ...candidate, raw: { ...candidate.raw, files } },
      albumTransfers: submission.result,
      deadlineAt: null,
      pollAttempts: 0,
    };
  }
  if (!candidate?.raw?.user || !candidate?.raw?.file) {
    return helpers.failOrTryNextSource(payload, job, "No download candidate available");
  }
  const searchId = payload.searchId || null;
  const username = candidate.raw.user;
  const remoteFile = candidate.raw.file;
  updateSlskdMetaStmt.run(searchId, null, username, remoteFile, job.id);
  downloadTracker.updateDownloadMetadata(job.id, {
    downloadSource: "slskd",
    downloadClient: "slskd",
    remoteUsername: username,
    remoteFilename: remoteFile,
  });
  let submission;
  try {
    submission = await withPipelineCommitLock(payload, async () => {
      const result = await slskdClient.enqueueBatch({
        username,
        files: [
          {
            filename: remoteFile,
            size: Number(candidate.raw.size || 0),
          },
        ],
      });
      const transfer = result?.transfers?.[0] || null;
      const transferId = readTransferId(transfer) || String(result?.transferId || "").trim();
      const transferUsername = String(result?.username || transfer?.username || username).trim();
      if (transferId) {
        downloadTracker.updateDownloadMetadata(job.id, {
          downloadClient: "slskd",
          downloadClientId: transferId,
          remoteUsername: transferUsername,
        });
      }
      return { transferId, username: transferUsername };
    });
  } catch (error) {
    if (isSoulseekLoggedOutError(error))
      return waitForSoulseekLogin(payload, job, helpers, asAppError(error)?.message);
    const message = asAppError(error)?.message || String(error);
    recordPayloadOutcome(job, { ...payload, candidate }, "enqueue_failed", message, { candidate });
    logger.info("slskd", "slskd batch enqueue failed for candidate", {
      jobId: job.id,
      username,
      file: remoteFile,
      candidateIndex: index,
      error: message,
    });
    const nextIndex = index + 1;
    if (nextIndex < candidates.length) {
      return {
        ...payload,
        phase: "download",
        candidateIndex: nextIndex,
        pollAttempts: 0,
      };
    }
    return helpers.failOrTryNextSource(payload, job, message);
  }
  if (submission.cancelled || !isPipelinePayloadActive(payload)) return null;
  const result = submission.result;
  const eventOffset =
    payload.eventOffset != null ? payload.eventOffset : await readCurrentEventOffset();
  return {
    ...payload,
    phase: "poll",
    legacyTransfer: result.transferId ? { id: result.transferId, username: result.username } : null,
    candidate,
    candidateIndex: index,
    eventOffset,
    deadlineAt: null,
    pollAttempts: 0,
  };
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
  return { progress, tailSince, deadline, timedOut: now > deadline };
}

const isPending = (transfer: SlskdTransfer | null) =>
  !transfer || classifyTransferState(readTransferState(transfer)) === "pending";

// A transfer that has settled, is missing from the list, or has run out its
// window needs its own poll, and the answer is null. Any other lets its poll
// wait, with the progress to record and the time its window runs out.
export function observeSlskdPoll(
  payload: SlskdPayload,
  listed: ReadonlyMap<string, SlskdTransfer>,
  now: number,
) {
  const ids =
    payload.albumGrab === true
      ? (payload.albumTransfers ?? []).map(readTransferId)
      : [readTransferId(payload.legacyTransfer)];
  const transfers = ids.flatMap((id) => listed.get(id) ?? []);
  if (transfers.length < ids.length || !transfers.some(isPending)) return null;
  const window = transferWindow(payload, transfers, now);
  if (window.timedOut) return null;
  return {
    patch: {
      lastProgress: window.progress.lastProgress,
      lastProgressAt: window.progress.lastProgressAt,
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
  if (payload.phase !== "poll" || !watchesTransfers(payload)) return null;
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

async function handlePoll(payload: SlskdPayload, helpers: SlskdHelpers) {
  const job: SlskdJob | null = downloadTracker.getJob(payload.jobId);
  if (!job) return null;
  if (job.status === "failed" || job.status === "done") return null;
  const pollAttempts = Number(payload.pollAttempts || 0) + 1;
  if (payload.albumGrab === true) {
    const username = payload.candidate?.raw?.user;
    const previous = payload.albumTransfers || [];
    const transfers: (SlskdTransfer | null)[] = await Promise.all(
      previous.map(async (transfer) =>
        slskdClient.getTransfer(username, readTransferId(transfer)).catch(() => null),
      ),
    );
    if (!transfers.some(isPending)) {
      return { ...payload, phase: "finalize", pollAttempts, albumTransfers: transfers };
    }
    const window = transferWindow(payload, transfers, Date.now());
    if (!window.timedOut) {
      return {
        ...payload,
        phase: "poll",
        pollAttempts,
        delaySeconds: POLL_DELAY_SECONDS,
        lastProgress: window.progress.lastProgress,
        lastProgressAt: window.progress.lastProgressAt,
        tailSince: window.tailSince,
        deadlineAt: window.deadline + 1,
      };
    }
    // Keep the files that finished. The album attempt continues for the rest.
    const settled = transfers.map((transfer, index) => transfer || previous[index] || null);
    for (const transfer of settled) {
      if (classifyTransferState(readTransferState(transfer)) !== "pending") continue;
      const id = readTransferId(transfer);
      if (id)
        await slskdClient.deleteTransfer(username, id, { remove: true }).catch((error: unknown) =>
          logger.warn("slskd", "Stalled album transfer cleanup failed", {
            jobId: job.id,
            transferId: id,
            reason: safeLogDiagnostic(error),
          }),
        );
    }
    return { ...payload, phase: "finalize", pollAttempts, albumTransfers: settled };
  }
  const eventSignal = await pollSlskdEventsForCandidate(payload).catch(() => ({
    eventOffset: payload.eventOffset ?? null,
    completion: null,
  }));
  const basePayload = {
    ...payload,
    eventOffset: eventSignal.eventOffset ?? payload.eventOffset,
  };
  if (eventSignal.completion) {
    const candidate = getPayloadCandidate(basePayload);
    const { transfer, localFilename } = eventSignal.completion;
    return {
      ...basePayload,
      phase: "finalize",
      batch: { transfers: transfer ? [transfer] : [], ...(localFilename && { localFilename }) },
      pollAttempts,
      candidate,
    };
  }
  let transfer = null;
  if (payload.legacyTransfer?.id && payload.legacyTransfer?.username) {
    transfer = await slskdClient.getTransfer(
      payload.legacyTransfer.username,
      payload.legacyTransfer.id,
    );
    const state = transfer ? classifyTransferState(readTransferState(transfer)) : "pending";
    if (state === "failed") {
      await cleanupTransferForPayload(basePayload, transfer);
      const reason = describeTransferFailure(transfer);
      const waiting = await waitToRetryAfterLogin(basePayload, job, helpers, reason);
      if (waiting) return waiting;
      // A rejection, such as a ban or a file no longer shared, fails again on
      // a retry, so the next user is tried at once.
      const rejected = /rejected/i.test(readTransferState(transfer));
      if (rejected) recordPayloadOutcome(job, basePayload, "transfer_failed", reason, { transfer });
      const nextPayload = rejected
        ? hasNextCandidate(basePayload)
          ? buildNextCandidatePayload(basePayload, TRANSFER_RESET)
          : null
        : retrySameCandidateOrNext(basePayload, job, "transfer_failed", reason, { transfer });
      if (nextPayload) return nextPayload;
      return helpers.failOrTryNextSource(basePayload, job, reason);
    }
    if (transfer && state === "success") {
      const candidate = getPayloadCandidate(basePayload);
      return {
        ...basePayload,
        phase: "finalize",
        batch: { transfers: [transfer] },
        pollAttempts,
        candidate,
      };
    }
  }
  // A file another user also has waits only 10 minutes in an uploader's queue.
  const window = transferWindow(basePayload, [transfer], Date.now());
  if (!window.timedOut) {
    return {
      ...basePayload,
      phase: "poll",
      delaySeconds: POLL_DELAY_SECONDS,
      pollAttempts,
      lastProgress: window.progress.lastProgress,
      lastProgressAt: window.progress.lastProgressAt,
      deadlineAt: window.deadline + 1,
    };
  }
  if (transfer) await cleanupTransferForPayload(basePayload, transfer);
  else if (payload.legacyTransfer?.id) {
    await slskdClient
      .deleteTransfer(payload.legacyTransfer.username, payload.legacyTransfer.id, { remove: true })
      .catch(() => false);
  }
  const waiting = await waitToRetryAfterLogin(basePayload, job, helpers, "slskd transfer stalled");
  if (waiting) return waiting;
  recordPayloadOutcome(
    job,
    basePayload,
    "transfer_timeout",
    window.progress.stalled
      ? "slskd transfer stalled"
      : "slskd transfer stayed in the uploader's queue",
    { transfer },
  );
  if (hasNextCandidate(basePayload)) {
    return buildNextCandidatePayload(basePayload, TRANSFER_RESET);
  }
  return helpers.failOrTryNextSource(basePayload, job, "slskd transfer stalled");
}

async function handleFinalize(payload: SlskdPayload, helpers: SlskdHelpers) {
  const job: SlskdJob | null = downloadTracker.getJob(payload.jobId);
  if (!job) return null;
  if (job.status === "failed" || job.status === "done") return null;
  if (payload.albumGrab === true) {
    const slskdRoot = resolveLocalPath(
      await slskdClient.getDownloadDirectory(),
      getPathMappings("slskd"),
    );
    const playlistRoot = resolveDownloadRoot();
    const remoteFiles = payload.candidate?.raw?.files || [];
    const paths = [];
    const isPeerFailure = (transfer: SlskdTransfer | null | undefined) => {
      const transferState = readTransferState(transfer);
      return classifyTransferState(transferState) === "failed" && !/cancel/i.test(transferState);
    };
    const blamePeer =
      (payload.albumTransfers || []).some(isPeerFailure) && !(await isLoggedOut({ force: true }));
    for (const [index, transfer] of (payload.albumTransfers || []).entries()) {
      const transferState = readTransferState(transfer);
      if (blamePeer && isPeerFailure(transfer)) {
        const remote = remoteFiles[index];
        recordPayloadOutcome(
          downloadTracker.getJob(remote?.jobId) || job,
          payload,
          "transfer_failed",
          describeTransferFailure(transfer),
          {
            transfer,
            candidate: { raw: { user: payload.candidate?.raw?.user, file: remote?.file } },
          },
        );
      }
      if (classifyTransferState(transferState) !== "success") continue;
      const remote = remoteFiles[index];
      const local = await locateCompletedDownload(slskdRoot, playlistRoot, remote?.file, {
        expectedSizeBytes: Number(remote?.size || 0),
        transfer,
      });
      if (local) paths.push(local);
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
    for (const filePath of paths) {
      if (await fs.stat(filePath).catch(() => null)) {
        await cleanupRejectedDownload({ sourcePath: filePath, slskdRoot, playlistRoot });
      } else if (slskdRoot) {
        await cleanupEmptyAncestors(path.dirname(filePath), slskdRoot).catch(() => {});
      }
    }
    const transfers = (payload.albumTransfers || [])
      .map((transfer) => ({
        username: payload.candidate?.raw?.user,
        transferId: readTransferId(transfer),
      }))
      .filter((entry) => entry.username && entry.transferId);
    await slskdClient
      .cleanupAfterRun({ searchIds: getPayloadSearchIds(payload), transfers })
      .catch((error: unknown) =>
        logger.warn("slskd", "Album transfer cleanup failed", {
          jobId: job.id,
          reason: safeLogDiagnostic(error),
        }),
      );
    return next;
  }
  const playlistRoot = resolveDownloadRoot();
  const slskdRoot = resolveLocalPath(
    await slskdClient.getDownloadDirectory(),
    getPathMappings("slskd"),
  );
  const destination = String(payload.destination || "").trim();
  const candidateIndex = Number(payload.candidateIndex || 0);
  const candidate =
    payload.candidate ||
    (Array.isArray(payload.candidates) ? payload.candidates[candidateIndex] : null);
  const remoteFile = String(candidate?.raw?.file || "");
  const { fileName } = parseSlskdRemoteFile(remoteFile);
  const transfers = payload.batch?.transfers ?? [];
  const transfer = transfers[0] || null;
  const sourcePath = await locateCompletedDownload(slskdRoot, playlistRoot, remoteFile, {
    expectedSizeBytes: Number(candidate?.raw?.size || 0),
    transfer,
    localFilename: payload.batch?.localFilename,
  });
  if (typeof sourcePath !== "string" || !sourcePath.trim()) {
    const reason = slskdRoot
      ? `Downloaded file missing: ${predictSlskdLocalPathCandidates(slskdRoot, remoteFile)[0] || fileName}`
      : "Aurral doesn't know slskd's download folder. Check slskd under Settings → Status → Storage.";
    const nextPayload = retrySameCandidateOrNext(payload, job, "missing_file", reason, {
      transfer,
    });
    if (nextPayload) return nextPayload;
    return helpers.failOrTryNextSource(payload, job, reason);
  }
  const ext = path.extname(sourcePath).toLowerCase();
  const finalDir = joinUnderRoot(playlistRoot, destination);
  const finalName = buildTrackFileName(job, ext || ".mp3");
  const finalPath = path.join(finalDir, finalName);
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
  if (!isPipelinePayloadActive(payload)) {
    await cleanupRejectedDownload({
      sourcePath,
      slskdRoot,
      playlistRoot,
      transfer,
      username: candidate?.raw?.user,
    });
    return null;
  }
  if (!validation.valid) {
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
      recordPayloadOutcome(
        job,
        payload,
        "held_for_review",
        validation.reason || "Held for review",
        { transfer, sourcePath, validation },
      );
      const heldPayload = {
        ...payload,
        heldForReview: holdForReview(job, {
          source: "slskd",
          sourcePath,
          reason: validation.reason,
          username: candidate?.raw?.user || null,
          transferId: readTransferId(transfer) || null,
        }),
      };
      return hasNextCandidate(payload)
        ? buildNextCandidatePayload(heldPayload, TRANSFER_RESET)
        : helpers.failOrTryNextSource(heldPayload, job, heldPayload.heldForReview.reason);
    }
    recordPayloadOutcome(
      job,
      payload,
      "validation_failed",
      validation.reason || "Download validation failed",
      { transfer, sourcePath, validation },
    );
    downloadTracker.recordDeniedSource(job.id, "slskd", `${candidate?.raw?.user}\0${remoteFile}`);
    await cleanupRejectedDownload({
      sourcePath,
      slskdRoot,
      playlistRoot,
      transfer,
      username: candidate?.raw?.user,
    });
    const nextPayload = hasNextCandidate(payload)
      ? buildNextCandidatePayload(payload, TRANSFER_RESET)
      : null;
    if (nextPayload) return nextPayload;
    return helpers.failOrTryNextSource(
      payload,
      job,
      validation.reason || "Download validation failed",
    );
  }
  const inactiveOwner = deferForInactiveOwner(payload, job);
  if (inactiveOwner) return inactiveOwner;
  const committed = await withPipelineCommitLock(payload, async () => {
    recordTrackJobMoving(job);
    const committedFinalPath = await commitDownloadedFile(sourcePath, finalPath);
    await writeImportedFileMetadata(committedFinalPath, resolvedTrack, {
      source: "slskd",
      jobId: job.id,
    });
    if (slskdRoot) {
      await cleanupEmptyAncestors(path.dirname(sourcePath), slskdRoot).catch(() => {});
    }
    recordPayloadOutcome(job, payload, "success", null, {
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
      onSuccess: () => cleanupSuccessfulRunArtifacts(payload, transfer),
    });
  });
  if (committed.cancelled) {
    await cleanupRejectedDownload({
      sourcePath,
      slskdRoot,
      playlistRoot,
      transfer,
      username: candidate?.raw?.user,
    });
    return null;
  }
  return committed.result;
}

export async function discardSlskdSearch(payload: Pick<SlskdPayload, "jobId" | "activeSearch">) {
  if (!payload.activeSearch?.id || !slskdClient.isConfigured()) return;
  searchMonitors.delete(payload.activeSearch.id);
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
