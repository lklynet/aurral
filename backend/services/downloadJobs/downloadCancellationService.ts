import * as v from "valibot";
import { unknownList } from "../../../lib/unknownList.ts";
import { getDownloadClient } from "../download/downloadClientSettings.ts";
import { mapWithConcurrency } from "../discovery/helpers.ts";
import { contractSource } from "../download/nativeSources.ts";
import type { DownloadSource } from "../download/downloadSource.ts";
import { discardSourceWork } from "../download/sourcePipeline.ts";
import { downloadPipelineQueue } from "../jobs/queues.ts";
import { logger } from "../logger.ts";
import { withDownloadImportLock, withPlaylistMutationLock } from "./downloadLocks.ts";
import { downloadTracker, type DownloadJob, type DownloadTracker } from "./downloadTracker.ts";
import { startWaitingSlskdSearches } from "./slskdSearchSlots.ts";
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
const cancelledJobSchema = v.looseObject({ id: v.string() });
const recordSchema = v.record(v.string(), v.unknown());

type CancelledJob = v.InferOutput<typeof cancelledJobSchema>;
type CancelledPayload = v.InferOutput<typeof recordSchema>;
type CancelledWork = { jobs: CancelledJob[]; payloads: CancelledPayload[] };

const NO_WORK: v.InferOutput<typeof cancellationWorkSchema> = { jobs: [], payloads: [] };
const playlistWorkKey = (playlistId: string) => `playlistCancellationWork:${playlistId}`;

const forgetWorkStmt = db.prepare<[string]>(
  "DELETE FROM settings WHERE key IN (SELECT value FROM json_each(?))",
);

const readWork = (key: string) => dbOps.getJSONSetting(key, cancellationWorkSchema) ?? NO_WORK;

// What a cancellation must clean up is saved before anything is cancelled, so
// a pass that a restart cut short is finished by the next one.
function saveWork(key: string, { jobs, payloads }: CancelledWork) {
  const previous = readWork(key);
  const unique = (values: unknown[]) => [
    ...new Map(values.map((value) => [JSON.stringify(value), value])).values(),
  ];
  dbOps.setJSONSetting(key, {
    jobs: unique([...previous.jobs, ...jobs]),
    payloads: unique([...previous.payloads, ...payloads]),
  });
}

function readSavedWork(keys: string[]): CancelledWork {
  const saved = keys.map(readWork);
  return {
    jobs: saved.flatMap((work) => work.jobs.filter((job) => v.is(cancelledJobSchema, job))),
    payloads: saved.flatMap((work) =>
      work.payloads.filter((payload) => v.is(recordSchema, payload)),
    ),
  };
}

const record = (value: unknown) => (v.is(recordSchema, value) ? value : {});
const candidateUser = (candidate: unknown) => record(record(candidate).raw).user;

function slskdTransfers(payload: CancelledPayload, job: CancelledJob | undefined) {
  const indexed = unknownList(payload.candidates)[Number(payload.candidateIndex || 0)];
  return [
    payload.legacyTransfer,
    ...unknownList(payload.albumTransfers),
    ...unknownList(record(payload.batch).transfers),
  ].map((value) => {
    const transfer = record(value);
    const username =
      transfer.username ||
      candidateUser(payload.candidate) ||
      candidateUser(indexed) ||
      job?.remoteUsername;
    return { id: normalizeId(transfer.id), username: normalizeId(username) };
  });
}

function slskdWork({ jobs, payloads }: CancelledWork) {
  const byId = new Map(jobs.map((job) => [job.id, job]));
  const slskdJobs = jobs.filter((job) => job.downloadSource === "slskd");
  const searches = [
    ...payloads.flatMap(({ searchIds, searchId, jobId }) => [
      ...unknownList(searchIds),
      searchId,
      byId.get(String(jobId))?.slskdSearchId,
    ]),
    ...slskdJobs.map((job) => job.slskdSearchId),
  ];
  const transfers = [
    ...payloads.flatMap((payload) => slskdTransfers(payload, byId.get(String(payload.jobId)))),
    ...slskdJobs.map((job) => ({
      id: normalizeId(job.downloadClientId),
      username: normalizeId(job.remoteUsername),
    })),
  ].filter(({ id, username }) => id && username);
  return {
    searchIds: searches.map(normalizeId).filter(Boolean),
    transfers: [
      ...new Map(transfers.map((entry) => [`${entry.username}\0${entry.id}`, entry])).values(),
    ],
  };
}

