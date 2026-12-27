import * as v from "valibot";
import { db, dbHelpers } from "../../config/db-sqlite.ts";
import { downloadTracker, type DownloadJob, type JobFields } from "./downloadTracker.ts";
import { parseJobPayload } from "../jobs/queue.ts";
import type { JobsRow, DownloadJobsRow, SettingsRow } from "../../db/rows.ts";
import { flowPlaylistConfig } from "../playlists/flowPlaylistConfig.ts";
import {
  beginDownloadAttempt,
  cancelDownloadJob,
  getActiveDownloadAttemptId,
  setActiveDownloadAttemptId,
} from "./downloadCancellation.ts";
import { buildTrackDestination } from "../downloadPaths.ts";
import { sanitizePathPart } from "../downloadUtils.ts";
import { unknownList } from "../../../lib/unknownList.ts";
import { normalizeLockOwners, withDownloadStepLock } from "./downloadLocks.ts";

const settingStmt = db.prepare<[string], Pick<SettingsRow, "value">>(
  "SELECT value FROM settings WHERE key = ?",
);
const saveSettingStmt = db.prepare<[string, string]>(
  "INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)",
);
const ownerStmt = db.prepare<
  [string],
  Pick<
    DownloadJobsRow,
    "owner_id" | "owner_type" | "playlist_generation" | "active_attempt_id" | "cancelled_at"
  >
>(
  `SELECT owner_id, owner_type, playlist_generation, active_attempt_id, cancelled_at
   FROM download_jobs WHERE id = ?`,
);
const pruneSettledTransfersStmt = db.prepare(`
  DELETE FROM settings WHERE key LIKE 'downloadJobTransfers:%' AND NOT EXISTS (
    SELECT 1 FROM json_each(CASE WHEN json_valid(settings.value) THEN settings.value ELSE '[]' END) AS transfer
    JOIN download_jobs AS job
      ON job.id = CASE transfer.type WHEN 'object' THEN json_extract(transfer.value, '$.toJobId') END
    WHERE job.status IN ('pending', 'downloading', 'blocked'))
`);

export type OwnedPayload = {
  jobId?: unknown;
  playlistId?: unknown;
  playlistGeneration?: unknown;
  downloadAttemptId?: unknown;
  albumGroupJobIds?: unknown;
};

const queuedStepsStmt = db.prepare<[string], Pick<JobsRow, "id" | "payload">>(`
  SELECT id, payload FROM jobs
  WHERE queue = 'download-pipeline' AND state IN ('pending', 'running')
    AND json_extract(payload, '$.jobId') = ?
`);
const savePayloadStmt = db.prepare<[string, number]>("UPDATE jobs SET payload = ? WHERE id = ?");
const SOURCE_COLUMNS = [
  "download_source",
  "download_client",
  "download_client_id",
  "release_guid",
  "release_title",
  "indexer_id",
  "indexer_name",
  "slskd_search_id",
  "slskd_batch_id",
  "remote_username",
  "remote_filename",
].join(", ");
const copySourceStmt = db.prepare<[string, string]>(`
  UPDATE download_jobs
  SET (${SOURCE_COLUMNS}) = (SELECT ${SOURCE_COLUMNS} FROM download_jobs WHERE id = ?)
  WHERE id = ?
`);
const deleteJobStmt = db.prepare<[string]>("DELETE FROM download_jobs WHERE id = ?");

const transfersSchema = v.array(
  v.looseObject({
    fromJobId: v.string(),
    fromPlaylistId: v.string(),
    fromGeneration: v.number(),
    fromAttemptId: v.nullable(v.string()),
    toJobId: v.string(),
    toPlaylistId: v.string(),
    toGeneration: v.number(),
    toAttemptId: v.nullable(v.string()),
    destination: v.string(),
    track: v.looseObject({}),
  }),
);

type DownloadTransfer = v.InferOutput<typeof transfersSchema>[number];

function readTransfers(jobId: string) {
  const key = `downloadJobTransfers:${jobId}`;
  return dbHelpers.readJSON(transfersSchema, settingStmt.get(key)?.value, key) ?? [];
}

