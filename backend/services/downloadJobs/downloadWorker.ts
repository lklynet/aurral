import path from "path";
import fs from "node:fs/promises";
import { setImmediate as yieldToEventLoop } from "node:timers/promises";
import {
  MISSING_JOB_STATUSES,
  downloadTracker,
  isMissingJobStatus,
  type DownloadJob,
  type DownloadTrackInput,
} from "./downloadTracker.ts";
import { playlistManager } from "../playlists/playlistManager.ts";
import { flowPlaylistConfig } from "../playlists/flowPlaylistConfig.ts";
import type { FlowRunSpec, LastRunTrack, LibraryFileLink } from "../flows/flowTrackSource.ts";
import { db } from "../../config/db-sqlite.ts";
import { dbOps } from "../../db/helpers/index.ts";
import { resolveTrackSearchContext } from "./trackSearchContext.ts";
import {
  MAX_RELEASE_WAITS,
  readReleaseManifest,
  RELEASE_WAIT_SECONDS,
} from "../releaseResolver.ts";
import { indexUnmonitoredJobs } from "../unmonitoredJobs.ts";
import {
  noPlaylistDownloadedFile,
  repairOrphanedPlaylistTrackPaths,
  repairReusableTrackLinks,
  requeueJobsUsingRemovedFolders,
  reuseTrackForPlaylist,
  type RemovedFolderRequeue,
} from "./fileReuse.ts";
import { AURRAL_FLOWS_DIR, resolveDownloadRoot } from "../downloadPaths.ts";
import { startDownloadPipelineWorker } from "../downloadPipelineWorker.ts";
import { readOnlyFolderPaths } from "../libraryFolders.ts";
import { WORKER_GROUP } from "../jobs/groups.ts";
import { withLock } from "../jobs/queue.ts";
import { downloadPipelineQueue } from "../jobs/queues.ts";
import { isPlaylistOwnerActive } from "./playlistOwnerStatus.ts";
import {
  getDownloadOwnerStatus,
  isDownloadOwnerProcess,
  registerLocalDownloadOwner,
  requestDownloadOwner,
  type DownloadOwnerCommand,
} from "./downloadOwnerClient.ts";
import type { DownloadOwnerCommands } from "./downloadOwnerCommands.ts";
import {
  getDownloadSourceNotConfiguredMessage,
  isAnyDownloadSourceConfigured,
} from "../downloadSourceService.ts";
import { prepareFastYtdlpTrackHere } from "../ytdlpPrepare.ts";
import {
  isPipelinePayloadActive,
  restoreDownloadJobCancellations,
} from "./downloadCancellation.ts";
import { asAppError } from "../../../lib/errors.ts";
import { getShareDownload } from "../shareLinks/downloadStore.ts";
import { getFriendLibraryDownload } from "../friendLibraries/friendLibraryStore.ts";
import { getDownloadClient } from "../download/downloadClientSettings.ts";
import { recordTrackJobFailed, recordTrackJobRequeued } from "../aurralHistoryService.ts";
import { recordRequestGroupDownloaded } from "../aurralHistoryRequests.ts";
import { finalizeQualityUpgradeFailure } from "../qualityUpgradeOutcome.ts";
import { isUnknownTitle } from "../trackMatching/titleText.ts";
import { libraryTagsByPath } from "../libraryTrackLookup.ts";

const DEFAULT_CONCURRENCY = 3;
const SEARCH_SLOT_RECHECK_MS = 2000;
const RESEARCH_BATCH_SIZE = 500;
const MIN_CONCURRENCY = 1;
const MAX_CONCURRENCY = 3;
const JOB_COOLDOWN_MS = 750;
const REUSE_REPAIR_INTERVAL_MS = 30 * 60 * 1000;
const WORKER_STOPPED_CODE = "WORKER_STOPPED";
const PLAYLIST_MUTATION_CODE = "PLAYLIST_MUTATION_IN_PROGRESS";
const RELEASE_WAIT_REASON = "Waiting for metadata to read the album release";
const countSearchingPipelineJobsStmt = db.prepare<[string], { count: number }>(`
  SELECT COUNT(*) AS count FROM jobs
  WHERE queue = ?
    AND state IN ('pending', 'running')
    AND json_extract(payload, '$.phase') = 'search'
`);

// The worker hands a job to the pipeline only while fewer jobs than its
// concurrency are searching, so a large playlist does not start every
// provider search at once.
function countSearchingPipelineJobs() {
  return countSearchingPipelineJobsStmt.get(downloadPipelineQueue.name)?.count ?? 0;
}

type WorkerSettings = ReturnType<DownloadWorker["getWorkerSettings"]>;
type CurrentJob = Pick<
  DownloadJob,
  "id" | "playlistId" | "playlistType" | "artistName" | "trackName"
> & {
  progressPct: number;
  startedAt: number;
};
type ActiveJob = { playlistType: string; promise: Promise<void> };
type ReleaseWait = { waits: number; readyAt: number };
type JobMetrics = {
  jobId: string;
  finishedAt: number;
  failed?: true;
  error?: string;
  elapsedMs: number;
  cpuUserMs: number;
  cpuSystemMs: number;
  cpuTotalMs: number;
  timingsMs: { completionCheck: number };
};

