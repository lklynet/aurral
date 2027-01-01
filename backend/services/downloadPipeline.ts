import fs from "fs/promises";
import * as v from "valibot";
import { asAppError } from "../../lib/errors.ts";
import { getDownloadClient } from "./download/downloadClientSettings.ts";
import { logger } from "./logger.ts";
import { pipelinePayloadSchema } from "./pipelinePayloadSchema.ts";
import { armPollSweep, pollParking } from "./downloadPollSweep.ts";
import { downloadPipelineQueue } from "./jobs/queues.ts";
import {
  downloadTracker,
  type DownloadJob,
  type PipelineStep,
} from "./downloadJobs/downloadTracker.ts";
import {
  discardSlskdSearch,
  discardSlskdWork,
  processSlskdPipelinePayload,
  SLSKD_NOT_CONFIGURED_MESSAGE,
} from "./slskdOrchestrator.ts";
import {
  albumGrabJobs,
  blockAlbumGrabSource,
  fallbackAlbumGrabToTracks,
  heldAlbumGrabJobs,
  nextAlbumSource,
  returnUntriedAlbumGrabJobs,
} from "./albumGrab.ts";
import { mapRequest } from "./releaseManifest.ts";
import {
  attemptRelease,
  MAX_RELEASE_WAITS,
  readReleaseManifest,
  RELEASE_WAIT_SECONDS,
  resolveReleaseManifest,
} from "./releaseResolver.ts";
import {
  getDownloadSourceNotConfiguredMessage,
  isDownloadSourceEnabled,
  isAlbumGrabSource,
  isAlbumGrabSourceId,
  getSourceLabel,
  isAnyDownloadSourceConfigured,
  getNoSourceMessage,
  sourcesFor,
  type SourceOrder,
} from "./downloadSourceService.ts";
import { blockPipelineJobForReview, SEARCH_RESET } from "./pipelineHelpers.ts";
import { isPipelinePayloadActive } from "./downloadJobs/downloadCancellation.ts";
import { deferForInactiveOwner } from "./downloadJobs/playlistOwnerStatus.ts";
import { enqueueSlskdWait, mustWaitForSlskd } from "./downloadJobs/slskdSearchSlots.ts";
import { discardHeldFile } from "./downloadJobs/reviewFiles.ts";
import { processShareDownload } from "./shareLinks/download.ts";
import { isMovedIntegration } from "./plugins/integrationMoves.ts";
import { processPluginPipelinePayload } from "./plugins/pluginDownloadSource.ts";
import { PLUGIN_SOURCE_PREFIX } from "./plugins/pluginStore.ts";
import {
  discardSourceWork as discardContractSourceWork,
  isSourceContractStep,
  processSourcePipelinePayload,
  type SourcePayload,
} from "./download/sourcePipeline.ts";
import { contractSource, nativeDownloadSource } from "./download/nativeSources.ts";
import { isNzbSource } from "./usenetClientCommon.ts";
import { removeLegacyUsenetDownload } from "./usenetSource.ts";
import { removeLegacyDeemixDownload } from "./deemixSource.ts";
import { recordTrackJobFailed, recordTrackJobWaiting } from "./aurralHistoryService.ts";
import { SourceBusyError, type DownloadSource } from "./download/downloadSource.ts";
import { finalizeQualityUpgradeFailure } from "./qualityUpgradeOutcome.ts";
import { fillJobFromLibrary } from "./downloadJobs/fileReuse.ts";

// Runs one step of a download job: it picks the next enabled source in
// priority order and hands the step to that source's adapter. Every source
// shares the download-pipeline queue.
const slskdClient = getDownloadClient("slskd");

type SlskdStepPayload = Parameters<typeof processSlskdPipelinePayload>[0];
type SourceError = { source: string; message: string };

export type PipelinePayload = PipelineStep &
  (
    | { source?: null }
    | { source: "share" }
    | { source: "friend-library" }
    | SlskdStepPayload
    | SourcePayload
  ) & {
    exhaustedSources?: string[];
    sourceErrors?: SourceError[];
    releaseWaits?: number | null;
    upgradeWaits?: number;
    busySince?: number | null;
    delaySeconds?: number;
    workerExits?: number;
    parked?: boolean;
    waitsForSlskd?: boolean;
  };