function currentJob(jobId: string) {
  const job = downloadTracker.getJob(jobId);
  const row = ownerStmt.get(jobId);
  return job && row
    ? {
        ...job,
        playlistId: row.owner_id,
        playlistType: row.owner_type,
        playlistGeneration: row.playlist_generation,
      }
    : null;
}

export function downloadDestinationForJob(
  job: Pick<DownloadJob, "artistName" | "albumName" | "albumMbid"> &
    Partial<Pick<DownloadJob, "artistMbid" | "releaseYear">> &
    JobFields<"playlistId" | "playlistType">,
) {
  return buildTrackDestination(
    job.playlistId || job.playlistType,
    sanitizePathPart(job.artistName, "Unknown Artist"),
    sanitizePathPart(job.albumName, "Unknown Album"),
    {
      ephemeral: Boolean(flowPlaylistConfig.getFlow(job.playlistId || job.playlistType)),
      album: job,
    },
  );
}

function payloadJobId(payload: OwnedPayload) {
  const { jobId } = payload;
  if (typeof jobId !== "string") throw new TypeError("Download payload has no job id");
  return jobId;
}

type PayloadOwner = Pick<OwnedPayload, "playlistId" | "playlistGeneration" | "downloadAttemptId">;

const belongsTo = (
  payload: PayloadOwner,
  playlistId: string | null,
  generation: number,
  attemptId: string | null,
) =>
  payload.playlistId === playlistId &&
  Number(payload.playlistGeneration || 0) === generation &&
  (payload.downloadAttemptId || null) === attemptId;

export function resolveTransferredDownloadPayload<Payload extends OwnedPayload>(original: Payload) {
  let payload = original;
  for (let index = 0; index < 64; index++) {
    const jobId = payloadJobId(payload);
    const job = ownerStmt.get(jobId);
    if (
      job?.cancelled_at === null &&
      belongsTo(payload, job.owner_id, job.playlist_generation, job.active_attempt_id)
    )
      return payload;
    const from = payload;
    const transfer = readTransfers(jobId).findLast((entry) =>
      belongsTo(from, entry.fromPlaylistId, entry.fromGeneration, entry.fromAttemptId),
    );
    if (!transfer)
      return job ? { ...payload, downloadAttemptId: "unmatched-download-attempt" } : payload;
    payload = applyTransfer(payload, transfer);
  }
  return { ...payload, downloadAttemptId: "invalid-transfer-chain" };
}

const jobMutationTails = new Map<string, Promise<unknown>>();

async function withInProcessJobLocks<T>(ids: readonly string[], operation: () => Promise<T>) {
  const previous = Promise.all(ids.map((id) => jobMutationTails.get(id)));
  const gate = Promise.withResolvers<void>();
  const tail = previous.then(() => gate.promise);
  for (const id of ids) jobMutationTails.set(id, tail);
  try {
    await previous;
    return await operation();
  } finally {
    gate.resolve();
    for (const id of ids) if (jobMutationTails.get(id) === tail) jobMutationTails.delete(id);
  }
}

function payloadJobIds(payload: OwnedPayload | null) {
  const ids = [payload?.jobId, ...unknownList(payload?.albumGroupJobIds)];
  return [...new Set(ids.filter((id): id is string => typeof id === "string" && id.length > 0))];
}

function payloadOwners(payload: OwnedPayload | null) {
  const owners = [payload?.playlistId];
  for (const id of payloadJobIds(payload)) {
    const job = downloadTracker.getJob(id);
    if (job) owners.push(job.playlistId || job.playlistType);
  }
  return normalizeLockOwners(owners);
}

// The payload may move to another job or owner while its locks are awaited,
// so it is resolved again under them and the locks are retaken when it did.
export async function withDownloadPayloadMutation<Payload extends OwnedPayload, T>(
  payload: Payload,
  operation: (current: Payload) => T | Promise<T>,
) {
  for (;;) {
    const expected = resolveTransferredDownloadPayload(payload);
    const owners = payloadOwners(expected);
    const jobIds = payloadJobIds(expected);
    const result = await withDownloadStepLock(owners, () =>
      withInProcessJobLocks(jobIds, async () => {
        const current = resolveTransferredDownloadPayload(payload);
        const locked =
          payloadOwners(current).every((owner) => owners.includes(owner)) &&
          payloadJobIds(current).every((id) => jobIds.includes(id));
        return locked ? { value: await operation(current) } : null;
      }),
    );
    if (result) return result.value;
  }
}