// Unlike linkLibraryFileToJob, this passes no quality, so the Library job's upgrade backoff stays.
function linkLibraryTrack(track: DownloadTrackInput, file: LibraryFileLink, playlistType: string) {
  return db.transaction(() => {
    const id = downloadTracker.addJob(track, playlistType, { saved: true });
    if (!id) return null;
    downloadTracker.setDone(
      id,
      file.path,
      track.albumName ?? null,
      file.readOnly ? file.path : null,
      {
        reusedLibraryFile: noPlaylistDownloadedFile(file.path, id),
      },
    );
    return id;
  })();
}

export class DownloadWorker {
  declare downloadRoot: string;
  declare running: boolean;
  declare activeCount: number;
  declare lastReuseRepairAt: number;
  declare reuseRepairCursor: number;
  declare processLoop: (() => void) | null;
  declare processTimer: ReturnType<typeof setTimeout> | null;
  declare currentJob: CurrentJob | null;
  declare ownerTurns: Map<string, number>;
  declare turnCount: number;
  declare reuseRepairInFlight: Promise<unknown> | null;
  declare lastJobMetrics: JobMetrics | null;
  declare activeJobs: Map<string, ActiveJob>;
  declare blockedPlaylistTypes: Set<string>;
  declare runGeneration: number;
  declare playlistFinalizing: Set<string>;
  declare releaseWaits: Map<string, ReleaseWait>;
  declare downloadMetrics: {
    completedTracks: number;
    completedTrackAttempts: number;
    completedTrackLatencyMs: number;
  };

  constructor(downloadRoot = resolveDownloadRoot()) {
    this.downloadRoot = resolveDownloadRoot(downloadRoot);
    this.running = false;
    this.activeCount = 0;
    this.lastReuseRepairAt = 0;
    this.reuseRepairCursor = 0;
    this.processLoop = null;
    this.processTimer = null;
    this.currentJob = null;
    this.ownerTurns = new Map();
    this.turnCount = 0;
    this.reuseRepairInFlight = null;
    this.lastJobMetrics = null;
    this.activeJobs = new Map();
    this.blockedPlaylistTypes = new Set();
    this.runGeneration = 0;
    this.playlistFinalizing = new Set();
    this.releaseWaits = new Map();
    this.downloadMetrics = {
      completedTracks: 0,
      completedTrackAttempts: 0,
      completedTrackLatencyMs: 0,
    };
  }

  _recordCompletedTrack(elapsedMs: number, attempts: number) {
    this.downloadMetrics.completedTracks += 1;
    this.downloadMetrics.completedTrackLatencyMs += Math.max(0, Math.round(Number(elapsedMs) || 0));
    this.downloadMetrics.completedTrackAttempts += Math.max(1, Math.round(Number(attempts) || 1));
  }

  _scheduleProcessIn(delayMs = JOB_COOLDOWN_MS) {
    const parsed = Number(delayMs);
    const waitMs = Number.isFinite(parsed) && parsed >= 0 ? Math.floor(parsed) : JOB_COOLDOWN_MS;
    if (!this.running || this.processTimer) return;
    this.processTimer = setTimeout(() => {
      this.processTimer = null;
      if (this.processLoop) this.processLoop();
    }, waitMs);
  }

  wake(delayMs = JOB_COOLDOWN_MS) {
    if (!this.running) return;
    if (this.processTimer) {
      clearTimeout(this.processTimer);
      this.processTimer = null;
    }
    this._scheduleProcessIn(delayMs);
  }

  _createControlFlowError(code: string, message: string) {
    const error: Error & { code?: string } = new Error(message);
    error.code = code;
    return error;
  }

  _isControlFlowError(error: unknown) {
    const code =
      error && typeof error === "object" && "code" in error ? String(error.code || "") : "";
    return code === WORKER_STOPPED_CODE || code === PLAYLIST_MUTATION_CODE;
  }

  _isPlaylistBlocked(playlistType: string) {
    return this.blockedPlaylistTypes.has(String(playlistType || ""));
  }

  _assertJobCanContinue(job: DownloadJob, runGeneration: number) {
    if (runGeneration !== this.runGeneration) {
      throw this._createControlFlowError(WORKER_STOPPED_CODE, "Worker stopped");
    }
    if (this._isPlaylistBlocked(job.playlistType)) {
      throw this._createControlFlowError(PLAYLIST_MUTATION_CODE, "Playlist mutation in progress");
    }
    if (!isPlaylistOwnerActive(job.playlistId || job.playlistType)) {
      throw this._createControlFlowError(PLAYLIST_MUTATION_CODE, "Playlist owner is inactive");
    }
  }

  blockPlaylist(playlistType: string) {
    const id = String(playlistType || "").trim();
    if (!id) return false;
    this.blockedPlaylistTypes.add(id);
    return true;
  }

  unblockPlaylist(playlistType: string) {
    const id = String(playlistType || "").trim();
    if (!id) return false;
    const removed = this.blockedPlaylistTypes.delete(id);
    if (removed && this.running) {
      this.wake();
    }
    return removed;
  }

  async waitForPlaylistIdle(playlistType: string) {
    const id = String(playlistType || "").trim();
    if (!id) return;
    for (;;) {
      const active = [];
      for (const entry of this.activeJobs.values()) {
        if (entry.playlistType === id) {
          active.push(entry.promise);
        }
      }
      if (active.length === 0) {
        return;
      }
      await Promise.allSettled(active);
    }
  }

  async waitForIdle() {
    for (;;) {
      const active = [...this.activeJobs.values()].map((entry) => entry.promise);
      if (active.length === 0) {
        return;
      }
      await Promise.allSettled(active);
    }
  }

