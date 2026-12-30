import type { PipelinePayload } from "./downloadPipeline.ts";
import path from "path";
import { asAppError } from "../../lib/errors.ts";
import { isOwnKey } from "../../lib/ownKey.ts";
import fs from "fs/promises";
import { db } from "../config/db-sqlite.ts";
import type { LibraryMediaFilesRow, LibraryTracksRow, PlaylistsRow } from "../db/rows.ts";
import { filterBlockedArtistsForUser } from "./discovery/feedback.ts";
import { youtubeVideoCredit } from "./trackMatching/youtubeEvidence.ts";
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
    | "sourceVideoId"
    | "remoteUsername"
    | "slskdSearchId"
    | "slskdBatchId"
    | "deniedRemoteSources"
    | "qualityTier"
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

type Step = { payload: SlskdPayload; job: SlskdJob; helpers: SlskdHelpers };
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
  validation?: { actualDurationMs?: unknown } | null;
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

const saveSearchIdStmt = db.prepare(
  "UPDATE download_jobs SET slskd_search_id = ? WHERE id = ? AND slskd_search_id IS NULL",
);

const fail = ({ payload, job, helpers }: Step, reason: string, details?: object) =>
  helpers.failOrTryNextSource(payload, job, reason, details);
const nextOrFail = (step: Step, reason: string) =>
  hasNextCandidate(step.payload)
    ? buildNextCandidatePayload(step.payload, TRANSFER_RESET)
    : fail(step, reason);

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

const isDeniedSoulseekFile = (
  raw: { user?: unknown; file?: unknown },
  deniedSourceKeys: ReadonlySet<string> | undefined,
) => deniedSourceKeys?.has(`${lowered(raw.user)}\0${lowered(raw.file)}`) === true;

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

function classifyTransferState(transfer: SlskdTransfer | null | undefined) {
  const state = transfer?.state || "";
  if (/error|fail|cancel|abort|reject|time(?:d)?out/iu.test(state)) return "failed";
  return /completed|succeeded/iu.test(state) ? "success" : "pending";
}

function describeTransferFailure(transfer: SlskdTransfer | null | undefined) {
  const exception = transfer?.exception?.trim();
  return exception ? `slskd transfer failed: ${exception}` : "slskd transfer failed";
}

function readTransferId(transfer: SlskdTransferRef) {
  return String(transfer?.id || "").trim();
}

const getPayloadSearchIds = ({ searchIds, searchId }: SlskdPayload) => [
  ...new Set([...(searchIds ?? []), searchId].map((id) => String(id || "").trim()).filter(Boolean)),
];

function normalizeRemotePath(value: unknown) {
  return String(value || "")
    .replace(/\\/g, "/")
    .toLowerCase();
}

const lowered = (value: unknown) =>
  String(value || "")
    .trim()
    .toLowerCase();

function eventMatchesCandidate(event: SlskdDownloadEvent, { raw }: SlskdCandidate) {
  const expectedFile = normalizeRemotePath(raw.file);
  if (!lowered(raw.user) || !expectedFile) return false;
  const { username } = event.type === "DownloadFileComplete" ? event.data.transfer : event.data;
  if (lowered(username) && lowered(username) !== lowered(raw.user)) return false;
  if (event.type === "DownloadFileComplete")
    return normalizeRemotePath(event.data.transfer.filename) === expectedFile;
  const eventDir = normalizeRemotePath(event.data.remoteDirectoryName);
  const expectedParent = normalizeRemotePath(parseSlskdRemoteFile(raw.file).parentDir);
  return Boolean(eventDir && expectedParent) && eventDir.endsWith(expectedParent);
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

const isPathInside = (childPath: string, rootPath: string) =>
  path.resolve(childPath).startsWith(path.resolve(rootPath) + path.sep);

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
  const { fileName, parentDir } = parseSlskdRemoteFile(remoteFile);
  if (!base || !fileName) return [];
  return [...new Set([path.join(base, parentDir, fileName), path.join(base, fileName)])];
}

function resolveTransferLocalPath(
  transferFilename: string | null | undefined,
  slskdRoot: string | null | undefined,
) {
  const name = String(transferFilename || "")
    .trim()
    .replaceAll("\\", path.sep);
  if (!name) return null;
  if (path.isAbsolute(name)) return path.resolve(resolveLocalPath(name, getPathMappings("slskd")));
  return slskdRoot ? path.resolve(slskdRoot, name) : null;
}

// The newest file with this name, and this size when it is known.
async function findFileRecursive(rootDir: string, fileName: string, expectedSize: number) {
  const matches: { path: string; mtimeMs: number }[] = [];
  const queue = [{ dir: rootDir, depth: 0 }];
  for (const { dir, depth } of queue) {
    const entries = await fs.readdir(dir, { withFileTypes: true }).catch(() => []);
    if (depth < MAX_RECURSIVE_SCAN_DEPTH) {
      const folders = entries.filter(
        (entry) => entry.isDirectory() && !SKIPPED_SCAN_DIRS.has(entry.name),
      );
      for (const { name } of folders.slice(0, MAX_RECURSIVE_SCAN_DIRS - queue.length))
        queue.push({ dir: path.join(dir, name), depth: depth + 1 });
    }
    if (!entries.some((entry) => entry.isFile() && entry.name === fileName)) continue;
    const stat = await matchingFile(path.join(dir, fileName), expectedSize);
    if (stat) matches.push({ path: path.join(dir, fileName), mtimeMs: stat.mtimeMs });
  }
  return matches.toSorted((left, right) => right.mtimeMs - left.mtimeMs)[0]?.path ?? null;
}

async function matchingFile(filePath: string, expectedSize: number) {
  const stat = await fs.stat(filePath).catch(() => null);
  return stat?.isFile() && (expectedSize <= 0 || stat.size === expectedSize) ? stat : null;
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
  const expectedSize = Number(options.expectedSizeBytes || 0);
  const { name, expectedPaths } = expectedFilePaths(slskdRoot, playlistRoot, remoteFile, options);
  for (const expected of expectedPaths) {
    if (expected && (await matchingFile(expected, expectedSize))) return expected;
  }
  const { fileName } = parseSlskdRemoteFile(name);
  if (options.scan === false || !fileName) return null;
  // Only fall back to walking slskd's download folder when it is configured, so
  // a missing download never triggers a recursive walk of the Library.
  const scanRoot = slskdRoot || playlistRoot;
  return scanRoot ? findFileRecursive(scanRoot, fileName, expectedSize) : null;
}

