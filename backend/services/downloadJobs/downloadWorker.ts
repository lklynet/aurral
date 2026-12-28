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
import { ownedAlbumsForSongs } from "../ownedAlbum.ts";
import {
  noPlaylistDownloadedFile,
  repairOrphanedPlaylistTrackPaths,
  repairReusableTrackLinks,
  requeueJobsUsingRemovedFolders,
  reuseTrackForPlaylist,
} from "./fileReuse.ts";
import { AURRAL_FLOWS_DIR, resolveDownloadRoot } from "../downloadPaths.ts";
import { startDownloadPipelineWorker } from "../downloadPipelineWorker.ts";
import { readOnlyFolderPaths } from "../libraryFolders.ts";
import { WORKER_GROUP } from "../jobs/groups.ts";
import { withLock } from "../jobs/queue.ts";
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
import { countLimitedSearches } from "./slskdSearchSlots.ts";
import { libraryTagsByPath } from "../libraryTrackLookup.ts";

// A search that ends wakes the worker. This only covers one another process ended.
const SEARCH_SLOT_RECHECK_MS = 2000;
const DEFERRED_RECHECK_MS = 1000;
const RESEARCH_BATCH_SIZE = 500;
const REUSE_REPAIR_INTERVAL_MS = 30 * 60 * 1000;
const PLAYLIST_BUSY_REASON = "Playlist mutation in progress";
const RELEASE_WAIT_REASON = "Waiting for metadata to read the album release";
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
type WorkerStatus = {
  running: boolean;
  activeJobIds?: string[];
  currentJob: CurrentJob | null;
};

// Ends a job's turn without failing it: the worker stopped or its playlist changed.
class TurnEnded extends Error {}

const startClock = () => ({ cpu: process.cpuUsage(), at: performance.now() });
type Clock = ReturnType<typeof startClock>;