  _normalizeRetryPausedPlaylistIds(value: unknown) {
    if (!Array.isArray(value)) return [];
    const out = new Set();
    for (const entry of value) {
      const id = String(entry || "").trim();
      if (!id) continue;
      out.add(id);
    }
    return [...out];
  }

  _getRetryPausedPlaylistIds() {
    const settings = dbOps.getSettings();
    return this._normalizeRetryPausedPlaylistIds(settings.playlistWorker.retryPausedPlaylistIds);
  }

  setRetryCyclePaused(playlistType: string, paused: boolean) {
    const id = String(playlistType || "").trim();
    if (!id) return false;
    const worker = dbOps.getSettings().playlistWorker;
    const pausedIds = new Set(this._normalizeRetryPausedPlaylistIds(worker.retryPausedPlaylistIds));
    if (paused) {
      pausedIds.add(id);
    } else {
      pausedIds.delete(id);
    }
    dbOps.updateSettings({
      playlistWorker: {
        ...worker,
        retryPausedPlaylistIds: [...pausedIds],
      },
    });
    if (!paused && this.running) {
      this.wake();
    }
    return true;
  }

  getRetryCyclePausedMap(playlistIds: string[] = []) {
    const paused = new Set(this._getRetryPausedPlaylistIds());
    const out: Record<string, boolean> = {};
    for (const id of Array.isArray(playlistIds) ? playlistIds : []) {
      const key = String(id || "").trim();
      if (!key) continue;
      out[key] = paused.has(key);
    }
    return out;
  }

  _normalizeConcurrency(value: unknown) {
    const parsed = Number(value);
    if (!Number.isFinite(parsed)) return DEFAULT_CONCURRENCY;
    return Math.min(MAX_CONCURRENCY, Math.max(MIN_CONCURRENCY, Math.floor(parsed)));
  }

  _getNextReadyPendingJob() {
    const now = Date.now();
    return downloadTracker.getNextPendingMatching(
      (job) =>
        !this.activeJobs.has(job.id) &&
        !((this.releaseWaits.get(job.id)?.readyAt ?? 0) > now) &&
        isPlaylistOwnerActive(job.playlistId || job.playlistType),
      this.ownerTurns,
    );
  }

  // A track that searches by release waits while metadata cannot be read,
  // so a brief outage never sends it to a search for the track alone. After
  // the last wait it searches without its release.
  _waitForRelease(job: DownloadJob) {
    const waits = (this.releaseWaits.get(job.id)?.waits || 0) + 1;
    if (waits > MAX_RELEASE_WAITS) {
      this.releaseWaits.delete(job.id);
      return false;
    }
    this.releaseWaits.set(job.id, { waits, readyAt: Date.now() + RELEASE_WAIT_SECONDS * 1000 });
    downloadTracker.deferPendingToBack(job.id, RELEASE_WAIT_REASON, { keepRetryTier: true });
    return true;
  }

  // Once an album's release reads, none of its tracks waits any longer.
  _endReleaseWaits(job: DownloadJob) {
    for (const jobId of this.releaseWaits.keys()) {
      const waiting = downloadTracker.getJob(jobId);
      if (waiting && jobId !== job.id && (!job.albumMbid || waiting.albumMbid !== job.albumMbid))
        continue;
      this.releaseWaits.delete(jobId);
      if (waiting?.status === "pending" && waiting.error === RELEASE_WAIT_REASON) {
        downloadTracker.deferPendingToBack(jobId, null, { keepRetryTier: true });
      }
    }
  }

  _scheduleReleaseWaits() {
    let readyAt = Infinity;
    for (const [jobId, wait] of this.releaseWaits) {
      if (downloadTracker.getJob(jobId)?.status !== "pending") this.releaseWaits.delete(jobId);
      else readyAt = Math.min(readyAt, wait.readyAt);
    }
    if (Number.isFinite(readyAt)) this._scheduleProcessIn(readyAt - Date.now());
  }

  getWorkerSettings() {
    const raw = dbOps.getSettings().playlistWorker;
    return {
      concurrency: this._normalizeConcurrency(raw.concurrency),
      retryPausedPlaylistIds: this._normalizeRetryPausedPlaylistIds(raw.retryPausedPlaylistIds),
      paused: raw.paused === true,
    };
  }

  async updateWorkerSettings(nextSettings: Partial<WorkerSettings> = {}) {
    const base = this.getWorkerSettings();
    const normalized = {
      concurrency:
        nextSettings.concurrency === undefined
          ? base.concurrency
          : this._normalizeConcurrency(nextSettings.concurrency),
      retryPausedPlaylistIds: this._normalizeRetryPausedPlaylistIds(base.retryPausedPlaylistIds),
      paused: nextSettings.paused ?? base.paused,
    };
    dbOps.updateSettings({ playlistWorker: normalized });
    if (base.paused && !normalized.paused) await startWorkerIfPending();
    return normalized;
  }

  async prepareFlowRunPlan(
    flow: FlowRunSpec,
    options: {
      size?: number;
      lastRunArtists?: LastRunTrack[];
    } = {},
  ) {
    const sizeOverride =
      Number.isFinite(Number(options.size)) && Number(options.size) > 0
        ? Math.round(Number(options.size))
        : null;
    const [{ flowTrackSource }, { reloadDiscoveryPersistedCache }] = await Promise.all([
      import("../flows/flowTrackSource.ts"),
      import("../discovery/persistence.ts"),
    ]);
    if (process.env.NODE_ENV !== "test") {
      dbOps.invalidateSettingsCache();
      reloadDiscoveryPersistedCache();
    }
    return flowTrackSource.buildFlowRunPlan(
      sizeOverride ? { ...flow, size: sizeOverride } : flow,
      options.lastRunArtists,
    );
  }

