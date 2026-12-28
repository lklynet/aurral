import path from "node:path";
import * as v from "valibot";
import { asAppError } from "../../lib/errors.ts";
import { db, dbHelpers } from "../config/db-sqlite.ts";
import { dbOps } from "../db/helpers/index.ts";
import {
  isDownloadOwnerProcess,
  requestDownloadOwner,
} from "./downloadJobs/downloadOwnerClient.ts";
import { flushLibraryDownloadsChanged } from "./downloadJobs/libraryDownloadsChanged.ts";
import { parseJobPayload } from "./jobs/queue.ts";
import { refreshQueryStatistics } from "./databaseCompaction.ts";
import { libraryScanQueue } from "./jobs/queues.ts";
import { createJobWorker, registerShutdownHandler } from "./jobs/worker.ts";
import { resolveLibraryScanChangedPaths, type LibraryScanRequest } from "./libraryScanRequest.ts";
import type { LibraryMediaFilesRow, SettingsRow } from "../db/rows.ts";
import { resolveDownloadRoot } from "./downloadPaths.ts";
import { readOnlyFolderPaths } from "./libraryFolders.ts";
import { scheduleReleaseMetadataRefresh } from "./releaseMetadataSync.ts";
import { logger, safeLogDiagnostic } from "./logger.ts";
import { websocketService } from "./websocketService.ts";
import { readyQueueTracksForPaths } from "./queueTracks.ts";
import { createLibraryScanProgress, readLibraryScanProgress } from "./libraryScanProgress.ts";
import type { ChangedFiles } from "./libraryFileScanner.ts";
import { unknownList } from "../../lib/unknownList.ts";

const LIBRARY_SCAN_REGISTRY_KEY = "pendingLibraryScanJob";
const MAX_CHANGED_PATHS = 4096;
const scanRegistryValueStmt = db.prepare<[string], Pick<SettingsRow, "value">>(
  "SELECT value FROM settings WHERE key = ?",
);

export const scanRegistrySchema = v.looseObject({
  jobId: v.nullish(v.number()),
  includeReadOnly: v.optional(v.boolean()),
  force: v.optional(v.boolean()),
  changedPaths: v.nullish(v.array(v.string())),
  inFlightActive: v.optional(v.boolean()),
  inFlightPaths: v.nullish(v.array(v.string())),
  fullRescanPending: v.optional(v.boolean()),
});

type ScanRegistry = v.InferOutput<typeof scanRegistrySchema>;
const insertScanRegistryStmt = db.prepare(
  "INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO NOTHING",
);
const updateScanRegistryStmt = db.prepare(
  "UPDATE settings SET value = ? WHERE key = ? AND value = ?",
);

function getScanRegistrySnapshot(): { value: string | null; registry: ScanRegistry } {
  const value = scanRegistryValueStmt.get(LIBRARY_SCAN_REGISTRY_KEY)?.value ?? null;
  return {
    value,
    registry: dbHelpers.readJSON(scanRegistrySchema, value, LIBRARY_SCAN_REGISTRY_KEY) ?? {},
  };
}

function getScanRegistry() {
  return getScanRegistrySnapshot().registry;
}

function setScanRegistry(registry: ScanRegistry) {
  dbOps.setJSONSetting(LIBRARY_SCAN_REGISTRY_KEY, registry);
}

function setScanRegistryIfUnchanged(
  snapshot: ReturnType<typeof getScanRegistrySnapshot>,
  registry: ScanRegistry,
) {
  const value = dbHelpers.stringifyJSON(registry);
  return snapshot.value === null
    ? insertScanRegistryStmt.run(LIBRARY_SCAN_REGISTRY_KEY, value).changes === 1
    : updateScanRegistryStmt.run(value, LIBRARY_SCAN_REGISTRY_KEY, snapshot.value).changes === 1;
}

function withoutScheduledScan(registry: ScanRegistry) {
  const nextRegistry: ScanRegistry = { ...registry };
  for (const key of [
    "jobId",
    "includeReadOnly",
    "force",
    "changedPaths",
    "inFlightActive",
    "inFlightPaths",
    "fullRescanPending",
  ] as const) {
    delete nextRegistry[key];
  }
  return nextRegistry;
}

function normalizeJobId(value: unknown) {
  const jobId = Number(value);
  return Number.isSafeInteger(jobId) && jobId > 0 ? jobId : null;
}

function normalizeChangedPaths(paths: unknown) {
  if (!Array.isArray(paths)) return null;
  const normalized = [
    ...new Set(
      paths
        .map((value) => String(value || "").trim())
        .filter(Boolean)
        .map((value) => path.resolve(value)),
    ),
  ];
  return normalized.length > MAX_CHANGED_PATHS ? null : normalized;
}

export const libraryScanSchema = v.looseObject({
  force: v.optional(v.boolean()),
  includeReadOnly: v.optional(v.boolean()),
  changedPaths: v.nullish(v.array(v.string())),
});

