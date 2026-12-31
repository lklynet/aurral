import * as v from "valibot";
import { asAppError } from "../../lib/errors.ts";
import { dbOps } from "../db/helpers/index.ts";
import { createJobWorker } from "./jobs/worker.ts";
import { downloadPipelineQueue } from "./jobs/queues.ts";
import {
  continuePipeline,
  processPipelinePayload,
  enqueuePendingJobsWithoutBatch,
  failPipelineJob,
  type PipelinePayload,
} from "./downloadPipeline.ts";
import { pipelinePayloadSchema } from "./pipelinePayloadSchema.ts";
import {
  isPollSweep,
  pollSweepSchema,
  rearmPollSweep,
  rearmPollSweeps,
  runPollSweep,
  type PipelineJob,
} from "./downloadPollSweep.ts";
import { isPipelinePayloadActive } from "./downloadJobs/downloadCancellation.ts";
import { isAnyDownloadSourceConfigured } from "./downloadSourceService.ts";
import { logger, safeLogDiagnostic } from "./logger.ts";
import { recordAlbumGrabQueued, recordAlbumGrabPhase } from "./albumGrabActivity.ts";
import { downloadTracker } from "./downloadJobs/downloadTracker.ts";
import { startWaitingSlskdSearches } from "./downloadJobs/slskdSearchSlots.ts";
import { downloadWorker } from "./downloadJobs/downloadWorker.ts";
import { hasShareDownloads } from "./shareLinks/downloadStore.ts";
import { withDownloadPayloadMutation } from "./downloadJobs/downloadOwnership.ts";
import { outsideDownloadLocks } from "./downloadJobs/downloadLocks.ts";

interface PipelineDependencies {
  processPipelinePayload?: typeof processPipelinePayload;
  continuePipeline?: typeof continuePipeline;
  failPipelineJob?: typeof failPipelineJob;
}

function recordActiveAlbumGrabStart(payload: PipelinePayload) {
  if (payload.albumGrab !== true || !isPipelinePayloadActive(payload)) return;
  const memberIds =
    Array.isArray(payload.albumGroupJobIds) && payload.albumGroupJobIds.length
      ? payload.albumGroupJobIds
      : [payload.jobId];
  recordAlbumGrabQueued(payload, [...downloadTracker.getJobs(memberIds).values()]);
  recordAlbumGrabPhase(payload);
}

async function processLockedPipelineJob(
  payload: PipelinePayload,
  dependencies: PipelineDependencies = {},
) {
  const processPayload = dependencies.processPipelinePayload || processPipelinePayload;
  const continuePayload = dependencies.continuePipeline || continuePipeline;
  const failPayload = dependencies.failPipelineJob || failPipelineJob;
  try {
    recordActiveAlbumGrabStart(payload);
    const nextPayload = await processPayload(payload);
    if (nextPayload?.albumGrab === true) recordAlbumGrabPhase(nextPayload);
    await continuePayload(nextPayload);
  } catch (error) {
    if (payload.manualSelection !== true) throw error;
    const message = safeLogDiagnostic(error) || "Manual download failed";
    logger.error("manual-search", "Selected manual download failed", {
      jobId: payload.jobId || null,
      source: payload.source || null,
      reason: message,
    });
    await failPayload(payload, message);
  }
}

export function processPipelineJob(
  payload: PipelinePayload,
  dependencies: PipelineDependencies = {},
) {
  return withDownloadPayloadMutation(payload, (current) =>
    processLockedPipelineJob(current, dependencies),
  );
}

export const runPipelineJob = (payload: PipelineJob) =>
  isPollSweep(payload) ? runPollSweep(payload) : processPipelineJob(payload);

export function afterPipelineJob(payload: PipelineJob) {
  if (isPollSweep(payload)) rearmPollSweep(payload.source);
  else {
    if (payload.source === "slskd") startWaitingSlskdSearches();
    if (payload.phase === "search") downloadWorker.wake(0);
  }
}

function getDownloadPipelineConcurrency() {
  const raw = Number(dbOps.getSettings().playlistWorker.concurrency);
  const configured = Number.isFinite(raw) ? Math.min(3, Math.max(1, Math.floor(raw))) : 3;
  return configured + 1;
}

const { start, stop: stopDownloadPipelineWorker } = createJobWorker(downloadPipelineQueue, {
  schema: v.union([pollSweepSchema, pipelinePayloadSchema]),
  concurrency: getDownloadPipelineConcurrency,
  shouldRestart: () => isAnyDownloadSourceConfigured() || hasShareDownloads(),
  onStart() {
    if (!isAnyDownloadSourceConfigured() && !hasShareDownloads()) return false;
    console.log("[pipeline] worker starting");
    enqueuePendingJobsWithoutBatch();
    rearmPollSweeps();
    startWaitingSlskdSearches();
    return true;
  },
  processJob: runPipelineJob,
  onJobSuccess: afterPipelineJob,
  onFinalFailure(job, error) {
    if (isPollSweep(job.payload)) {
      rearmPollSweep(job.payload.source);
      return;
    }
    const failure = asAppError(error);
    const message = failure?.message || String(error);
    console.error("[downloadPipelineWorker] pipeline job failed:", {
      jobId: job.payload.jobId || null,
      phase: job.payload.phase || null,
      candidateIndex: job.payload.candidateIndex ?? null,
      message,
      stack: failure?.stack || null,
    });
    const failed: PipelinePayload = job.payload;
    return withDownloadPayloadMutation(failed, async (current) => {
      await continuePipeline(await failPipelineJob(current, message));
      startWaitingSlskdSearches();
    });
  },
});

const startDownloadPipelineWorker = () => outsideDownloadLocks(start);

export { startDownloadPipelineWorker, stopDownloadPipelineWorker };
