import { db } from "../../config/db-sqlite.ts";
import { randomUUID } from "node:crypto";
import { withDownloadImportLock } from "./downloadLocks.ts";
import type {
  DownloadJobsRow,
  DownloadCancellationsRow,
  DownloadProviderWorkRow,
} from "../../db/rows.ts";

const attemptStmt = db.prepare<[string], Pick<DownloadJobsRow, "active_attempt_id">>(
  "SELECT active_attempt_id FROM download_jobs WHERE id = ?",
);
const saveAttemptStmt = db.prepare<[string | null, string]>(
  "UPDATE download_jobs SET active_attempt_id = ? WHERE id = ?",
);

export function getActiveDownloadAttemptId(jobId: string) {
  const safeJobId = normalizeId(jobId);
  if (!safeJobId) return null;
  return attemptStmt.get(safeJobId)?.active_attempt_id ?? null;
}

export function beginDownloadAttempt(jobId: string) {
  const id = randomUUID();
  setActiveDownloadAttemptId(jobId, id);
  return id;
}

export function setActiveDownloadAttemptId(jobId: string, id: string | null | undefined) {
  const safeJobId = normalizeId(jobId);
  if (!safeJobId) return;
  const value = typeof id === "string" && id.trim() ? id.trim() : null;
  saveAttemptStmt.run(value, safeJobId);
}

const playlistCancellationStmt = db.prepare<
  [string],
  Pick<DownloadCancellationsRow, "generation" | "state">
>(`SELECT generation, state FROM download_cancellations WHERE owner_id = ?`);
const insertActivePlaylistStmt = db.prepare<[string, number]>(
  `INSERT INTO download_cancellations (owner_id, generation, state, changed_at)
   VALUES (?, 0, 'active', ?)`,
);
const activateExistingPlaylistStmt = db.prepare<[number, string]>(
  `UPDATE download_cancellations
   SET generation = generation + 1, state = 'active', changed_at = ?
   WHERE owner_id = ?`,
);
const touchActivePlaylistStmt = db.prepare<[number, string]>(
  `UPDATE download_cancellations
   SET state = 'active', changed_at = ?
   WHERE owner_id = ?`,
);
const cancelNewPlaylistStmt = db.prepare<[string, number]>(
  `INSERT INTO download_cancellations (owner_id, generation, state, changed_at)
   VALUES (?, 0, 'cancelled', ?)`,
);
const cancelExistingPlaylistStmt = db.prepare<[number, string]>(
  `UPDATE download_cancellations
   SET state = 'cancelled', changed_at = ?
   WHERE owner_id = ?`,
);
const jobCancellationStmt = db.prepare<[string], Pick<DownloadJobsRow, "cancelled_at">>(
  "SELECT cancelled_at FROM download_jobs WHERE id = ?",
);
const cancelJobStmt = db.prepare<[number, string]>(
  "UPDATE download_jobs SET cancelled_at = ? WHERE id = ? AND cancelled_at IS NULL",
);
const restoreJobStmt = db.prepare<[string]>(
  "UPDATE download_jobs SET cancelled_at = NULL WHERE id = ? AND cancelled_at IS NOT NULL",
);
const jobActiveStateStmt = db.prepare<
  [string],
  Pick<
    DownloadJobsRow,
    "owner_id" | "owner_type" | "playlist_generation" | "active_attempt_id" | "cancelled_at"
  >
>(
  "SELECT owner_id, owner_type, playlist_generation, active_attempt_id, cancelled_at FROM download_jobs WHERE id = ?",
);

const providerWorkInsertStmt = db.prepare<[string, string, string, string, string, number]>(
  `INSERT OR IGNORE INTO download_provider_work
   (job_id, owner_id, provider, work_id, username, created_at)
   VALUES (?, ?, ?, ?, ?, ?)`,
);
const providerWorkDeleteStmt = db.prepare<[string, string]>(
  `DELETE FROM download_provider_work
   WHERE provider = ? AND work_id = ?`,
);

export function normalizeId(value: unknown) {
  return String(value || "").trim();
}

function readPlaylistCancellation(playlistId: unknown) {
  const safePlaylistId = normalizeId(playlistId);
  if (!safePlaylistId) return null;
  return playlistCancellationStmt.get(safePlaylistId) || null;
}

export function getPlaylistDownloadGeneration(playlistId: unknown) {
  return Number(readPlaylistCancellation(playlistId)?.generation || 0);
}