function readScanRequest(payload: unknown) {
  const request = v.is(libraryScanSchema, payload) ? payload : {};
  return {
    includeReadOnly: request.includeReadOnly === true,
    force: request.force === true,
    changedPaths: request.changedPaths ?? undefined,
  };
}

function copyRegistryKey<K extends keyof ScanRegistry>(
  from: ScanRegistry,
  to: ScanRegistry,
  key: K,
) {
  if (key in from) to[key] = from[key];
}

function mergeChangedPaths(left: unknown, right: unknown) {
  return normalizeChangedPaths([...unknownList(left), ...unknownList(right)]);
}

function hasLiveScanJob(jobId: number) {
  const job = libraryScanQueue.getJob(jobId);
  return !job?.cancel_requested && (job?.state === "pending" || job?.state === "running");
}

// attemptFrom is the last scan run before the current attempt began, so a scan
// out of attempts can tell whether its last one read anything. fullRescanFrom
// is the last scan run before an unfinished full rescan began. Both outlive the
// registry, which a scan that fails for good clears, so the next full rescan
// resumes where that one stopped.
const LIBRARY_SCAN_RESUME_KEY = "libraryScanResume";
const scanResumeSchema = v.object({
  attemptFrom: v.optional(v.number()),
  fullRescanFrom: v.optional(v.number()),
});
const getScanResume = () => dbOps.getJSONSetting(LIBRARY_SCAN_RESUME_KEY, scanResumeSchema) ?? {};
const anyFileReadSinceStmt = db
  .prepare<[number, number], number>(
    `SELECT EXISTS (SELECT 1 FROM library_media_files
                    WHERE last_seen_scan_id > ? AND source IN ('aurral', 'readonly', 'flow'))
       OR EXISTS (SELECT 1 FROM library_scan_reads WHERE scan_id > ?)`,
  )
  .pluck();
const anyLibraryFileReadSince = (scanId: number) => anyFileReadSinceStmt.get(scanId, scanId) === 1;
const forgetScanReadsStmt = db.prepare("DELETE FROM library_scan_reads");
const forgetLibraryScanReads = () => forgetScanReadsStmt.run();
const latestScanRunStmt = db
  .prepare<[], number | null>("SELECT MAX(id) FROM library_scan_runs")
  .pluck();

// Each scan tidies the whole Library once, however many files changed. Songs that
// arrive one after another share a scan, and the first is still scanned at once.
const CHANGED_FILES_SCAN_GAP_MS = 1000;
const lastScanCompletedStmt = db
  .prepare<[], number | null>("SELECT completed_at FROM library_scan_runs ORDER BY id DESC LIMIT 1")
  .pluck();

export function getScheduledLibraryScanJobId() {
  return normalizeJobId(getScanRegistry().jobId);
}

export function hasCompletedLibraryScan(
  source: string | null = null,
  rootPath: string | null = null,
) {
  return Boolean(
    db
      .prepare<[string | null, string | null, string | null, string | null]>(
        `SELECT 1 FROM library_scan_runs WHERE status = 'complete'
         AND (? IS NULL OR source = ?) AND (? IS NULL OR root_path = ?) LIMIT 1`,
      )
      .get(source, source, rootPath, rootPath),
  );
}

export function clearScheduledLibraryScan(jobId: number | null = null) {
  let cleared = false;
  while (!cleared) {
    const snapshot = getScanRegistrySnapshot();
    const registry = snapshot.registry;
    if (!("jobId" in registry)) return;
    if (jobId != null && Number(registry.jobId) !== Number(jobId)) return;
    cleared = setScanRegistryIfUnchanged(snapshot, withoutScheduledScan(registry));
  }
}

export function scheduleLibraryScan(options: LibraryScanRequest = {}) {
  return registerLibraryScan(options);
}

function applyPendingScanRequest(
  nextRegistry: ScanRegistry,
  inFlightActive: boolean,
  fullScanRequested: boolean,
  requestedPaths: string[] | null,
) {
  if (inFlightActive) {
    if (fullScanRequested) {
      nextRegistry.changedPaths = [];
      nextRegistry.fullRescanPending = true;
      return;
    }
    if (nextRegistry.fullRescanPending === true) return;
    const mergedPaths = mergeChangedPaths(nextRegistry.changedPaths, requestedPaths);
    if (mergedPaths === null) {
      nextRegistry.changedPaths = [];
      nextRegistry.fullRescanPending = true;
    } else {
      nextRegistry.changedPaths = mergedPaths;
    }
    return;
  }
  if (fullScanRequested) {
    delete nextRegistry.changedPaths;
    return;
  }
  if (!Array.isArray(nextRegistry.changedPaths)) return;
  const mergedPaths = mergeChangedPaths(nextRegistry.changedPaths, requestedPaths);
  if (mergedPaths === null) delete nextRegistry.changedPaths;
  else nextRegistry.changedPaths = mergedPaths;
}

