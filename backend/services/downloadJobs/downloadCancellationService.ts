import * as v from "valibot";
import { unknownList } from "../../../lib/unknownList.ts";
import { getDownloadClient } from "../download/downloadClientSettings.ts";
import { mapWithConcurrency } from "../discovery/helpers.ts";
import { contractSource } from "../download/nativeSources.ts";
import type { DownloadSource } from "../download/downloadSource.ts";
import { discardSourceWork } from "../download/sourcePipeline.ts";
import { downloadPipelineQueue } from "../jobs/queues.ts";
import type { DownloadProviderWorkRow } from "../../db/rows.ts";
import { logger } from "../logger.ts";
import { withPlaylistMutationLock } from "./downloadLocks.ts";
import { downloadTracker, type DownloadJob, type DownloadTracker } from "./downloadTracker.ts";
import { dbOps } from "../../db/helpers/index.ts";
import { db } from "../../config/db-sqlite.ts";
import { asAppError } from "../../../lib/errors.ts";
import {
  cancelDownloadJobs,
  cancelPlaylistDownloadGeneration,
  clearDownloadProviderWork,
  getPlaylistDownloadGeneration,
  isDownloadJobCancelled,
  isPipelinePayloadActive,
  jobCancellationWorkKey,
  listDownloadProviderWork,
  listOrphanedDownloadProviderWork,
  restoreDownloadJobCancellations,
  restorePlaylistDownloadWork,
  normalizeId,
} from "./downloadCancellation.ts";
import { settleDroppedAlbumGrab } from "../downloadPipeline.ts";

const cancellationWorkSchema = v.looseObject({
  jobs: v.array(v.unknown()),
  payloads: v.array(v.unknown()),
});
const cancellationJobSchema = v.looseObject({ id: v.string() });
const cancellationPayloadSchema = v.nullable(v.record(v.string(), v.unknown()));

type CancellationJob = v.InferOutput<typeof cancellationJobSchema>;
type CancellationPayload = v.InferOutput<typeof cancellationPayloadSchema>;

function captureCancellationWork(
  key: string,
  jobs: CancellationJob[],
  payloads: CancellationPayload[],
) {
  const previous = dbOps.getJSONSetting(key, cancellationWorkSchema) || {
    jobs: [],
    payloads: [],
  };
  const unique = <T>(values: T[]) => [
    ...new Map(values.map((value) => [JSON.stringify(value), value])).values(),
  ];
  dbOps.setJSONSetting(key, {
    jobs: unique([...previous.jobs, ...jobs]),
    payloads: unique([...previous.payloads, ...payloads]),
  });
}

function readCancellationWork(jobs: CancellationJob[], playlistId: string | null = null) {
  const keys = jobs.map((job) => jobCancellationWorkKey(job.id));
  if (playlistId) keys.push(`playlistCancellationWork:${playlistId}`);
  return keys
    .map((key) => dbOps.getJSONSetting(key, cancellationWorkSchema))
    .filter((work) => work !== null)
    .map((work) => ({
      jobs: work.jobs.filter((job) => v.is(cancellationJobSchema, job)),
      payloads: work.payloads.filter((payload) => v.is(cancellationPayloadSchema, payload)),
    }));
}

function clearCancellationWork(jobs: CancellationJob[], playlistId: string | null = null) {
  const keys = jobs.map((job) => jobCancellationWorkKey(job.id));
  if (playlistId) keys.push(`playlistCancellationWork:${playlistId}`);
  for (const key of keys) db.prepare("DELETE FROM settings WHERE key = ?").run(key);
}

function payloadBelongsToPlaylist(
  payload: CancellationPayload,
  playlistId: string,
  jobIds: Set<string>,
) {
  const safeJobId = normalizeId(payload?.jobId);
  return normalizeId(payload?.playlistId) === playlistId || (safeJobId && jobIds.has(safeJobId));
}

function jsonObject(value: unknown) {
  return v.is(v.record(v.string(), v.unknown()), value) ? value : undefined;
}