  async seedFlowRun(
    playlistType: string,
    flow: FlowRunSpec,
    options: {
      size?: number;
      plan?: { primaryTracks: (DownloadTrackInput & { libraryFile?: LibraryFileLink })[] } | null;
      saved?: boolean;
    } = {},
  ) {
    const key = String(playlistType || "").trim();
    if (!key) {
      return { tracksQueued: 0, jobIds: [] };
    }
    const plan = options.plan || (await this.prepareFlowRunPlan(flow, options));
    const primaryTracks = Array.isArray(plan.primaryTracks) ? plan.primaryTracks : [];
    const linkable = libraryTagsByPath(primaryTracks.map((track) => track.libraryFile?.path));
    const jobIds: string[] = [];
    let downloads: DownloadTrackInput[] = [];
    const queueDownloads = () => {
      if (downloads.length)
        jobIds.push(...downloadTracker.addJobs(downloads, key, { saved: options.saved }));
      downloads = [];
    };
    for (const track of primaryTracks) {
      if (!track.libraryFile) {
        downloads.push(track);
        continue;
      }
      queueDownloads();
      const id = linkable.has(track.libraryFile.path)
        ? linkLibraryTrack(track, track.libraryFile, key)
        : null;
      if (id) jobIds.push(id);
    }
    queueDownloads();
    const tracksQueued = primaryTracks.filter((track) => !track.libraryFile).length;
    flowPlaylistConfig.markLastRunAt(key);
    return { tracksQueued, jobIds };
  }

  _hasStartableWork() {
    return !this.getWorkerSettings().paused && Boolean(downloadTracker.getNextPending());
  }

  hasWork() {
    return (
      this.activeJobs.size > 0 ||
      this.blockedPlaylistTypes.size > 0 ||
      Boolean(this.reuseRepairInFlight) ||
      (this.running && this._hasStartableWork())
    );
  }

  _maybeStopWhenIdle() {
    if (!this.running) return;
    if (this.activeJobs.size > 0) return;
    if (this._hasStartableWork()) return;
    this._requestStop();
  }

  async researchMissingTracks(playlistTypes: string[]) {
    const wanted = new Set(playlistTypes);
    const missing = downloadTracker
      .getByStatus(...MISSING_JOB_STATUSES)
      .filter(
        (job) =>
          wanted.has(job.playlistType) &&
          !job.upgradeForJobId &&
          !(job.status === "cancelled" && job.requestGroupId),
      );
    const isUnmonitored = indexUnmonitoredJobs(missing);
    const monitored = missing.filter((job) => !isUnmonitored(job));
    const requeueBatch = db.transaction((batch: DownloadJob[]) => {
      let count = 0;
      for (const { id } of batch) {
        const job = downloadTracker.getJob(id);
        if (
          !job ||
          !isMissingJobStatus(job.status) ||
          job.upgradeForJobId ||
          !wanted.has(job.playlistType) ||
          isUnmonitored(job)
        )
          continue;
        if (job.status === "cancelled") {
          if (job.requestGroupId) continue;
          restoreDownloadJobCancellations([job.id]);
        }
        const priorError = String(job.error || "").trim();
        const reason = ["Manual re-search", priorError].filter(Boolean).join(" • ");
        if (!downloadTracker.setPending(job.id, reason, { asRetryCycle: true })) continue;
        recordTrackJobRequeued(downloadTracker.getJob(job.id));
        count++;
      }
      return count;
    });
    let requeued = 0;
    for (let index = 0; index < monitored.length; index += RESEARCH_BATCH_SIZE) {
      if (index > 0) await yieldToEventLoop();
      try {
        requeued += requeueBatch(monitored.slice(index, index + RESEARCH_BATCH_SIZE));
      } catch (error) {
        downloadTracker.reconcileCommittedJobs();
        throw error;
      }
    }
    if (requeued === 0 && downloadTracker.getNextPending()) {
      if (this.running) this.wake();
      else await this.start();
    }
    return requeued;
  }

  async releaseReadOnlyFolderFiles(folders: string[]) {
    return this.requeueRemovedFolderFiles({
      removedFolders: folders,
      keptFolders: readOnlyFolderPaths(),
      reason: "Its read-only folder left the Library",
    });
  }

  async requeueRemovedFolderFiles(options: RemovedFolderRequeue) {
    const requeued = requeueJobsUsingRemovedFolders({
      downloadRoot: this.downloadRoot,
      ...options,
    });
    return requeued;
  }

  async repairReusableLinks(force = false) {
    const now = Date.now();
    if (!force && now - this.lastReuseRepairAt < REUSE_REPAIR_INTERVAL_MS) {
      return null;
    }
    this.lastReuseRepairAt = now;
    if (force) {
      await repairOrphanedPlaylistTrackPaths({ downloadRoot: this.downloadRoot });
    }
    const result = await repairReusableTrackLinks({
      downloadRoot: this.downloadRoot,
      cursor: this.reuseRepairCursor,
    });
    if (Number.isFinite(result.nextCursor)) {
      this.reuseRepairCursor = result.nextCursor;
    }
    return result;
  }