function mergeRequestIntoLiveScan(
  existingJobId: number,
  options: {
    force: boolean;
    includeReadOnly: boolean;
    fullScanRequested: boolean;
    requestedPaths: string[] | null;
  },
) {
  return db
    .transaction(() => {
      const current = getScanRegistry();
      if (normalizeJobId(current.jobId) !== existingJobId) return false;
      const nextRegistry = { ...current };
      if (options.includeReadOnly) nextRegistry.includeReadOnly = true;
      if (options.force) nextRegistry.force = true;
      applyPendingScanRequest(
        nextRegistry,
        current.inFlightActive === true,
        options.fullScanRequested,
        options.requestedPaths,
      );
      setScanRegistry(nextRegistry);
      return true;
    })
    .immediate();
}

function mergeRecoveredScanPaths(registry: ScanRegistry, requestedPaths: string[] | null) {
  const recoveredPaths =
    registry.inFlightActive === true && Array.isArray(registry.inFlightPaths)
      ? registry.inFlightPaths
      : [];
  const pendingPaths = Array.isArray(registry.changedPaths) ? registry.changedPaths : [];
  return normalizeChangedPaths([...recoveredPaths, ...pendingPaths, ...(requestedPaths ?? [])]);
}

function resolveNewScanParams(
  registry: ScanRegistry,
  existingJobId: number | null,
  options: {
    force: boolean;
    includeReadOnly: boolean;
    fullScanRequested: boolean;
    requestedPaths: string[] | null;
  },
) {
  const recoveredFullScan =
    registry.inFlightActive === true && !Array.isArray(registry.inFlightPaths);
  const mustRunFullScan =
    options.fullScanRequested || recoveredFullScan || registry.fullRescanPending === true;
  const effectivePaths = mustRunFullScan
    ? null
    : mergeRecoveredScanPaths(registry, options.requestedPaths);
  return {
    effectiveForce: options.force || registry.force === true,
    effectivePaths,
    fullScan: mustRunFullScan || effectivePaths === null,
    effectiveIncludeReadOnly:
      options.includeReadOnly || (existingJobId != null && registry.includeReadOnly === true),
  };
}

function enqueueFreshLibraryScan(
  snapshot: ReturnType<typeof getScanRegistrySnapshot>,
  existingJobId: number | null,
  requestOptions: {
    force: boolean;
    includeReadOnly: boolean;
    fullScanRequested: boolean;
    requestedPaths: string[] | null;
  },
) {
  const { effectiveForce, effectivePaths, fullScan, effectiveIncludeReadOnly } =
    resolveNewScanParams(snapshot.registry, existingJobId, requestOptions);
  const sinceScan = Math.abs(Date.now() - (lastScanCompletedStmt.get() ?? 0));
  const jobId = libraryScanQueue.enqueue(
    {
      force: effectiveForce,
      includeReadOnly: effectiveIncludeReadOnly,
      changedPaths: fullScan ? null : effectivePaths,
    },
    { delayMs: fullScan ? 0 : Math.max(0, CHANGED_FILES_SCAN_GAP_MS - sinceScan) },
  );
  const nextRegistry: ScanRegistry = { jobId, includeReadOnly: effectiveIncludeReadOnly };
  if (effectiveForce) nextRegistry.force = true;
  if (!fullScan) nextRegistry.changedPaths = effectivePaths;
  if (setScanRegistryIfUnchanged(snapshot, nextRegistry)) return jobId;
  if (getScheduledLibraryScanJobId() !== jobId || !hasLiveScanJob(jobId)) {
    libraryScanQueue.cancel(jobId);
  }
  return null;
}

function registerLibraryScan({
  force = false,
  includeReadOnly = true,
  changedPaths = null,
}: LibraryScanRequest = {}): number {
  const snapshot = getScanRegistrySnapshot();
  const requestedPaths = normalizeChangedPaths(changedPaths);
  const existingJobId = normalizeJobId(snapshot.registry.jobId);
  const requestOptions = {
    force: force === true,
    includeReadOnly: includeReadOnly === true,
    fullScanRequested: force === true || requestedPaths === null,
    requestedPaths,
  };
  if (existingJobId != null && hasLiveScanJob(existingJobId)) {
    if (mergeRequestIntoLiveScan(existingJobId, requestOptions)) return existingJobId;
    return registerLibraryScan({ force, includeReadOnly, changedPaths });
  }
  const jobId = enqueueFreshLibraryScan(snapshot, existingJobId, requestOptions);
  return jobId ?? registerLibraryScan({ force, includeReadOnly, changedPaths });
}