const removeLegacyDownload = (payload: PipelinePayload) =>
  isNzbSource(payload.source)
    ? removeLegacyUsenetDownload(payload)
    : payload.source === "deemix" && removeLegacyDeemixDownload(payload);

type SourceFields = Partial<
  Pick<
    PipelinePayload,
    | "jobId"
    | "upgrade"
    | "albumGroupJobIds"
    | "manualSelection"
    | "allowedSources"
    | "albumGrab"
    | "albumResearch"
    | "triedSources"
    | "sourceErrors"
    | "exhaustedSources"
  >
>;

export function enqueuePendingJobsWithoutBatch() {
  if (!isAnyDownloadSourceConfigured()) return 0;
  const activePipelineJobIds = new Set(
    downloadPipelineQueue
      .list()
      .flatMap((entry) => [
        entry.payload?.jobId,
        ...(entry.payload?.albumResearch && Array.isArray(entry.payload.albumGroupJobIds)
          ? entry.payload.albumGroupJobIds
          : []),
      ])
      .map((id) => String(id || "").trim())
      .filter(Boolean),
  );
  let count = 0;
  for (const job of downloadTracker.getByStatus("pending")) {
    const hasProviderSearch = job.slskdBatchId || job.slskdSearchId;
    if (!hasProviderSearch && job.manualReplacementSearch !== true) continue;
    if (activePipelineJobIds.has(job.id)) continue;
    downloadTracker.releaseFromPipeline(job.id);
    // The worker resolves the release of a track that can search by one.
    if (downloadTracker.canSearchByRelease(job)) continue;
    if (downloadTracker.enqueueDownloadPipeline(job.id)) count += 1;
  }
  return count;
}

// A file that reached the Library during the attempt, after the worker's
// check before searching, fills the track instead of a failure.
async function filledFromLibrary(job: DownloadJob) {
  try {
    return await fillJobFromLibrary(job);
  } catch (error) {
    logger.warn("downloads", "Could not check the Library before failing a track", {
      jobId: job.id,
      error: asAppError(error)?.message || String(error),
    });
    return false;
  }
}

export async function failJob(job: DownloadJob, message: string) {
  if (job.upgradeForJobId) {
    await finalizeQualityUpgradeFailure(job, message);
    return;
  }
  if (!(await filledFromLibrary(job))) {
    downloadTracker.setFailed(job.id, message);
    recordTrackJobFailed(job, message);
  }
  try {
    const { downloadWorker } = await import("./downloadJobs/downloadWorker.ts");
    downloadWorker.wake(0);
    await downloadWorker.checkPlaylistComplete(job.playlistId || job.playlistType);
  } catch (error) {
    const failure = asAppError(error);
    logger.warn("downloads", "Failed to run post-failure playlist checks", {
      jobId: job.id,
      error: failure?.message || String(error),
    });
  }
}

// A held file goes to review only when no source verifies a file. It is
// removed when another file is imported or the job ends another way. A
// track denied in review can try its release again.
async function parkHeldForReview(payload: PipelinePayload, job: DownloadJob | null | undefined) {
  const held = payload.heldForReview;
  if (!job || !held?.sourcePath) return false;
  if (!(await fs.stat(held.sourcePath).catch(() => null))?.isFile()) return false;
  downloadTracker.updateDownloadMetadata(job.id, held.metadata || {});
  const parked = blockPipelineJobForReview({
    downloadTracker,
    job: downloadTracker.getJob(job.id) ?? job,
    validation: { blocked: true, reason: held.reason },
    sourcePath: held.sourcePath,
  });
  if (parked) downloadTracker.setAlbumGrabAttempted(job.id, false);
  return parked;
}

const keepHeldForReview = (payload: PipelinePayload | null | undefined) =>
  payload?.heldForReview &&
  isPipelinePayloadActive(payload) &&
  downloadTracker.keepHeldForReview(payload.jobId, payload.heldForReview);