export function activatePlaylistDownloadGeneration(playlistId: unknown) {
  const safePlaylistId = normalizeId(playlistId);
  if (!safePlaylistId) return 0;
  const now = Date.now();
  const activate = db.transaction(() => {
    const current = readPlaylistCancellation(safePlaylistId);
    if (!current) {
      insertActivePlaylistStmt.run(safePlaylistId, now);
      return 0;
    }
    if (current.state === "cancelled") {
      activateExistingPlaylistStmt.run(now, safePlaylistId);
    } else {
      touchActivePlaylistStmt.run(now, safePlaylistId);
    }
    return getPlaylistDownloadGeneration(safePlaylistId);
  });
  return activate();
}

export function cancelPlaylistDownloadGeneration(playlistId: unknown) {
  const safePlaylistId = normalizeId(playlistId);
  if (!safePlaylistId) return 0;
  const now = Date.now();
  const cancel = db.transaction(() => {
    const current = readPlaylistCancellation(safePlaylistId);
    if (!current) {
      cancelNewPlaylistStmt.run(safePlaylistId, now);
      return 0;
    }
    if (current.state !== "cancelled") {
      cancelExistingPlaylistStmt.run(now, safePlaylistId);
    }
    return getPlaylistDownloadGeneration(safePlaylistId);
  });
  return cancel();
}

export function cancelDownloadJob(jobId: unknown) {
  const safeJobId = normalizeId(jobId);
  if (!safeJobId) return false;
  return cancelDownloadJobs([safeJobId]) > 0;
}

export function cancelDownloadJobs(jobIds: string[] = []) {
  const safeJobIds = [
    ...new Set((Array.isArray(jobIds) ? jobIds : []).map(normalizeId).filter(Boolean)),
  ];
  if (safeJobIds.length === 0) return 0;
  const now = Date.now();
  const cancel = db.transaction(() => {
    let changes = 0;
    for (const jobId of safeJobIds) {
      changes += cancelJobStmt.run(now, jobId).changes;
    }
    return changes;
  });
  return cancel();
}

export function restorePlaylistDownloadWork(playlistId: unknown, jobIds: string[] = []) {
  const safePlaylistId = normalizeId(playlistId);
  if (!safePlaylistId) return false;
  const safeJobIds = [...new Set(jobIds.map(normalizeId).filter(Boolean))];
  db.transaction(() => {
    const now = Date.now();
    if (!readPlaylistCancellation(safePlaylistId)) {
      insertActivePlaylistStmt.run(safePlaylistId, now);
    } else {
      touchActivePlaylistStmt.run(now, safePlaylistId);
    }
    for (const jobId of safeJobIds) restoreJobStmt.run(jobId);
  })();
  return true;
}

export function restoreDownloadJobCancellations(jobIds: string[] = []) {
  const safeJobIds = [
    ...new Set((Array.isArray(jobIds) ? jobIds : []).map(normalizeId).filter(Boolean)),
  ];
  if (safeJobIds.length === 0) return 0;
  const restore = db.transaction(() => {
    let restored = 0;
    for (const jobId of safeJobIds) restored += restoreJobStmt.run(jobId).changes;
    return restored;
  });
  return restore();
}

export function registerDownloadProviderWork({
  jobId,
  playlistId,
  provider,
  workId,
  username = "",
}: {
  jobId?: string | null;
  playlistId?: string | null;
  provider?: string;
  workId?: string;
  username?: string;
} = {}) {
  const safeJobId = normalizeId(jobId);
  const safePlaylistId = normalizeId(playlistId);
  const safeProvider = normalizeId(provider);
  const safeWorkId = normalizeId(workId);
  const safeUsername = normalizeId(username);
  if (!safeJobId || !safeProvider || !safeWorkId) return false;
  providerWorkInsertStmt.run(
    safeJobId,
    safePlaylistId,
    safeProvider,
    safeWorkId,
    safeUsername,
    Date.now(),
  );
  return true;
}

export function listDownloadProviderWork({
  jobIds = [],
  playlistId = null,
  provider = null,
}: { jobIds?: string[]; playlistId?: string | null; provider?: string | null } = {}) {
  const safeJobIds = [
    ...new Set((Array.isArray(jobIds) ? jobIds : []).map(normalizeId).filter(Boolean)),
  ];
  const safePlaylistId = normalizeId(playlistId);
  const safeProvider = normalizeId(provider);
  const clauses = [];
  const params = [];
  if (safeProvider) {
    clauses.push("provider = ?");
    params.push(safeProvider);
  }
  const scope = [];
  if (safePlaylistId) {
    scope.push("owner_id = ?");
    params.push(safePlaylistId);
  }
  if (safeJobIds.length > 0) {
    scope.push(`job_id IN (${safeJobIds.map(() => "?").join(", ")})`);
    params.push(...safeJobIds);
  }
  if (scope.length === 0) return [];
  clauses.push(`(${scope.join(" OR ")})`);
  return db
    .prepare<string[], DownloadProviderWorkRow>(
      `SELECT job_id, owner_id, provider, work_id, username, created_at
     FROM download_provider_work
     WHERE ${clauses.join(" AND ")}
     ORDER BY created_at, work_id`,
    )
    .all(...params);
}