// Where slskd says it saved the file, then where it usually would.
function expectedFilePaths(
  slskdRoot: string | null | undefined,
  playlistRoot: string | null | undefined,
  remoteFile: string | null | undefined,
  { localFilename, transfer, hintDir }: NonNullable<Parameters<typeof locateCompletedDownload>[3]>,
) {
  const renamed =
    localFilename &&
    parseSlskdRemoteFile(localFilename).fileName !== parseSlskdRemoteFile(remoteFile).fileName;
  const name = renamed ? localFilename : remoteFile;
  const expectedPaths = [
    resolveTransferLocalPath(localFilename, slskdRoot),
    renamed ? null : resolveTransferLocalPath(transfer?.filename, slskdRoot),
    ...predictSlskdLocalPathCandidates(slskdRoot, name),
    ...predictSlskdLocalPathCandidates(playlistRoot, name),
    hintDir ? path.join(hintDir, parseSlskdRemoteFile(name).fileName) : null,
  ];
  return { name, expectedPaths };
}

type DownloadFolders = { slskdRoot: string | null | undefined; playlistRoot: string };
const downloadFolders = async (): Promise<DownloadFolders> => ({
  slskdRoot: resolveLocalPath(await slskdClient.getDownloadDirectory(), getPathMappings("slskd")),
  playlistRoot: resolveDownloadRoot(),
});

async function removeEmptyFolders(dir: string, slskdRoot: string | null | undefined) {
  if (!slskdRoot) return;
  for (let current = path.resolve(dir); isPathInside(current, slskdRoot);) {
    if (
      !(await fs.rmdir(current).then(
        () => true,
        () => false,
      ))
    )
      return;
    current = path.dirname(current);
  }
}

async function removeTransfer(
  transfer: SlskdTransferRef,
  username: string | null | undefined = transfer?.username,
) {
  const transferId = readTransferId(transfer);
  if (!transferId) return true;
  if (!username?.trim()) return false;
  return slskdClient
    .deleteTransfer(username.trim(), transferId, { remove: true })
    .catch((error: unknown) => {
      logger.warn("slskd", "Failed to clean up transfer", {
        transferId,
        error: asAppError(error)?.message || String(error),
      });
      return false;
    });
}

const transferUser = (payload: SlskdPayload, transfer: SlskdTransferRef) =>
  transfer?.username || getPayloadCandidate(payload)?.raw.user;

type DownloadedFile = DownloadFolders & {
  sourcePath: string;
  transfer?: SlskdTransferRef;
  username?: string | null;
};

// Removes a file only from slskd's own folder, never from the Library.
async function cleanupRejectedDownload(file: DownloadedFile) {
  const { sourcePath, slskdRoot, playlistRoot, transfer, username } = file;
  const transferCleaned = await removeTransfer(transfer, username || transfer?.username);
  if (slskdRoot && isPathInside(sourcePath, slskdRoot) && !isPathInside(sourcePath, playlistRoot)) {
    await fs.rm(sourcePath, { force: true }).catch((error: unknown) => {
      logger.warn("slskd", "Failed to remove rejected download file", {
        sourcePath,
        error: asAppError(error)?.message || String(error),
      });
    });
    await removeEmptyFolders(path.dirname(sourcePath), slskdRoot);
  }
  return transferCleaned;
}