const itemFilesStmt = (match: string) =>
  db.prepare<[number], Pick<LibraryMediaFilesRow, "path" | "source">>(
    `SELECT DISTINCT media.path, media.source FROM library_albums AS album
     JOIN library_album_tracks AS album_track ON album_track.album_id = album.id
     JOIN library_media_files AS media ON media.track_id = album_track.track_id
       AND (media.album_id = album.id OR media.album_id IS NULL)
     WHERE ${match} AND media.source IN ('aurral', 'readonly')
     ORDER BY media.path`,
  );
const albumFilesStmt = itemFilesStmt("album.id = ?");
const artistFilesStmt = itemFilesStmt("album.artist_id = ?");

type LibraryItemScope = { albumId: number } | { artistId: number };

// An album or artist rescans the folders that hold its files, so files added
// beside them are found too. A file loose in a Library folder rescans alone.
export function scheduleLibraryItemScan(scope: LibraryItemScope) {
  const files =
    "albumId" in scope ? albumFilesStmt.all(scope.albumId) : artistFilesStmt.all(scope.artistId);
  if (files.length === 0) return null;
  const roots = new Set(
    [resolveDownloadRoot(), ...readOnlyFolderPaths()].map((root) => path.resolve(root)),
  );
  return scheduleLibraryScan({
    includeReadOnly: files.some((file) => file.source === "readonly"),
    changedPaths: files.map((file) => {
      const folder = path.dirname(path.resolve(file.path));
      return roots.has(folder) ? file.path : folder;
    }),
  });
}

function hasRegistryRecoveryState(registry: ScanRegistry, currentJobId: number | null) {
  return (
    currentJobId != null ||
    Array.isArray(registry.changedPaths) ||
    registry.inFlightActive === true ||
    registry.fullRescanPending === true ||
    registry.force === true
  );
}

function hadRecoveredFullScan(registry: ScanRegistry, currentJobId: number | null) {
  return (
    registry.fullRescanPending === true ||
    (registry.inFlightActive === true && !Array.isArray(registry.inFlightPaths)) ||
    (currentJobId != null &&
      registry.inFlightActive !== true &&
      !Array.isArray(registry.changedPaths))
  );
}

function copyCurrentJobRegistry(registry: ScanRegistry, normalizedJobId: number): ScanRegistry {
  const nextRegistry: ScanRegistry = {
    jobId: normalizedJobId,
    includeReadOnly: registry.includeReadOnly === true,
  };
  for (const key of [
    "force",
    "changedPaths",
    "inFlightActive",
    "inFlightPaths",
    "fullRescanPending",
  ] as const) {
    copyRegistryKey(registry, nextRegistry, key);
  }
  return nextRegistry;
}

function buildClaimedRegistry(
  registry: ScanRegistry,
  currentJobId: number | null,
  normalizedJobId: number,
  request: ReturnType<typeof readScanRequest>,
) {
  if (currentJobId === normalizedJobId) return copyCurrentJobRegistry(registry, normalizedJobId);
  const hasRecoveryState = hasRegistryRecoveryState(registry, currentJobId);
  const nextRegistry: ScanRegistry = {
    jobId: normalizedJobId,
    includeReadOnly:
      request.includeReadOnly || (hasRecoveryState && registry.includeReadOnly === true),
  };
  if (request.force || (hasRecoveryState && registry.force === true)) nextRegistry.force = true;
  const oldFullScan = hasRecoveryState && hadRecoveredFullScan(registry, currentJobId);
  if (!oldFullScan && request.changedPaths) {
    nextRegistry.changedPaths = normalizeChangedPaths([
      ...(Array.isArray(registry.inFlightPaths) ? registry.inFlightPaths : []),
      ...(Array.isArray(registry.changedPaths) ? registry.changedPaths : []),
      ...request.changedPaths,
    ]);
  }
  return nextRegistry;
}

export function claimScheduledLibraryScanJob(jobId: unknown, jobPayload: unknown = null) {
  const normalizedJobId = normalizeJobId(jobId);
  if (normalizedJobId == null) return false;
  const request = readScanRequest(
    jobPayload ?? parseJobPayload(libraryScanQueue.getJob(normalizedJobId)?.payload),
  );
  const scheduledJobId = normalizeJobId(getScanRegistry().jobId);
  if (scheduledJobId != null && scheduledJobId !== normalizedJobId) {
    if (hasLiveScanJob(scheduledJobId)) return false;
  }
  return db
    .transaction(() => {
      const registry = getScanRegistry();
      const currentJobId = normalizeJobId(registry.jobId);
      if (currentJobId !== scheduledJobId && currentJobId !== normalizedJobId) return false;
      setScanRegistry(buildClaimedRegistry(registry, currentJobId, normalizedJobId, request));
      return true;
    })
    .immediate();
}

