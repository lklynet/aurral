import { randomUUID } from "node:crypto";
import { db } from "../../config/db-sqlite.ts";
import type {
  DownloadJobsRow,
  DownloadCancellationsRow,
  DownloadProviderWorkRow,
} from "../../db/rows.ts";
import { withDownloadImportLock } from "./downloadLocks.ts";

const saveAttemptStmt = db.prepare<[string | null, string]>(
  "UPDATE download_jobs SET active_attempt_id = ? WHERE id = ?",
);
const generationStmt = db.prepare<[string], Pick<DownloadCancellationsRow, "generation" | "state">>(
  "SELECT generation, state FROM download_cancellations WHERE owner_id = ?",
);

// Work of a cancelled generation stays cancelled, so an owner that runs again
// gets the next one. A cancellation that is taken back keeps its generation.
const saveGeneration = (onConflict: string, state: "active" | "cancelled") =>
  db.prepare<[string, number], Pick<DownloadCancellationsRow, "generation">>(`
    INSERT INTO download_cancellations (owner_id, generation, state, changed_at)
    VALUES (?, 0, '${state}', ?)
    ON CONFLICT (owner_id) DO UPDATE
      SET ${onConflict} state = excluded.state, changed_at = excluded.changed_at
    RETURNING generation
  `);
const activateStmt = saveGeneration("generation = generation + (state = 'cancelled'),", "active");
const restoreGenerationStmt = saveGeneration("", "active");
const cancelGenerationStmt = saveGeneration("", "cancelled");

const cancelJobsStmt = db.prepare<[number, string]>(
  `UPDATE download_jobs SET cancelled_at = ?
   WHERE id IN (SELECT value FROM json_each(?)) AND cancelled_at IS NULL`,
);
const restoreJobsStmt = db.prepare<[string]>(
  `UPDATE download_jobs SET cancelled_at = NULL
   WHERE id IN (SELECT value FROM json_each(?)) AND cancelled_at IS NOT NULL`,
);
const jobStateStmt = db.prepare<
  [string],
  Pick<
    DownloadJobsRow,
    "owner_id" | "owner_type" | "playlist_generation" | "active_attempt_id" | "cancelled_at"
  >
>(
  `SELECT owner_id, owner_type, playlist_generation, active_attempt_id, cancelled_at
   FROM download_jobs WHERE id = ?`,
);

export function normalizeId(value: unknown) {
  return String(value || "").trim();
}

export const getActiveDownloadAttemptId = (jobId: string) =>
  jobStateStmt.get(normalizeId(jobId))?.active_attempt_id ?? null;

export function setActiveDownloadAttemptId(jobId: string, id: string | null | undefined) {
  saveAttemptStmt.run(normalizeId(id) || null, normalizeId(jobId));
}

export function beginDownloadAttempt(jobId: string) {
  const id = randomUUID();
  setActiveDownloadAttemptId(jobId, id);
  return id;
}

export const getPlaylistDownloadGeneration = (playlistId: unknown) =>
  generationStmt.get(normalizeId(playlistId))?.generation ?? 0;

const changeGeneration = (stmt: typeof activateStmt) => (playlistId: unknown) => {
  const id = normalizeId(playlistId);
  return id ? (stmt.get(id, Date.now())?.generation ?? 0) : 0;
};
export const activatePlaylistDownloadGeneration = changeGeneration(activateStmt);
export const cancelPlaylistDownloadGeneration = changeGeneration(cancelGenerationStmt);
const restorePlaylistDownloadGeneration = changeGeneration(restoreGenerationStmt);

export const cancelDownloadJobs = (jobIds: string[] = []) =>
  cancelJobsStmt.run(Date.now(), JSON.stringify(jobIds.map(normalizeId))).changes;

export const cancelDownloadJob = (jobId: string) => cancelDownloadJobs([jobId]) > 0;

export const restoreDownloadJobCancellations = (jobIds: string[] = []) =>
  restoreJobsStmt.run(JSON.stringify(jobIds.map(normalizeId))).changes;

export const restorePlaylistDownloadWork = db.transaction(
  (playlistId: string, jobIds: string[] = []) => {
    restorePlaylistDownloadGeneration(playlistId);
    restoreDownloadJobCancellations(jobIds);
    return true;
  },
);

const addProviderWorkStmt = db.prepare<[string, string, string, string, string, number]>(
  `INSERT OR IGNORE INTO download_provider_work
   (job_id, owner_id, provider, work_id, username, created_at)
   VALUES (?, ?, ?, ?, ?, ?)`,
);
const removeProviderWorkStmt = db.prepare<[string, string]>(
  "DELETE FROM download_provider_work WHERE provider = ? AND work_id = ?",
);
const selectProviderWork = <Values extends string[]>(where: string) =>
  db.prepare<Values, DownloadProviderWorkRow>(
    `SELECT job_id, owner_id, provider, work_id, username, created_at
     FROM download_provider_work AS work WHERE ${where} ORDER BY created_at, work_id`,
  );
