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
  isDownloadJobCancelled,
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
  Pick<DownloadJobsRow, "owner_id" | "owner_type" | "playlist_generation">
>("SELECT owner_id, owner_type, playlist_generation FROM download_jobs WHERE id = ?");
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

function payloadMatchesCurrentJob(
  payload: OwnedPayload,
  job: OwnedJob | null,
  attempt: string | null,
) {
  return Boolean(
    job &&
    !isDownloadJobCancelled(job.id) &&
    payload.playlistId === job.playlistId &&
    Number(payload.playlistGeneration || 0) === job.playlistGeneration &&
    (payload.downloadAttemptId || null) === attempt,
  );
}

export function resolveTransferredDownloadPayload<Payload extends OwnedPayload>(original: Payload) {
  let payload = original;
  for (let index = 0; index < 64; index++) {
    const jobId = payloadJobId(payload);
    const job = currentJob(jobId);
    const attempt = job ? getActiveDownloadAttemptId(job.id) : null;
    if (payloadMatchesCurrentJob(payload, job, attempt)) return payload;
    const transfer = readTransfers(jobId).findLast(
      (entry) =>
        entry.fromPlaylistId === payload.playlistId &&
        entry.fromGeneration === Number(payload.playlistGeneration || 0) &&
        entry.fromAttemptId === (payload.downloadAttemptId || null),
    );
    if (!transfer) {
      if (job || attempt) return { ...payload, downloadAttemptId: "unmatched-download-attempt" };
      return payload;
    }
    payload = applyTransfer(payload, transfer);
  }
  return { ...payload, downloadAttemptId: "invalid-transfer-chain" };
}

const jobMutationTails = new Map<string, Promise<void>>();

async function withInProcessJobLocks<T>(
  jobIds: readonly string[],
  operation: () => T | Promise<T>,
): Promise<T> {
  const sorted = [...new Set(jobIds)].sort();
  const runAtIndex = async (index: number): Promise<T> => {
    const id = sorted[index];
    if (!id) return operation();
    const previous = jobMutationTails.get(id) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const tail = previous.then(() => gate);
    jobMutationTails.set(id, tail);
    try {
      await previous;
      return await runAtIndex(index + 1);
    } finally {
      release();
      if (jobMutationTails.get(id) === tail) jobMutationTails.delete(id);
    }
  };
  return runAtIndex(0);
}

function payloadJobIds(payload: OwnedPayload | null) {
  return [payload?.jobId, ...unknownList(payload?.albumGroupJobIds)].filter(
    (value): value is string => typeof value === "string" && value.length > 0,
  );
}

function payloadOwners(payload: OwnedPayload | null) {
  const owners = [payload?.playlistId];
  for (const id of payloadJobIds(payload)) {
    const job = downloadTracker.getJob(id);
    if (job) owners.push(job.playlistId || job.playlistType);
  }
  return normalizeLockOwners(owners);
}

export async function withDownloadPayloadMutation<Payload extends OwnedPayload, T>(
  payload: Payload,
  operation: (current: Payload) => T | Promise<T>,
) {
  for (;;) {
    const owners = payloadOwners(resolveTransferredDownloadPayload(payload));
    const result = await withDownloadStepLock(owners, async () => {
      const current = resolveTransferredDownloadPayload(payload);
      if (!payloadOwners(current).every((owner) => owners.includes(owner)))
        return { retryLocks: true as const };
      const jobIds = payloadJobIds(current);
      return withInProcessJobLocks(jobIds, async () => {
        const latest = resolveTransferredDownloadPayload(payload);
        if (
          !payloadOwners(latest).every((owner) => owners.includes(owner)) ||
          !payloadJobIds(latest).every((id) => jobIds.includes(id))
        ) {
          return { retryLocks: true as const };
        }
        return { retryLocks: false as const, value: await operation(latest) };
      });
    });
    if (!result.retryLocks) return result.value;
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
  for (const row of db
    .prepare<[], Pick<JobsRow, "id" | "payload">>(
      "SELECT id, payload FROM jobs WHERE queue = 'download-pipeline' AND state IN ('pending', 'running')",
    )
    .all()) {
    const payload = parseJobPayload(row.payload);
    if (payload?.jobId !== from.id) continue;
    if (
      payload.playlistId !== from.playlistId ||
      Number(payload.playlistGeneration || 0) !== from.playlistGeneration ||
      (payload.downloadAttemptId || null) !== fromAttemptId
    )
      continue;
    const updated = applyTransfer(payload, transfer);
    db.prepare("UPDATE jobs SET payload = ? WHERE id = ?").run(JSON.stringify(updated), row.id);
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
  const columns: (keyof DownloadJobsRow)[] = [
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
  ];
  const row = db
    .prepare<[string], DownloadJobsRow>("SELECT * FROM download_jobs WHERE id = ?")
    .get(jobId);
  if (!row) throw new Error("No held album peer can take over this download");
  db.prepare(
    `UPDATE download_jobs SET ${columns.map((column) => `${column} = ?`).join(", ")} WHERE id = ?`,
  ).run(...columns.map((column) => row[column]), peerId);
  recordTransfer(from, peer, previousAttempt, attempt);
  if (retainCancelled) cancelDownloadJob(jobId);
  if (!retainCancelled) db.prepare("DELETE FROM download_jobs WHERE id = ?").run(jobId);
  return {
    fromJobId: jobId,
    toJobId: peerId,
    dispatched: downloadTracker.isSlskdDispatched(jobId),
  };
}