function readTransferEntries(payload: CancellationPayload) {
  const entries: unknown[] = [];
  if (payload?.legacyTransfer) entries.push(payload.legacyTransfer);
  entries.push(...unknownList(payload?.albumTransfers));
  const batch = jsonObject(payload?.batch);
  const batchTransfers = batch?.transfers || batch?.Transfers;
  entries.push(...unknownList(batchTransfers));
  if (payload?.transfer) entries.push(payload.transfer);
  return entries;
}

function readTransferId(transfer: unknown) {
  const entry = jsonObject(transfer);
  return normalizeId(entry?.id || entry?.Id || entry?.transferId || entry?.TransferId);
}

function readCandidateRawUser(candidate: unknown) {
  return jsonObject(jsonObject(candidate)?.raw)?.user;
}

function readTransferUsername(
  transfer: unknown,
  payload: CancellationPayload,
  job: CancellationJob | null,
) {
  const entry = jsonObject(transfer);
  const indexedCandidate = unknownList(payload?.candidates)[Number(payload?.candidateIndex || 0)];
  const candidates = [
    entry?.username,
    entry?.Username,
    readCandidateRawUser(payload?.candidate),
    readCandidateRawUser(indexedCandidate),
    job?.remoteUsername,
  ];
  for (const candidate of candidates) {
    const id = normalizeId(candidate);
    if (id) return id;
  }
  return "";
}

function readSearchIds(payload: CancellationPayload, job: CancellationJob | null) {
  return [...unknownList(payload?.searchIds), payload?.searchId, job?.slskdSearchId]
    .map(normalizeId)
    .filter(Boolean);
}

function getJobById(jobs: CancellationJob[], jobId: unknown) {
  const safeJobId = normalizeId(jobId);
  return jobs.find((job) => normalizeId(job.id) === safeJobId) || null;
}

async function attemptProviderCleanup<T>(
  failures: unknown[],
  provider: string,
  message: string,
  details: Record<string, string>,
  cleanup: () => Promise<T>,
) {
  try {
    return await cleanup();
  } catch (error) {
    logger.warn(provider, message, {
      ...details,
      reason: asAppError(error)?.message || String(error),
    });
    failures.push(error);
    return null;
  }
}

function throwProviderCleanupFailures(provider: string, failures: unknown[]) {
  if (failures.length > 0) {
    throw new AggregateError(failures, `Could not cancel ${provider} work`);
  }
}

function addSlskdJobWork(
  jobs: CancellationJob[],
  searchIds: Set<string>,
  transfers: Map<string, { id: string; username: string }>,
) {
  for (const job of jobs) {
    if (job.downloadSource !== "slskd") continue;
    for (const searchId of readSearchIds({}, job)) searchIds.add(searchId);
    const transferId = normalizeId(job.downloadClientId);
    const username = normalizeId(job.remoteUsername);
    if (transferId && username) {
      transfers.set(`${username}\0${transferId}`, { id: transferId, username });
    }
  }
}

function collectSlskdWorkToCancel(
  payloads: CancellationPayload[],
  jobs: CancellationJob[],
  providerWork: DownloadProviderWorkRow[],
) {
  const searchIds = new Set<string>();
  const transfers = new Map<string, { id: string; username: string }>();
  for (const payload of payloads) {
    const job = getJobById(jobs, payload?.jobId);
    for (const searchId of readSearchIds(payload, job)) searchIds.add(searchId);
    for (const transfer of readTransferEntries(payload)) {
      const id = readTransferId(transfer);
      const username = readTransferUsername(transfer, payload, job);
      if (id && username) transfers.set(`${username}\0${id}`, { id, username });
    }
  }
  addSlskdJobWork(jobs, searchIds, transfers);
  for (const work of providerWork) {
    if (work.provider !== "slskd-search") continue;
    const searchId = normalizeId(work.work_id);
    if (searchId) searchIds.add(searchId);
  }
  return { searchIds, transfers };
}