async function cleanupRunArtifacts(
  payload: SlskdPayload,
  completed: SlskdTransferRef[],
  historyRowIds: (string | null)[],
) {
  const searchIds = getPayloadSearchIds(payload);
  const transfers = completed.flatMap((transfer) => {
    const transferId = readTransferId(transfer);
    const username = transferUser(payload, transfer)?.trim();
    return username && transferId ? [{ username, transferId }] : [];
  });
  try {
    if (searchIds.length || transfers.length) {
      const result = await slskdClient.cleanupAfterRun({ searchIds, transfers });
      if (!("cleanedSearchIds" in result)) return;
      for (const workId of result.cleanedSearchIds)
        clearDownloadProviderWork({ provider: "slskd-search", workId });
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

function recordOutcome(
  { payload, job }: Pick<Step, "payload" | "job">,
  status: string,
  reason: string | null,
  details: PayloadOutcomeDetails = {},
) {
  return recordSlskdTransferOutcome({
    candidate: getPayloadCandidate(payload),
    transfer: null,
    transferId: null,
    batchId: payload.batchId || null,
    sourcePath: null,
    finalPath: null,
    validation: null,
    ...details,
    job,
    status,
    reason,
    searchIds: getPayloadSearchIds(payload),
  });
}

function retryOrNext(
  step: Step,
  status: string,
  reason: string,
  details: PayloadOutcomeDetails = {},
) {
  const { payload } = step;
  recordOutcome(step, status, reason, details);
  const index = payload.candidateIndex ?? 0;
  const retries = Number(payload.candidateRetryCounts?.[index] ?? 0);
  if (payload.manualSelection || retries >= MAX_TRANSFER_RETRIES_PER_CANDIDATE)
    return nextOrFail(step, reason);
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

async function isLoggedOut(options?: { force?: boolean }) {
  const status = await slskdClient.checkSoulseekLogin(options);
  return status.ok === true && status.connected !== true;
}

async function waitToRetryAfterLogin(step: Step, reason: string) {
  if (!(await isLoggedOut({ force: true }))) return null;
  const replacedTransfer = readTransferId(step.payload.legacyTransfer);
  const retry = { phase: "download", candidate: null, pollAttempts: 0, replacedTransfer };
  const payload = { ...step.payload, ...TRANSFER_RESET, ...retry };
  return waitForSoulseekLogin({ ...step, payload }, reason);
}

function waitForSoulseekLogin(step: Step, detail?: string) {
  const { payload, job } = step;
  const since = Number(payload.soulseekLoggedOutSince) || Date.now();
  if (Date.now() - since >= SOULSEEK_LOGIN_WAIT_LIMIT_MS) {
    return fail(
      { ...step, payload: { ...payload, soulseekLoggedOutSince: null } },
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

type ActiveSearch = NonNullable<SlskdPayload["activeSearch"]>;
type FoundFiles = Map<string, SoulseekSearchItem>;

function addFiles(found: FoundFiles, files: SoulseekSearchItem[]) {
  for (const file of files) {
    const key = `${file.user}\0${file.file}`;
    if (!found.has(key)) found.set(key, file);
  }
  return found;
}

function forgetSearch({ id, query }: Pick<ActiveSearch, "id" | "query">) {
  searchMonitors.delete(id);
  clearQueryInFlight(query, id);
}

// One poll of the running slskd search. A search that failed counts as done
// without results, so the next query gets its turn.
async function pollSearch(
  payload: SlskdPayload,
  search: ActiveSearch,
  options: Parameters<ReturnType<typeof slskdClient.monitorSearch>["poll"]>[0],
) {
  const monitor = searchMonitorFor(payload, search);
  const result = await monitor.poll(options).catch((error: unknown) => {
    logger.warn("slskd", "slskd search poll failed; moving to the next query", {
      jobId: payload.jobId,
      searchId: search.id,
      reason: safeLogDiagnostic(error),
    });
    return { done: true, data: null } as const;
  });
  if (result.done) {
    // A cancelled poll comes back without files, which says nothing about the query.
    if (!options?.shouldCancel?.())
      searchResults.set(search.query, slskdClient.flattenSearchResults(result.data));
    return { kind: "done", deleted: monitor.deleted } as const;
  }
  // While a search is queued, monitor.startedAt is when it was created.
  const { startedAt, queued } = monitor;
  if (queued && Date.now() - startedAt >= SLSKD_QUEUED_SEARCH_LIMIT_MS)
    return { kind: "stuck" } as const;
  markQueryInFlight(search.query, search.id, payload);
  return {
    kind: "running",
    activeSearch: { ...search, startedAt, queued },
    delaySeconds: Math.max(1, Math.ceil(result.waitMs / 1000)),
  } as const;
}

async function createQuerySearch(
  payload: SlskdPayload,
  job: SlskdJob,
  query: string,
  shouldCancel: () => boolean,
) {
  const pendingToken = `pending:${payload.jobId}`;
  markQueryInFlight(query, pendingToken, payload);
  try {
    const { id } = await slskdClient.createSearch(query, {
      shouldCancel,
      ...trackSearchWork(payload),
    });
    markQueryInFlight(query, id, payload);
    saveSearchIdStmt.run(id, job.id);
    return id;
  } catch (error) {
    clearQueryInFlight(query, pendingToken);
    throw error;
  }
}

// One step of a search: either one poll of the running slskd search, or the
// start of the next query. Results of finished queries live in the shared
// search cache. A query whose results expired or were lost to a restart is
// never searched again: with many tracks waiting their turn, results expire
// before a track reaches its last query, and searching them again would keep
// those tracks searching forever.
class SearchRun {
  readonly found: FoundFiles = new Map();
  readonly step: Step;
  readonly queries: string[];
  readonly readContext: () => ReturnType<typeof prepareSlskdSearchContext>;
  index: number;
  searchIds: string[];
  failure: string | undefined;

  constructor(step: Step, queries: string[], readContext: SearchRun["readContext"]) {
    this.step = { ...step, payload: { ...step.payload, searchQueries: queries } };
    this.queries = queries;
    this.readContext = readContext;
    this.index = Number(step.payload.searchQueryIndex || 0);
    this.searchIds = getPayloadSearchIds(step.payload);
    for (const query of queries.slice(0, this.index))
      addFiles(this.found, searchResults.get(query) ?? []);
  }

  isCancelled = () => !isPipelinePayloadActive(this.step.payload);

  next(fields: Partial<SlskdPayload>) {
    return {
      ...this.step.payload,
      searchQueryIndex: this.index,
      searchIds: this.searchIds,
      searchId: this.searchIds[0] ?? null,
      activeSearch: null,
      ...fields,
    };
  }

  async hasEnough(files = this.found) {
    const { resolvedTrack, searchOptions } = await this.readContext();
    return hasSlskdSearchCandidates([...files.values()], resolvedTrack, searchOptions);
  }

  async poll(active: ActiveSearch) {
    if (!this.queries.includes(active.query, this.index)) return null;
    return pollSearch(this.step.payload, active, {
      shouldCancel: this.isCancelled,
      earlyExitWhen: async (data) => {
        const files = slskdClient.flattenSearchResults(data);
        return files.length > 0 && this.hasEnough(addFiles(new Map(this.found), files));
      },
    });
  }

  // Returns the next step while the search runs, and nothing once it is over.
  async pollActive(active: ActiveSearch) {
    const polled = await this.poll(active);
    const cancelled = this.isCancelled();
    if (polled?.kind === "running" && !cancelled)
      return this.next({ activeSearch: polled.activeSearch, delaySeconds: polled.delaySeconds });
    forgetSearch(active);
    if (polled && cancelled) return;
    let deleted: boolean;
    if (polled?.kind === "done") {
      addFiles(this.found, searchResults.get(active.query) ?? []);
      if (this.queries[this.index] === active.query) this.index += 1;
      deleted = polled.deleted;
    } else {
      if (polled) this.neverStarted(active);
      deleted = await stopSearch(active.id);
    }
    if (deleted) this.searchIds = this.searchIds.filter((id) => id !== active.id);
  }

  neverStarted({ id, query }: ActiveSearch) {
    this.failure = `slskd didn't start the search within ${SLSKD_QUEUED_SEARCH_LIMIT_MS / 60000} minutes`;
    logger.warn("slskd", `${this.failure}; deleting it and moving to the next source`, {
      jobId: this.step.payload.jobId,
      searchId: id,
      query,
    });
  }

  // Starts the next query that is worth an slskd search. Returns nothing once
  // the files found are enough or no query is left.
  async startNext() {
    const { bypassQueries } = await this.readContext();
    while (!this.failure && this.index < this.queries.length && !(await this.hasEnough())) {
      const query = this.queries[this.index] ?? "";
      // A cached query costs no slskd search, so its hits are still worth having.
      const cached = searchResults.get(query);
      const plainResults = this.queries
        .slice(0, this.index)
        .filter((previous) => !bypassQueries.has(previous))
        .reduce((count, previous) => count + (searchResults.get(previous)?.length ?? 0), 0);
      if (!cached && shouldTryBypassQuery(query, bypassQueries, plainResults))
        return this.start(query);
      addFiles(this.found, cached ?? []);
      this.index += 1;
    }
  }

  async start(query: string) {
    const { payload, job } = this.step;
    if (isQueryInFlightByOther(query, payload))
      return this.next({ delaySeconds: IN_FLIGHT_WAIT_DELAY_SECONDS });
    try {
      const id = await createQuerySearch(payload, job, query, this.isCancelled);
      this.searchIds = [...this.searchIds, id];
      if (!this.isCancelled())
        return this.next({ activeSearch: { id, query, startedAt: Date.now() }, delaySeconds: 1 });
      clearQueryInFlight(query, id);
      await stopSearch(id);
    } catch (error) {
      if (!isSoulseekLoggedOutError(error)) throw error;
      const message = asAppError(error)?.message;
      return waitForSoulseekLogin({ ...this.step, payload: this.next({}) }, message);
    }
  }
}

async function handleSearch(step: Step) {
  const { job, payload } = step;
  if (!payload.searchQueries) {
    downloadTracker.setDownloading(job.id);
    downloadTracker.updateDownloadMetadata(job.id, { downloadSource: "slskd" });
    recordTrackJobSearching(downloadTracker.getJob(job.id));
  }
  let prepared: ReturnType<typeof prepareSlskdSearchContext> | null = null;
  const readContext = () => (prepared ??= prepareSlskdSearchContext(payload, job));
  const queries = payload.searchQueries ?? (await readContext()).queries;
  const run = new SearchRun(step, queries, readContext);
  const next =
    (payload.activeSearch && (await run.pollActive(payload.activeSearch))) ||
    (!run.isCancelled() && (await run.startNext()));
  if (next || run.isCancelled()) return next || null;
  const selection = {
    step: run.step,
    files: [...run.found.values()],
    failure: run.failure,
    context: await readContext(),
  };
  const candidates = selection.context.albumJobs
    ? await pickAlbumCandidates(selection)
    : await pickTrackCandidates(selection, run.index);
  if (!Array.isArray(candidates)) return candidates;
  return run.next({
    ...SEARCH_RESET,
    phase: "download",
    candidates,
    candidateIndex: 0,
    candidateRetryCounts: {},
  });
}

type Selection = {
  step: Step;
  files: SoulseekSearchItem[];
  failure: string | undefined;
  context: Awaited<ReturnType<typeof prepareSlskdSearchContext>>;
};

// A job can serve several playlists. A mismatched row must veto the credit,
// so keep it in the result with a null owner.
const videoOwners = db.prepare<
  [string, string, string, number, string],
  Pick<PlaylistsRow, "owner_user_id">
>(`
  SELECT DISTINCT p.owner_user_id
  FROM playlist_tracks t LEFT JOIN playlists p ON p.id = t.playlist_id
    AND t.source_is_video = 1 AND t.source_video_id = ?
    AND t.artist_name = ? AND t.track_name = ? AND t.duration_ms = ? AND t.duration_ms > 0
    AND t.library_track_id IS NULL AND t.artist_mbid IS NULL AND t.track_mbid IS NULL
    AND t.album_name IS NULL AND t.album_mbid IS NULL AND t.release_mbid IS NULL
  WHERE t.canonical_job_id = ?
`);

const libraryPerformers = db.prepare<
  [string],
  Pick<LibraryTracksRow, "artist_mbid"> & Pick<LibraryMediaFilesRow, "source">
>(`
  SELECT DISTINCT t.artist_mbid, f.source FROM library_tracks t
  JOIN library_media_files f ON f.track_id = t.id
  WHERE t.artist_name = ? COLLATE NOCASE AND f.available = 1
    AND coalesce(nullif(f.artist_tag, ''), t.artist_name) = t.artist_name COLLATE NOCASE
`);

function videoPerformer(job: SlskdJob) {
  if (!job.sourceVideoId || !job.artistName || !job.trackName || !job.durationMs) return null;
  const credit = youtubeVideoCredit(job.trackName, job.artistName);
  if (!credit) return null;
  const owners = videoOwners.all(
    job.sourceVideoId,
    job.artistName,
    job.trackName,
    job.durationMs,
    job.id,
  );
  if (
    !owners.length ||
    libraryPerformers.all(job.artistName).some((file) => file.source === "readonly")
  )
    return null;
  const known = libraryPerformers.all(credit.artistName);
  if (!known.some((file) => file.source === "readonly")) return null;
  const artists = [
    { artistName: credit.artistName },
    ...known.map(({ artist_mbid }) => ({ artistMbid: artist_mbid })),
  ];
  for (const { owner_user_id } of owners) {
    if (
      !owner_user_id ||
      filterBlockedArtistsForUser(owner_user_id, artists).length !== artists.length
    )
      return null;
  }
  return credit;
}

// Search and validate the same recording without changing the job's source credit.
function slskdTrackRequest(
  payload: SlskdPayload,
  job: SlskdJob,
  release: SlskdSearchOptions["manifest"],
) {
  const request = attemptTrackRequest(job, release, payload.track);
  if (
    release ||
    payload.albumGrab ||
    payload.manualSelection ||
    payload.upgrade ||
    job.playlistType !== "library" ||
    job.requestKind !== "track" ||
    job.requestGroupId ||
    request.manualReplacementSearch ||
    request.albumName ||
    [request.trackMbid, request.artistMbid, request.albumMbid, request.releaseMbid].some(Boolean)
  )
    return request;
  const credit = videoPerformer(job);
  return credit ? { ...request, ...credit, artistAliases: [] } : request;
}

async function prepareSlskdSearchContext(payload: SlskdPayload, job: SlskdJob) {
  const release = await attemptRelease(payload, job);
  const resolvedTrack = slskdTrackRequest(payload, job, release);
  const albumJobs = payload.albumGrab === true ? albumGrabJobs(payload) : null;
  const tiers = albumJobs
    ? buildAlbumSearchTiers({ ...resolvedTrack, compilation: release?.compilation === true })
    : buildTrackSearchTiers(resolvedTrack);
  const queries = payload.searchQueries || tiers.flatMap((tier) => tier.queries);
  const deniedSourceKeys = deniedAlbumSources([job, ...(albumJobs ?? [])], "slskd");
  const searchOptions = {
    deniedSourceKeys,
    ...buildSlskdRankingHistoryOptions(),
    qualityProfile: getQualityProfile(),
    currentTier: downloadTracker.getJob(payload.upgradeForJobId)?.qualityTier,
    upgrade: payload.upgrade === true,
    albumJobs,
    manifest: release,
  };
  const bypassQueries = new Set(collectBypassQueries(tiers));
  return { release, resolvedTrack, albumJobs, queries, bypassQueries, searchOptions };
}

function pickAlbumCandidates({ step, files, failure, context }: Selection) {
  const selection = selectAlbumFolders(files, context.searchOptions);
  if (selection.decision !== "selectable")
    return fail(step, failure ?? "No selectable Soulseek album folder");
  return selection.candidates.map((candidate) => ({
    raw: { user: candidate.group.user, files: candidate.files },
    resolvedAlbumName: step.job.albumName,
    score: candidate.fit,
    releaseVerified: true,
  }));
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
  release: Selection["context"]["release"],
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

async function pickTrackCandidates(
  { step, files, failure, context }: Selection,
  queryCount: number,
) {
  const { job, payload } = step;
  const { resolvedTrack, release, searchOptions } = context;
  const { deniedSourceKeys, qualityProfile, currentTier } = searchOptions;
  const evaluation = await buildSourceCandidates({
    source: "soulseek",
    results: files,
    request: resolvedTrack,
    options: searchOptions,
  });
  const rankQuality = createQualityRanker(qualityProfile, currentTier, payload.upgrade === true);
  const eligible = usableEvaluationEntries(evaluation).flatMap((entry) => {
    const { raw } = entry.candidate;
    const tierRank = rankQuality(raw);
    if (tierRank === null) return [];
    const decisionRank = DECISION_RANK[entry.decision];
    const queuePenalty = searchOptions.getUserQueuePenalty(raw.user);
    return [{ entry, tierRank, decisionRank, queuePenalty, key: `${raw.user}\0${raw.file}` }];
  });
  const pool = eligible.filter(
    ({ entry }) => !isDeniedSoulseekFile(entry.candidate.raw, deniedSourceKeys),
  );
  const releaseCopies = collectTiedReleaseCopies(pool, files, release, job);
  const candidates = selectRankedMatchAttempts(
    rankTrackCandidatePool(pool, releaseCopies),
    MAX_DOWNLOAD_CANDIDATES,
  );
  if (candidates.length > 0) return candidates;
  const counts = {
    queryCount,
    rawResultCount: files.length,
    rankedCount: evaluation.evaluations.length,
    eligibleCount: eligible.length,
  };
  logger.info("slskd", "No slskd download candidates after search", {
    jobId: job.id,
    artistName: job.artistName,
    trackName: job.trackName,
    ...counts,
  });
  const reason = formatNoSuitableResultsReason(
    "No suitable slskd search results",
    evaluation,
    resolvedTrack.durationMs,
    (entry) => !isDeniedSoulseekFile(entry.candidate.raw, deniedSourceKeys),
  );
  return fail(step, failure ?? reason, counts);
}

const submitted = {
  phase: "poll",
  deadlineAt: null,
  finalizeWaits: null,
  pollAttempts: 0,
};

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
async function requestFiles({ payload, job }: Step, username: string, files: SlskdAlbumFile[]) {
  const last = downloadTracker.getJob(files[0]?.jobId ?? job.id);
  const asked = last?.remoteUsername === username && last.remoteFilename === files[0]?.file;
  for (const { jobId, file } of files) saveTransfer(jobId ?? job.id, username, file);
  const known = asked
    ? (await slskdClient.listDownloads().catch(() => [])).filter(
        (transfer) =>
          transfer.username === username &&
          readTransferId(transfer) !== payload.replacedTransfer &&
          classifyTransferState(transfer) !== "failed",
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

function enqueueAlbumTransfers(step: Step, username: string, files: SlskdAlbumFile[]) {
  const { payload, job } = step;
  return withPipelineCommitLock(payload, async () => {
    const requested = await requestFiles(step, username, files);
    const transfers = requested.filter((transfer) => transfer !== undefined);
    if (transfers.length !== files.length || !transfers.every(readTransferId)) {
      for (const transfer of transfers) await removeTransfer(transfer, username);
      throw new Error("slskd did not return a transfer ID for every album file");
    }
    saveTransfer(job.id, username, files[0]?.file, readTransferId(transfers[0]));
    for (const [index, { jobId, file }] of files.entries()) {
      if (jobId) saveTransfer(jobId, username, file, readTransferId(transfers[index]));
    }
    return transfers;
  });
}

const nextFolderOrFail = (step: Step, reason: string) =>
  continueAlbumGrab(step.payload, ALBUM_TRANSFER_RESET) || fail(step, reason);
const candidateAt = ({ candidates, candidateIndex }: SlskdPayload) =>
  candidates?.[Number(candidateIndex || 0)];

async function handleAlbumDownload(step: Step) {
  const { payload } = step;
  const candidate = candidateAt(payload);
  const username = candidate?.raw.user;
  const activeJobIds = new Set(albumGrabJobs(payload).map(({ id }) => id));
  const files = candidate?.raw.files?.filter(({ jobId }) => !jobId || activeJobIds.has(jobId));
  if (!username || !files?.length)
    return nextFolderOrFail(step, "No Soulseek album files available");
  const eventOffset = await readCurrentEventOffset();
  try {
    const submission = await enqueueAlbumTransfers(step, username, files);
    if (submission.cancelled || !isPipelinePayloadActive(payload)) return null;
    const downloading = { ...candidate, raw: { ...candidate.raw, files } };
    const albumTransfers = submission.result;
    return { ...payload, ...submitted, candidate: downloading, albumTransfers, eventOffset };
  } catch (error) {
    return isSoulseekLoggedOutError(error)
      ? waitForSoulseekLogin(step, asAppError(error)?.message)
      : nextFolderOrFail(step, safeLogDiagnostic(error));
  }
}

function enqueueTrackTransfer(step: Step, username: string, file: SlskdAlbumFile) {
  const { payload, job } = step;
  return withPipelineCommitLock(payload, async () => {
    const [transfer] = await requestFiles(step, username, [{ file: file.file, size: file.size }]);
    const id = readTransferId(transfer);
    const user = String(transfer?.username || username).trim();
    if (id) saveTransfer(job.id, user, file.file, id);
    return id ? { id, username: user } : null;
  });
}

function failedSubmission(step: Step, candidate: SlskdCandidate, error: unknown) {
  const { payload, job } = step;
  const message = asAppError(error)?.message || String(error);
  if (isSoulseekLoggedOutError(error)) return waitForSoulseekLogin(step, message);
  const cleaned = getPayloadSearchIds(payload).length === 0;
  recordOutcome(step, "enqueue_failed", message, { candidate, cleaned });
  logger.info("slskd", "slskd batch enqueue failed for candidate", {
    jobId: job.id,
    username: candidate.raw.user,
    file: candidate.raw.file,
    candidateIndex: payload.candidateIndex ?? 0,
    error: message,
  });
  return hasNextCandidate(payload) ? buildNextCandidatePayload(payload) : fail(step, message);
}

async function handleDownload(step: Step) {
  const { payload, job } = step;
  recordTrackJobDownloading(job);
  if (payload.albumGrab === true) return handleAlbumDownload(step);
  const candidate = candidateAt(payload);
  const username = candidate?.raw.user;
  if (!username || !candidate.raw.file) return fail(step, "No download candidate available");
  const eventOffset = payload.eventOffset ?? (await readCurrentEventOffset());
  try {
    const submission = await enqueueTrackTransfer(step, username, candidate.raw);
    if (submission.cancelled || !isPipelinePayloadActive(payload)) return null;
    const legacyTransfer = submission.result;
    return { ...payload, ...submitted, legacyTransfer, candidate, eventOffset };
  } catch (error) {
    return failedSubmission(step, candidate, error);
  }
}

// slskd re-requests a queued file now and then, which cycles its state
// through "Requested" and back without anything moving, so only the outcome,
// the bytes, and the queue position count as progress.
const readTransferProgress = (transfer: SlskdTransfer | null | undefined) =>
  transfer
    ? [
        classifyTransferState(transfer),
        transfer.bytesTransferred ?? "",
        transfer.placeInQueue ?? "",
      ].join("|")
    : "missing";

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

const isQueuedUntouched = (transfer: SlskdTransfer | null) =>
  /queued/i.test(transfer?.state || "") && !Number(transfer?.bytesTransferred);

const isPending = (transfer: SlskdTransfer | null) => classifyTransferState(transfer) === "pending";

// What a poll decides from the transfers it sees: the progress it records,
// the album's tail, and the first moment a window runs out. A parked poll and
// the poll that runs in its place both read it. A transfer times out only when
// nothing about it moves for a while, so a slow upload or a moving remote
// queue keeps going.
function transferWindow(payload: SlskdPayload, transfers: (SlskdTransfer | null)[], now: number) {
  const album = payload.albumGrab === true;
  const lastProgress = transfers.map(readTransferProgress).join(",");
  const lastProgressAt =
    (lastProgress === payload.lastProgress && Number(payload.lastProgressAt)) || now;
  // A folder whose files all still wait untouched in the uploader's queue
  // gets 10 minutes, as a single file does, before the next folder.
  const queued = transfers.every(isQueuedUntouched) && (album || hasNextCandidate(payload));
  const tailWindow = album ? albumTailWindow(transfers) : null;
  const tailSince = tailWindow ? Number(payload.tailSince) || now : null;
  const deadline = Math.min(
    lastProgressAt + STALLED_TRANSFER_MS,
    queued ? lastProgressAt + QUEUED_TRANSFER_MS : Infinity,
    tailSince && tailWindow ? tailSince + tailWindow : Infinity,
  );
  const progress = transferPercent(transfers);
  return {
    patch: { lastProgress, lastProgressAt, progress, tailSince },
    runAt: deadline + 1,
    stalled: now - lastProgressAt > STALLED_TRANSFER_MS,
    timedOut: now > deadline,
  };
}

function toCompactTransfer(transfer: SlskdTransfer): SlskdTransfer & JsonObject {
  const { id, username, filename, state, exception, size, bytesTransferred, placeInQueue } =
    transfer;
  return {
    id,
    ...(username !== undefined && { username }),
    ...(filename !== undefined && { filename }),
    ...(state !== undefined && { state }),
    ...(exception !== undefined && { exception }),
    ...(size !== undefined && { size }),
    ...(bytesTransferred !== undefined && { bytesTransferred }),
    ...(placeInQueue !== undefined && { placeInQueue }),
  };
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

type SlskdSweepObservation =
  | {
      kind: "wait";
      checkEvents: boolean;
      patch: ReturnType<typeof transferWindow>["patch"];
      runAt: number;
    }
  | { kind: "wake"; patch?: { sweptTransfers: (SlskdTransfer & JsonObject)[] } };

const transferRefs = (payload: SlskdPayload) =>
  payload.albumGrab === true ? (payload.albumTransfers ?? []) : [payload.legacyTransfer];

export function observeSlskdPoll(
  payload: SlskdPayload,
  listed: ReadonlyMap<string, SlskdTransfer>,
  now: number,
): SlskdSweepObservation {
  const ids = transferRefs(payload).map(readTransferId);
  const transfers = ids.flatMap((id) => listed.get(id) ?? []);
  if (transfers.length < ids.length) return { kind: "wake" };
  if (!transfers.some(isPending)) {
    return { kind: "wake", patch: { sweptTransfers: transfers.map(toCompactTransfer) } };
  }
  const { patch, runAt, timedOut } = transferWindow(payload, transfers, now);
  if (timedOut) return { kind: "wake" };
  const checkedAt = Math.max(patch.lastProgressAt, payload.eventCheckedAt ?? 0);
  const checkEvents = payload.albumGrab !== true && now - checkedAt >= STALE_EVENT_CHECK_MS;
  return { kind: "wait", checkEvents, patch, runAt };
}

const watchesTransfers = (payload: SlskdPayload) =>
  transferRefs(payload).length > 0 &&
  transferRefs(payload).every(readTransferId) &&
  (payload.albumGrab === true || Boolean(payload.legacyTransfer?.username));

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
  const pending = transfers.filter(isPending);
  const tail = pending.length > 0 && pending.length < transfers.length;
  if (!tail || !pending.every(Boolean)) return null;
  return pending.every(isQueuedUntouched) ? QUEUED_TRANSFER_MS : TAIL_ALBUM_TRANSFER_MS;
}

// The transfers a sweep saw settle, when it saw all of them.
function sweptTransfers(payload: SlskdPayload) {
  const refs = transferRefs(payload);
  const swept = refs.map(
    (ref) =>
      payload.sweptTransfers?.find(
        (transfer) => readTransferId(ref) && transfer.id === readTransferId(ref),
      ) ?? null,
  );
  return swept.length > 0 && !swept.some(isPending) ? swept : null;
}

const waitForTransfers = (
  payload: SlskdPayload,
  { patch, runAt }: ReturnType<typeof transferWindow>,
) => ({ ...payload, ...patch, delaySeconds: POLL_DELAY_SECONDS, deadlineAt: runAt });

async function pollAlbum(payload: SlskdPayload, swept: (SlskdTransfer | null)[] | null) {
  const username = payload.candidate?.raw.user;
  const previous = payload.albumTransfers || [];
  const transfers =
    swept ??
    (await Promise.all(
      previous.map((transfer) =>
        slskdClient.getTransfer(username, readTransferId(transfer)).catch(() => null),
      ),
    ));
  if (transfers.some(isPending)) {
    const window = transferWindow(payload, transfers, Date.now());
    if (!window.timedOut) return waitForTransfers(payload, window);
    // Keep the files that finished. The album attempt continues for the rest.
    for (const [index, transfer] of transfers.entries())
      transfers[index] = transfer ?? previous[index] ?? null;
    await Promise.all(
      transfers.filter(isPending).map((transfer) => removeTransfer(transfer, username)),
    );
  }
  return { ...payload, phase: "finalize", albumTransfers: transfers };
}

async function endFailedTransfer(step: Step, transfer: SlskdTransfer | null) {
  const { payload } = step;
  const removed = await removeTransfer(transfer, transferUser(payload, transfer));
  const reason = describeTransferFailure(transfer);
  const waiting = await waitToRetryAfterLogin(step, reason);
  if (waiting) return waiting;
  const details = { transfer, cleaned: removed && getPayloadSearchIds(payload).length === 0 };
  // A rejection, such as a ban or a file no longer shared, fails again on
  // a retry, so the next user is tried at once.
  if (!/rejected/i.test(transfer?.state || ""))
    return retryOrNext(step, "transfer_failed", reason, details);
  recordOutcome(step, "transfer_failed", reason, details);
  return nextOrFail(step, reason);
}

async function endStalledTransfer(step: Step, transfer: SlskdTransfer | null, stalled: boolean) {
  const { payload } = step;
  const ref = transfer ?? payload.legacyTransfer;
  const removed = await removeTransfer(ref, transferUser(payload, ref));
  const waiting = await waitToRetryAfterLogin(step, "slskd transfer stalled");
  if (waiting) return waiting;
  const reason = stalled
    ? "slskd transfer stalled"
    : "slskd transfer stayed in the uploader's queue";
  recordOutcome(step, "transfer_timeout", reason, {
    transfer,
    transferId: payload.legacyTransfer?.id,
    cleaned: removed && getPayloadSearchIds(payload).length === 0,
  });
  return nextOrFail(step, "slskd transfer stalled");
}

async function handlePoll(step: Step) {
  const swept = sweptTransfers(step.payload);
  const pollAttempts = Number(step.payload.pollAttempts || 0) + 1;
  const payload = { ...step.payload, pollAttempts, sweptTransfers: null };
  if (payload.albumGrab === true) return pollAlbum(payload, swept);
  const seen = swept?.[0] ?? null;
  const next = { ...step, payload };
  return classifyTransferState(seen) === "failed"
    ? endFailedTransfer(next, seen)
    : pollTrack(next, seen);
}

async function pollTrack(step: Step, seen: SlskdTransfer | null) {
  const events = await pollSlskdEventsForCandidate(step.payload).catch(() => null);
  const payload = { ...step.payload, ...events };
  if (events?.eventScan) return { ...payload, sweptTransfers: seen && [seen], delaySeconds: 1 };
  const finalize = { ...payload, phase: "finalize", candidate: getPayloadCandidate(payload) };
  if (events?.batch) return finalize;

  const transfer = seen ?? (await readTransfer(payload.legacyTransfer));
  const state = classifyTransferState(transfer);
  if (state === "failed") return endFailedTransfer({ ...step, payload }, transfer);
  if (state === "success") {
    const batch = { transfers: transfer ? [transfer] : [] };
    return { ...finalize, batch, delaySeconds: POLL_DELAY_SECONDS };
  }
  const window = transferWindow(payload, [transfer], Date.now());
  return window.timedOut
    ? endStalledTransfer({ ...step, payload }, transfer, window.stalled)
    : waitForTransfers(payload, window);
}

const readTransfer = async (ref: SlskdPayload["legacyTransfer"]) =>
  ref?.id && ref.username ? slskdClient.getTransfer(ref.username, ref.id) : null;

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
  const target = joinUnderRoot(
    resolveDownloadRoot(),
    destination,
    buildTrackFileName(job, extension || ".mp3"),
  );
  const stat = await fs.stat(target).catch(() => null);
  return stat?.isFile() && stat.size > 0 && stat.mtimeMs >= Number(job.createdAt) ? target : null;
}

const isLastFinalizeLook = (slskdRoot: string | null | undefined, payload: SlskdPayload) =>
  !slskdRoot || Number(payload.finalizeWaits || 0) >= MAX_FINALIZE_WAITS;

const waitForFile = (payload: SlskdPayload) => ({
  ...payload,
  finalizeWaits: Number(payload.finalizeWaits || 0) + 1,
  delaySeconds: FINALIZE_WAIT_DELAY_SECONDS,
});

async function blameAlbumPeer({ payload, job }: Step) {
  const failed = (payload.albumTransfers || []).flatMap((transfer, index) =>
    classifyTransferState(transfer) === "failed" && !/cancel/i.test(transfer?.state || "")
      ? [{ transfer, remote: payload.candidate?.raw.files?.[index] }]
      : [],
  );
  if (failed.length === 0 || (await isLoggedOut({ force: true }))) return [];
  return failed.map(({ transfer, remote }) =>
    recordOutcome(
      { payload, job: downloadTracker.getJob(remote?.jobId) || job },
      "transfer_failed",
      describeTransferFailure(transfer),
      { transfer, candidate: { raw: { user: payload.candidate?.raw.user, file: remote?.file } } },
    ),
  );
}

// Looks for a finished transfer's file that is not at an expected path yet.
// Undefined means slskd may still be moving it.
async function locateMissingAlbumFile(
  remote: SlskdAlbumFile | undefined,
  lastLook: boolean,
  scan: () => Promise<string | null>,
) {
  const owner = downloadTracker.getJob(remote?.jobId);
  // A finished track's file was already moved out, so it is not searched for.
  if (owner && !["pending", "downloading"].includes(owner.status)) return { file: null };
  if (!lastLook) return;
  const moved =
    owner && (await findImportedTrackFile(owner, downloadDestinationForJob(owner), remote?.file));
  return moved ? { file: moved, imported: true } : { file: await scan() };
}

// The files of the album's finished transfers, or null while slskd may still
// be moving one. `imported` holds those an earlier finalize already filed.
async function collectAlbumFiles(payload: SlskdPayload, folders: DownloadFolders) {
  const lastLook = isLastFinalizeLook(folders.slskdRoot, payload);
  const files = new Map<string, { imported: boolean }>();
  const directories = new Map<string, string>();
  for (const [index, transfer] of (payload.albumTransfers || []).entries()) {
    if (classifyTransferState(transfer) !== "success") continue;
    const remote = payload.candidate?.raw.files?.[index];
    const remoteDir = path.posix.dirname(normalizeRemotePath(remote?.file));
    const locate = (scan: boolean) =>
      locateCompletedDownload(folders.slskdRoot, folders.playlistRoot, remote?.file, {
        expectedSizeBytes: Number(remote?.size || 0),
        transfer,
        localFilename: payload.albumFilenames?.[readTransferId(transfer)],
        hintDir: directories.get(remoteDir),
        scan,
      });
    const expected = await locate(false);
    const local = expected
      ? { file: expected }
      : await locateMissingAlbumFile(remote, lastLook, () => locate(true));
    if (!local) return null;
    if (!local.file) continue;
    const imported = "imported" in local;
    if (!imported) directories.set(remoteDir, path.dirname(local.file));
    files.set(local.file, { imported });
  }
  return files;
}

async function readAlbumFilenames(payload: SlskdPayload) {
  const albumFilenames = { ...payload.albumFilenames };
  const wanted = new Set(
    (payload.albumTransfers ?? [])
      .filter((transfer) => classifyTransferState(transfer) === "success")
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

async function handleAlbumFinalize(step: Step) {
  const { job } = step;
  const events = await readAlbumFilenames(step.payload).catch(() => null);
  const payload = { ...step.payload, ...events };
  if (events?.eventScan) return { ...payload, delaySeconds: 1 };
  const folders = await downloadFolders();
  const files = await collectAlbumFiles(payload, folders);
  if (!files) return waitForFile(payload);
  const historyRowIds = await blameAlbumPeer({ ...step, payload });
  const next = await finishAlbumGrab(step.payload, {
    filePaths: [...files.keys()],
    source: "soulseek",
    album: job.albumName,
    resetFields: ALBUM_TRANSFER_RESET,
  });
  // A file the album did not import, because it failed its check or no
  // track needed it, and the folders the imports emptied would otherwise
  // stay in slskd's download folder. Files already in the Library stay.
  for (const [sourcePath, { imported }] of files) {
    if (!imported) await cleanupRejectedDownload({ sourcePath, ...folders });
  }
  await cleanupRunArtifacts(payload, payload.albumTransfers ?? [], historyRowIds);
  return next;
}

type Validation = Awaited<ReturnType<typeof validateDownloadedTrackFile>>;

async function rejectFile(
  step: Step,
  file: DownloadedFile & { transfer: SlskdTransfer | null },
  validation: Validation,
) {
  const { payload, job } = step;
  const { sourcePath, transfer, username } = file;
  const candidate = getPayloadCandidate(payload);
  const remoteFile = candidate?.raw.file;
  const details = { transfer, sourcePath, validation };
  logger.info("slskd", "slskd download validation failed", {
    jobId: job.id,
    artistName: job.artistName,
    trackName: job.trackName,
    candidateIndex: payload.candidateIndex,
    decision: candidate?.evaluation?.decision,
    expectedDurationMs: job.durationMs,
    actualDurationMs: validation.actualDurationMs,
    reason: validation.reason,
    remoteFile,
    sourcePath,
  });
  if (validation.blocked && !payload.heldForReview) {
    recordOutcome(step, "held_for_review", validation.reason || "Held for review", details);
    const heldForReview = holdForReview(job, {
      source: "slskd",
      sourcePath,
      reason: validation.reason,
      username,
      transferId: readTransferId(transfer),
    });
    return nextOrFail({ ...step, payload: { ...payload, heldForReview } }, heldForReview.reason);
  }
  const reason = validation.reason || "Download validation failed";
  const historyRowId = recordOutcome(step, "validation_failed", reason, details);
  downloadTracker.recordDeniedSource(job.id, "slskd", `${username}\0${remoteFile}`);
  const cleaned = await cleanupRejectedDownload(file);
  if (cleaned && getPayloadSearchIds(payload).length === 0)
    markSlskdHistoryRowCleaned(historyRowId);
  return nextOrFail(step, reason);
}

// The whole folder is searched only on the last look, after the Library.
async function locateTrackFile(
  { payload, job }: Step,
  { slskdRoot, playlistRoot }: DownloadFolders,
  transfer: SlskdTransfer | null,
) {
  const { file, size } = getPayloadCandidate(payload)?.raw ?? {};
  const locate = (scan: boolean) =>
    locateCompletedDownload(slskdRoot, playlistRoot, file, {
      expectedSizeBytes: Number(size || 0),
      transfer,
      localFilename: payload.batch?.localFilename,
      scan,
    });
  const found = await locate(false);
  if (found || !isLastFinalizeLook(slskdRoot, payload)) return found;
  const destination = String(payload.destination || "").trim();
  return (await findImportedTrackFile(job, destination, file)) ?? locate(true);
}

function missingFile(
  step: Step,
  slskdRoot: string | null | undefined,
  transfer: SlskdTransfer | null,
) {
  const { payload } = step;
  if (!isLastFinalizeLook(slskdRoot, payload)) return waitForFile(payload);
  const [expected] = predictSlskdLocalPathCandidates(
    slskdRoot,
    getPayloadCandidate(payload)?.raw.file,
  );
  const reason = slskdRoot
    ? `Downloaded file missing: ${expected ?? ""}`
    : "Aurral doesn't know slskd's download folder. Check slskd under Settings → Status → Storage.";
  return retryOrNext(step, "missing_file", reason, { transfer });
}

async function handleFinalize(step: Step) {
  const { payload, job } = step;
  if (payload.albumGrab === true) return handleAlbumFinalize(step);
  const folders = await downloadFolders();
  const candidate = getPayloadCandidate(payload);
  const transfer = payload.batch?.transfers?.[0] ?? null;
  const sourcePath = await locateTrackFile(step, folders, transfer);
  if (!sourcePath) return missingFile(step, folders.slskdRoot, transfer);
  const file = { ...folders, sourcePath, transfer, username: candidate?.raw.user };
  const { request, validation } = await validateTrackFile(step, sourcePath);
  if (!isPipelinePayloadActive(payload)) {
    await cleanupRejectedDownload(file);
    return null;
  }
  if (!validation.valid) return rejectFile(step, file, validation);
  return deferForInactiveOwner(payload, job) ?? importTrackFile(step, file, request, validation);
}

async function validateTrackFile({ payload, job }: Step, filePath: string) {
  const candidate = getPayloadCandidate(payload);
  const request = {
    ...slskdTrackRequest(payload, job, await attemptRelease(payload, job)),
    upgradeForJobId: payload.upgradeForJobId || null,
  };
  const validation = await validateDownloadedTrackFile({
    request,
    candidate: candidate?.candidate || candidate,
    filePath,
    source: "soulseek",
    options: {
      strict: candidate?.evaluation?.decision !== "accept",
      manualSelection: payload.manualSelection === true,
    },
  });
  return { request, validation };
}

async function importTrackFile(
  step: Step,
  file: DownloadedFile & { transfer: SlskdTransfer | null },
  request: Parameters<typeof writeImportedFileMetadata>[1],
  validation: Validation,
) {
  const { payload, job } = step;
  const { sourcePath, transfer, slskdRoot, playlistRoot } = file;
  const committed = await withPipelineCommitLock(payload, async () => {
    recordTrackJobMoving(job);
    const finalPath = await commitDownloadedFile(
      sourcePath,
      path.join(
        joinUnderRoot(playlistRoot, String(payload.destination || "").trim()),
        buildTrackFileName(job, path.extname(sourcePath).toLowerCase() || ".mp3"),
      ),
      { job },
    );
    await writeImportedFileMetadata(finalPath, request, { source: "slskd", jobId: job.id });
    await removeEmptyFolders(path.dirname(sourcePath), slskdRoot);
    const details = { transfer, sourcePath, finalPath, validation };
    const historyRowId = recordOutcome(step, "success", null, details);
    return finalizePipelineJobSuccess({
      downloadTracker,
      job,
      committedFinalPath: finalPath,
      album: getPayloadCandidate(payload)?.resolvedAlbumName,
      quality: validation.quality,
      onSuccess: () => cleanupRunArtifacts(payload, [transfer], [historyRowId]),
    });
  });
  if (committed.cancelled) await cleanupRejectedDownload(file);
  return committed.result;
}

export async function discardSlskdSearch({
  activeSearch,
}: Pick<SlskdPayload, "jobId" | "activeSearch">) {
  if (!activeSearch?.id || !slskdClient.isConfigured()) return;
  forgetSearch(activeSearch);
  await stopSearch(activeSearch.id);
}

// The running search and queued transfers of a payload dropped before its
// step finished with them.
export async function discardSlskdWork(payload: SlskdPayload) {
  if (!slskdClient.isConfigured()) return;
  await discardSlskdSearch(payload);
  for (const transfer of [...(payload.albumTransfers || []), payload.legacyTransfer])
    await removeTransfer(transfer, transferUser(payload, transfer));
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
    ...(await downloadFolders()),
    transfer: transferId ? { id: String(transferId) } : null,
    username,
  });
}

const PHASES = {
  search: handleSearch,
  download: handleDownload,
  poll: handlePoll,
  finalize: handleFinalize,
};

export async function processSlskdPipelinePayload(payload: SlskdPayload, helpers: SlskdHelpers) {
  const { phase } = payload;
  if (!isOwnKey(PHASES, phase)) throw new Error(`Unknown pipeline phase: ${phase}`);
  const job = downloadTracker.getJob(payload.jobId);
  if (!job || job.status === "failed" || job.status === "done") return null;
  if (payload.soulseekLoggedOutSince && (phase === "search" || phase === "download")) {
    if (await isLoggedOut()) return waitForSoulseekLogin({ payload, job, helpers });
    payload = { ...payload, soulseekLoggedOutSince: null };
    if (phase === "search") recordTrackJobSearching(job);
  }
  return PHASES[phase]({ payload, job, helpers });
}