function applyTransfer<Payload extends OwnedPayload>(payload: Payload, transfer: DownloadTransfer) {
  return {
    ...payload,
    jobId: transfer.toJobId,
    playlistId: transfer.toPlaylistId,
    playlistGeneration: transfer.toGeneration,
    downloadAttemptId: transfer.toAttemptId,
    destination: transfer.destination,
    track: transfer.track,
    ...(Array.isArray(payload.albumGroupJobIds) &&
      transfer.fromJobId !== transfer.toJobId && {
        albumGroupJobIds: payload.albumGroupJobIds.filter((id) => id !== transfer.fromJobId),
      }),
  };
}

type OwnedJob = NonNullable<ReturnType<typeof currentJob>>;

function recordTransfer(
  from: OwnedJob,
  to: OwnedJob,
  fromAttemptId: string | null,
  toAttemptId: string | null,
) {
  pruneSettledTransfersStmt.run();
  const transfers = readTransfers(from.id);
  const transfer = {
    fromJobId: from.id,
    fromPlaylistId: from.playlistId,
    fromGeneration: from.playlistGeneration,
    fromAttemptId,
    toJobId: to.id,
    toPlaylistId: to.playlistId,
    toGeneration: to.playlistGeneration,
    toAttemptId,
    destination: downloadDestinationForJob(to),
    track: {
      artistName: to.artistName,
      trackName: to.trackName,
      albumName: to.albumName,
      artistMbid: to.artistMbid,
      albumMbid: to.albumMbid,
      releaseMbid: to.releaseMbid,
      trackMbid: to.trackMbid,
      releaseYear: to.releaseYear,
      durationMs: to.durationMs,
      trackNumber: to.trackNumber,
      discNumber: to.discNumber,
      albumTrackCount: to.albumTrackCount,
      albumTrackTitles: to.albumTrackTitles,
      artistAliases: to.artistAliases,
    },
  };
  transfers.push(transfer);
  saveSettingStmt.run(`downloadJobTransfers:${from.id}`, JSON.stringify(transfers));
  for (const row of queuedStepsStmt.all(from.id)) {
    const payload = parseJobPayload(row.payload);
    if (payload && belongsTo(payload, from.playlistId, from.playlistGeneration, fromAttemptId))
      savePayloadStmt.run(JSON.stringify(applyTransfer(payload, transfer)), row.id);
  }
  db.prepare("UPDATE download_provider_work SET job_id = ?, owner_id = ? WHERE job_id = ?").run(
    to.id,
    to.playlistId,
    from.id,
  );
}

function isValidAlbumLeaderPeer(
  from: OwnedJob | null,
  peer: OwnedJob | null,
  peerId: string,
): from is OwnedJob {
  return Boolean(
    from &&
    peer &&
    from.requestGroupId &&
    from.requestGroupId === peer.requestGroupId &&
    from.albumMbid === peer.albumMbid &&
    peer.status === "downloading" &&
    !downloadTracker.isSlskdDispatched(peerId),
  );
}

export function replaceAlbumDownloadLeaderInTransaction(
  jobId: string,
  peerId: string,
  { retainCancelled = false }: { retainCancelled?: boolean } = {},
) {
  if (!db.inTransaction)
    throw new Error("Album leadership must change inside the membership transaction");
  const from = currentJob(jobId);
  const peer = currentJob(peerId);
  if (!isValidAlbumLeaderPeer(from, peer, peerId) || !peer)
    throw new Error("No held album peer can take over this download");
  const previousAttempt = getActiveDownloadAttemptId(jobId);
  const attempt = previousAttempt || beginDownloadAttempt(jobId);
  setActiveDownloadAttemptId(peerId, attempt);
  copySourceStmt.run(jobId, peerId);
  recordTransfer(from, peer, previousAttempt, attempt);
  if (retainCancelled) cancelDownloadJob(jobId);
  else deleteJobStmt.run(jobId);
  return {
    fromJobId: jobId,
    toJobId: peerId,
    dispatched: downloadTracker.isSlskdDispatched(jobId),
  };
}