function measureJob(jobId: string, clock: Clock, completionCheck: number, failure?: unknown) {
  const cpu = process.cpuUsage(clock.cpu);
  return {
    jobId,
    finishedAt: Date.now(),
    ...(failure !== undefined && { failed: true, error: asAppError(failure)?.message }),
    elapsedMs: Math.round(performance.now() - clock.at),
    cpuUserMs: Math.round(cpu.user / 1000),
    cpuSystemMs: Math.round(cpu.system / 1000),
    cpuTotalMs: Math.round((cpu.user + cpu.system) / 1000),
    timingsMs: { completionCheck: Math.round(completionCheck) },
  };
}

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
  downloadRoot: string;
  running = false;
  processLoop: (() => void) | null = null;
  processTimer: ReturnType<typeof setTimeout> | null = null;
  currentJob: CurrentJob | null = null;
  activeJobs = new Map<string, ActiveJob>();
  runGeneration = 0;
  ownerTurns = new Map<string, number>();
  turnCount = 0;
  blockedPlaylistTypes = new Set<string>();
  playlistFinalizing = new Set<string>();
  releaseWaits = new Map<string, ReleaseWait>();
  lastReuseRepairAt = 0;
  reuseRepairCursor = 0;
  reuseRepairInFlight: Promise<unknown> | null = null;
  lastJobMetrics: ReturnType<typeof measureJob> | null = null;
  completed = { tracks: 0, latencyMs: 0 };

  constructor(downloadRoot = resolveDownloadRoot()) {
    this.downloadRoot = resolveDownloadRoot(downloadRoot);
  }

  _scheduleProcessIn(delayMs: number) {
    if (!this.running || this.processTimer) return;
    this.processTimer = setTimeout(
      () => {
        this.processTimer = null;
        this.processLoop?.();
      },
      Math.max(0, delayMs),
    );
  }

  _clearTimer() {
    if (this.processTimer) clearTimeout(this.processTimer);
    this.processTimer = null;
  }

  wake(delayMs = 0) {
    this._clearTimer();
    this._scheduleProcessIn(delayMs);
  }

  _assertJobCanContinue(job: DownloadJob, runGeneration: number) {
    if (runGeneration !== this.runGeneration) throw new TurnEnded("Worker stopped");
    if (this.blockedPlaylistTypes.has(job.playlistType)) throw new TurnEnded(PLAYLIST_BUSY_REASON);
    if (!isPlaylistOwnerActive(job.playlistId || job.playlistType))
      throw new TurnEnded("Playlist owner is inactive");
  }

  blockPlaylist(playlistType: string) {
    const id = playlistType.trim();
    if (id) this.blockedPlaylistTypes.add(id);
    return Boolean(id);
  }

  unblockPlaylist(playlistType: string) {
    const removed = this.blockedPlaylistTypes.delete(playlistType.trim());
    if (removed) this.wake();
    return removed;
  }

  async waitForIdle(playlistType?: string) {
    for (;;) {
      const active = [...this.activeJobs.values()].filter(
        (entry) => playlistType === undefined || entry.playlistType === playlistType,
      );
      if (active.length === 0) return;
      await Promise.allSettled(active.map((entry) => entry.promise));
    }
  }

  waitForPlaylistIdle(playlistType: string) {
    return this.waitForIdle(playlistType.trim());
  }

  setRetryCyclePaused(playlistType: string, paused: boolean) {
    const id = playlistType.trim();
    if (!id) return false;
    const worker = this.getWorkerSettings();
    const pausedIds = new Set(worker.retryPausedPlaylistIds);
    if (paused) pausedIds.add(id);
    else pausedIds.delete(id);
    dbOps.updateSettings({
      playlistWorker: { ...worker, retryPausedPlaylistIds: [...pausedIds] },
    });
    if (!paused) this.wake();
    return true;
  }

  getRetryCyclePausedMap(playlistIds: string[]) {
    const paused = new Set(this.getWorkerSettings().retryPausedPlaylistIds);
    return Object.fromEntries(playlistIds.map((id) => [id, paused.has(id)]));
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
    return dbOps.getSettings().playlistWorker;
  }

  async updateWorkerSettings({ concurrency, paused }: Partial<WorkerSettings> = {}) {
    const base = this.getWorkerSettings();
    dbOps.updateSettings({
      playlistWorker: {
        ...base,
        concurrency: concurrency ?? base.concurrency,
        paused: paused ?? base.paused,
      },
    });
    const next = this.getWorkerSettings();
    if (base.paused && !next.paused) await startWorkerIfPending();
    return next;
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
    if (this.activeJobs.size === 0 && !this._hasStartableWork()) this._requestStop();
  }

  async researchMissingTracks(playlistTypes: string[]) {
    const wanted = new Set(playlistTypes);
    const missing = downloadTracker
      .getByStatus(...MISSING_JOB_STATUSES)
      .filter(
        (job) =>
          wanted.has(job.playlistType) &&
          !job.upgradeForJobId &&
          !job.unwatched &&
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
          job.unwatched ||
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
    return requeueJobsUsingRemovedFolders({
      downloadRoot: this.downloadRoot,
      removedFolders: folders,
      keptFolders: readOnlyFolderPaths(),
      reason: "Its read-only folder left the Library",
    });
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
    if (this.running || this.getWorkerSettings().paused) return;
    this.runGeneration += 1;
    this.running = true;
    void startDownloadPipelineWorker();
    console.log("[DownloadWorker] Starting worker...");
    this.processLoop = () => this._startReadyJobs();
    this.processLoop();
    this.scheduleReuseLinkRepair(false);
  }

  _startReadyJobs() {
    const { concurrency, paused } = this.getWorkerSettings();
    if (paused) {
      this._maybeStopWhenIdle();
      return;
    }
    while (this.running && this.activeJobs.size < concurrency) {
      // A large playlist must not start every provider search at once.
      if (this.activeJobs.size + countLimitedSearches() >= concurrency) {
        this._scheduleProcessIn(SEARCH_SLOT_RECHECK_MS);
        return;
      }
      const job = this._getNextReadyPendingJob();
      if (!job) {
        this._scheduleReleaseWaits();
        return;
      }
      this.ownerTurns.set(job.playlistType, ++this.turnCount);
      if (this.blockedPlaylistTypes.has(job.playlistType)) {
        downloadTracker.deferPendingToBack(job.id, PLAYLIST_BUSY_REASON, { keepRetryTier: true });
        this._scheduleProcessIn(DEFERRED_RECHECK_MS);
        return;
      }
      this.currentJob = describeJob(job, Date.now());
      this.activeJobs.set(job.id, {
        playlistType: job.playlistType,
        promise: this._runJob(job, this.runGeneration),
      });
    }
  }

  async _runJob(job: DownloadJob, runGeneration: number) {
    try {
      await this.processJob(job, runGeneration);
    } catch (error) {
      if (runGeneration !== this.runGeneration || error instanceof TurnEnded) return;
      if (this.blockedPlaylistTypes.has(job.playlistType)) return;
      const message = asAppError(error)?.message || String(error);
      console.error(`[DownloadWorker] Error processing job ${job.id}:`, message);
      if (job.upgradeForJobId) await finalizeQualityUpgradeFailure(job, message);
      else await this._failJob(job, message);
    } finally {
      this.activeJobs.delete(job.id);
      if (this.activeJobs.size === 0) this.currentJob = null;
      this._maybeStopWhenIdle();
      // A job whose turn changed nothing would otherwise take the next one at once.
      const waits =
        downloadTracker.getJob(job.id)?.status === "pending" &&
        !downloadTracker.isSlskdDispatched(job.id);
      this.wake(waits ? DEFERRED_RECHECK_MS : 0);
    }
  }

  async _failJob(job: DownloadJob, message: string) {
    downloadTracker.setFailed(job.id, message);
    recordTrackJobFailed(job, message);
    await this.checkPlaylistComplete(job.playlistType);
  }

  _requestStop() {
    if (!this.running) return false;
    this.running = false;
    this.runGeneration += 1;
    this._clearTimer();
    this.processLoop = null;
    this.ownerTurns.clear();
    this.currentJob = null;
    this.playlistFinalizing.clear();
    console.log("[DownloadWorker] Worker stopped");
    return true;
  }

  stop() {
    if (this._requestStop()) downloadTracker.resetDownloadingToPending();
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
      await this._failJob(job, "MusicBrainz doesn't have this track's title yet");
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

  // A playlist song goes on the album the Library already has instead of a
  // separate single. A Library request keeps the album the person asked for.
  async _resolveTrack(job: DownloadJob) {
    const resolved = await resolveTrackSearchContext(job);
    if (!resolved.trackMbid || !flowPlaylistConfig.getStaticPlaylist(job.playlistType)) {
      return resolved;
    }
    const [owned] = ownedAlbumsForSongs([resolved]);
    if (!owned) return resolved;
    const onOwned = await resolveTrackSearchContext({
      ...job,
      artistMbid: resolved.artistMbid,
      trackMbid: resolved.trackMbid,
      albumMbid: owned.releaseGroupMbid,
      albumName: owned.title,
      releaseMbid: owned.releaseMbid,
      releaseYear: owned.release_date,
      trackNumber: null,
      discNumber: null,
      albumTrackCount: null,
      albumTrackTitles: [],
    });
    return onOwned.albumMbid === owned.releaseGroupMbid ? onOwned : resolved;
  }

  async processJob(job: DownloadJob, runGeneration = this.runGeneration) {
    console.log(
      `[DownloadWorker] Processing job ${job.id}: ${job.artistName} - ${job.trackName} (${job.playlistType})`,
    );

    const clock = startClock();
    this._assertJobCanContinue(job, runGeneration);
    if (!this._isJobPipelineActive(job)) return;

    try {
      if (await this._tryHandleShortcutJob(job, runGeneration)) return;
      this._prefetchForFastYtdlp(job);
      const { metadataUnreachable, ...resolvedTrack } = await this._resolveTrack(job);
      this._assertJobCanContinue(job, runGeneration);
      // A quick search needs no release, so a track that starts with one
      // never waits for metadata.
      if (this._shouldWaitForUnreachableMetadata(job, metadataUnreachable)) return;
      downloadTracker.updateMetadata(job.id, resolvedTrack, { useResolvedNames: true });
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
        const reusedAt = performance.now();
        this.completed.tracks += 1;
        this.completed.latencyMs += reusedAt - clock.at;
        this._assertJobCanContinue(job, runGeneration);
        await this.checkPlaylistComplete(job.playlistType);
        this.lastJobMetrics = measureJob(job.id, clock, performance.now() - reusedAt);
        return;
      }
      if (reuse.deferred) {
        downloadTracker.deferPendingToBack(job.id, reuse.reason, { keepRetryTier: true });
        this._scheduleProcessIn(DEFERRED_RECHECK_MS);
        return;
      }
      await this._dispatchPipelineAfterReuse(job, runGeneration, Boolean(metadataUnreachable));
    } catch (error) {
      this.lastJobMetrics = measureJob(job.id, clock, 0, error);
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
      downloadTracker.updateMetadata(job.id, resolved, { useResolvedNames: true });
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
    const { total, pending, downloading, done, failed } =
      downloadTracker.getPlaylistTypeStats(playlistType);
    const settled = total > 0 && pending === 0 && downloading === 0;
    if (!settled || done === 0 || this.playlistFinalizing.has(playlistType)) return;
    this.playlistFinalizing.add(playlistType);
    try {
      await withLock(
        `playlist-finalize:${playlistType}`,
        () => this._finishPlaylist(playlistType, { completed: done, failed }),
        { ttlMs: 180_000, waitTimeoutMs: 15 * 60 * 1000 },
      );
    } finally {
      this.playlistFinalizing.delete(playlistType);
    }
  }

  async _finishPlaylist(playlistType: string, counts: { completed: number; failed: number }) {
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
    const flowName = playlistManager.getPlaylistName(playlistType) || playlistType;
    const flowPath = flowPlaylistConfig.getFlow(playlistType)
      ? path.join(playlistManager.downloadRoot, AURRAL_FLOWS_DIR, playlistType)
      : playlistManager.downloadRoot;
    const { notifyFlowDone } = await import("../notificationService.ts");
    notifyFlowDone(playlistType, counts, flowPath, flowName);
    const { pending, downloading } = downloadTracker.getStats();
    if (pending > 0 || downloading > 0) return;
    getDownloadClient("slskd")
      .cleanupAfterRun()
      .catch((error) =>
        console.warn("[DownloadWorker] slskd cleanup failed:", asAppError(error)?.message || error),
      );
  }

  // A deleted playlist whose unblock never arrived must not stay blocked.
  pruneOrphanedJobState() {
    const kept = [...flowPlaylistConfig.getFlows(), ...flowPlaylistConfig.getStaticPlaylists()];
    this.blockedPlaylistTypes = this.blockedPlaylistTypes.intersection(
      new Set(kept.map(({ id }) => id)),
    );
  }

  getStatus(stats?: ReturnType<typeof downloadTracker.getStats>) {
    const { tracks, latencyMs } = this.completed;
    return withActiveJobs(
      {
        running: this.running,
        activeJobIds: [...this.activeJobs.keys()],
        currentJob: this.currentJob,
        lastJobMetrics: this.lastJobMetrics,
        downloadMetrics: {
          completedTracks: tracks,
          avgAttemptsPerTrack: tracks > 0 ? 1 : 0,
          avgSuccessLatencyMs: tracks > 0 ? Math.round(latencyMs / tracks) : 0,
        },
        settings: this.getWorkerSettings(),
      },
      stats,
    );
  }
}

const describeJob = (job: DownloadJob, startedAt: number): CurrentJob => ({
  id: job.id,
  playlistId: job.playlistId,
  playlistType: job.playlistType,
  artistName: job.artistName,
  trackName: job.trackName,
  progressPct: 0,
  startedAt,
});

// A job counts as active from the worker's turn until its last pipeline step ends.
function withActiveJobs<Status extends WorkerStatus>(
  status: Status,
  stats = downloadTracker.getStats(),
) {
  const downloading = stats.downloading > 0 ? downloadTracker.getByStatus("downloading") : [];
  const { currentJob, activeJobIds = currentJob ? [currentJob.id] : [] } = status;
  const starting = activeJobIds.filter(
    (id) => (downloadTracker.getJob(id)?.status ?? "pending") === "pending",
  );
  const activeIds = new Set([...starting, ...downloading.map(({ id }) => id)]);
  const [first] = downloading;
  const shown = first && describeJob(first, first.startedAt || first.createdAt || Date.now());
  return {
    ...status,
    processing: activeIds.size > 0,
    activeCount: activeIds.size,
    stats,
    currentJob: currentJob && activeIds.has(currentJob.id) ? currentJob : (shown ?? null),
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
    getStatus: (stats?: ReturnType<typeof downloadTracker.getStats>) =>
      withActiveJobs(
        getDownloadOwnerStatus() || {
          running: false,
          activeJobIds: [],
          currentJob: null,
          settings: reader.getWorkerSettings(),
        },
        stats,
      ),
    getWorkerSettings: () => reader.getWorkerSettings(),
    getRetryCyclePausedMap: (ids: string[]) => reader.getRetryCyclePausedMap(ids),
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
  if (!downloadTracker.getNextPending()) return;
  if (downloadWorker.running) downloadWorker.wake(0);
  else await downloadWorker.start();
}

// Unit tests drive the worker by hand, so only a real download process
// starts it for queued work.
if (
  process.env.AURRAL_BACKGROUND_WORKER_GROUP === WORKER_GROUP ||
  process.env.AURRAL_TEST_SERVER === "1"
) {
  downloadTracker.onPendingWork(startWorkerIfPending);
}