// A step that ends leaves a file the job still keeps, as when the job went
// back to wait for its next attempt.
async function discardHeldForReview(payload: PipelinePayload) {
  const held = payload.heldForReview;
  if (!held?.sourcePath) return;
  const job = downloadTracker.getJob(payload.jobId);
  if (job?.stagingPath === held.sourcePath || job?.heldForReview?.sourcePath === held.sourcePath)
    return;
  await discardHeldFile(payload.jobId, held);
}

const sourceOrder = (payload: SourceFields): SourceOrder =>
  payload.albumResearch ||
  (payload.jobId && downloadTracker.getJob(payload.jobId)?.requestKind === "album") ||
  (payload.albumGrab === true &&
    payload.upgrade === true &&
    (payload.albumGroupJobIds?.length ?? 0) > 1)
    ? "album"
    : "track";

function eligiblePipelineSources(payload: PipelinePayload) {
  const allowedSources = Array.isArray(payload.allowedSources)
    ? new Set(payload.allowedSources)
    : null;
  const job = payload.jobId ? downloadTracker.getJob(payload.jobId) : null;
  return sourcesFor(job, sourceOrder(payload)).filter(
    (source) =>
      (!allowedSources || allowedSources.has(source.id)) &&
      (payload.albumGrab !== true || isAlbumGrabSource(source)),
  );
}

export function buildNextSourcePayload(
  payload: PipelinePayload,
  failedSource: string | null = null,
  reason: string | null = null,
): PipelinePayload | null {
  if (payload.manualSelection === true) return null;
  const sources = eligiblePipelineSources(payload);
  if (sources.length === 0) return null;
  const tried = new Set(Array.isArray(payload.triedSources) ? payload.triedSources : []);
  const sourceErrors = Array.isArray(payload.sourceErrors) ? [...payload.sourceErrors] : [];
  if (failedSource) {
    tried.add(failedSource);
    if (reason) {
      sourceErrors.push({
        source: failedSource,
        message: String(reason).trim(),
      });
    }
  }
  const exhausted = new Set(
    Array.isArray(payload.exhaustedSources) ? payload.exhaustedSources : [],
  );
  const untried = sources.filter((source) => !tried.has(source.id));
  const next = untried.find((source) => !exhausted.has(source.id)) || untried[0];
  if (!next) return null;
  return {
    ...payload,
    ...sourceSearchReset(),
    triedSources: [...tried],
    sourceErrors,
    source: next.id,
  };
}

const sourceSearchReset = () => ({
  ...SEARCH_RESET,
  phase: "search",
  searchId: null,
  searchIds: [],
  candidates: [],
  candidate: null,
  candidateIndex: 0,
  candidateRetryCounts: {},
  pollAttempts: 0,
  batchId: null,
  legacyTransfer: null,
  queueUuid: null,
  queueUuids: null,
  pendingId: null,
  downloadedPath: null,
  nzbId: null,
  albumDownloads: 0,
  workerExits: 0,
});

// A track request whose quick search imported nothing tries its release
// next, keeping a file held for review. While the release cannot be read,
// the step waits with that file and then looks again, as an album download
// does, without taking a search slot. After the last wait it searches for
// the track.
async function searchByReleaseAfterQuickSearch(
  payload: PipelinePayload,
  job: DownloadJob,
  message: string | null,
) {
  const failed = payload.source;
  const searched = {
    ...payload,
    ...sourceSearchReset(),
    source: null,
    triedSources: [
      ...new Set(
        [...(payload.triedSources || []), failed].filter((value): value is string =>
          Boolean(value),
        ),
      ),
    ],
    sourceErrors: [
      ...(payload.sourceErrors || []),
      ...(failed && message ? [{ source: failed, message: String(message).trim() }] : []),
    ],
  };
  const { manifest, unreachable } = await readReleaseManifest(job.albumMbid, job.releaseMbid);
  if (!isPipelinePayloadActive(payload)) return null;
  const waits = Number(payload.releaseWaits) || 0;
  if (unreachable && waits < MAX_RELEASE_WAITS) {
    if (waits === 0)
      logger.warn("downloads", "Waiting for the release of a track after its quick search", {
        jobId: job.id,
      });
    return {
      ...searched,
      phase: "release",
      releaseWaits: waits + 1,
      delaySeconds: RELEASE_WAIT_SECONDS,
    };
  }
  const next = {
    ...searched,
    quickSearch: false,
    allowedSources: null,
    releaseWaits: null,
    delaySeconds: 0,
  };
  return downloadTracker.searchByReleaseAfterQuickSearch(next, manifest) || next;
}