  scheduleReuseLinkRepair(force = false) {
    if (this.reuseRepairInFlight) return;
    this.reuseRepairInFlight = this.repairReusableLinks(force)
      .catch((error) => {
        console.warn(
          `[DownloadWorker] Reuse link repair failed: ${asAppError(error)?.message || error}`,
        );
      })
      .finally(() => {
        this.reuseRepairInFlight = null;
      });
  }

  async start() {
    if (this.running || this.getWorkerSettings().paused) {
      return;
    }

    this.runGeneration += 1;
    this.running = true;
    void startDownloadPipelineWorker();
    console.log("[DownloadWorker] Starting worker...");

    this.processLoop = () => {
      if (!this.running) return;
      const { concurrency, paused } = this.getWorkerSettings();
      if (paused) {
        this._maybeStopWhenIdle();
        return;
      }
      while (this.activeCount < concurrency) {
        if (this.activeCount + countSearchingPipelineJobs() >= concurrency) {
          this._scheduleProcessIn(SEARCH_SLOT_RECHECK_MS);
          break;
        }
        const job = this._getNextReadyPendingJob();
        if (!job) {
          this._scheduleReleaseWaits();
          break;
        }
        this.ownerTurns.set(job.playlistType, ++this.turnCount);
        if (this._isPlaylistBlocked(job.playlistType)) {
          downloadTracker.deferPendingToBack(job.id, "Playlist mutation in progress", {
            keepRetryTier: true,
          });
          this._scheduleProcessIn(JOB_COOLDOWN_MS);
          break;
        }

        this.activeCount++;
        this.currentJob = {
          id: job.id,
          playlistId: job.playlistId,
          playlistType: job.playlistType,
          artistName: job.artistName,
          trackName: job.trackName,
          progressPct: 0,
          startedAt: Date.now(),
        };
        const jobRunGeneration = this.runGeneration;
        const jobPromise = this.processJob(job, jobRunGeneration)
          .catch(async (error) => {
            if (
              jobRunGeneration !== this.runGeneration ||
              this._isPlaylistBlocked(job.playlistType) ||
              this._isControlFlowError(error)
            ) {
              return;
            }
            const message = asAppError(error)?.message || String(error);
            console.error(`[DownloadWorker] Error processing job ${job.id}:`, message);
            if (job.upgradeForJobId) {
              await finalizeQualityUpgradeFailure(job, message);
              return;
            }
            downloadTracker.setFailed(job.id, message);
            recordTrackJobFailed(job, message);
            await this.checkPlaylistComplete(job.playlistType);
          })
          .finally(() => {
            this.activeJobs.delete(job.id);
            this.activeCount--;
            if (this.activeCount <= 0) {
              this.currentJob = null;
            }
            this._maybeStopWhenIdle();
            this.wake(JOB_COOLDOWN_MS);
          });
        this.activeJobs.set(job.id, {
          playlistType: job.playlistType,
          promise: jobPromise,
        });
      }
    };

    this.processLoop();
    this.scheduleReuseLinkRepair(false);
  }

  _requestStop() {
    if (!this.running) {
      return false;
    }
    this.running = false;
    this.runGeneration += 1;
    if (this.processTimer) {
      clearTimeout(this.processTimer);
      this.processTimer = null;
    }
    this.processLoop = null;
    this.ownerTurns.clear();
    this.currentJob = null;
    this.playlistFinalizing.clear();
    console.log("[DownloadWorker] Worker stopped");
    return true;
  }

  stop() {
    const stopped = this._requestStop();
    if (!stopped) {
      return;
    }
    downloadTracker.resetDownloadingToPending();
  }

  async stopAndDrain() {
    this._requestStop();
    await this.waitForIdle();
    downloadTracker.resetDownloadingToPending();
  }

  _isJobPipelineActive(job: DownloadJob) {
    return isPipelinePayloadActive({
      jobId: job.id,
      playlistId: job.playlistId || job.playlistType,
      playlistGeneration: job.playlistGeneration,
    });
  }

  _recordJobRunMetrics(
    jobId: string,
    perfStartCpu: NodeJS.CpuUsage,
    perfStartHr: bigint,
    completionCheckMs: number,
    failure?: unknown,
  ) {
    const cpuDelta = process.cpuUsage(perfStartCpu);
    const elapsedMs = Number(process.hrtime.bigint() - perfStartHr) / 1e6;
    this.lastJobMetrics = {
      jobId,
      finishedAt: Date.now(),
      ...(failure !== undefined && { failed: true, error: asAppError(failure)?.message }),
      elapsedMs: Math.round(elapsedMs),
      cpuUserMs: Math.round(cpuDelta.user / 1000),
      cpuSystemMs: Math.round(cpuDelta.system / 1000),
      cpuTotalMs: Math.round((cpuDelta.user + cpuDelta.system) / 1000),
      timingsMs: { completionCheck: Math.round(completionCheckMs) },
    };
  }

  _prefetchForFastYtdlp(job: DownloadJob) {
    if (
      process.env.NODE_ENV === "test" ||
      job.cause?.kind !== "request" ||
      job.requestKind !== "track"
    ) {
      return;
    }
    void prepareFastYtdlpTrackHere(
      {
        artistName: job.artistName,
        trackName: job.trackName,
        albumName: job.albumName,
        albumMbid: job.albumMbid,
        artistMbid: job.artistMbid,
        trackMbid: job.trackMbid,
        releaseMbid: job.releaseMbid,
        durationMs: job.durationMs,
        artistAliases: job.artistAliases,
      },
      { bypassBusyCheck: true },
    ).catch(() => undefined);
  }