async function cancelSlskdWork(
  payloads: CancellationPayload[],
  jobs: CancellationJob[],
  providerWork: DownloadProviderWorkRow[] = [],
) {
  const client = getDownloadClient("slskd");
  const { searchIds, transfers } = collectSlskdWorkToCancel(payloads, jobs, providerWork);
  const failures: unknown[] = [];
  if ((searchIds.size > 0 || transfers.size > 0) && !client.isConfigured()) {
    logger.warn("slskd", "Cannot cancel tracked slskd work while slskd is not configured", {
      searches: searchIds.size,
      transfers: transfers.size,
    });
    throw new Error("slskd is not configured; tracked work cannot be cancelled");
  }
  await mapWithConcurrency([...searchIds], 4, async (searchId: string) => {
    const deleted = await attemptProviderCleanup(
      failures,
      "slskd",
      "Could not cancel a removed playlist search",
      { searchId },
      async () => {
        const result = await client.deleteSearch(searchId, { timeoutMs: 20000 });
        if (!result) throw new Error("slskd did not confirm search cancellation");
        return result;
      },
    );
    if (deleted) clearDownloadProviderWork({ provider: "slskd-search", workId: searchId });
  });
  for (const transfer of transfers.values()) {
    await attemptProviderCleanup(
      failures,
      "slskd",
      "Could not cancel a removed playlist transfer",
      { transferId: transfer.id },
      async () => {
        const result = await client.deleteTransfer(transfer.username, transfer.id, {
          remove: true,
        });
        if (!result) throw new Error("slskd did not confirm transfer cancellation");
      },
    );
  }
  throwProviderCleanupFailures("slskd", failures);
  return { searches: searchIds.size, transfers: transfers.size };
}

function addPayloadSourceWork(
  payloads: CancellationPayload[],
  work: Map<string, { source: DownloadSource; pendingId: string | null }>,
) {
  for (const payload of payloads) {
    const source = contractSource(String(payload?.source ?? ""));
    const jobId = normalizeId(payload?.jobId);
    const pendingId = typeof payload?.pendingId === "string" ? payload.pendingId : null;
    if (source && jobId) {
      work.set(jobId, { source, pendingId: pendingId ?? work.get(jobId)?.pendingId ?? null });
    }
  }
}

function collectSourceWorkToCancel(payloads: CancellationPayload[], jobs: CancellationJob[]) {
  const work = new Map<string, { source: DownloadSource; pendingId: string | null }>();
  for (const job of jobs) {
    const source = contractSource(String(job.downloadSource || job.downloadClient || ""));
    const jobId = normalizeId(job.id);
    if (source && jobId) {
      work.set(jobId, { source, pendingId: normalizeId(job.downloadClientId) || null });
    }
  }
  addPayloadSourceWork(payloads, work);
  return work;
}

// A job's staging folder goes even when no step of it is queued, and the
// download its source started goes once no job left takes a track from it.
async function cancelSourceWork(payloads: CancellationPayload[], jobs: CancellationJob[]) {
  const work = collectSourceWorkToCancel(payloads, jobs);
  const except = new Set(work.keys());
  for (const [jobId, { source, pendingId }] of work)
    await discardSourceWork({ jobId, pendingId }, source, {
      except,
      onDiscardError: (error) =>
        logger.warn(source.id, "Could not cancel a download", {
          jobId,
          pendingId: pendingId ?? "",
          reason: asAppError(error)?.message || String(error),
        }),
    });
}

// A provider that is off, unreachable, or failing keeps its download, and
// Aurral still lets go of the jobs, so it never blocks a cancel or a delete.
async function cancelProviderWork(
  payloads: CancellationPayload[],
  jobs: CancellationJob[],
  providerWork: DownloadProviderWorkRow[] = [],
) {
  const results = await Promise.allSettled([
    cancelSlskdWork(payloads, jobs, providerWork),
    cancelSourceWork(payloads, jobs),
  ]);
  for (const result of results)
    if (result.status === "rejected")
      logger.warn("downloads", "Cancelled in Aurral, but a download provider kept its work", {
        reason: asAppError(result.reason)?.message || String(result.reason),
      });
}