function summarizeSourceErrors(
  payload: Pick<PipelinePayload, "sourceErrors" | "source"> | null | undefined,
  message: string,
) {
  const errors = Array.isArray(payload?.sourceErrors) ? [...payload.sourceErrors] : [];
  const source = String(payload?.source || "").trim();
  if (source && message) {
    errors.push({ source, message: String(message || "").trim() });
  }
  const summary = errors
    .map((entry) => {
      const label = getSourceLabel(entry.source);
      const entryMessage = String(entry.message || "").trim();
      return entryMessage ? `${label}: ${entryMessage}` : label;
    })
    .filter(Boolean)
    .join("; ");
  return summary || message;
}

async function failOrTryNextSource(
  payload: PipelinePayload,
  sourceJob: { id: string },
  message: string,
  logDetails: object = {},
) {
  const job = downloadTracker.getJob(sourceJob.id);
  if (!job) return null;
  if (payload.quickSearch === true && payload.source)
    downloadTracker.recordQuickSearched(job.id, payload.source);
  const nextPayload = buildNextSourcePayload(payload, payload.source || "slskd", message);
  if (nextPayload) {
    logger.info("downloads", "Trying next download source", {
      jobId: job.id,
      failedSource: payload.source || "slskd",
      nextSource: nextPayload.source,
      reason: message,
      ...logDetails,
    });
    downloadTracker.clearSlskdDispatched(job.id);
    return nextPayload;
  }
  if (payload.albumGrab === true) {
    return fallbackAlbumGrabToTracks(payload, summarizeSourceErrors(payload, message));
  }
  if (payload.quickSearch === true) return searchByReleaseAfterQuickSearch(payload, job, message);
  if (await parkHeldForReview(payload, job)) return null;
  await failJob(job, summarizeSourceErrors(payload, message));
  return null;
}

function scheduleBusyWaitStep(
  payload: PipelinePayload,
  next: PipelinePayload,
  job: DownloadJob,
  sourceId: string,
  error: SourceBusyError,
  since: number,
): PipelinePayload {
  if (!payload.busySince) {
    logger.info("downloads", "Waiting for a busy download source", {
      jobId: job.id,
      source: sourceId,
      reason: error.message,
    });
  }
  recordTrackJobWaiting(job, `${error.message}. Aurral continues by itself.`);
  const phase = next.phase === "search" && next.triedSources?.length ? "waiting" : next.phase;
  return {
    ...next,
    phase,
    busySince: since,
    delaySeconds: Math.max(1, Math.ceil((error.retryAt - Date.now()) / 1000)),
  };
}

// A source that asks for a break, like YouTube at its hourly limit, is tried
// after every other source and then waited for. A track that only this source
// can find keeps its search slot, so a long queue pauses instead of every
// track in it waiting at once.
async function waitForBusySource(
  payload: PipelinePayload,
  source: DownloadSource,
  error: SourceBusyError,
) {
  await discardSourceWork(payload);
  const job = downloadTracker.getJob(payload.jobId);
  if (!job || !isPipelinePayloadActive(payload)) return null;
  const exhausted = {
    ...payload,
    exhaustedSources: [...new Set([...(payload.exhaustedSources ?? []), source.id])],
  };
  const next =
    payload.manualSelection === true ? exhausted : buildNextSourcePayload(exhausted, null, null);
  if (next && next.source !== source.id) {
    logger.info("downloads", "Trying next download source", {
      jobId: job.id,
      busySource: source.id,
      nextSource: next.source,
      reason: error.message,
    });
    downloadTracker.clearSlskdDispatched(job.id);
    return next;
  }
  if (payload.quickSearch === true) {
    return searchByReleaseAfterQuickSearch({ ...exhausted, source: null }, job, null);
  }
  const since = payload.busySince || Date.now();
  if (!next || Date.now() - since >= error.waitLimitMs) {
    return failOrTryNextSource(
      { ...payload, busySince: null },
      job,
      `${error.message}. Aurral stopped waiting after ${error.waitLimitMs / 60_000} minutes`,
    );
  }
  return scheduleBusyWaitStep(payload, next, job, source.id, error, since);
}