  async _tryHandleShortcutJob(job: DownloadJob, runGeneration: number): Promise<boolean> {
    if (getShareDownload(job.id) || getFriendLibraryDownload(job.id)) {
      if (!downloadTracker.enqueueDownloadPipeline(job.id)) {
        throw new Error("Could not queue the shared file transfer.");
      }
      return true;
    }
    if (job.upgradeForJobId) {
      await this._enqueueUpgrade(job, runGeneration);
      return true;
    }
    if (isUnknownTitle(job.trackName)) {
      const message = "MusicBrainz doesn't have this track's title yet";
      downloadTracker.setFailed(job.id, message);
      recordTrackJobFailed(job, message);
      await this.checkPlaylistComplete(job.playlistType);
      return true;
    }
    return false;
  }

  async _dispatchPipelineAfterReuse(
    job: DownloadJob,
    runGeneration: number,
    metadataUnreachable: boolean,
  ) {
    if (!isAnyDownloadSourceConfigured()) {
      throw new Error(getDownloadSourceNotConfiguredMessage());
    }
    if (!this._isJobPipelineActive(job)) return;
    const { manifest: release, unreachable } = downloadTracker.startsWithQuickSearch(job)
      ? {}
      : await readReleaseManifest(job.albumMbid, job.releaseMbid);
    this._assertJobCanContinue(job, runGeneration);
    if (
      unreachable &&
      !metadataUnreachable &&
      downloadTracker.canSearchByRelease(job) &&
      this._waitForRelease(job)
    ) {
      return;
    }
    if (!unreachable && !metadataUnreachable) this._endReleaseWaits(job);
    if (this.getWorkerSettings().paused) return;
    if (!downloadTracker.enqueueDownloadPipeline(job.id, { release })) {
      throw new Error("Failed to enqueue the download pipeline");
    }
  }

  _shouldWaitForUnreachableMetadata(job: DownloadJob, metadataUnreachable: boolean | undefined) {
    return Boolean(
      metadataUnreachable &&
      downloadTracker.canAwaitRelease(job) &&
      !downloadTracker.startsWithQuickSearch(job) &&
      this._waitForRelease(job),
    );
  }

  async processJob(job: DownloadJob, runGeneration = this.runGeneration) {
    console.log(
      `[DownloadWorker] Processing job ${job.id}: ${job.artistName} - ${job.trackName} (${job.playlistType})`,
    );

    const perfStartCpu = process.cpuUsage();
    const perfStartHr = process.hrtime.bigint();
    let completionCheckMs = 0;

    this._assertJobCanContinue(job, runGeneration);
    if (!this._isJobPipelineActive(job)) return;

    try {
      if (await this._tryHandleShortcutJob(job, runGeneration)) return;
      this._prefetchForFastYtdlp(job);
      const { metadataUnreachable, ...resolvedTrack } = await resolveTrackSearchContext(job);
      this._assertJobCanContinue(job, runGeneration);
      // A quick search needs no release, so a track that starts with one
      // never waits for metadata.
      if (this._shouldWaitForUnreachableMetadata(job, metadataUnreachable)) return;
      downloadTracker.updateMetadata(job.id, resolvedTrack);
      Object.assign(job, resolvedTrack);
      // An outage can take the track's recording ID with it, and without one a
      // copy on another album may be another recording.
      const reuse = await reuseTrackForPlaylist(resolvedTrack, job.playlistType, {
        downloadRoot: this.downloadRoot,
        existingJobId: job.id,
        excludeJobIds: [job.id],
        anyAlbum: !metadataUnreachable,
      });
      if (reuse.reused) {
        if (job.requestGroupId && reuse.finalPath) {
          await recordRequestGroupDownloaded(job.requestGroupId, reuse.finalPath);
        }
        this._recordCompletedTrack(Number(process.hrtime.bigint() - perfStartHr) / 1e6, 0);
        const phaseStart = process.hrtime.bigint();
        this._assertJobCanContinue(job, runGeneration);
        await this.checkPlaylistComplete(job.playlistType);
        completionCheckMs += Number(process.hrtime.bigint() - phaseStart) / 1e6;
        this._recordJobRunMetrics(job.id, perfStartCpu, perfStartHr, completionCheckMs);
        return;
      }
      if (reuse.deferred) {
        downloadTracker.deferPendingToBack(job.id, reuse.reason, { keepRetryTier: true });
        this._scheduleProcessIn(JOB_COOLDOWN_MS);
        return;
      }
      await this._dispatchPipelineAfterReuse(job, runGeneration, Boolean(metadataUnreachable));
    } catch (error) {
      this._recordJobRunMetrics(job.id, perfStartCpu, perfStartHr, completionCheckMs, error);
      throw error;
    }
  }

  async _enqueueUpgrade(job: DownloadJob, runGeneration: number) {
    if (!isAnyDownloadSourceConfigured()) throw new Error(getDownloadSourceNotConfiguredMessage());
    const context = await resolveTrackSearchContext(job).catch((error: unknown) => {
      console.warn(
        `[DownloadWorker] Could not read release details for upgrade ${job.id}:`,
        asAppError(error)?.message,
      );
      return null;
    });
    this._assertJobCanContinue(job, runGeneration);
    if (downloadTracker.getJob(job.upgradeForJobId)?.status !== "done") {
      downloadTracker.removeJob(job.id);
      return;
    }
    if (context) {
      const { metadataUnreachable: _, ...resolved } = context;
      downloadTracker.updateMetadata(job.id, resolved);
    }
    const current = downloadTracker.getJob(job.id) ?? job;
    const { manifest: release } = await readReleaseManifest(current.albumMbid, current.releaseMbid);
    this._assertJobCanContinue(job, runGeneration);
    if (this.getWorkerSettings().paused) return;
    if (downloadTracker.enqueueDownloadPipeline(job.id, { release })) return;
    if (
      downloadTracker.getJob(job.id)?.status !== "pending" ||
      downloadTracker.isSlskdDispatched(job.id)
    )
      return;
    throw new Error("The upgrade could not be queued");
  }