// Clearing a finished scan and queuing the scan for paths that arrived while it
// ran commit together, so a request that joined it never sees neither.
export function onLibraryScanSuccess(_payload: unknown, job: { id: number }) {
  db.transaction(() => {
    const registry = getScanRegistry();
    if (Number(registry.jobId) !== Number(job.id)) return;
    const fullScan = registry.fullRescanPending === true;
    const paths = Array.isArray(registry.changedPaths) ? registry.changedPaths : [];
    setScanRegistry(withoutScheduledScan(registry));
    if (!fullScan && paths.length === 0) return;
    registerLibraryScan({
      force: fullScan && registry.force === true,
      includeReadOnly: registry.includeReadOnly === true,
      changedPaths: fullScan ? null : paths,
    });
  }).immediate();
  scheduleReleaseMetadataRefresh({ delaySeconds: 5 });
}

function resolveStartingChangedPaths(registry: ScanRegistry, interrupted: boolean, force: boolean) {
  if (!interrupted || force) return resolveLibraryScanChangedPaths(registry, force);
  if (Array.isArray(registry.inFlightPaths) && Array.isArray(registry.changedPaths)) {
    return mergeChangedPaths(registry.inFlightPaths, registry.changedPaths);
  }
  return null;
}

function recordScanAttemptResume(force: boolean) {
  const resume = getScanResume();
  const latestScanRun = latestScanRunStmt.get() ?? 0;
  if (force && resume.fullRescanFrom == null) forgetLibraryScanReads();
  const fullRescanFrom = force ? (resume.fullRescanFrom ?? latestScanRun) : resume.fullRescanFrom;
  dbOps.setJSONSetting(LIBRARY_SCAN_RESUME_KEY, {
    attemptFrom: latestScanRun,
    ...(fullRescanFrom != null && { fullRescanFrom }),
  });
  return {
    readSince: force ? (fullRescanFrom ?? null) : null,
    resumed: resume.attemptFrom != null,
  };
}

export function beginLibraryScanJob(jobId: number, payload: unknown) {
  const request = readScanRequest(payload);
  return db
    .transaction(() => {
      const registry = getScanRegistry();
      const isCurrentJob = Number(registry.jobId) === Number(jobId);
      const includeReadOnly =
        request.includeReadOnly || (isCurrentJob && registry.includeReadOnly === true);
      const force = request.force || (isCurrentJob && registry.force === true);
      const interrupted = isCurrentJob && registry.inFlightActive === true;
      const changedPaths = resolveStartingChangedPaths(registry, interrupted, force);
      if (isCurrentJob) {
        setScanRegistry({
          ...registry,
          changedPaths: [],
          inFlightActive: true,
          inFlightPaths: changedPaths,
          fullRescanPending: false,
        });
      }
      return { includeReadOnly, force, changedPaths, ...recordScanAttemptResume(force) };
    })
    .immediate();
}

// A full rescan that missed a read-only folder stays unfinished while that
// folder still has Library files it did not read.
export function finishLibraryScanAttempt({
  force,
  complete = true,
}: {
  force: boolean;
  complete?: boolean;
}) {
  const { fullRescanFrom } = getScanResume();
  const finished =
    force && (complete || fullRescanFrom == null || everyFileReadSince(fullRescanFrom));
  if (finished) forgetLibraryScanReads();
  dbOps.setJSONSetting(
    LIBRARY_SCAN_RESUME_KEY,
    finished || fullRescanFrom == null ? {} : { fullRescanFrom },
  );
}

// A scan out of attempts that was still reading files carries on as a new
// job, so a long scan cut short again and again still finishes. One whose
// last attempt read nothing stops, as before.
export function settleFailedLibraryScan(jobId: number) {
  const { attemptFrom } = getScanResume();
  if (attemptFrom == null || !anyLibraryFileReadSince(attemptFrom)) {
    clearScheduledLibraryScan(jobId);
    return null;
  }
  return db
    .transaction(() => {
      const registry = getScanRegistry();
      if (Number(registry.jobId) !== Number(jobId)) return null;
      // Settled after this when its worker died, so it still reads as live.
      const { jobId: _failedJobId, ...restored } = restoredScanRegistry(registry, jobId);
      setScanRegistry(restored);
      const nextJobId = registerLibraryScan({
        force: restored.force === true,
        includeReadOnly: restored.includeReadOnly === true,
        changedPaths: "changedPaths" in restored ? restored.changedPaths : null,
      });
      logger.info(
        "library",
        "Library scan ran out of attempts while still reading files; continuing it",
        {
          jobId,
          nextJobId,
        },
      );
      return nextJobId;
    })
    .immediate();
}

export function onLibraryScanFinalFailure(job: { id: number }) {
  settleFailedLibraryScan(job.id);
}

function restoredScanRegistry(registry: ScanRegistry, jobId: number) {
  const active = registry.inFlightActive === true;
  const fullScan =
    registry.fullRescanPending === true ||
    (active && !Array.isArray(registry.inFlightPaths)) ||
    (!active && !("changedPaths" in registry));
  const nextRegistry: ScanRegistry = {
    jobId,
    includeReadOnly: registry.includeReadOnly === true,
  };
  if (registry.force === true) nextRegistry.force = true;
  if (!fullScan) {
    nextRegistry.changedPaths = mergeChangedPaths(registry.changedPaths, registry.inFlightPaths);
  }
  return nextRegistry;
}