// An album step that failed on every retry removes its work, blocks a
// release it already downloaded, and moves to the next album source. Once
// none is left, its tracks start again untried after any fresh work, since
// most such failures are a passing outage. After the last of those
// attempts, each searches for its track, trying the failed sources last.
async function moveOnFromFailedAlbumStep(failed: PipelinePayload, message: string) {
  const payload = {
    ...failed,
    exhaustedSources: [
      ...new Set(
        [...(failed.exhaustedSources || []), failed.source].filter((value): value is string =>
          Boolean(value),
        ),
      ),
    ],
  };
  await discardSourceWork(payload);
  if (payload.phase === "finalize") blockAlbumGrabSource(payload, albumGrabJobs(payload));
  const next = await nextAlbumSource(payload, message);
  if (next) return next;
  const held = heldAlbumGrabJobs(payload);
  const failures = Math.max(
    0,
    ...held.map((job) => downloadTracker.recordAlbumGrabFailure(job.id)),
  );
  if (
    payload.albumResearch ||
    payload.manualSelection === true ||
    failures >= MAX_FAILED_ALBUM_ATTEMPTS
  ) {
    return fallbackAlbumGrabToTracks(payload, summarizeSourceErrors(payload, message));
  }
  await returnUntriedAlbumGrabJobs(payload, held, `${ALBUM_GRAB_FAILED_REASON}: ${message}`, {
    retry: true,
  });
  return null;
}

export async function failPipelineJob(failed: PipelinePayload, message: string) {
  const jobId = failed.jobId;
  if (!jobId) return null;
  keepHeldForReview(failed);
  const next = await failPipelineStep(failed, message);
  keepHeldForReview(next);
  return next;
}

async function failAlbumGrabStep(payload: PipelinePayload, message: string) {
  const next = isPipelinePayloadActive(payload)
    ? await moveOnFromFailedAlbumStep(payload, message)
    : null;
  if (!next) {
    await settleDroppedAlbumGrab(payload, null, `${ALBUM_GRAB_FAILED_REASON}: ${message}`);
  }
  if (next?.jobId !== payload.jobId) await discardHeldForReview(payload);
  return next;
}

async function failSingleTrackStep(payload: PipelinePayload, job: DownloadJob, message: string) {
  if (payload.manualSelection !== true && payload.phase !== "finalize") {
    const next = await failOrTryNextSource(payload, job, message);
    if (next) {
      await discardSourceWork(payload);
      return next;
    }
  } else if (!(await parkHeldForReview(payload, job))) {
    await failJob(job, message);
  }
  await discardHeldForReview(payload);
  return null;
}

async function failPipelineStep(failed: PipelinePayload, message: string) {
  const jobId = failed.jobId;
  const payload = failed.source
    ? failed
    : { ...failed, source: buildNextSourcePayload(failed)?.source ?? null };
  if (payload.albumGrab === true) return failAlbumGrabStep(payload, message);
  const job = isPipelinePayloadActive(payload) ? downloadTracker.getJob(jobId) : null;
  if (job?.status === "downloading" || job?.status === "pending") {
    return failSingleTrackStep(payload, job, message);
  }
  await discardHeldForReview(payload);
  return null;
}

const ALBUM_GRAB_ENDED_REASON = "The album download ended before this track was imported";
const ALBUM_GRAB_FAILED_REASON = "The album download failed and will start again";
const MAX_FAILED_ALBUM_ATTEMPTS = 3;
const NO_ALBUM_SOURCE_REASON = "No album download source is enabled; searching for the track";
const UPGRADE_WAIT_SECONDS = 60;
const MAX_WORKER_EXITS = 2;
const WORKER_EXITS_REASON = "The download worker stopped twice while working on this track";