  async checkPlaylistComplete(playlistType: string) {
    const playlistKey = String(playlistType || "");
    const stats = downloadTracker.getPlaylistTypeStats(playlistType);
    const { total, pending, downloading, done, failed } = stats;
    const allSettled = total > 0 && pending === 0 && downloading === 0;
    const hasDone = done > 0;

    if (allSettled && hasDone) {
      if (this.playlistFinalizing.has(playlistKey)) {
        return;
      }
      this.playlistFinalizing.add(playlistKey);
      try {
        await withLock(
          `playlist-finalize:${playlistKey}`,
          async () => {
            console.log(
              `[DownloadWorker] All jobs complete for ${playlistType}, queueing playlist file sync`,
            );
            await fs
              .rm(path.join(this.downloadRoot, "_fallback"), { recursive: true, force: true })
              .catch(() => {});
            try {
              playlistManager.requestPlaylistSync([playlistType]);
              if (flowPlaylistConfig.isEnabled(playlistType)) {
                flowPlaylistConfig.scheduleNextRun(playlistType);
              }
            } catch (error) {
              console.error(
                `[DownloadWorker] Failed to queue playlist file sync for ${playlistType}:`,
                asAppError(error)?.message,
              );
            }

            const completed = done;
            const flowName = playlistManager.getPlaylistName(playlistType) || playlistType;
            const flowPath = flowPlaylistConfig.getFlow(playlistType)
              ? path.join(playlistManager.downloadRoot, AURRAL_FLOWS_DIR, playlistType)
              : playlistManager.downloadRoot;
            const { notifyFlowDone } = await import("../notificationService.ts");
            notifyFlowDone(playlistType, { completed, failed }, flowPath, flowName);
            const slskdClient = getDownloadClient("slskd");
            const globalStats = downloadTracker.getStats();
            if (globalStats.pending === 0 && globalStats.downloading === 0) {
              slskdClient
                .cleanupAfterRun()
                .catch((err) =>
                  console.warn(
                    "[DownloadWorker] slskd cleanup failed:",
                    asAppError(err)?.message || err,
                  ),
                );
            }
          },
          {
            ttlMs: 180_000,
            waitTimeoutMs: 15 * 60 * 1000,
          },
        );
      } finally {
        this.playlistFinalizing.delete(playlistKey);
      }
    }
  }

  pruneOrphanedJobState() {
    const activePlaylistIds = new Set([
      ...flowPlaylistConfig.getFlows().map((flow: { id: string }) => flow.id),
      ...flowPlaylistConfig.getStaticPlaylists().map((playlist: { id: string }) => playlist.id),
    ]);
    for (const jobId of [...this.activeJobs.keys()]) {
      if (downloadTracker.getJob(jobId)) continue;
      this.activeJobs.delete(jobId);
    }
    for (const playlistId of [...this.blockedPlaylistTypes]) {
      if (activePlaylistIds.has(playlistId)) continue;
      this.blockedPlaylistTypes.delete(playlistId);
    }
    for (const playlistId of [...this.playlistFinalizing]) {
      if (activePlaylistIds.has(playlistId)) continue;
      this.playlistFinalizing.delete(playlistId);
    }
  }

  getStatus(precomputedStats?: ReturnType<typeof downloadTracker.getStats>) {
    const settings = this.getWorkerSettings();
    const completedTracks = Number(this.downloadMetrics.completedTracks || 0);
    const activeJobIds = [...this.activeJobs.keys()];
    return mergeActiveDownloadStatus(
      {
        running: this.running,
        processing: this.activeCount > 0,
        activeCount: 0,
        activeJobIds,
        currentJob: this.currentJob,
        lastJobMetrics: this.lastJobMetrics,
        downloadMetrics: {
          completedTracks,
          avgAttemptsPerTrack:
            completedTracks > 0
              ? Number((this.downloadMetrics.completedTrackAttempts / completedTracks).toFixed(2))
              : 0,
          avgSuccessLatencyMs:
            completedTracks > 0
              ? Math.round(this.downloadMetrics.completedTrackLatencyMs / completedTracks)
              : 0,
        },
        settings,
      },
      activeJobIds,
      precomputedStats,
    );
  }
}

function collectRunningStatusCandidateIds(status: {
  running: boolean;
  activeJobIds?: string[];
  currentJob: CurrentJob | null;
}) {
  if (!status.running) return [];
  if (Array.isArray(status.activeJobIds) && status.activeJobIds.length > 0) {
    return status.activeJobIds;
  }
  return status.currentJob ? [status.currentJob.id] : [];
}

function buildFallbackCurrentJob(job: DownloadJob | undefined): CurrentJob | null {
  if (!job) return null;
  return {
    id: job.id,
    playlistId: job.playlistId,
    playlistType: job.playlistType,
    artistName: job.artistName,
    trackName: job.trackName,
    progressPct: 0,
    startedAt: job.startedAt || job.createdAt || Date.now(),
  };
}