async function cancelSlskdWork(work: CancelledWork, providerSearchIds: string[]) {
  const client = getDownloadClient("slskd");
  const { transfers, searchIds } = slskdWork(work);
  const searches = [...new Set([...searchIds, ...providerSearchIds])];
  if (searches.length + transfers.length === 0) return;
  if (!client.isConfigured())
    throw new Error("slskd is not configured; tracked work cannot be cancelled");
  const failures: unknown[] = [];
  const cancel = async (id: string, remove: () => Promise<unknown>) => {
    try {
      if (await remove()) return true;
      throw new Error("slskd did not confirm the cancellation");
    } catch (error) {
      logger.warn("slskd", "Could not cancel a removed search or transfer", {
        id,
        reason: asAppError(error)?.message || String(error),
      });
      failures.push(error);
      return false;
    }
  };
  await mapWithConcurrency(searches, 4, async (workId) => {
    if (await cancel(workId, () => client.deleteSearch(workId, { timeoutMs: 20000 })))
      clearDownloadProviderWork({ provider: "slskd-search", workId });
  });
  for (const { id, username } of transfers)
    await cancel(id, () => client.deleteTransfer(username, id, { remove: true }));
  if (failures.length > 0) throw new AggregateError(failures, "Could not cancel slskd work");
}