// Pins an attempt past its search, and the tracks it holds, to the release
// its leading track resolves to now, or to none.
async function repinAlbumAttempt(payload: PipelinePayload) {
  const jobs = albumGrabJobs(payload);
  const leader = jobs.find((job) => job.id === payload.jobId);
  if (!leader) return null;
  const release = await resolveReleaseManifest(leader);
  if (!isPipelinePayloadActive(payload)) return null;
  if (release) downloadTracker.pinRelease(release, mapRequest(release, jobs).wanted);
  return { ...payload, releaseMbid: release?.releaseMbid || null };
}

// An album download past its search is sorted by its release, so it never
// ends on metadata that is briefly unreachable. A release MusicBrainz no
// longer lists, as after a merge, is chosen again; otherwise the download
// waits. An attempt queued before attempts named their release is adopted
// the same way. After the last wait it finishes without a release.
async function awaitAttemptRelease(payload: PipelinePayload) {
  const waits = Number(payload.releaseWaits) || 0;
  if (waits >= MAX_RELEASE_WAITS)
    return { ...payload, releaseMbid: null, releaseWaits: null, delaySeconds: 0 };
  const repinned = await repinAlbumAttempt(payload);
  if (!repinned) return null;
  if (repinned.releaseMbid) return { ...repinned, releaseWaits: null, delaySeconds: 0 };
  if (waits === 0) {
    logger.warn("downloads", "Waiting for the release of an album download", {
      jobId: payload.jobId,
      releaseMbid: payload.releaseMbid ?? null,
    });
  }
  return { ...payload, releaseWaits: waits + 1, delaySeconds: RELEASE_WAIT_SECONDS };
}

async function discardSourceWork(payload: PipelinePayload) {
  if (isSourceContractStep(payload)) {
    const native = nativeDownloadSource(payload.source);
    if (native) await discardContractSourceWork(payload, native);
  } else if (payload.source === "slskd") await discardSlskdWork(payload);
}

// An attempt that ends while it still holds tracks was dropped before its
// source judged the release: its leading track stopped or was cancelled, the
// release could not be read when it searched, or its step kept failing. The
// tracks start again untried, and the source removes the work it started
// unless a cancellation already did.
export async function settleDroppedAlbumGrab(
  payload: unknown,
  nextPayload: PipelinePayload | null = null,
  reason = ALBUM_GRAB_ENDED_REASON,
) {
  if (
    !v.is(pipelinePayloadSchema, payload) ||
    payload.albumGrab !== true ||
    (nextPayload?.albumGrab === true && isPipelinePayloadActive(nextPayload))
  )
    return;
  const held = heldAlbumGrabJobs(payload).filter((job) => job.id !== nextPayload?.jobId);
  if (held.length === 0) return;
  if (isPipelinePayloadActive(payload)) await discardSourceWork(payload);
  await returnUntriedAlbumGrabJobs(payload, held, reason);
}

export async function processPipelinePayload(payload: PipelinePayload) {
  if (!payload.phase || !payload.jobId) {
    throw new Error("Invalid pipeline payload");
  }
  keepHeldForReview(payload);
  const nextPayload = await processSourcePayload(payload);
  keepHeldForReview(nextPayload);
  await settleDroppedAlbumGrab(payload, nextPayload);
  if (nextPayload?.jobId !== payload.jobId) await discardHeldForReview(payload);
  return nextPayload;
}

async function cleanupInactivePipelinePayload(payload: PipelinePayload) {
  await discardSlskdSearch(payload);
  // An import that stopped after its leading track landed runs again with no
  // attempt left to import for, so it only lets go of its download.
  const source = contractSource(payload.source);
  if (
    source &&
    payload.albumGrab === true &&
    payload.phase === "finalize" &&
    downloadTracker.getJob(payload.jobId)?.status === "done"
  ) {
    await discardContractSourceWork(payload, source, { imported: true });
  }
  return null;
}

function deferAlbumUpgradeIfAhead(payload: PipelinePayload): PipelinePayload | null {
  if (
    payload.albumGrab !== true ||
    payload.upgrade !== true ||
    (payload.phase !== "search" && payload.phase !== "waiting")
  ) {
    return null;
  }
  const waits = Number(payload.upgradeWaits) || 0;
  if (waits >= MAX_RELEASE_WAITS || !downloadTracker.upgradeAttemptAhead(payload)) return null;
  return {
    ...payload,
    phase: "waiting",
    upgradeWaits: waits + 1,
    delaySeconds: UPGRADE_WAIT_SECONDS,
  };
}