function cancelPipelineRows(playlistId: string, jobs: DownloadJob[]) {
  const jobIds = new Set(jobs.map((job) => normalizeId(job.id)).filter(Boolean));
  const rows = downloadPipelineQueue
    .list()
    .filter(({ payload }) => payloadBelongsToPlaylist(payload, playlistId, jobIds));
  const payloads = [];
  let cancelled = 0;
  for (const row of rows) {
    payloads.push(row.payload || {});
    try {
      if (downloadPipelineQueue.cancel(row.id)) cancelled += 1;
    } catch (error) {
      logger.warn("playlists", "Could not cancel a removed playlist pipeline job", {
        queueJobId: row.id,
        reason: asAppError(error)?.message || String(error),
      });
    }
  }
  return { rows, payloads, cancelled };
}

function cancelPipelineRowsForJobs(jobs: DownloadJob[]) {
  const jobIds = new Set(jobs.map((job) => normalizeId(job.id)).filter(Boolean));
  const rows = downloadPipelineQueue
    .list()
    .filter(({ payload }) => jobIds.has(normalizeId(payload?.jobId)));
  const payloads = [];
  let cancelled = 0;
  for (const row of rows) {
    payloads.push(row.payload || {});
    try {
      if (downloadPipelineQueue.cancel(row.id)) cancelled += 1;
    } catch (error) {
      logger.warn("playlists", "Could not cancel a removed track pipeline job", {
        queueJobId: row.id,
        reason: asAppError(error)?.message || String(error),
      });
    }
  }
  return { rows, payloads, cancelled };
}

async function withPlaylistCancellationLocks<T>(
  playlistIds: string[],
  operation: () => T | Promise<T>,
) {
  return withPlaylistMutationLock(playlistIds, operation);
}

function refreshJobs(jobs: DownloadJob[]) {
  return jobs.map((job) => {
    const current = downloadTracker.getJob(job.id);
    return current ? { ...job, ...current } : job;
  });
}

export async function stopOrphanedSlskdSearches() {
  if (!getDownloadClient("slskd").isConfigured()) return;
  await cancelSlskdWork([], [], listOrphanedDownloadProviderWork("slskd-search"));
}

function markDownloadWorkCancelledForJobs(jobs: DownloadJob[] = []) {
  const normalizedJobs = Array.isArray(jobs) ? jobs.filter((job) => job.id) : [];
  const rows = downloadPipelineQueue.list();
  db.transaction(() => {
    for (const job of normalizedJobs) {
      captureCancellationWork(
        jobCancellationWorkKey(job.id),
        [job],
        rows.filter((row) => row.payload?.jobId === job.id).map((row) => row.payload),
      );
    }
    cancelDownloadJobs(normalizedJobs.map((job) => job.id));
  })();
  return normalizedJobs;
}

export function markPlaylistDownloadWorkCancelled(playlistId: string, jobs: DownloadJob[] = []) {
  const safePlaylistId = normalizeId(playlistId);
  if (!safePlaylistId) {
    return { generation: 0, jobs: [], wasActive: false, jobsToRestore: [] };
  }
  const normalizedJobs = Array.isArray(jobs) ? jobs.filter((job) => job.id) : [];
  captureCancellationWork(
    `playlistCancellationWork:${safePlaylistId}`,
    normalizedJobs,
    downloadPipelineQueue
      .list()
      .filter((row) =>
        payloadBelongsToPlaylist(
          row.payload,
          safePlaylistId,
          new Set(normalizedJobs.map((job) => job.id)),
        ),
      )
      .map((row) => row.payload),
  );
  const generationBeforeCancellation = getPlaylistDownloadGeneration(safePlaylistId);
  const wasActive = isPipelinePayloadActive({
    playlistId: safePlaylistId,
    playlistGeneration: generationBeforeCancellation,
  });
  const jobsToRestore = normalizedJobs
    .filter((job) => !isDownloadJobCancelled(job.id))
    .map((job) => job.id);
  const generation = cancelPlaylistDownloadGeneration(safePlaylistId);
  cancelDownloadJobs(normalizedJobs.map((job) => job.id));
  return { generation, jobs: normalizedJobs, wasActive, jobsToRestore };
}