// A job's staging folder goes even when no step of it is queued, and the
// download its source started goes once no job left takes a track from it.
async function cancelSourceWork({ jobs, payloads }: CancelledWork) {
  const work = new Map<string, { source: DownloadSource; pendingId: string | null }>();
  const add = (jobId: string, sourceId: unknown, pendingId: string) => {
    const source = contractSource(normalizeId(sourceId));
    if (source && jobId)
      work.set(jobId, { source, pendingId: pendingId || (work.get(jobId)?.pendingId ?? null) });
  };
  for (const job of jobs)
    add(job.id, job.downloadSource || job.downloadClient, normalizeId(job.downloadClientId));
  for (const payload of payloads)
    add(normalizeId(payload.jobId), payload.source, normalizeId(payload.pendingId));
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

export async function stopOrphanedSlskdSearches() {
  if (!getDownloadClient("slskd").isConfigured()) return;
  const orphaned = listOrphanedDownloadProviderWork("slskd-search");
  await cancelSlskdWork(
    { jobs: [], payloads: [] },
    orphaned.map((work) => work.work_id),
  );
}

const queuedSteps = (belongs: (payload: CancelledPayload) => boolean) =>
  downloadPipelineQueue
    .list()
    .flatMap(({ id, payload }) => (payload && belongs(payload) ? [{ id, payload }] : []));

function playlistSteps(playlistId: string, jobs: DownloadJob[]) {
  const jobIds = new Set<unknown>(jobs.map((job) => job.id));
  return queuedSteps((payload) => payload.playlistId === playlistId || jobIds.has(payload.jobId));
}

function stopSteps(steps: ReturnType<typeof queuedSteps>) {
  let cancelled = 0;
  for (const step of steps) if (downloadPipelineQueue.cancel(step.id)) cancelled += 1;
  if (cancelled > 0) startWaitingSlskdSearches();
  return cancelled;
}

// A provider that is off, unreachable, or failing keeps its download, and
// Aurral still lets go of the jobs, so it never blocks a cancel or a delete.
async function removeWork(jobs: DownloadJob[], playlistId: string | null) {
  const keys = jobs.map((job) => jobCancellationWorkKey(job.id));
  if (playlistId) keys.push(playlistWorkKey(playlistId));
  const saved = readSavedWork(keys);
  const current = jobs.map((job) => ({ ...job, ...downloadTracker.getJob(job.id) }));
  // Lookups keep the last of a job's entries, and what it holds now is newest.
  const work = { jobs: [...saved.jobs, ...current], payloads: saved.payloads };
  const scope = playlistId ? { playlistId } : { jobIds: jobs.map((job) => job.id) };
  const searches = listDownloadProviderWork({ ...scope, provider: "slskd-search" });
  const results = await Promise.allSettled([
    cancelSlskdWork(
      work,
      searches.map((search) => search.work_id),
    ),
    cancelSourceWork(work),
  ]);
  for (const result of results)
    if (result.status === "rejected")
      logger.warn("downloads", "Cancelled in Aurral, but a download provider kept its work", {
        reason: asAppError(result.reason)?.message || String(result.reason),
      });
  forgetWorkStmt.run(JSON.stringify(keys));
}

export function markPlaylistDownloadWorkCancelled(playlistId: string, jobs: DownloadJob[] = []) {
  saveWork(playlistWorkKey(playlistId), {
    jobs,
    payloads: playlistSteps(playlistId, jobs).map((step) => step.payload),
  });
  const wasActive = isPipelinePayloadActive({
    playlistId,
    playlistGeneration: getPlaylistDownloadGeneration(playlistId),
  });
  const jobIds = jobs.map((job) => job.id);
  const jobsToRestore = jobIds.filter((id) => !isDownloadJobCancelled(id));
  const generation = cancelPlaylistDownloadGeneration(playlistId);
  cancelDownloadJobs(jobIds);
  return { generation, wasActive, jobsToRestore };
}

export function restoreMarkedPlaylistDownloadWork(
  playlistId: string,
  cancellation: ReturnType<typeof markPlaylistDownloadWorkCancelled> | null,
) {
  return cancellation?.wasActive
    ? restorePlaylistDownloadWork(playlistId, cancellation.jobsToRestore)
    : restoreDownloadJobCancellations(cancellation?.jobsToRestore) > 0;
}

const jobOwners = (jobs: DownloadJob[]) => jobs.map((job) => job.playlistId || job.playlistType);

// A finished job has no step committing for it, so only a job that has not
// ended can still be recording provider work or writing a file under the
// import lock.
const IDLE_JOB_STATUSES = new Set<DownloadJob["status"]>(["done", "failed", "cancelled"]);

export async function cancelDownloadWorkForJobs(
  jobs: DownloadJob[],
  { lock = true }: { lock?: boolean } = {},
) {
  const jobIds = new Set<unknown>(jobs.map((job) => job.id));
  const steps = queuedSteps((payload) => jobIds.has(payload.jobId));
  const payloads = Map.groupBy(
    steps.map((step) => step.payload),
    (payload) => payload.jobId,
  );
  db.transaction(() => {
    for (const job of jobs)
      saveWork(jobCancellationWorkKey(job.id), {
        jobs: [job],
        payloads: payloads.get(job.id) ?? [],
      });
    cancelDownloadJobs(jobs.map((job) => job.id));
  })();
  const cancelled = stopSteps(steps);
  const remove = () => removeWork(jobs, null);
  // Only a step of these very jobs still queued or running after the stop
  // can record provider work or write a file while the work is removed, so
  // only then does cleanup drain the owner's steps. A job that has not
  // ended still needs the import lock against a commit of its own. Finished
  // jobs with no step left need neither: the cancellations written above
  // already keep links and later steps out.
  const stepStillActive = downloadPipelineQueue
    .list()
    .some(({ payload }) =>
      payload
        ? jobIds.has(payload.jobId) ||
          unknownList(payload.albumGroupJobIds).some((id) => jobIds.has(id))
        : false,
    );
  const jobStillActive = jobs.some((job) => {
    const status = downloadTracker.getJob(job.id)?.status ?? job.status;
    return !IDLE_JOB_STATUSES.has(status);
  });
  const removeLocked = async () => {
    if (!lock) return remove();
    if (stepStillActive) return withPlaylistMutationLock(jobOwners(jobs), remove);
    if (jobStillActive) return withDownloadImportLock(jobOwners(jobs), remove);
    return remove();
  };
  try {
    await removeLocked();
  } finally {
    // An album attempt led by a cancelled track still holds the tracks that
    // were not cancelled, and they start again untried.
    for (const { payload } of steps) await settleDroppedAlbumGrab(payload);
  }
  return { cancelled };
}

export async function clearAllDownloadJobs(downloadTracker: DownloadTracker) {
  const jobs = downloadTracker.getAll();
  if (jobs.length === 0) return 0;
  await cancelDownloadWorkForJobs(jobs);
  return withPlaylistMutationLock(
    jobOwners(jobs),
    () => jobs.filter((job) => downloadTracker.removeJob(job.id)).length,
  );
}

export async function cancelPlaylistDownloadWork(
  playlistId: string,
  jobs: DownloadJob[] = [],
  { lock = true }: { lock?: boolean } = {},
) {
  const { generation } = markPlaylistDownloadWorkCancelled(playlistId, jobs);
  const cancelled = stopSteps(playlistSteps(playlistId, jobs));
  const remove = () => removeWork(jobs, playlistId);
  await (lock ? withPlaylistMutationLock([playlistId], remove) : remove());
  return { generation, cancelled };
}