const orphanedProviderWorkStmt = db.prepare<[string], DownloadProviderWorkRow>(
  `SELECT job_id, owner_id, provider, work_id, username, created_at
   FROM download_provider_work AS work
   WHERE provider = ? AND NOT EXISTS (SELECT 1 FROM download_jobs AS job WHERE job.id = work.job_id)
   ORDER BY created_at, work_id`,
);

export function listOrphanedDownloadProviderWork(provider: unknown) {
  return orphanedProviderWorkStmt.all(normalizeId(provider));
}

export function clearDownloadProviderWork({
  provider,
  workId,
}: { provider?: string; workId?: string } = {}) {
  const safeProvider = normalizeId(provider);
  const safeWorkId = normalizeId(workId);
  if (!safeProvider || !safeWorkId) return 0;
  return providerWorkDeleteStmt.run(safeProvider, safeWorkId).changes;
}

// A cancellation pass records the work it must clean up for a track under this
// key before it starts, and removes it once the cleanup is done.
export const jobCancellationWorkKey = (jobId: unknown) =>
  `downloadCancellationWork:${normalizeId(jobId)}`;

const settingExistsStmt = db.prepare<[string], 1>("SELECT 1 FROM settings WHERE key = ?");

export function isJobCancellationRunning(jobId: unknown) {
  return Boolean(normalizeId(jobId) && settingExistsStmt.get(jobCancellationWorkKey(jobId)));
}

export function isDownloadJobCancelled(jobId: unknown) {
  const safeJobId = normalizeId(jobId);
  return Boolean(safeJobId && jobCancellationStmt.get(safeJobId)?.cancelled_at != null);
}

type PipelinePayloadFields = {
  jobId?: unknown;
  playlistId?: unknown;
  playlistGeneration?: unknown;
  downloadAttemptId?: unknown;
};

// A cancelled job or playlist has a cancellation pass that removes the work
// its steps started.
export function isPipelinePayloadCancelled(payload: PipelinePayloadFields = {}) {
  const jobId = normalizeId(payload.jobId);
  if (jobId && isDownloadJobCancelled(jobId)) return true;
  const playlistId = normalizeId(payload.playlistId);
  if (!playlistId) return false;
  const current = readPlaylistCancellation(playlistId);
  if (!current) return Number(payload.playlistGeneration || 0) !== 0;
  if (current.state === "cancelled") return true;
  return Number(payload.playlistGeneration || 0) !== Number(current.generation || 0);
}

function isPlaylistGenerationActive(playlistId: string, playlistGeneration: unknown) {
  const current = readPlaylistCancellation(playlistId);
  if (!current) return Number(playlistGeneration || 0) === 0;
  return (
    current.state !== "cancelled" &&
    Number(playlistGeneration || 0) === Number(current.generation || 0)
  );
}

function matchesJobAttemptAndOwner(
  jobState: ReturnType<typeof jobActiveStateStmt.get>,
  playlistId: string,
  payload: PipelinePayloadFields,
) {
  if (
    payload.downloadAttemptId !== undefined &&
    (jobState?.active_attempt_id ?? null) !== (payload.downloadAttemptId || null)
  ) {
    return false;
  }
  if (!jobState || !playlistId) return true;
  return (
    (jobState.owner_id || jobState.owner_type) === playlistId &&
    Number(jobState.playlist_generation || 0) === Number(payload.playlistGeneration || 0)
  );
}

export function isPipelinePayloadActive(payload: PipelinePayloadFields = {}) {
  const jobId = normalizeId(payload.jobId);
  const jobState = jobId ? jobActiveStateStmt.get(jobId) : undefined;
  if (jobId && (!jobState || jobState.cancelled_at != null)) return false;
  const playlistId = normalizeId(payload.playlistId);
  if (playlistId && !isPlaylistGenerationActive(playlistId, payload.playlistGeneration)) {
    return false;
  }
  return matchesJobAttemptAndOwner(jobState, playlistId, payload);
}

export async function withPipelineCommitLock<T>(
  payload: PipelinePayloadFields,
  operation: () => T | Promise<T>,
): Promise<{ cancelled: true; result: null } | { cancelled: false; result: Awaited<T> }> {
  if (!isPipelinePayloadActive(payload)) return { cancelled: true, result: null };
  const playlistId = normalizeId(payload.playlistId);
  if (!playlistId) {
    return { cancelled: false, result: await operation() };
  }
  return withDownloadImportLock(playlistId, async () => {
    if (!isPipelinePayloadActive(payload)) {
      return { cancelled: true, result: null };
    }
    return { cancelled: false, result: await operation() };
  });
}