export function restoreLibraryScanAfterWorkerExit(jobId: number) {
  db.transaction(() => {
    const registry = getScanRegistry();
    if (Number(registry.jobId) !== Number(jobId)) return;
    setScanRegistry(restoredScanRegistry(registry, jobId));
  }).immediate();
}

const SCAN_STATUS = {
  pending: "queued",
  running: "running",
  done: "completed",
  failed: "failed",
  cancelled: "failed",
} as const;

export function isLibraryScanActive() {
  const jobId = getScheduledLibraryScanJobId();
  const status = jobId == null ? null : getLibraryScanStatus(jobId)?.status;
  return status === "queued" || status === "running";
}

const fullRescanReadStmt = db.prepare<[number, number], { read: number; total: number }>(
  `SELECT count(*) AS total,
          coalesce(sum(f.last_seen_scan_id > ? OR r.scan_id > ?), 0) AS read
     FROM library_media_files f
     LEFT JOIN library_scan_reads r ON r.media_file_id = f.id
    WHERE f.available = 1 AND f.source IN ('aurral', 'readonly', 'flow')`,
);

const everyFileReadSince = (scanId: number) => {
  const { read, total } = fullRescanReadStmt.get(scanId, scanId) ?? { read: 0, total: 0 };
  return read === total;
};

// A full rescan that stopped partway and is not running, with the share of
// the Library's files it read. The next full scan resumes it unless the
// person starting it asks to start over.
export function getUnfinishedFullScan() {
  const { fullRescanFrom } = getScanResume();
  if (fullRescanFrom == null || isLibraryScanActive()) return null;
  const { read, total } = fullRescanReadStmt.get(fullRescanFrom, fullRescanFrom) ?? {
    read: 0,
    total: 0,
  };
  if (read === 0 || total === 0) return null;
  return { percent: Math.min(99, Math.floor((read / total) * 100)) };
}

export function forgetUnfinishedFullScan() {
  db.transaction(() => {
    if (isLibraryScanActive()) return;
    const { attemptFrom } = getScanResume();
    dbOps.setJSONSetting(LIBRARY_SCAN_RESUME_KEY, attemptFrom != null ? { attemptFrom } : {});
    forgetLibraryScanReads();
  }).immediate();
}

export function getLibraryScanStatus(jobId: string | number) {
  const normalizedJobId = Number(jobId);
  if (!Number.isSafeInteger(normalizedJobId) || normalizedJobId <= 0) return null;
  const job = libraryScanQueue.getJob(normalizedJobId);
  if (!job) return { jobId: normalizedJobId, status: "unknown", error: null, progress: null };
  const registry = getScanRegistry();
  const handingOff =
    job.state === "done" &&
    normalizeJobId(registry.jobId) === normalizedJobId &&
    registry.inFlightActive === true;
  const status = handingOff ? SCAN_STATUS.running : SCAN_STATUS[job.state];
  return {
    jobId: normalizedJobId,
    status,
    error: job.state === "failed" || job.state === "cancelled" ? job.last_error : null,
    progress: status === SCAN_STATUS.running ? readLibraryScanProgress(normalizedJobId) : null,
  };
}

const doneJobPathsByChangedStmt = db
  .prepare<[string], string>(
    `SELECT DISTINCT j.final_path
     FROM json_each(?) AS changed
     JOIN download_jobs j INDEXED BY idx_download_jobs_final_path
       ON j.final_path = changed.value
     WHERE j.status = 'done' AND j.upgrade_for_job_id IS NULL`,
  )
  .pluck();

// Indexed files whose track has a done job whose own file left the Library,
// or a failed Library job the file may fill.
const tracksMissingJobFilesStmt = db
  .prepare<[string], string>(
    `SELECT DISTINCT f.path FROM json_each(?) AS changed
     CROSS JOIN library_media_files f
       ON f.source IN ('aurral', 'readonly', 'flow') AND f.path = changed.value AND f.available = 1
     JOIN library_tracks t ON t.id = f.track_id
     WHERE EXISTS (
       SELECT 1 FROM download_jobs j
       WHERE j.status = 'done' AND j.final_path IS NOT NULL AND j.upgrade_for_job_id IS NULL
         AND lower(trim(coalesce(j.track_name, ''))) = lower(trim(t.title))
         AND NOT EXISTS (
           SELECT 1 FROM library_media_files m
           WHERE m.source IN ('aurral', 'readonly', 'flow') AND m.path = j.final_path
         )
     ) OR EXISTS (
       SELECT 1 FROM download_jobs j INDEXED BY idx_download_jobs_library_name
       WHERE j.status = 'failed' AND j.owner_type = 'library' AND j.upgrade_for_job_id IS NULL
         AND lower(trim(coalesce(j.track_name, ''))) = lower(trim(t.title))
     )`,
  )
  .pluck();