export function restoreMarkedPlaylistDownloadWork(
  playlistId: string,
  cancellation: ReturnType<typeof markPlaylistDownloadWorkCancelled> | null,
) {
  if (cancellation?.wasActive) {
    return restorePlaylistDownloadWork(playlistId, cancellation.jobsToRestore);
  }
  return restoreDownloadJobCancellations(cancellation?.jobsToRestore) > 0;
}

export async function cancelDownloadWorkForJobs(
  jobs: DownloadJob[] = [],
  { lock = true }: { lock?: boolean } = {},
) {
  const normalizedInput = Array.isArray(jobs)
    ? jobs.filter((job) => job.id).map((job) => ({ ...job }))
    : [];
  const normalizedJobs = markDownloadWorkCancelledForJobs(normalizedInput);
  const pipeline = cancelPipelineRowsForJobs(normalizedJobs);
  const playlistIds = normalizedJobs
    .map((job) => normalizeId(job.playlistId || job.playlistType))
    .filter(Boolean);
  const cancel = () => {
    const currentJobs = refreshJobs(normalizedJobs);
    const captured = readCancellationWork(normalizedJobs);
    const providerWork = listDownloadProviderWork({
      jobIds: currentJobs.map((job) => job.id),
      provider: "slskd-search",
    });
    return cancelProviderWork(
      [...pipeline.payloads, ...captured.flatMap((work) => work.payloads)],
      [...currentJobs, ...captured.flatMap((work) => work.jobs)],
      providerWork,
    );
  };
  // An album attempt led by a cancelled track still holds the tracks that
  // were not cancelled, and they start again untried.
  const settle = async () => {
    for (const payload of pipeline.payloads) await settleDroppedAlbumGrab(payload);
  };
  try {
    await (lock ? withPlaylistCancellationLocks(playlistIds, cancel) : cancel());
  } finally {
    await settle();
  }
  clearCancellationWork(normalizedJobs);
  return { cancelled: pipeline.cancelled };
}

export async function clearAllDownloadJobs(downloadTracker: DownloadTracker) {
  const jobs = downloadTracker.getAll();
  if (jobs.length === 0) return 0;
  const playlistIds = jobs.map((job) => normalizeId(job.playlistId || job.playlistType));
  try {
    await cancelDownloadWorkForJobs(jobs);
  } catch (error) {
    await withPlaylistCancellationLocks(playlistIds, () => {
      for (const job of jobs) {
        downloadTracker.setFailed(
          job.id,
          `Provider cancellation pending: ${asAppError(error)?.message || String(error)}`,
        );
      }
    });
    throw error;
  }
  return withPlaylistCancellationLocks(playlistIds, () => {
    let cleared = 0;
    for (const job of jobs) {
      if (downloadTracker.removeJob(job.id)) cleared += 1;
    }
    return cleared;
  });
}

export async function cancelPlaylistDownloadWork(
  playlistId: string,
  jobs: DownloadJob[] = [],
  { lock = true }: { lock?: boolean } = {},
) {
  const cancellation = markPlaylistDownloadWorkCancelled(playlistId, jobs);
  const safePlaylistId = normalizeId(playlistId);
  if (!safePlaylistId) return { cancelled: 0, generation: 0 };
  const { generation, jobs: normalizedJobs } = cancellation;
  const activePipeline = cancelPipelineRows(safePlaylistId, normalizedJobs);
  const cancel = () => {
    const currentJobs = refreshJobs(normalizedJobs);
    const captured = readCancellationWork(normalizedJobs, safePlaylistId);
    const providerWork = listDownloadProviderWork({
      playlistId: safePlaylistId,
      provider: "slskd-search",
    });
    return cancelProviderWork(
      [...activePipeline.payloads, ...captured.flatMap((work) => work.payloads)],
      [...currentJobs, ...captured.flatMap((work) => work.jobs)],
      providerWork,
    );
  };
  await (lock ? withPlaylistCancellationLocks([safePlaylistId], cancel) : cancel());
  clearCancellationWork(normalizedJobs, safePlaylistId);
  return { generation, cancelled: activePipeline.cancelled };
}