const providerWorkStmt = selectProviderWork<[string, string, string, string]>(
  `(owner_id = ? OR job_id IN (SELECT value FROM json_each(?))) AND (? = '' OR provider = ?)`,
);
const orphanedProviderWorkStmt = selectProviderWork<[string]>(
  `provider = ? AND NOT EXISTS (SELECT 1 FROM download_jobs AS job WHERE job.id = work.job_id)`,
);

export function registerDownloadProviderWork(work: {
  jobId?: string | null;
  playlistId?: string | null;
  provider: string;
  workId?: string;
  username?: string;
}) {
  const jobId = normalizeId(work.jobId);
  const workId = normalizeId(work.workId);
  if (!jobId || !workId) return false;
  const username = normalizeId(work.username);
  const owner = normalizeId(work.playlistId);
  addProviderWorkStmt.run(jobId, owner, work.provider, workId, username, Date.now());
  return true;
}

export function listDownloadProviderWork({
  jobIds = [],
  playlistId = null,
  provider = "",
}: {
  jobIds?: string[];
  playlistId?: string | null;
  provider?: string;
}) {
  // Work without an owner is stored under '', which no owner may match.
  const owner = normalizeId(playlistId) || "\0";
  return providerWorkStmt.all(owner, JSON.stringify(jobIds), provider, provider);
}

export const listOrphanedDownloadProviderWork = (provider: string) =>
  orphanedProviderWorkStmt.all(provider);

export const clearDownloadProviderWork = ({
  provider,
  workId,
}: {
  provider: string;
  workId?: string;
}) => removeProviderWorkStmt.run(provider, normalizeId(workId)).changes;

// A cancellation pass records the work it must clean up for a track under this
// key before it starts, and removes it once the cleanup is done.
export const jobCancellationWorkKey = (jobId: unknown) =>
  `downloadCancellationWork:${normalizeId(jobId)}`;

const settingExistsStmt = db.prepare<[string], 1>("SELECT 1 FROM settings WHERE key = ?");

export const isJobCancellationRunning = (jobId: unknown) =>
  Boolean(settingExistsStmt.get(jobCancellationWorkKey(jobId)));

export const isDownloadJobCancelled = (jobId: unknown) =>
  jobStateStmt.get(normalizeId(jobId))?.cancelled_at != null;

type PipelinePayloadFields = {
  jobId?: unknown;
  playlistId?: unknown;
  playlistGeneration?: unknown;
  downloadAttemptId?: unknown;
};

function isGenerationActive(playlistId: string, playlistGeneration: unknown) {
  if (!playlistId) return true;
  const current = generationStmt.get(playlistId);
  return (
    current?.state !== "cancelled" && Number(playlistGeneration || 0) === (current?.generation ?? 0)
  );
}

// A cancelled job or playlist has a cancellation pass that removes the work
// its steps started.
export const isPipelinePayloadCancelled = (payload: PipelinePayloadFields) =>
  isDownloadJobCancelled(payload.jobId) ||
  !isGenerationActive(normalizeId(payload.playlistId), payload.playlistGeneration);

function ownsJob(
  job: NonNullable<ReturnType<typeof jobStateStmt.get>>,
  playlistId: string,
  { downloadAttemptId, playlistGeneration }: PipelinePayloadFields,
) {
  if (downloadAttemptId !== undefined && job.active_attempt_id !== (downloadAttemptId || null))
    return false;
  return (
    !playlistId ||
    ((job.owner_id || job.owner_type) === playlistId &&
      Number(job.playlist_generation || 0) === Number(playlistGeneration || 0))
  );
}

export function isPipelinePayloadActive(payload: PipelinePayloadFields) {
  const jobId = normalizeId(payload.jobId);
  const playlistId = normalizeId(payload.playlistId);
  if (!isGenerationActive(playlistId, payload.playlistGeneration)) return false;
  if (!jobId) return !payload.downloadAttemptId;
  const job = jobStateStmt.get(jobId);
  return job?.cancelled_at === null && ownsJob(job, playlistId, payload);
}

// A job as its own step, for work done on it outside the pipeline.
export const currentStepOf = (job: {
  id: string;
  playlistId: string | null;
  playlistType: string;
  playlistGeneration: number;
}) => ({
  jobId: job.id,
  playlistId: job.playlistId || job.playlistType,
  playlistGeneration: job.playlistGeneration,
  downloadAttemptId: getActiveDownloadAttemptId(job.id),
});

export async function withPipelineCommitLock<T>(
  payload: PipelinePayloadFields,
  operation: () => T | Promise<T>,
): Promise<{ cancelled: true; result: null } | { cancelled: false; result: Awaited<T> }> {
  const commit = async () =>
    isPipelinePayloadActive(payload)
      ? { cancelled: false as const, result: await operation() }
      : { cancelled: true as const, result: null };
  const playlistId = normalizeId(payload.playlistId);
  return playlistId && isPipelinePayloadActive(payload)
    ? withDownloadImportLock(playlistId, commit)
    : commit();
}