const changedFileAlbumsStmt = db.prepare<[string], { path: string; album_id: number }>(
  `SELECT media.path, media.album_id FROM json_each(?) AS wanted
     JOIN library_media_files media ON media.path = wanted.value
     JOIN library_albums album ON album.id = media.album_id`,
);
const albumMbidsStmt = db.prepare<
  [string],
  { album_mbid: string | null; release_group_mbid: string | null; artist_mbid: string | null }
>(
  `SELECT album.mbid AS album_mbid, album.release_group_mbid, artist.mbid AS artist_mbid
   FROM json_each(?) AS wanted
   JOIN library_albums album ON album.id = wanted.value
   LEFT JOIN library_artists artist ON artist.id = album.artist_id`,
);
const albumCreditMbidsStmt = db
  .prepare<[string], string>(
    `SELECT credit.artist_mbid FROM json_each(?) AS wanted
     JOIN library_album_credits credit ON credit.album_id = wanted.value`,
  )
  .pluck();

const REFRESH_ALL = { albumMbids: null, artistMbids: null };

// Lists name IDs only when every change is a new file. Null lists tell clients to refresh everything. Empty lists mean nothing changed.
export function changedFileMbids(
  changedFiles: ChangedFiles,
  { metadataResolved, resumed }: { metadataResolved: boolean; resumed: boolean },
) {
  if (metadataResolved || resumed || changedFiles.restructured) return REFRESH_ALL;
  if (changedFiles.size === 0) return { albumMbids: [], artistMbids: [] };
  return newFileMbids(changedFiles) ?? REFRESH_ALL;
}

function newFileMbids(changedFiles: ChangedFiles) {
  const rows = changedFileAlbumsStmt.all(JSON.stringify([...changedFiles]));
  if (new Set(rows.map((row) => row.path)).size < changedFiles.size) return null;
  const albumIds = [...new Set(rows.map((row) => row.album_id))];
  const albums = albumMbidsStmt.all(JSON.stringify(albumIds));
  if (albums.length < albumIds.length) return null;
  const albumMbids = new Set<string>();
  const artistMbids = new Set(albumCreditMbidsStmt.all(JSON.stringify(albumIds)));
  for (const row of albums) {
    for (const mbid of [row.album_mbid, row.release_group_mbid]) if (mbid) albumMbids.add(mbid);
    if (row.artist_mbid) artistMbids.add(row.artist_mbid);
  }
  if (albumMbids.size === 0 && artistMbids.size === 0) return null;
  return { albumMbids: [...albumMbids], artistMbids: [...artistMbids] };
}

async function followChangedJobFiles(changedFiles: Set<string>) {
  if (changedFiles.size === 0) return;
  const serialized = JSON.stringify([...changedFiles]);
  const paths = [
    ...new Set([
      ...doneJobPathsByChangedStmt.all(serialized),
      ...tracksMissingJobFilesStmt.all(serialized),
    ]),
  ];
  if (paths.length === 0) return;
  try {
    if (isDownloadOwnerProcess()) {
      const { followChangedLibraryFiles } = await import("./downloadJobs/fileReuse.ts");
      await followChangedLibraryFiles(paths);
    } else {
      await requestDownloadOwner("followChangedLibraryFiles", [paths], { timeoutMs: 10 * 60_000 });
    }
  } catch (error) {
    logger.warn("library", "Downloads could not follow the files a Library scan changed", {
      files: paths.length,
      reason: safeLogDiagnostic(error),
    });
  }
}

// Only a scan that reached every folder shows a file is gone, not moved or on a
// drive that is not connected.
async function settleFilesNoScanFound(scan: {
  local: { rootsMissed?: number };
  includeReadOnly: boolean;
  changedPaths: string[] | null;
}) {
  if (scan.local.rootsMissed || !scan.includeReadOnly || scan.changedPaths !== null) return;
  try {
    if (isDownloadOwnerProcess()) {
      const { settleMissingFiles } = await import("./downloadJobs/missingFiles.ts");
      await settleMissingFiles();
    } else {
      await requestDownloadOwner("settleMissingFiles", [], { timeoutMs: 10 * 60_000 });
    }
  } catch (error) {
    logger.warn("library", "Could not mark the files a Library scan no longer found", {
      reason: safeLogDiagnostic(error),
    });
  }
}

let pendingArtworkRefresh: Promise<void> = Promise.resolve();

function queueAlbumCoverRefresh(changedFiles: string[]) {
  if (changedFiles.length === 0) return;
  pendingArtworkRefresh = pendingArtworkRefresh
    .then(async () => {
      const { resolveChangedAlbumCovers } = await import("./libraryArtwork.ts");
      await resolveChangedAlbumCovers(changedFiles);
    })
    .catch((error) =>
      logger.warn("library", "Could not refresh album artwork after scan", {
        reason: safeLogDiagnostic(error),
      }),
    );
}