async function assignInitialPipelineSource(
  payload: PipelinePayload,
  currentJob: DownloadJob | null,
): Promise<PipelinePayload | null> {
  const nextPayload = buildNextSourcePayload(payload, null, null);
  if (!nextPayload && payload.albumGrab === true) {
    const next = await fallbackAlbumGrabToTracks(payload, NO_ALBUM_SOURCE_REASON);
    return next ? processSourcePayload(next) : null;
  }
  if (!nextPayload && payload.quickSearch === true && currentJob) {
    const released = await searchByReleaseAfterQuickSearch(payload, currentJob, null);
    return released?.quickSearch === false ? processSourcePayload(released) : released;
  }
  if (!nextPayload) {
    const job = downloadTracker.getJob(payload.jobId);
    if (job) await failJob(job, getNoSourceMessage(job));
    return null;
  }
  // Handing it back lets `continuePipeline` queue it behind the searches slskd already has.
  if (mustWaitForSlskd(nextPayload)) return nextPayload;
  return processSourcePayload({ ...nextPayload, workerExits: payload.workerExits });
}

async function resolveAlbumGrabReleaseStep(
  payload: PipelinePayload,
  currentJob: DownloadJob | null,
): Promise<
  { done: true; result: PipelinePayload | null } | { done: false; payload: PipelinePayload }
> {
  if (
    payload.albumGrab !== true ||
    !currentJob ||
    (payload.phase !== "search" && payload.phase !== "finalize")
  ) {
    return { done: false, payload };
  }
  if (await attemptRelease(payload, currentJob)) {
    const cleared = payload.releaseWaits
      ? { ...payload, releaseWaits: null, delaySeconds: 0 }
      : payload;
    return { done: false, payload: cleared };
  }
  if (payload.phase === "search") return { done: true, result: null };
  if (payload.releaseMbid) return { done: true, result: await awaitAttemptRelease(payload) };
  return { done: false, payload };
}

async function dispatchContractSourceStep(
  payload: Parameters<typeof processSourcePipelinePayload>[0],
): Promise<PipelinePayload | null> {
  if (await removeLegacyDownload(payload)) {
    return { ...payload, ...sourceSearchReset(), source: payload.source };
  }
  const native = nativeDownloadSource(payload.source);
  if (!native) return processPluginPipelinePayload(payload, { failOrTryNextSource });
  if (!isDownloadSourceEnabled(native.id)) {
    const job = downloadTracker.getJob(payload.jobId);
    return job
      ? failOrTryNextSource(payload, job, `${getSourceLabel(native.id)} is not configured`)
      : null;
  }
  try {
    return await processSourcePipelinePayload(payload, native, { failOrTryNextSource });
  } catch (error) {
    if (error instanceof SourceBusyError) return waitForBusySource(payload, native, error);
    throw error;
  }
}

async function dispatchAssignedPipelineSource(
  payload: PipelinePayload,
): Promise<PipelinePayload | null> {
  if (payload.albumGrab === true && payload.source && !isAlbumGrabSourceId(payload.source)) {
    const job = downloadTracker.getJob(payload.jobId);
    return job
      ? failOrTryNextSource(
          payload,
          job,
          `${getSourceLabel(payload.source)} cannot download a release`,
        )
      : null;
  }
  if (isSourceContractStep(payload)) return dispatchContractSourceStep(payload);
  if (payload.source !== "slskd") {
    const job = downloadTracker.getJob(payload.jobId);
    return job
      ? failOrTryNextSource(payload, job, `Unknown download source: ${payload.source}`)
      : null;
  }
  if (!slskdClient.isConfigured() || !isDownloadSourceEnabled("slskd")) {
    const job = downloadTracker.getJob(payload.jobId);
    return job ? failOrTryNextSource(payload, job, SLSKD_NOT_CONFIGURED_MESSAGE) : null;
  }
  return processSlskdPipelinePayload(payload, { failOrTryNextSource });
}