function collectActiveIds(
  status: { running: boolean; activeJobIds?: string[]; currentJob: CurrentJob | null },
  localActiveIds: Iterable<string>,
  downloadingJobs: DownloadJob[],
) {
  const activeIds = new Set<string>(localActiveIds);
  for (const job of downloadingJobs) activeIds.add(job.id);
  for (const id of collectRunningStatusCandidateIds(status)) {
    if (activeIds.has(id)) continue;
    const stored = downloadTracker.getJob(id);
    if (!stored || stored.status === "pending") activeIds.add(id);
  }
  return activeIds;
}

function mergeActiveDownloadStatus<
  T extends {
    running: boolean;
    processing: boolean;
    activeCount: number;
    activeJobIds?: string[];
    currentJob: CurrentJob | null;
  },
>(
  status: T,
  localActiveIds: Iterable<string> = [],
  precomputedStats?: ReturnType<typeof downloadTracker.getStats>,
) {
  const stats = precomputedStats ?? downloadTracker.getStats();
  const downloadingJobs =
    Number(stats.downloading || 0) > 0 ? downloadTracker.getByStatus("downloading") : [];
  const activeIds = collectActiveIds(status, localActiveIds, downloadingJobs);
  const activeCount = activeIds.size;
  const preservedCurrent =
    status.currentJob && activeIds.has(status.currentJob.id) ? status.currentJob : null;
  const currentJob = preservedCurrent ?? buildFallbackCurrentJob(downloadingJobs[0]);
  return {
    ...status,
    processing: activeCount > 0,
    activeCount,
    stats,
    currentJob,
  };
}

function createRemoteDownloadWorker() {
  const reader = new DownloadWorker();
  const call = <Command extends DownloadOwnerCommand>(
    method: Command,
    args: Parameters<DownloadOwnerCommands[Command]>,
    timeoutMs = 30000,
  ) => requestDownloadOwner(method, args, { timeoutMs });
  const notify = <Command extends DownloadOwnerCommand>(
    method: Command,
    args: Parameters<DownloadOwnerCommands[Command]>,
  ) => {
    void call(method, args).catch((error) => {
      console.warn(
        `[DownloadWorker] ${method} could not reach the download worker process:`,
        asAppError(error)?.message,
      );
    });
  };
  return {
    downloadRoot: reader.downloadRoot,
    get running() {
      return getDownloadOwnerStatus()?.running === true;
    },
    getStatus(precomputedStats?: ReturnType<typeof downloadTracker.getStats>) {
      return mergeActiveDownloadStatus(
        getDownloadOwnerStatus() || {
          running: false,
          processing: false,
          activeCount: 0,
          activeJobIds: [] as string[],
          currentJob: null,
          settings: reader.getWorkerSettings(),
        },
        [],
        precomputedStats,
      );
    },
    getWorkerSettings: (...args: Parameters<DownloadWorker["getWorkerSettings"]>) =>
      reader.getWorkerSettings(...args),
    getRetryCyclePausedMap: (...args: Parameters<DownloadWorker["getRetryCyclePausedMap"]>) =>
      reader.getRetryCyclePausedMap(...args),
    start: () => call("start", []),
    stop: () => notify("stop", []),
    stopAndDrain: () => call("stopAndDrain", [], 30 * 60 * 1000),
    wake: (delayMs = 0) => notify("wakeOrStart", [delayMs]),
    researchMissingTracks: (ids: string[]) => call("researchMissingTracks", [ids], 10 * 60 * 1000),
    setRetryCyclePaused: async (id: string, paused: boolean) => {
      const result = await call("setRetryCyclePaused", [id, paused]);
      dbOps.invalidateSettingsCache();
      return result;
    },
    updateWorkerSettings: async (settings: Partial<WorkerSettings>) => {
      const result = await call("updateWorkerSettings", [settings]);
      dbOps.invalidateSettingsCache();
      return result;
    },
    checkPlaylistComplete: (id: string) => call("checkPlaylistComplete", [id], 10 * 60 * 1000),
    blockPlaylist: (id: string) => call("blockPlaylist", [id]),
    unblockPlaylist: (id: string) => call("unblockPlaylist", [id]),
    waitForPlaylistIdle: (id: string) => call("waitForPlaylistIdle", [id], 30 * 60 * 1000),
    waitForIdle: () => call("waitForIdle", [], 30 * 60 * 1000),
    pruneOrphanedJobState: () => call("pruneOrphanedJobState", []),
    scheduleReuseLinkRepair: (force: boolean) => notify("scheduleReuseLinkRepair", [force]),
  };
}

export const downloadWorker = isDownloadOwnerProcess()
  ? new DownloadWorker()
  : createRemoteDownloadWorker();

if (downloadWorker instanceof DownloadWorker) {
  registerLocalDownloadOwner({
    hasWork: () => downloadWorker.hasWork(),
    getStatus: () => downloadWorker.getStatus(),
  });
}

export async function startWorkerIfPending() {
  const pending = downloadTracker.getNextPending();
  if (!pending) return;
  if (downloadWorker.running) {
    downloadWorker.wake(0);
    return;
  }
  await downloadWorker.start();
}

// Unit tests drive the worker by hand, so only a real download process
// starts it for queued work.
if (
  process.env.AURRAL_BACKGROUND_WORKER_GROUP === WORKER_GROUP ||
  process.env.AURRAL_TEST_SERVER === "1"
) {
  downloadTracker.onPendingWork(startWorkerIfPending);
}