registerShutdownHandler(() => pendingArtworkRefresh);

async function queueCompletedScanArtwork(changedFiles: ChangedFiles, fullScan: boolean) {
  if (!fullScan) {
    queueAlbumCoverRefresh([...changedFiles]);
    return;
  }
  try {
    const { queueFullScanAlbumArtwork } = await import("./libraryScanArtwork.ts");
    queueFullScanAlbumArtwork(changedFiles);
  } catch (error) {
    logger.warn("library", "Could not queue album artwork after a full scan", {
      reason: safeLogDiagnostic(error),
    });
  }
}

const MAX_READY_TRACKS_IN_BROADCAST = 5;

function broadcastTargetedScanReady(changedFiles: ChangedFiles) {
  const paths = [...changedFiles];
  const readyTracks =
    paths.length > 0 && paths.length <= MAX_READY_TRACKS_IN_BROADCAST
      ? readyQueueTracksForPaths(paths)
      : [];
  websocketService.broadcast("library", {
    type: "library_scan_completed",
    ...changedFileMbids(changedFiles, { metadataResolved: false, resumed: false }),
    ...(readyTracks.length > 0 && { readyTracks }),
  });
  flushLibraryDownloadsChanged();
}

const { start: startLibraryScanWorker, stop: stopScanWorker } = createJobWorker(libraryScanQueue, {
  schema: libraryScanSchema,
  filterJob(job) {
    return claimScheduledLibraryScanJob(job.id, job.payload);
  },
  processJob: async (payload, job) => {
    const { scanConfiguredLibrary, LIBRARY_INDEX_FINISHING_STEPS } =
      await import("./libraryIndexService.ts");
    const { ChangedFiles } = await import("./libraryFileScanner.ts");
    const { includeReadOnly, force, changedPaths, readSince, resumed } = beginLibraryScanJob(
      job.id,
      payload,
    );
    const changedFiles = new ChangedFiles();
    const progress = createLibraryScanProgress(job.id, LIBRARY_INDEX_FINISHING_STEPS + 4);
    const announced = { sent: false, count: 0, restructured: false };
    const { local, readOnly, metadataResolved } = await scanConfiguredLibrary({
      includeReadOnly,
      changedPaths,
      force,
      readSince,
      resumed,
      changedFiles,
      progress,
      onFilesIndexed:
        changedPaths && !resumed
          ? () => {
              broadcastTargetedScanReady(changedFiles);
              announced.sent = true;
              announced.count = changedFiles.size;
              announced.restructured = changedFiles.restructured;
            }
          : undefined,
    });
    const complete = !readOnly.error && !readOnly.rootsMissed;
    // A first scan fills tables SQLite knows nothing about, and finding a file by path then reads them all.
    if (changedPaths === null) refreshQueryStatistics();
    progress.step();
    await followChangedJobFiles(changedFiles);
    if (complete) await settleFilesNoScanFound({ local, includeReadOnly, changedPaths });
    progress.step();
    const { settleIngestedMusic } = await import("./libraryFiles/ingest.ts");
    await settleIngestedMusic();
    progress.step();
    finishLibraryScanAttempt({ force, complete });
    const { scheduleAudioAnalysis } = await import("./audioProfiles/index.ts");
    scheduleAudioAnalysis();
    const { scheduleLibraryGenreSync } = await import("./libraryCatalogGenres.ts");
    await scheduleLibraryGenreSync({ delayMs: 2000 });
    const needsFinalBroadcast =
      !announced.sent ||
      metadataResolved ||
      resumed ||
      (changedFiles.restructured && !announced.restructured) ||
      changedFiles.size !== announced.count;
    if (needsFinalBroadcast) {
      websocketService.broadcast("library", {
        type: "library_scan_completed",
        ...changedFileMbids(changedFiles, { metadataResolved, resumed }),
      });
    }
    flushLibraryDownloadsChanged();
    await queueCompletedScanArtwork(changedFiles, changedPaths === null);
    const { pruneLibraryArtwork } = await import("./libraryArtwork.ts");
    await pruneLibraryArtwork().catch((error) =>
      console.error("[libraryScanWorker] Could not prune library artwork:", error),
    );
    progress.step();
  },
  resolveRetry(error, job) {
    const message = asAppError(error)?.message || String(error);
    if (job.attempts >= 3) {
      return { action: "fail", message };
    }
    restoreLibraryScanAfterWorkerExit(job.id);
    return { action: "retry", delayMs: 60_000, message };
  },
  onJobSuccess: onLibraryScanSuccess,
  onFinalFailure: onLibraryScanFinalFailure,
});

async function stopLibraryScanWorker() {
  await stopScanWorker();
  await pendingArtworkRefresh;
}

export { startLibraryScanWorker, stopLibraryScanWorker };