async function processSpecialSourcePayload(
  payload: PipelinePayload,
): Promise<{ handled: true; result: PipelinePayload | null } | { handled: false }> {
  if (payload.source === "share") {
    return { handled: true, result: await processShareDownload(payload) };
  }
  if (payload.source === "friend-library") {
    const { processFriendLibraryDownload } = await import("./friendLibraries/friendCopy.ts");
    return { handled: true, result: await processFriendLibraryDownload(payload) };
  }
  if (!isAnyDownloadSourceConfigured()) {
    const job = downloadTracker.getJob(payload.jobId);
    if (job) await failJob(job, getDownloadSourceNotConfiguredMessage());
    return { handled: true, result: null };
  }
  return { handled: false };
}

function normalizeActivePipelinePayload(payload: PipelinePayload): PipelinePayload {
  let next =
    payload.phase === "waiting" ? { ...payload, phase: "search", delaySeconds: 0 } : payload;
  if (next.busySince) next = { ...next, delaySeconds: 0 };
  return next;
}

async function handleMissingAlbumReleaseMbid(
  payload: PipelinePayload,
): Promise<{ handled: true; result: PipelinePayload | null } | { handled: false }> {
  if (payload.albumGrab !== true || payload.releaseMbid !== undefined) return { handled: false };
  return {
    handled: true,
    result: payload.phase === "search" ? null : await awaitAttemptRelease(payload),
  };
}

// A step queued while its source was built in searches again with the plugin that replaced it.
function searchWithMovedSource(queued: PipelinePayload): PipelinePayload {
  return isMovedIntegration(queued.source)
    ? { ...queued, ...sourceSearchReset(), source: `${PLUGIN_SOURCE_PREFIX}${queued.source}` }
    : queued;
}

async function processSourcePayload(queued: PipelinePayload): Promise<PipelinePayload | null> {
  const payload = searchWithMovedSource(queued);
  if (!isPipelinePayloadActive(payload)) return cleanupInactivePipelinePayload(payload);
  if ((payload.workerExits ?? 0) >= MAX_WORKER_EXITS) {
    logger.warn("downloads", WORKER_EXITS_REASON, {
      jobId: payload.jobId,
      source: payload.source ?? null,
      phase: payload.phase,
    });
    return failPipelineStep(payload, WORKER_EXITS_REASON);
  }
  const currentJob = downloadTracker.getJob(payload.jobId);
  const inactiveOwner = deferForInactiveOwner(payload, currentJob);
  if (inactiveOwner) return inactiveOwner;
  const special = await processSpecialSourcePayload(payload);
  if (special.handled) return special.result;
  const missingRelease = await handleMissingAlbumReleaseMbid(payload);
  if (missingRelease.handled) return missingRelease.result;
  const deferredUpgrade = deferAlbumUpgradeIfAhead(payload);
  if (deferredUpgrade) return deferredUpgrade;
  const activePayload = normalizeActivePipelinePayload(payload);
  if (!activePayload.source) return assignInitialPipelineSource(activePayload, currentJob);
  const releaseCheck = await resolveAlbumGrabReleaseStep(activePayload, currentJob);
  if (releaseCheck.done) return releaseCheck.result;
  return dispatchAssignedPipelineSource(releaseCheck.payload);
}

export async function continuePipeline(payload: PipelinePayload | null | undefined) {
  if (!payload) return;
  if (!isPipelinePayloadActive(payload)) return;
  const parking = pollParking(payload);
  // A delay is for this step alone. Stored with it, every later step would wait too.
  const { parked: _parked, delaySeconds, ...step } = payload;
  if (parking) {
    downloadPipelineQueue.enqueue({ ...step, parked: true }, { runAt: parking.runAt });
    armPollSweep(parking.source, parking.sweepSeconds);
    return;
  }
  if (mustWaitForSlskd(payload)) {
    if (payload.albumGrab !== true)
      recordTrackJobWaiting(
        downloadTracker.getJob(payload.jobId),
        "slskd is busy with other searches. Aurral continues by itself.",
      );
    enqueueSlskdWait(step);
    return;
  }
  downloadPipelineQueue.enqueue(step, { delayMs: Number(delaySeconds || 0) * 1000 });
}
