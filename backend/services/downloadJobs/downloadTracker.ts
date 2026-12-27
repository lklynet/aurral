import { randomUUID } from "crypto";
import { asAppError } from "../../../lib/errors.ts";
import path from "node:path";
import * as v from "valibot";
import { db, dbHelpers } from "../../config/db-sqlite.ts";
import type { DownloadJobsRevisionRow, DownloadJobsRow } from "../../db/rows.ts";
import { downloadPipelineQueue } from "../jobs/queues.ts";
import { WORKER_GROUP } from "../jobs/groups.ts";
import type { PipelinePayload } from "../downloadPipeline.ts";
import type { DownloadSource } from "../download/downloadSource.ts";
import {
  getQuickSearchSources,
  isAlbumGrabSourceConfigured,
  isAlbumGrabSourceId,
  isAnyDownloadSourceConfigured,
  upgradeSourceIds,
} from "../downloadSourceService.ts";
import {
  normalizePositiveInteger,
  normalizeStringList,
  parseStringListJson,
  sanitizePathPart,
  stringifyStringListJson,
  type DownloadTrackFields,
} from "../downloadUtils.ts";
import { buildTrackDestination, isFlowsPath } from "../downloadPaths.ts";
import { resolveDownloadRoot } from "../downloadFolderConfig.ts";
import { libraryFolderOwner } from "../libraryFolders.ts";
import { flowPlaylistConfig } from "../playlists/flowPlaylistConfig.ts";
import { isPlaylistOwnerActive } from "./playlistOwnerStatus.ts";
import { isDownloadOwnerProcess, requestDownloadOwner } from "./downloadOwnerClient.ts";
import { logger } from "../logger.ts";
import { emitPluginEvent } from "../plugins/pluginEvents.ts";
import { getShareDownload } from "../shareLinks/downloadStore.ts";
import { getFriendLibraryDownload } from "../friendLibraries/friendLibraryStore.ts";
import { recordAlbumGrabQueued, recordAlbumTrackState } from "../albumGrabActivity.ts";
import { mapRequest, type ReleaseManifest } from "../releaseManifest.ts";
import { classifyAudioQuality } from "../qualityProfileModel.ts";
import { lenient } from "../../db/helpers/storedSchemas.ts";
import {
  cancelDownloadJob,
  beginDownloadAttempt,
  getActiveDownloadAttemptId,
  setActiveDownloadAttemptId,
  cancelDownloadJobs,
  getPlaylistDownloadGeneration,
  isDownloadJobCancelled,
  isPipelinePayloadActive,
  restoreDownloadJobCancellations,
} from "./downloadCancellation.ts";
import {
  clearRejectedSources,
  getRejectedSourcesForTarget,
  recordRejectedSource,
  type RejectedSourceEntry,
} from "./rejectedSources.ts";
import { withPlaylistMutationLock } from "./downloadLocks.ts";
import { discardReviewFile, discardHeldFile } from "./reviewFiles.ts";
import { markLibraryDownloadsChanged } from "./libraryDownloadsChanged.ts";

export const NO_RELEASE_REASON =
  "The requested release could not be resolved; searching for the track";
export const OFF_RELEASE_REASON = "Track is not on the requested release; searching for the track";

export type DownloadTrackInput = DownloadTrackFields & {
  reason?: string | null;
  requestGroupId?: string | null;
};

type RequestKind = "album" | "track";
type TrackerRelease = ReleaseManifest & { groupReleaseMbids?: string[] };
export const JOB_STATUSES = [
  "pending",
  "downloading",
  "blocked",
  "done",
  "failed",
  "cancel_requested",
  "cancelled",
  "saved",
] as const;
type JobStatus = (typeof JOB_STATUSES)[number];
// A download that stopped without a file: what the Missing page lists and
// searches again. A cancelled album track stays out because its cancellation
// is the album's, and one of its tracks cannot be searched on its own.
export const MISSING_JOB_STATUSES = ["failed", "cancelled"] as const;
export const isMissingJobStatus = (status: string) =>
  (MISSING_JOB_STATUSES as readonly string[]).includes(status);
type TrackerStats = Record<JobStatus | "total", number>;
export type DownloadJobState =
  | { status: "done"; finalPath: string }
  | { status: Exclude<JobStatus, "done">; finalPath: string | null };
type JobRedirect = { fromJobId: string; toJobId: string; dispatched: boolean };
const STORED_CAUSES = ["request", "monitoring", "missing", "playlist", "share"] as const;
export type JobCause = { kind: (typeof STORED_CAUSES)[number]; playlistId: string | null };
export type DownloadCause = {
  kind: JobCause["kind"] | "upgrade" | "flow";
  playlistId: string | null;
};
const storedMediaQualitySchema = v.object({
  format: lenient(v.optional(v.string())),
  bitrate: lenient(v.optional(v.number())),
  sampleRate: lenient(v.optional(v.number())),
  bitsPerSample: lenient(v.optional(v.number())),
});

const mediaForCompletedPathStmt = db.prepare<
  [string],
  { track_id: number; album_id: number | null; quality_json: string | null }
>(`
  SELECT track_id, album_id, quality_json FROM library_media_files
  WHERE path = ? AND available = 1
  ORDER BY (source != 'flow') DESC, (source = 'aurral') DESC, id
  LIMIT 1
`);

type PendingOptions = { asRetryCycle?: boolean; cause?: JobCause; fromAlbumGrab?: boolean };
type QualityUpdate = {
  tier?: string | null;
  format?: string | null;
  bitrateKbps?: number | null;
  sampleRate?: number | null;
  bitDepth?: number | null;
  checkedAt?: number | null;
  upgradeCheckedAt?: number | null;
  upgradeMisses?: number;
};
type AddJobOptions = {
  playlistId?: string;
  playlistGeneration?: number;
  requestKind?: RequestKind;
  saved?: boolean;
  startedByPlaylist?: string | null;
  cause?: JobCause;
};
type SourceCandidate<Source extends PipelinePayload["source"]> =
  Extract<PipelinePayload, { source: Source }> extends { candidates?: (infer Candidate)[] | null }
    ? Candidate
    : never;
type ManualSelection =
  | { source: "slskd"; candidate: SourceCandidate<"slskd"> }
  | { source: DownloadSource["id"]; candidate: SourceCandidate<DownloadSource["id"]> };
const queuedStepSchema = v.object({
  jobId: v.string(),
  downloadAttemptId: v.string(),
  albumGroupJobIds: v.nullish(v.array(v.string()), []),
});
const albumGrabStepSchema = v.object({
  albumGrab: v.literal(true),
  jobId: v.string(),
  downloadAttemptId: v.optional(v.string()),
  albumGroupJobIds: v.array(v.string()),
});
type AlbumGrabAttempt = Omit<ReturnType<typeof downloadPipelineQueue.list>[number], "payload"> & {
  payload: v.InferOutput<typeof albumGrabStepSchema>;
};
function isAlbumGrabAttempt(
  entry: ReturnType<typeof downloadPipelineQueue.list>[number],
): entry is AlbumGrabAttempt {
  return v.safeParse(albumGrabStepSchema, entry.payload).success;
}
export type HeldForReview = {
  source: string;
  sourcePath: string;
  reason: string;
  transferId?: string | number | null;
  username?: string | null;
  metadata?: DownloadMetadata;
};
type DownloadMetadataKey = (typeof DOWNLOAD_METADATA_KEYS)[number];
type DownloadMetadata = {
  [Key in DownloadMetadataKey]?:
    | string
    | null
    | (Key extends "downloadClientId" | "indexerId" ? number : never);
};
type TextMetadataKey =
  | "albumName"
  | "reason"
  | "artistMbid"
  | "albumMbid"
  | "releaseMbid"
  | "trackMbid"
  | "releaseYear";

const JOBS_TABLE = "download_jobs";
const persistedRevisionStmt = db.prepare<[], Pick<DownloadJobsRevisionRow, "revision">>(
  "SELECT revision FROM download_jobs_revision WHERE id = 1",
);
const selectJobStmt = db.prepare<[string | null], DownloadJobsRow>(
  `SELECT * FROM ${JOBS_TABLE} WHERE id = ?`,
);
const selectJobsByIdStmt = db.prepare<[string], DownloadJobsRow>(
  `SELECT * FROM ${JOBS_TABLE} WHERE id IN (SELECT value FROM json_each(?)) ORDER BY created_at ASC, rowid ASC`,
);
const selectJobStatusesByIdStmt = db.prepare<
  [string],
  Pick<DownloadJobsRow, "id" | "status" | "final_path">
>(`SELECT id, status, final_path FROM ${JOBS_TABLE} WHERE id IN (SELECT value FROM json_each(?))`);
const selectJobDurationsByIdStmt = db.prepare<
  [string],
  Pick<DownloadJobsRow, "id" | "duration_ms">
>(`SELECT id, duration_ms FROM ${JOBS_TABLE} WHERE id IN (SELECT value FROM json_each(?))`);
const selectDoneJobDurationsByPlaylistTypesStmt = db.prepare<
  [string],
  Pick<DownloadJobsRow, "owner_type" | "id" | "duration_ms">
>(
  `SELECT owner_type, id, duration_ms FROM ${JOBS_TABLE}
   WHERE owner_type IN (SELECT value FROM json_each(?))
     AND status = 'done'
     AND final_path IS NOT NULL
     AND final_path != ''
   ORDER BY created_at ASC, rowid ASC`,
);
const selectExistingIdsStmt = db.prepare<[string], Pick<DownloadJobsRow, "id">>(
  `SELECT id FROM ${JOBS_TABLE} WHERE id IN (SELECT value FROM json_each(?))`,
);
// SQLite's lower() and trim() only match JavaScript's for printable ASCII, so
// names with any other character, including NUL, which GLOB stops at, come back
// too and are compared in JavaScript.
const selectDoneNamesStmt = db.prepare<[string], Pick<DownloadJobsRow, "id" | "track_name">>(
  `SELECT id, track_name FROM ${JOBS_TABLE} INDEXED BY idx_download_jobs_done_name
   WHERE status = 'done' AND final_path IS NOT NULL
     AND lower(trim(coalesce(track_name, ''))) = ?
   UNION
   SELECT id, track_name FROM ${JOBS_TABLE} INDEXED BY idx_download_jobs_done_unicode_name
   WHERE status = 'done' AND final_path IS NOT NULL AND (track_name GLOB '*[^ -~]*' OR length(track_name) <> length(CAST(track_name AS BLOB)))`,
);
const selectDoneByFinalPathStmt = db.prepare<[string], DownloadJobsRow>(
  `SELECT * FROM ${JOBS_TABLE}
   WHERE status = 'done' AND final_path = ?
   ORDER BY created_at ASC, rowid ASC`,
);
const selectUnclassifiedDonePathsStmt = db.prepare<[], { final_path: string }>(
  `SELECT DISTINCT final_path FROM ${JOBS_TABLE}
   WHERE status = 'done' AND upgrade_for_job_id IS NULL AND quality_checked_at IS NULL AND final_path IS NOT NULL`,
);
const selectDoneByFinalPathsStmt = db.prepare<[string], DownloadJobsRow>(
  `SELECT * FROM ${JOBS_TABLE} INDEXED BY idx_download_jobs_final_path
   WHERE status = 'done' AND final_path IN (SELECT value FROM json_each(?))
   ORDER BY created_at ASC, rowid ASC`,
);
const selectDoneInFolderStmt = db.prepare<[string, string], DownloadJobsRow>(
  `SELECT * FROM ${JOBS_TABLE} INDEXED BY idx_download_jobs_final_path
   WHERE status = 'done' AND final_path > ? AND final_path < ?
   ORDER BY created_at ASC, rowid ASC`,
);
const selectDoneIdsStmt = db
  .prepare<[], string>(
    `SELECT id FROM ${JOBS_TABLE} WHERE status = 'done' AND final_path != '' ORDER BY id`,
  )
  .pluck();
const selectUpgradesByPathsStmt = db.prepare<[string], DownloadJobsRow>(
  `SELECT upgrade.* FROM ${JOBS_TABLE} AS source
   JOIN ${JOBS_TABLE} AS upgrade ON upgrade.upgrade_for_job_id = source.id
   WHERE source.final_path IN (SELECT value FROM json_each(?))
   ORDER BY upgrade.created_at ASC, upgrade.rowid ASC`,
);
const selectActiveUpgradeByPathStmt = db.prepare<[string], DownloadJobsRow>(
  `SELECT upgrade.* FROM ${JOBS_TABLE} AS source
   JOIN ${JOBS_TABLE} AS upgrade ON upgrade.upgrade_for_job_id = source.id
   WHERE source.final_path = ? AND upgrade.status IN ('pending', 'downloading', 'blocked')
   ORDER BY upgrade.created_at ASC, upgrade.rowid ASC
   LIMIT 1`,
);
const hasAvailableLibraryMediaPathStmt = db.prepare<[string], { 1: number }>(
  `SELECT 1 FROM library_media_files WHERE path = ? AND available = 1 AND source != 'friend' LIMIT 1`,
);
const selectByDownloadClientIdStmt = db.prepare<[string], DownloadJobsRow>(
  `SELECT * FROM ${JOBS_TABLE} WHERE download_client_id = ? ORDER BY created_at ASC, rowid ASC`,
);
const selectByReleaseGuidStmt = db.prepare<[string], DownloadJobsRow>(
  `SELECT * FROM ${JOBS_TABLE} WHERE release_guid = ? ORDER BY created_at ASC, rowid ASC`,
);
const selectUpgradesForJobStmt = db.prepare<[string], DownloadJobsRow>(
  `SELECT * FROM ${JOBS_TABLE}
   WHERE upgrade_for_job_id = ?
   ORDER BY created_at ASC, rowid ASC`,
);
const selectWithUpgradesStmt = db.prepare<{ ids: string }, DownloadJobsRow>(
  `SELECT * FROM ${JOBS_TABLE}
   WHERE id IN (SELECT value FROM json_each(@ids))
     OR upgrade_for_job_id IN (SELECT value FROM json_each(@ids))
   ORDER BY created_at ASC, rowid ASC`,
);
const selectActiveReuseNamesStmt = db.prepare<[], Pick<DownloadJobsRow, "id" | "track_name">>(
  `SELECT id, track_name FROM ${JOBS_TABLE}
   WHERE status IN ('pending', 'downloading') AND owner_type != 'library'`,
);
const requestGroupStatusesStmt = db.prepare<[string], Pick<DownloadJobsRow, "status">>(
  `SELECT status FROM ${JOBS_TABLE} WHERE request_group_id = ? AND upgrade_for_job_id IS NULL`,
);
const announceAlbumStmt = db.prepare<
  { requestGroupId: string },
  Pick<DownloadJobsRow, "album_name" | "artist_name">
>(
  `UPDATE ${JOBS_TABLE} SET album_announced = 1
   WHERE request_group_id = @requestGroupId AND request_kind = 'album' AND album_name IS NOT NULL
     AND upgrade_for_job_id IS NULL
     AND NOT EXISTS (
       SELECT 1 FROM ${JOBS_TABLE}
       WHERE request_group_id = @requestGroupId AND album_announced = 1
     )
   RETURNING album_name, artist_name`,
);
const selectByPlaylistTypeStmt = db.prepare<[string], DownloadJobsRow>(
  `SELECT * FROM ${JOBS_TABLE} WHERE owner_type = ? ORDER BY created_at ASC, rowid ASC`,
);
const selectByPlaylistTypeLimitedStmt = db.prepare<[string, number], DownloadJobsRow>(
  `SELECT * FROM ${JOBS_TABLE} WHERE owner_type = ? ORDER BY created_at ASC, rowid ASC LIMIT ?`,
);
const selectByPlaylistIdStmt = db.prepare<[string, string], DownloadJobsRow>(
  `SELECT * FROM ${JOBS_TABLE}
   WHERE owner_id = ? OR owner_type = ?
   ORDER BY created_at ASC, rowid ASC`,
);
const selectByStatusStmt = db.prepare<[string], DownloadJobsRow>(
  `SELECT * FROM ${JOBS_TABLE}
   WHERE status IN (SELECT value FROM json_each(?))
   ORDER BY created_at ASC, rowid ASC`,
);
const SUMMARY_COLUMNS = [
  "id",
  "status",
  "artist_name",
  "track_name",
  "album_name",
  "album_mbid",
  "track_mbid",
  "duration_ms",
  "owner_id",
  "owner_type",
  "started_by_playlist",
  "final_path",
  "upgrade_for_job_id",
] as const;
type SummaryRow = Pick<DownloadJobsRow, (typeof SUMMARY_COLUMNS)[number]>;
type WantedRow = SummaryRow & Pick<DownloadJobsRow, "created_at">;
const wantedColumns = SUMMARY_COLUMNS.join(", ") + ", created_at";
const selectMissingCandidatesStmt = db.prepare<[], WantedRow>(`
  SELECT * FROM (
    SELECT rowid AS sort_rowid, ${wantedColumns} FROM ${JOBS_TABLE}
    WHERE status = 'failed' AND upgrade_for_job_id IS NULL
    UNION ALL
    SELECT rowid AS sort_rowid, ${wantedColumns} FROM ${JOBS_TABLE}
    WHERE status = 'cancelled' AND request_group_id IS NULL AND upgrade_for_job_id IS NULL
  )
  ORDER BY created_at DESC, sort_rowid DESC
`);
const CUTOFF_CANDIDATE_WHERE = `
   WHERE status = 'done'
     AND upgrade_for_job_id IS NULL
     AND final_path IS NOT NULL
     AND (quality_tier IS NULL OR quality_tier NOT IN (SELECT value FROM json_each(?)))
     AND NOT EXISTS (
       SELECT 1 FROM ${JOBS_TABLE} AS preferred
       WHERE preferred.status = 'done'
         AND preferred.upgrade_for_job_id IS NULL
         AND preferred.final_path = ${JOBS_TABLE}.final_path
         AND preferred.quality_tier IN (SELECT value FROM json_each(?))
         AND COALESCE(preferred.quality_checked_at, 0) >= COALESCE(${JOBS_TABLE}.quality_checked_at, 0)
     )`;
const selectCutoffCandidatesStmt = db.prepare<[string, string], WantedRow>(
  `SELECT ${wantedColumns} FROM ${JOBS_TABLE} INDEXED BY idx_download_jobs_done_quality
   ${CUTOFF_CANDIDATE_WHERE}
   ORDER BY created_at DESC, rowid DESC`,
);
const selectCutoffCandidatesInRootStmt = db.prepare<
  [string, string, string, string, string],
  WantedRow
>(
  `SELECT ${wantedColumns} FROM ${JOBS_TABLE} INDEXED BY idx_download_jobs_done_quality
   ${CUTOFF_CANDIDATE_WHERE}
     AND (
       final_path = ?
       OR substr(final_path, 1, length(?)) = ?
       OR instr(final_path, '..') > 0
       OR (substr(final_path, 1, 1) != '/' AND substr(final_path, 2, 1) != ':')
     )
   ORDER BY created_at DESC, rowid DESC`,
);
const updateQualityByPathStmt = db.prepare<
  [string | null, string | null, number | null, number | null, number | null, number, string]
>(
  `UPDATE ${JOBS_TABLE}
   SET quality_tier = ?, quality_format = ?, quality_bitrate_kbps = ?,
       quality_sample_rate_hz = ?, quality_bit_depth = ?, quality_checked_at = ?
   WHERE status = 'done' AND final_path = ?`,
);
const markQualityUpgradeCheckedByPathStmt = db.prepare<[number | null, number, string]>(
  `UPDATE ${JOBS_TABLE}
   SET quality_upgrade_checked_at = ?, quality_upgrade_misses = ?
   WHERE status = 'done' AND final_path = ?`,
);
const selectActiveUpgradeTargetsStmt = db.prepare<
  [],
  Pick<DownloadJobsRow, "owner_id" | "owner_type" | "status"> & {
    upgrade_for_job_id: NonNullable<DownloadJobsRow["upgrade_for_job_id"]>;
    final_path: string | null;
  }
>(
  `SELECT upgrade.upgrade_for_job_id, upgrade.owner_id, upgrade.owner_type, upgrade.status, source.final_path
   FROM ${JOBS_TABLE} AS upgrade
   LEFT JOIN ${JOBS_TABLE} AS source ON source.id = upgrade.upgrade_for_job_id
   WHERE upgrade.upgrade_for_job_id IS NOT NULL
     AND upgrade.status IN ('pending', 'downloading', 'blocked')`,
);
const selectDoneSummariesStmt = db.prepare<[], SummaryRow>(
  `SELECT ${SUMMARY_COLUMNS.join(", ")} FROM ${JOBS_TABLE}
   WHERE status = 'done'
   ORDER BY created_at ASC, rowid ASC`,
);
const selectPlaylistSummariesStmt = db.prepare<[string], SummaryRow>(
  `SELECT ${SUMMARY_COLUMNS.join(", ")} FROM ${JOBS_TABLE}
   WHERE owner_type = ?
   ORDER BY created_at ASC, rowid ASC`,
);
const selectPlaylistSummariesByStatusStmt = db.prepare<[string, string], SummaryRow>(
  `SELECT ${SUMMARY_COLUMNS.join(", ")} FROM ${JOBS_TABLE}
   WHERE owner_type = ? AND status IN (SELECT value FROM json_each(?))
   ORDER BY created_at ASC, rowid ASC`,
);
const selectLibrarySummariesByNamesStmt = db.prepare<[string], SummaryRow>(
  `SELECT ${SUMMARY_COLUMNS.map((col) => `job.${col}`).join(", ")}
   FROM json_each(?) AS wanted
   CROSS JOIN ${JOBS_TABLE} AS job INDEXED BY idx_download_jobs_library_name
   WHERE job.owner_type = 'library'
     AND job.upgrade_for_job_id IS NULL
     AND lower(trim(coalesce(job.track_name, ''))) = wanted.value
   ORDER BY job.created_at ASC, job.rowid ASC`,
);
const selectLibraryUnicodeSummariesStmt = db.prepare<[], SummaryRow>(
  `SELECT ${SUMMARY_COLUMNS.join(", ")} FROM ${JOBS_TABLE} INDEXED BY idx_download_jobs_library_unicode_name
   WHERE owner_type = 'library'
     AND upgrade_for_job_id IS NULL
     AND (track_name GLOB '*[^ -~]*' OR length(track_name) <> length(CAST(track_name AS BLOB)))
   ORDER BY created_at ASC, rowid ASC`,
);
const NEXT_PENDING_RANK_SQL = `
  COALESCE((
    SELECT MAX(rank) FROM (
      SELECT MAX(queue_rank) AS rank FROM ${JOBS_TABLE}
        WHERE status = 'pending' AND manual_replacement_search = 0 AND retry_cycle = 0
      UNION ALL
      SELECT MAX(queue_rank) AS rank FROM ${JOBS_TABLE}
        WHERE status = 'pending' AND manual_replacement_search = 0 AND retry_cycle = 1
    )
  ), 0) + 1
`;
const selectMinPendingRankStmt = db.prepare<[], { minRank: number | null }>(`
  SELECT MIN(rank) AS minRank FROM (
    SELECT MIN(queue_rank) AS rank FROM ${JOBS_TABLE}
      WHERE status = 'pending' AND manual_replacement_search = 0 AND retry_cycle = 0
    UNION ALL
    SELECT MIN(queue_rank) AS rank FROM ${JOBS_TABLE}
      WHERE status = 'pending' AND manual_replacement_search = 0 AND retry_cycle = 1
  )
`);
// setPending places a saved job at rank zero before pushing it to the back.
// Keep that floor when all other pending jobs have negative ranks.
const queueNewJobsStmt = db.prepare<[string]>(`
  UPDATE ${JOBS_TABLE}
  SET status = 'pending', queue_rank = MAX(1, (${NEXT_PENDING_RANK_SQL})) + entry.key
  FROM json_each(?) AS entry WHERE ${JOBS_TABLE}.id = entry.value
`);
const pushPendingToBackStmt = db.prepare<[number, string]>(`
  UPDATE ${JOBS_TABLE}
  SET retry_cycle = ?, queue_rank = (${NEXT_PENDING_RANK_SQL})
  WHERE id = ?
`);
const setQueueOrderStmt = db.prepare<[number, number, string]>(`
  UPDATE ${JOBS_TABLE}
  SET retry_cycle = ?, queue_rank = ?
  WHERE id = ?
`);
const selectPendingLimitStmt = db.prepare<[number], DownloadJobsRow>(`
  SELECT * FROM ${JOBS_TABLE} INDEXED BY idx_download_jobs_pending_queue
  WHERE status = 'pending' AND manual_replacement_search = 0
  ORDER BY retry_cycle ASC, queue_rank ASC, created_at ASC, rowid ASC
  LIMIT ?
`);
const selectPendingOwnersStmt = db.prepare<[number, number], { owner: string }>(`
  WITH RECURSIVE owners(owner) AS (
    SELECT MIN(owner_type) FROM ${JOBS_TABLE}
      WHERE status = 'pending' AND manual_replacement_search = 0 AND retry_cycle = ?
    UNION ALL
    SELECT (
      SELECT MIN(owner_type) FROM ${JOBS_TABLE}
      WHERE status = 'pending' AND manual_replacement_search = 0 AND retry_cycle = ?
        AND owner_type > owners.owner
    ) FROM owners WHERE owners.owner IS NOT NULL
  )
  SELECT owner FROM owners WHERE owner IS NOT NULL
`);
const selectPendingByOwnerStmt = db.prepare<[number, string], DownloadJobsRow>(`
  SELECT * FROM ${JOBS_TABLE}
  WHERE status = 'pending' AND manual_replacement_search = 0 AND retry_cycle = ?
    AND owner_type = ?
  ORDER BY queue_rank ASC, created_at ASC, rowid ASC
`);
const failUnreadableJobsStmt = db.prepare(`
  UPDATE ${JOBS_TABLE} SET status = 'failed', final_path = NULL
  WHERE (status = 'done' AND coalesce(final_path, '') = '')
    OR status NOT IN (${JOB_STATUSES.map((status) => `'${status}'`).join(", ")})
`);
const selectInterruptedStmt = db.prepare<[], DownloadJobsRow>(
  `SELECT * FROM ${JOBS_TABLE}
   WHERE status IN ('downloading', 'cancel_requested')
   ORDER BY created_at ASC, rowid ASC`,
);
const selectOrphanedPendingUpgradesStmt = db.prepare<[], Pick<DownloadJobsRow, "id">>(
  `SELECT upgrade.id FROM ${JOBS_TABLE} AS upgrade
   LEFT JOIN ${JOBS_TABLE} AS source ON source.id = upgrade.upgrade_for_job_id
   WHERE upgrade.status = 'pending'
     AND upgrade.upgrade_for_job_id IS NOT NULL
     AND (source.id IS NULL OR source.status != 'done' OR coalesce(source.final_path, '') = '')`,
);
const selectEndedWithHeldReviewStmt = db.prepare<[], DownloadJobsRow>(
  `SELECT * FROM ${JOBS_TABLE}
   WHERE status IN ('done', 'failed', 'cancelled', 'blocked') AND held_for_review IS NOT NULL`,
);
const selectCompletedToClearStmt = db.prepare<[], DownloadJobsRow>(
  `SELECT * FROM ${JOBS_TABLE} AS job
   WHERE status = 'failed' OR (status = 'done' AND NOT EXISTS (
     SELECT 1 FROM ${JOBS_TABLE} AS source
     JOIN ${JOBS_TABLE} AS upgrade ON upgrade.upgrade_for_job_id = source.id
     WHERE source.final_path = job.final_path
       AND upgrade.status IN ('pending', 'downloading', 'blocked')
   ))`,
);
const selectPendingByPlaylistTypeStmt = db.prepare<[string], DownloadJobsRow>(
  `SELECT * FROM ${JOBS_TABLE}
   WHERE owner_type = ? AND status = 'pending'`,
);
const selectStatsStmt = db.prepare<[], { owner_type: string; status: string; count: number }>(
  `SELECT owner_type, status, COUNT(*) AS count FROM ${JOBS_TABLE} GROUP BY owner_type, status`,
);
const selectPlaylistStatsStmt = db.prepare<[string], { status: string; count: number }>(
  `SELECT status, COUNT(*) AS count FROM ${JOBS_TABLE} WHERE owner_type = ? GROUP BY status`,
);
const selectLatestUpgradeCheckedAtStmt = db.prepare<[string], { latest: number | null }>(
  `SELECT MAX(quality_upgrade_checked_at) AS latest FROM ${JOBS_TABLE}
   WHERE owner_type IN (SELECT value FROM json_each(?))`,
);
type LibraryRef = Pick<
  DownloadJobsRow,
  "track_mbid" | "artist_name" | "track_name" | "album_mbid" | "album_name"
>;
const selectActiveLibraryRefsStmt = db.prepare<
  [],
  LibraryRef &
    Pick<DownloadJobsRow, "artist_mbid" | "request_group_id"> & {
      status: "pending" | "downloading";
    }
>(
  `SELECT track_mbid, artist_name, track_name, album_mbid, artist_mbid, request_group_id, album_name, status
   FROM ${JOBS_TABLE}
   WHERE owner_type = 'library' AND status IN ('pending', 'downloading')
   ORDER BY created_at ASC, rowid ASC`,
);
const selectFailedTrackRequestsStmt = db.prepare<[number], DownloadJobsRow>(`
  SELECT job.* FROM ${JOBS_TABLE} AS job
  WHERE job.owner_type = 'library' AND job.status = 'failed'
    AND job.request_group_id IS NULL AND job.completed_at <= ? AND job.cancelled_at IS NULL
    AND NOT EXISTS (
      SELECT 1 FROM library_tracks AS track
      JOIN library_album_tracks AS link ON link.track_id = track.id
      LEFT JOIN library_albums AS album ON album.id = link.album_id
      WHERE track.mbid = job.track_mbid
        AND link.monitored = 0
        AND (
          (
            job.album_mbid IS NOT NULL
            AND (
              lower(album.release_group_mbid) = lower(job.album_mbid)
              OR lower(album.mbid) = lower(job.album_mbid)
            )
          )
          OR (
            job.album_mbid IS NULL
            AND NOT EXISTS (
              SELECT 1 FROM library_album_tracks AS other_link
              WHERE other_link.track_id = track.id AND other_link.monitored = 1
            )
          )
        )
    )
    AND NOT EXISTS (
      SELECT 1 FROM ${JOBS_TABLE} AS other
      WHERE other.owner_type = 'library' AND other.upgrade_for_job_id IS NULL
        AND lower(trim(coalesce(other.track_name, ''))) = lower(trim(coalesce(job.track_name, '')))
        AND CASE WHEN job.track_mbid IS NOT NULL AND other.track_mbid IS NOT NULL
          THEN other.track_mbid = job.track_mbid
          ELSE other.artist_name = job.artist_name COLLATE NOCASE END
        AND ((other.created_at, other.rowid) > (job.created_at, job.rowid)
          OR other.status IN ('pending', 'downloading', 'blocked', 'cancel_requested'))
    )
`);
const activeMbidStmt = (col: "album_mbid" | "artist_mbid", indexName: string) =>
  db
    .prepare<[string], string>(
      `SELECT DISTINCT job.${col}
       FROM json_each(?) AS wanted
       CROSS JOIN ${JOBS_TABLE} AS job INDEXED BY ${indexName}
       WHERE job.owner_type = 'library'
         AND job.status IN ('pending', 'downloading')
         AND job.request_group_id IS NOT NULL
         AND job.${col} IS NOT NULL
         AND lower(trim(job.${col})) = wanted.value`,
    )
    .pluck();
const selectActiveLibraryAlbumsStmt = activeMbidStmt(
  "album_mbid",
  "idx_download_jobs_library_album_mbid",
);
const selectActiveLibraryArtistsStmt = activeMbidStmt(
  "artist_mbid",
  "idx_download_jobs_library_artist_mbid",
);
type ScopedLibraryRow = LibraryRef & { id: string; status: string };
const selectScopedLibraryByMbidStmt = db.prepare<[string], ScopedLibraryRow>(
  `SELECT job.id, job.track_mbid, job.artist_name, job.track_name, job.album_mbid, job.album_name, job.status
   FROM json_each(?) AS wanted
   CROSS JOIN ${JOBS_TABLE} AS job INDEXED BY idx_download_jobs_library_track_mbid
   WHERE job.owner_type = 'library'
     AND job.upgrade_for_job_id IS NULL
     AND job.track_mbid IS NOT NULL
     AND job.status IN ('pending', 'downloading', 'blocked', 'failed')
     AND lower(trim(job.track_mbid)) = wanted.value
   ORDER BY job.created_at DESC, job.rowid DESC`,
);
const selectScopedLibraryByNameStmt = db.prepare<[string], ScopedLibraryRow>(
  `SELECT job.id, job.track_mbid, job.artist_name, job.track_name, job.album_mbid, job.album_name, job.status
   FROM json_each(?) AS wanted
   CROSS JOIN ${JOBS_TABLE} AS job INDEXED BY idx_download_jobs_library_state_name
   WHERE job.owner_type = 'library'
     AND job.upgrade_for_job_id IS NULL
     AND job.status IN ('pending', 'downloading', 'blocked', 'failed')
     AND lower(trim(coalesce(job.track_name, ''))) = wanted.value
   ORDER BY job.created_at DESC, job.rowid DESC`,
);
const selectScopedLibraryByUnicodeNameStmt = db.prepare<[], ScopedLibraryRow>(
  `SELECT id, track_mbid, artist_name, track_name, album_mbid, album_name, status
   FROM ${JOBS_TABLE} INDEXED BY idx_download_jobs_library_state_unicode_name
   WHERE owner_type = 'library'
     AND upgrade_for_job_id IS NULL
     AND status IN ('pending', 'downloading', 'blocked', 'failed')
     AND (track_name GLOB '*[^ -~]*' OR length(track_name) <> length(CAST(track_name AS BLOB)))
   ORDER BY created_at DESC, rowid DESC`,
);
const selectLibraryIssuesStmt = db.prepare<
  [],
  LibraryRef & { id: string; status: "blocked" | "failed" }
>(
  `SELECT id, track_mbid, artist_name, track_name, album_mbid, album_name, status
   FROM ${JOBS_TABLE}
   WHERE owner_type = 'library' AND status IN ('blocked', 'failed') AND upgrade_for_job_id IS NULL
   ORDER BY created_at DESC, rowid DESC`,
);
// Album MBIDs match trimmed and in any case. The first half finds plain ASCII
// values through idx_download_jobs_album_key; any value with other characters
// comes from the second half and is checked by albumMbidKey in getByAlbumMbids.
const selectByAlbumMbidsStmt = db.prepare<[string], DownloadJobsRow>(
  `SELECT * FROM ${JOBS_TABLE} WHERE rowid IN (
     SELECT rowid FROM ${JOBS_TABLE}
     WHERE album_mbid IS NOT NULL AND lower(trim(album_mbid)) IN (SELECT value FROM json_each(?))
     UNION
     SELECT rowid FROM ${JOBS_TABLE} INDEXED BY idx_download_jobs_unicode_album_mbid
     WHERE (album_mbid GLOB '*[^ -~]*' OR length(album_mbid) <> length(CAST(album_mbid AS BLOB)))
   )`,
);
const selectPendingByAlbumMbidStmt = db.prepare<[string], DownloadJobsRow>(
  `SELECT * FROM ${JOBS_TABLE}
   WHERE album_mbid = ? AND status = 'pending'
   ORDER BY created_at ASC, rowid ASC`,
);
const selectFailedByAlbumMbidStmt = db.prepare<[string], DownloadJobsRow>(
  `SELECT * FROM ${JOBS_TABLE}
   WHERE album_mbid = ? AND status = 'failed' AND upgrade_for_job_id IS NULL
   ORDER BY created_at ASC, rowid ASC`,
);
const selectActiveUpgradesByAlbumMbidStmt = db.prepare<[string], Pick<DownloadJobsRow, "id">>(
  `SELECT id FROM ${JOBS_TABLE}
   WHERE album_mbid = ? AND upgrade_for_job_id IS NOT NULL
     AND status IN ('pending', 'downloading')`,
);
const selectAllStmt = db.prepare<[], DownloadJobsRow>(
  `SELECT * FROM ${JOBS_TABLE} ORDER BY created_at ASC, rowid ASC`,
);
const normalizeTargetKeys = (values: readonly (string | null | undefined)[] = []) => [
  ...new Set(values.map(trackNameKey).filter(Boolean)),
];

const queryTargetRows = <Row>(
  stmt: { all: (arg: string) => Row[] },
  values?: readonly string[],
) => {
  const keys = normalizeTargetKeys(values);
  return keys.length ? stmt.all(JSON.stringify(keys)) : [];
};

function selectScopedLibraryRowsByTrackNames(
  trackNames: readonly (string | null | undefined)[] = [],
) {
  const normalized = normalizeTargetKeys(trackNames);
  const asciiNames = normalized.filter((name) => !/[^\x20-\x7e]/.test(name));
  const rows = queryTargetRows(selectScopedLibraryByNameStmt, asciiNames);
  if (asciiNames.length === normalized.length) return rows;
  const wanted = new Set(normalized);
  const seen = new Set(rows.map((row) => row.id));
  for (const row of selectScopedLibraryByUnicodeNameStmt.all()) {
    if (!seen.has(row.id) && wanted.has(trackNameKey(row.track_name))) {
      seen.add(row.id);
      rows.push(row);
    }
  }
  return rows;
}

const trackNameKey = (value: unknown) =>
  String(value || "")
    .trim()
    .toLowerCase();

const albumMbidKey = trackNameKey;

const storedHeldFileSchema = v.looseObject({
  source: v.string(),
  sourcePath: v.pipe(v.string(), v.nonEmpty()),
  reason: v.string(),
  transferId: v.optional(v.nullable(v.union([v.string(), v.number()]))),
  username: v.optional(v.nullable(v.string())),
  metadata: v.optional(v.record(v.string(), v.nullable(v.union([v.string(), v.number()])))),
});

const heldForReviewSchema = v.custom<HeldForReview>((input) => v.is(storedHeldFileSchema, input));

const JOB_STATUS_SET: ReadonlySet<string> = new Set(JOB_STATUSES);

const isJobStatus = (status: string): status is JobStatus => JOB_STATUS_SET.has(status);

const parseHeldForReview = (value: string | null) =>
  value ? dbHelpers.readJSON(heldForReviewSchema, value, "held download") : null;

export const jobStatusSchema = v.picklist(JOB_STATUSES);

// A flow track that plays a Library file only links it: only the Library may
// upgrade or replace that file, so no flow job is ever the source of either.
export function linksLibraryFileIntoFlow(
  job: Pick<DownloadJob, "status" | "finalPath" | "playlistId" | "playlistType"> | null | undefined,
  { downloadRoot, readOnlyRoots }: { downloadRoot?: string; readOnlyRoots?: string[] } = {},
) {
  if (job?.status !== "done" || !job.finalPath) return false;
  const owner = job.playlistId || job.playlistType;
  if (!owner || !flowPlaylistConfig.getFlows().some((flow) => flow.id === owner)) return false;
  const root = downloadRoot ?? resolveDownloadRoot();
  if (isFlowsPath(job.finalPath, root)) return false;
  return libraryFolderOwner(job.finalPath, { downloadRoot: root, readOnlyRoots }) === "aurral";
}

function storedJobState(row: Pick<DownloadJobsRow, "status" | "final_path">): DownloadJobState {
  const status = isJobStatus(row.status) ? row.status : "failed";
  if (status !== "done") return { status, finalPath: row.final_path };
  if (row.final_path) return { status, finalPath: row.final_path };
  return { status: "failed", finalPath: null };
}

const storedCause = (row: DownloadJobsRow): JobCause | null => {
  if (!row.cause) return null;
  const kind = STORED_CAUSES.find((stored) => stored === row.cause);
  return kind ? { kind, playlistId: row.cause_playlist_id || null } : null;
};

const requireRowId = (id: string | null) => id ?? "";
const errorText = (error: string | Error | null) =>
  typeof error === "string" ? error : (error && error.message) || null;

function rowToSummary(row: SummaryRow) {
  const summary = {
    id: requireRowId(row.id),
    artistName: row.artist_name,
    trackName: row.track_name,
    albumName: row.album_name || null,
    albumMbid: row.album_mbid || null,
    trackMbid: row.track_mbid || null,
    durationMs:
      row.duration_ms != null && Number.isFinite(Number(row.duration_ms))
        ? Number(row.duration_ms)
        : null,
    playlistId: row.owner_id || row.owner_type,
    playlistType: row.owner_type || row.owner_id,
    startedByPlaylist: row.started_by_playlist || null,
    upgradeForJobId: row.upgrade_for_job_id || null,
  };
  return Object.assign(summary, storedJobState(row));
}

export type JobSummary = DownloadJobState &
  Pick<DownloadJob, Exclude<keyof ReturnType<typeof rowToSummary>, keyof DownloadJobState>>;

// When each owner last had a job taken, as a rising counter. The worker keeps it.
export type OwnerTurns = ReadonlyMap<string, number>;

const isNextInTurn = (
  turn: number,
  row: DownloadJobsRow,
  best: { row: DownloadJobsRow; turn: number },
) => {
  if (turn !== best.turn) return turn < best.turn;
  if (row.queue_rank !== best.row.queue_rank) return row.queue_rank < best.row.queue_rank;
  return row.created_at < best.row.created_at;
};

const textOrNull = (value: string | null | undefined) => value || null;
const finiteNumberOrNull = (value: number | null | undefined) =>
  value != null && Number.isFinite(Number(value)) ? Number(value) : null;

class StoredDownloadJob {
  id: string;
  artistName: string;
  trackName: string;
  albumName: string | null;
  reason: string | null;
  artistMbid: string | null;
  albumMbid: string | null;
  releaseMbid: string | null;
  trackMbid: string | null;
  releaseYear: string | null;
  durationMs: number | null;
  trackNumber: number | null;
  discNumber: number | null;
  albumTrackCount: number | null;
  albumTrackTitles: string[];
  artistAliases: string[];
  playlistId: string | null;
  playlistGeneration: number;
  playlistType: string;
  requestGroupId: string | null;
  requestKind: RequestKind;
  albumGrabAttempted: boolean;
  quickSearchedSources: string[];
  heldForReview: HeldForReview | null;
  albumGrabFailures: number;
  startedAt: number | null;
  completedAt: number | null;
  stagingPath: string | null;
  externalPath: string | null;
  reusedLibraryFile: boolean;
  startedByPlaylist: string | null;
  cause: JobCause | null;
  error: string | null;
  createdAt: number;
  downloadSource: string | null;
  downloadClient: string | null;
  downloadClientId: string | null;
  releaseGuid: string | null;
  releaseTitle: string | null;
  indexerId: string | null;
  indexerName: string | null;
  slskdSearchId: string | null;
  slskdBatchId: string | null;
  remoteUsername: string | null;
  remoteFilename: string | null;
  qualityTier: string | null;
  qualityFormat: string | null;
  qualityBitrateKbps: number | null;
  qualitySampleRate: number | null;
  qualityBitDepth: number | null;
  qualityCheckedAt: number | null;
  qualityUpgradeCheckedAt: number | null;
  qualityUpgradeMisses: number;
  upgradeForJobId: string | null;
  manualReplacementSearch: boolean;
  retryCycle: boolean;

  constructor(row: DownloadJobsRow) {
    this.id = requireRowId(row.id);
    this.artistName = row.artist_name;
    this.trackName = row.track_name;
    this.albumName = textOrNull(row.album_name);
    this.reason = textOrNull(row.reason);
    this.artistMbid = textOrNull(row.artist_mbid);
    this.albumMbid = textOrNull(row.album_mbid);
    this.releaseMbid = textOrNull(row.release_mbid);
    this.trackMbid = textOrNull(row.track_mbid);
    this.releaseYear = textOrNull(row.release_year);
    this.durationMs = finiteNumberOrNull(row.duration_ms);
    this.trackNumber = normalizePositiveInteger(row.track_number);
    this.discNumber = normalizePositiveInteger(row.disc_number);
    this.albumTrackCount = normalizePositiveInteger(row.album_track_count);
    this.albumTrackTitles = parseStringListJson(row.album_track_titles);
    this.artistAliases = parseStringListJson(row.artist_aliases);
    this.playlistId = row.owner_id || row.owner_type;
    this.playlistGeneration = Number(row.playlist_generation);
    this.playlistType = row.owner_type || row.owner_id || "";
    this.requestGroupId = textOrNull(row.request_group_id);
    this.requestKind = row.request_kind === "album" ? "album" : "track";
    this.albumGrabAttempted = row.album_grab_attempted === 1;
    this.quickSearchedSources = parseStringListJson(row.quick_searched_sources);
    this.heldForReview = parseHeldForReview(row.held_for_review);
    this.albumGrabFailures = Number(row.album_grab_failures) || 0;
    this.startedAt = row.started_at;
    this.completedAt = row.completed_at;
    this.stagingPath = row.staging_path;
    this.externalPath = textOrNull(row.external_path);
    this.reusedLibraryFile = row.reused_library_file === 1;
    this.startedByPlaylist = textOrNull(row.started_by_playlist);
    this.cause = storedCause(row);
    this.error = row.error;
    this.createdAt = row.created_at;
    this.downloadSource = textOrNull(row.download_source);
    this.downloadClient = textOrNull(row.download_client);
    this.downloadClientId = textOrNull(row.download_client_id);
    this.releaseGuid = textOrNull(row.release_guid);
    this.releaseTitle = textOrNull(row.release_title);
    this.indexerId = textOrNull(row.indexer_id);
    this.indexerName = textOrNull(row.indexer_name);
    this.slskdSearchId = textOrNull(row.slskd_search_id);
    this.slskdBatchId = textOrNull(row.slskd_batch_id);
    this.remoteUsername = textOrNull(row.remote_username);
    this.remoteFilename = textOrNull(row.remote_filename);
    this.qualityTier = textOrNull(row.quality_tier);
    this.qualityFormat = textOrNull(row.quality_format);
    this.qualityBitrateKbps = row.quality_bitrate_kbps ?? null;
    this.qualitySampleRate = row.quality_sample_rate_hz ?? null;
    this.qualityBitDepth = row.quality_bit_depth ?? null;
    this.qualityCheckedAt = row.quality_checked_at ?? null;
    this.qualityUpgradeCheckedAt = row.quality_upgrade_checked_at ?? null;
    this.qualityUpgradeMisses = row.quality_upgrade_misses;
    this.upgradeForJobId = textOrNull(row.upgrade_for_job_id);
    this.manualReplacementSearch = row.manual_replacement_search === 1;
    this.retryCycle = row.status === "pending" && row.retry_cycle === 1;
  }

  get deniedRemoteSources(): RejectedSourceEntry[] {
    return getRejectedSourcesForTarget({
      artistName: this.artistName,
      trackName: this.trackName,
      trackMbid: this.trackMbid,
      albumMbid: this.albumMbid,
    });
  }
}

function rowToJob(row: DownloadJobsRow) {
  return Object.assign(new StoredDownloadJob(row), storedJobState(row));
}

type RowJob = ReturnType<typeof rowToJob>;
type RowOnlyJobKey =
  | "albumGrabAttempted"
  | "heldForReview"
  | "albumGrabFailures"
  | "downloadSource"
  | "downloadClient"
  | "downloadClientId"
  | "releaseGuid"
  | "releaseTitle"
  | "indexerId"
  | "indexerName"
  | "slskdSearchId"
  | "slskdBatchId"
  | "remoteUsername"
  | "remoteFilename"
  | "deniedRemoteSources"
  | "qualityTier"
  | "qualityFormat"
  | "qualityBitrateKbps"
  | "qualitySampleRate"
  | "qualityBitDepth"
  | "qualityCheckedAt"
  | "qualityUpgradeCheckedAt"
  | "qualityUpgradeMisses"
  | "upgradeForJobId"
  | "manualReplacementSearch";
export type DownloadJob = Omit<RowJob, RowOnlyJobKey | keyof DownloadJobState> &
  Partial<Pick<RowJob, RowOnlyJobKey>> &
  DownloadJobState;
export type JobFields<Key extends keyof DownloadJob> = { [K in Key]?: DownloadJob[K] | null };

const insertStmt = db.prepare(`
  INSERT INTO ${JOBS_TABLE} (
    id,
    artist_name,
    track_name,
    album_name,
    reason,
    artist_mbid,
    album_mbid,
    release_mbid,
    track_mbid,
    release_year,
    duration_ms,
    track_number,
    disc_number,
    album_track_count,
    album_track_titles,
    artist_aliases,
    owner_id,
    playlist_generation,
    owner_type,
    request_group_id,
    status,
    staging_path,
    final_path,
    external_path,
    error,
    started_at,
    completed_at,
    created_at,
    quality_tier,
    quality_format,
    quality_bitrate_kbps,
    quality_sample_rate_hz,
    quality_bit_depth,
    quality_checked_at,
    quality_upgrade_checked_at,
    quality_upgrade_misses,
    upgrade_for_job_id,
    manual_replacement_search,
    request_kind,
    reused_library_file,
    started_by_playlist,
    cause,
    cause_playlist_id,
    queue_rank,
    retry_cycle
  )
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, CASE WHEN ? = 1 THEN (${NEXT_PENDING_RANK_SQL}) ELSE 0 END, 0)
`);

const updateStmt = db.prepare(`
  UPDATE ${JOBS_TABLE}
  SET status = ?,
      staging_path = ?,
      final_path = ?,
      external_path = ?,
      error = ?,
      started_at = ?,
      completed_at = ?,
      album_name = ?,
      reason = ?,
      artist_mbid = ?,
      album_mbid = ?,
      release_mbid = ?,
      track_mbid = ?,
      release_year = ?,
      duration_ms = ?,
      track_number = ?,
      disc_number = ?,
      album_track_count = ?,
      album_track_titles = ?,
      artist_aliases = ?,
      quality_tier = ?,
      quality_format = ?,
      quality_bitrate_kbps = ?,
      quality_sample_rate_hz = ?,
      quality_bit_depth = ?,
      quality_checked_at = ?,
      quality_upgrade_checked_at = ?,
      quality_upgrade_misses = ?,
      upgrade_for_job_id = ?,
      manual_replacement_search = ?,
      reused_library_file = ?,
      cause = ?,
      cause_playlist_id = ?,
      retry_cycle = CASE WHEN ? = 1 THEN retry_cycle ELSE 0 END,
      queue_rank = CASE WHEN ? = 1 THEN queue_rank ELSE 0 END,
      active_attempt_id = CASE WHEN ? = 1 THEN NULL ELSE active_attempt_id END
  WHERE id = ?
`);

const deleteStmt = db.prepare(`DELETE FROM ${JOBS_TABLE} WHERE id = ?`);
const deleteJobRows = db.transaction((ids: string[]) => {
  for (const id of ids) deleteStmt.run(id);
});
const updateStartedByPlaylistStmt = db.prepare<[string | null, string]>(
  `UPDATE ${JOBS_TABLE} SET started_by_playlist = ? WHERE id = ?`,
);
const updateAlbumGrabAttemptedStmt = db.prepare(
  `UPDATE ${JOBS_TABLE} SET album_grab_attempted = ? WHERE id = ?`,
);
const updateQuickSearchedSourcesStmt = db.prepare(
  `UPDATE ${JOBS_TABLE} SET quick_searched_sources = ? WHERE id = ?`,
);
const updateHeldForReviewStmt = db.prepare(
  `UPDATE ${JOBS_TABLE} SET held_for_review = ? WHERE id = ?`,
);
const updateRequestKindStmt = db.prepare(`UPDATE ${JOBS_TABLE} SET request_kind = ? WHERE id = ?`);
const updateRequestGroupIdStmt = db.prepare<[string | null, string]>(
  `UPDATE ${JOBS_TABLE} SET request_group_id = ? WHERE id = ?`,
);
const updateAlbumGrabFailuresStmt = db.prepare(
  `UPDATE ${JOBS_TABLE} SET album_grab_failures = ? WHERE id = ?`,
);
const deleteAllStmt = db.prepare(`DELETE FROM ${JOBS_TABLE}`);
const clearSlskdMetaStmt = db.prepare(`
  UPDATE ${JOBS_TABLE}
  SET download_source = NULL,
      download_client = NULL,
      download_client_id = NULL,
      release_guid = NULL,
      release_title = NULL,
      indexer_id = NULL,
      indexer_name = NULL,
      slskd_search_id = NULL,
      slskd_batch_id = NULL,
      remote_username = NULL,
      remote_filename = NULL
  WHERE id = ?
`);

const clearTransientPipelineMetaStmt = db.prepare(`
  UPDATE ${JOBS_TABLE}
  SET slskd_search_id = NULL,
      slskd_batch_id = NULL
  WHERE id = ?
`);

const updateDownloadMetaStmt = db.prepare(`
  UPDATE ${JOBS_TABLE}
  SET download_source = ?,
      download_client = ?,
      download_client_id = ?,
      release_guid = ?,
      release_title = ?,
      indexer_id = ?,
      indexer_name = ?,
      remote_username = ?,
      remote_filename = ?
  WHERE id = ?
`);

const DOWNLOAD_METADATA_KEYS = [
  "downloadSource",
  "downloadClient",
  "downloadClientId",
  "releaseGuid",
  "releaseTitle",
  "indexerId",
  "indexerName",
  "remoteUsername",
  "remoteFilename",
] as const;

const sortByCreatedAt = <T extends DownloadJob>(jobs: T[]): T[] =>
  jobs.sort((a, b) => {
    const aCreated = Number(a.createdAt);
    const bCreated = Number(b.createdAt);
    if (aCreated !== bCreated) return aCreated - bCreated;
    return String(a.id || "").localeCompare(String(b.id || ""));
  });

const emptyStats = (): TrackerStats => ({
  total: 0,
  pending: 0,
  downloading: 0,
  blocked: 0,
  done: 0,
  failed: 0,
  cancel_requested: 0,
  cancelled: 0,
  saved: 0,
});

const upgradeAttemptOrder = new Map<string | null | undefined, number>();
const MAX_UPGRADE_ATTEMPTS_ORDERED = 1000;
let upgradeAttemptsStarted = 0;

function orderUpgradeAttempt(attemptId: string | null | undefined) {
  upgradeAttemptOrder.set(attemptId, ++upgradeAttemptsStarted);
  if (upgradeAttemptOrder.size > MAX_UPGRADE_ATTEMPTS_ORDERED) {
    upgradeAttemptOrder.delete(upgradeAttemptOrder.keys().next().value);
  }
}

// A job that ended and is asked for again searches its quick sources again.
const ENDED_STATUSES = new Set<JobStatus>(["done", "failed", "cancelled", "blocked"]);
const isHeldUpgrade = (job: DownloadJob) =>
  job.status === "downloading" && job.upgradeForJobId && job.albumGrabAttempted;
const triesRelease = (job: DownloadJob) => !job.manualReplacementSearch && !job.albumGrabAttempted;
const searchesByRelease = (job: DownloadJob) => Boolean(job.albumMbid) && triesRelease(job);

function buildPipelinePayload(job: DownloadJob) {
  const recordingMbidAliases: string[] = [];
  const playlistId = job.playlistId || job.playlistType;
  const artistDir = sanitizePathPart(job.artistName, "Unknown Artist");
  const albumDir = sanitizePathPart(job.albumName, "Unknown Album");
  const ephemeral = Boolean(
    flowPlaylistConfig.getFlow(String(job.playlistId || job.playlistType || "").trim()),
  );
  return {
    phase: "search",
    downloadAttemptId: beginDownloadAttempt(job.id),
    jobId: job.id,
    playlistId,
    playlistGeneration: job.playlistGeneration,
    track: {
      artistName: job.artistName,
      trackName: job.trackName,
      albumName: job.albumName,
      artistMbid: job.artistMbid,
      albumMbid: job.albumMbid,
      releaseMbid: job.releaseMbid || null,
      trackMbid: job.trackMbid,
      releaseYear: job.releaseYear,
      durationMs: job.durationMs,
      trackNumber: job.trackNumber,
      discNumber: job.discNumber,
      albumTrackCount: job.albumTrackCount,
      albumTrackTitles: job.albumTrackTitles,
      artistAliases: job.artistAliases,
      recordingMbidAliases,
    },
    attempt: 0,
    destination: buildTrackDestination(playlistId, artistDir, albumDir, {
      ephemeral,
      album: job,
    }),
    upgrade: Boolean(job.upgradeForJobId) && !job.manualReplacementSearch,
    upgradeForJobId: job.upgradeForJobId || null,
    manualReplacementSearch: job.manualReplacementSearch === true,
    allowedSources: job.upgradeForJobId && !job.manualReplacementSearch ? upgradeSourceIds() : null,
    triedSources: [...job.quickSearchedSources],
    heldForReview: job.heldForReview,
  };
}

type BuiltPipelinePayload = ReturnType<typeof buildPipelinePayload>;

export type HeldForReviewDraft = Omit<HeldForReview, "sourcePath"> & {
  sourcePath?: string | null;
};

const hasSourcePath = (held: HeldForReviewDraft | null | undefined): held is HeldForReview =>
  Boolean(held?.sourcePath);

function buildManualPayload(job: DownloadJob, selection: ManualSelection): PipelinePayload {
  const step = {
    ...buildPipelinePayload(job),
    phase: "download",
    allowedSources: [selection.source],
    candidateIndex: 0,
    manualSelection: true,
  };
  if (selection.source === "slskd")
    return { ...step, source: selection.source, candidates: [selection.candidate] };
  return { ...step, source: selection.source, candidates: [selection.candidate] };
}

export type PipelineStep = Partial<{
  [
    K in Exclude<
      keyof BuiltPipelinePayload,
      "jobId" | "phase" | "track" | "heldForReview" | "downloadAttemptId"
    >
  ]: BuiltPipelinePayload[K] | null;
}> &
  Pick<BuiltPipelinePayload, "jobId" | "phase"> & {
    downloadAttemptId?: string | null;
    track?: DownloadTrackFields;
    heldForReview?: HeldForReviewDraft | null;
    quickSearch?: boolean;
    albumGrab?: boolean;
    albumResearch?: boolean;
    releaseMbid?: string | null;
    albumGroupJobIds?: string[] | null;
    candidateIndex?: number;
    manualSelection?: boolean;
    progress?: number | null;
  };

// The files these jobs hold for review: a blocked job's file, unless only
// the file a job keeps while it searches on is wanted.
function discardReviewFiles(
  jobs: DownloadJob[],
  { heldOnly = false }: { heldOnly?: boolean } = {},
) {
  const reviewed = heldOnly
    ? []
    : jobs.filter((job) => job.status === "blocked" && job.stagingPath).map((job) => ({ ...job }));
  const held = jobs
    .filter((job) => job.heldForReview && job.heldForReview.sourcePath !== job.stagingPath)
    .map((job): [string, DownloadJob["heldForReview"]] => [job.id, job.heldForReview]);
  if (reviewed.length === 0 && held.length === 0) return;
  void (async () => {
    for (const job of reviewed) await discardReviewFile(job);
    for (const [jobId, file] of held) await discardHeldFile(jobId, file);
  })().catch((error) => {
    logger.warn("downloads", "Could not remove files held for review", {
      reason: asAppError(error)?.message || String(error),
    });
  });
}

export const isFailedTrackRequest = (job: DownloadJob) =>
  job.status === "failed" &&
  job.playlistType === "library" &&
  job.requestKind === "track" &&
  !job.requestGroupId &&
  !job.upgradeForJobId &&
  !job.manualReplacementSearch &&
  (job.cause?.kind === "request" || job.cause?.kind === "missing");

export const downloadCause = (
  job: Pick<DownloadJob, "cause" | "playlistType" | "upgradeForJobId" | "manualReplacementSearch">,
): DownloadCause | null => {
  if (job.manualReplacementSearch) return { kind: "request", playlistId: null };
  if (job.upgradeForJobId) return { kind: "upgrade", playlistId: null };
  if (job.playlistType !== "library") return { kind: "flow", playlistId: job.playlistType };
  return job.cause;
};

function pendingWorkListenerForProcess() {
  if (!isDownloadOwnerProcess()) return () => requestDownloadOwner("startIfPending", []);
  if (
    process.env.AURRAL_BACKGROUND_WORKER_GROUP !== WORKER_GROUP &&
    process.env.AURRAL_TEST_SERVER !== "1"
  )
    return null;
  return () =>
    import("./downloadWorker.ts").then(({ startWorkerIfPending }) => startWorkerIfPending());
}

export class DownloadTracker {
  declare enqueuePipeline: (payload: PipelinePayload) => unknown;
  declare slskdDispatched: Set<string>;
  declare localReplacementPaths: Set<string>;
  declare pendingWorkListener: (() => unknown) | null;
  declare pendingWorkAnnounced: boolean;

  constructor({
    enqueuePipeline = (payload) => downloadPipelineQueue.enqueue(payload),
  }: { enqueuePipeline?: (payload: PipelinePayload) => unknown } = {}) {
    this.enqueuePipeline = enqueuePipeline;
    this.slskdDispatched = new Set();
    this.localReplacementPaths = new Set();
    this.pendingWorkListener = pendingWorkListenerForProcess();
    this.pendingWorkAnnounced = false;
    if (isDownloadOwnerProcess()) this._load();
  }

  _toJob(row: DownloadJobsRow): DownloadJob {
    return rowToJob(row);
  }

  _toJobs(rows: DownloadJobsRow[]): DownloadJob[] {
    return rows.map((row) => rowToJob(row));
  }

  onPendingWork(listener: (() => unknown) | null) {
    this.pendingWorkListener = listener;
  }

  // Runs after the caller's synchronous work, so a batch of jobs or a
  // transaction that queues them is announced once, after it commits.
  _announcePendingWork() {
    if (this.pendingWorkAnnounced || !this.pendingWorkListener) return;
    this.pendingWorkAnnounced = true;
    queueMicrotask(() => {
      this.pendingWorkAnnounced = false;
      Promise.try(() => this.pendingWorkListener?.()).catch((error) => {
        logger.warn("downloads", "Queued downloads are waiting for the download worker", {
          error: asAppError(error)?.message || String(error),
        });
      });
    });
  }

  reconcileCommittedJobs(redirects: JobRedirect[] = []) {
    const trackedIds = [
      ...new Set([...this.slskdDispatched, ...redirects.map((entry) => entry.toJobId)]),
    ];
    const existing = trackedIds.length
      ? new Set(
          selectExistingIdsStmt
            .all(JSON.stringify(trackedIds))
            .map((row) => row.id)
            .filter((id): id is string => id !== null),
        )
      : new Set<string>();
    for (const id of [...this.slskdDispatched]) {
      if (!existing.has(id)) this.slskdDispatched.delete(id);
    }
    for (const { fromJobId, toJobId, dispatched } of redirects) {
      this.slskdDispatched.delete(fromJobId);
      if (dispatched && existing.has(toJobId)) this.slskdDispatched.add(toJobId);
    }
  }

  isSlskdDispatched(id: string) {
    if (this.slskdDispatched.has(id)) return true;
    const job = this.getJob(id);
    return !!job?.slskdBatchId || !!job?.slskdSearchId;
  }

  setStartedByPlaylist(id: string, playlistId: string | null) {
    const job = this.getJob(id);
    if (!job || job.startedByPlaylist === playlistId) return false;
    updateStartedByPlaylistStmt.run(playlistId, id);
    return true;
  }

  setAlbumGrabAttempted(id: string, attempted: boolean) {
    const job = this.getJob(id);
    if (!job) return false;
    updateAlbumGrabAttemptedStmt.run(attempted === true ? 1 : 0, id);
    return true;
  }

  // A quick source counts as searched once its search ends, so a search cut
  // off by a restart runs again.
  recordQuickSearched(id: string, source: string) {
    const job = this.getJob(id);
    if (!job || job.quickSearchedSources.includes(source)) return false;
    this._setQuickSearchedSources(job, [...job.quickSearchedSources, source]);
    return true;
  }

  _setQuickSearchedSources(job: DownloadJob, sources: string[]) {
    job.quickSearchedSources = sources;
    updateQuickSearchedSourcesStmt.run(JSON.stringify(sources), job.id);
  }

  // A file a source holds for review stays with the job until the job ends,
  // so a restart or an attempt that hands the job back does not lose it. The
  // job's next attempt carries it on.
  keepHeldForReview(id: string, held: HeldForReviewDraft | null) {
    const job = this.getJob(id);
    if (!job || ENDED_STATUSES.has(job.status) || !hasSourcePath(held)) return false;
    if (job.heldForReview?.sourcePath === held.sourcePath) return true;
    this._setHeldForReview(job, held);
    return true;
  }

  _setHeldForReview(job: DownloadJob, held: HeldForReview | null) {
    job.heldForReview = held;
    updateHeldForReviewStmt.run(held ? JSON.stringify(held) : null, job.id);
  }

  // A job that ended keeps no held file, unless that file went to review.
  _dropHeldForReview(job: DownloadJob) {
    if (!job.heldForReview) return;
    discardReviewFiles([job], { heldOnly: true });
    this._setHeldForReview(job, null);
  }

  setRequestKind(id: string, kind: RequestKind) {
    const job = this.getJob(id);
    if (!job || !["album", "track"].includes(kind)) return false;
    updateRequestKindStmt.run(kind, id);
    return true;
  }

  setRequestGroupId(id: string, requestGroupId: string | null) {
    const job = this.getJob(id);
    if (!job) return false;
    updateRequestGroupIdStmt.run(requestGroupId ? String(requestGroupId).trim() || null : null, id);
    return true;
  }

  markSlskdDispatched(id: string) {
    this.slskdDispatched.add(id);
  }

  clearSlskdDispatched(id: string) {
    this.slskdDispatched.delete(id);
  }

  clearSlskdPipelineState(id: string, options: { clearDownloadMetadata?: boolean } = {}) {
    const clearDownloadMetadata = options.clearDownloadMetadata !== false;
    this.clearSlskdDispatched(id);
    if (clearDownloadMetadata) {
      clearSlskdMetaStmt.run(id);
    } else {
      clearTransientPipelineMetaStmt.run(id);
    }
  }

  releaseFromPipeline(id: string) {
    this.clearSlskdPipelineState(id);
    if (this.getJob(id)?.status === "pending") this._announcePendingWork();
  }

  updateDownloadMetadata(
    id: string,
    metadata: Partial<Record<DownloadMetadataKey, string | number | null>> = {},
  ) {
    const job = this.getJob(id);
    if (!job || typeof metadata !== "object") return false;
    const values = Object.fromEntries(
      DOWNLOAD_METADATA_KEYS.map((key) => [key, String(metadata[key] ?? "").trim() || null]),
    );
    const movedSource = values.downloadSource && values.downloadSource !== job.downloadSource;
    for (const key of DOWNLOAD_METADATA_KEYS) {
      if (movedSource || values[key]) job[key] = values[key] ?? null;
    }
    updateDownloadMetaStmt.run(...DOWNLOAD_METADATA_KEYS.map((key) => job[key] ?? null), id);
    recordAlbumTrackState(job);
    return true;
  }

  // A job done with a shared download no longer counts as one taking a
  // track from it.
  releaseDownloadClient(id: string) {
    const job = this.getJob(id);
    if (!job?.downloadClientId) return;
    job.downloadClientId = null;
    updateDownloadMetaStmt.run(...DOWNLOAD_METADATA_KEYS.map((key) => job[key] ?? null), id);
  }

  // The queued album attempt this job is still part of. A job released from
  // an attempt no longer shares its download attempt, so a step of that
  // attempt that is still queued cannot claim it again.
  _activeAlbumGrab(jobId: string) {
    const attemptId = getActiveDownloadAttemptId(jobId);
    if (!attemptId) return null;
    return (
      downloadPipelineQueue
        .list()
        .filter(isAlbumGrabAttempt)
        .find(
          (entry) =>
            entry.payload.downloadAttemptId === attemptId &&
            entry.payload.albumGroupJobIds.includes(jobId),
        ) || null
    );
  }

  // A track an album attempt holds behind its leading track, which alone uses
  // the attempt's download.
  isAlbumGrabFollower(jobId: string) {
    const grab = this._activeAlbumGrab(jobId);
    return grab !== null && grab.payload.jobId !== jobId;
  }

  // A track stops naming its attempt once it is done, so an attempt still
  // importing after its leading track landed is known by its queued step.
  leadsQueuedAlbumGrab(jobId: string) {
    return downloadPipelineQueue
      .list()
      .filter(isAlbumGrabAttempt)
      .some(({ payload }) => payload.jobId === jobId);
  }

  releaseFromAlbumGrab(id: string, reason: string | null = null, options: PendingOptions = {}) {
    setActiveDownloadAttemptId(id, null);
    return this.setPending(id, reason, { ...options, fromAlbumGrab: true });
  }

  // Album attempts that ended on a step that failed every retry since the
  // job last finished or failed.
  recordAlbumGrabFailure(id: string) {
    const job = this.getJob(id);
    if (!job) return 0;
    const failures = (job.albumGrabFailures || 0) + 1;
    this._setAlbumGrabFailures(job, failures);
    return failures;
  }

  _setAlbumGrabFailures(job: DownloadJob, count: number) {
    if ((job.albumGrabFailures || 0) === count) return;
    job.albumGrabFailures = count;
    updateAlbumGrabFailuresStmt.run(count, job.id);
  }

  canSearchByRelease(job: DownloadJob) {
    return !job.upgradeForJobId && searchesByRelease(job) && isAlbumGrabSourceConfigured(job);
  }

  // A track request first searches the sources that download only a track
  // when the user ranks them above every album source, each once per request.
  // A whole-album request never does. It needs no release to start.
  quickSearchSourcesDue(job: DownloadJob) {
    if (job.requestKind !== "track" || job.upgradeForJobId || !this.canAwaitRelease(job)) return [];
    return getQuickSearchSources(job).filter(
      (source) => !job.quickSearchedSources.includes(source),
    );
  }

  startsWithQuickSearch(job: DownloadJob) {
    return this.canSearchByRelease(job) && this.quickSearchSourcesDue(job).length > 0;
  }

  // A track that would search by release once metadata reads its album.
  canAwaitRelease(job: DownloadJob) {
    return Boolean(job) && triesRelease(job) && isAlbumGrabSourceConfigured(job);
  }

  // The tracks one release attempt fills: this job and the pending tracks of
  // its request that the release lists, each pinned to that release. A pin
  // the release group no longer lists whole, as after a merge, pins nothing.
  // An upgrade's attempt holds only upgrades: every one of the release still
  // waiting to start, whatever request or owner its track came from, as the
  // upgrade check queues them together. An upgrade whose owner is not active
  // neither leads nor joins one, since its attempt would wait for the owner.
  // No other attempt holds an upgrade or a track still due its quick search.
  _releaseMembers(
    job: DownloadJob,
    release: TrackerRelease | null | undefined,
    albumResearchJobIds?: string[],
    pending = () => this._toJobs(selectPendingByAlbumMbidStmt.all(String(job.albumMbid))),
  ) {
    const none = { members: [] as DownloadJob[], places: new Map<number, string>() };
    if (!release || !job.albumMbid) return none;
    if (!albumResearchJobIds && !isAlbumGrabSourceConfigured(job)) return none;
    const listed = (pin: string) =>
      !release.groupReleaseMbids || release.groupReleaseMbids.includes(String(pin).toLowerCase());
    const pinnedElsewhere = (entry: DownloadJob) =>
      entry.releaseMbid && entry.releaseMbid !== release.releaseMbid && listed(entry.releaseMbid);
    const ownerActive = (entry: DownloadJob) =>
      isPlaylistOwnerActive(entry.playlistId || entry.playlistType);
    const fits = (entry: DownloadJob) =>
      entry.albumMbid === job.albumMbid &&
      (albumResearchJobIds ? albumResearchJobIds.includes(entry.id) : searchesByRelease(entry)) &&
      !pinnedElsewhere(entry);
    const joins = (entry: DownloadJob) =>
      entry.status === "pending" &&
      fits(entry) &&
      (job.upgradeForJobId
        ? Boolean(entry.upgradeForJobId) && ownerActive(entry)
        : (entry.requestGroupId || null) === (job.requestGroupId || null) &&
          !entry.upgradeForJobId &&
          !this.startsWithQuickSearch(entry));
    if (!fits(job) || (job.upgradeForJobId && !ownerActive(job))) return none;
    const candidates =
      job.requestGroupId || job.upgradeForJobId
        ? [job, ...pending().filter((entry) => entry.id !== job.id && joins(entry))]
        : [job];
    const byId = new Map(candidates.map((entry) => [entry.id, entry]));
    const places = mapRequest(release, candidates).wanted;
    const ids = [...places.values()];
    if (!ids.includes(job.id)) return none;
    const members = [job.id, ...ids.filter((id) => id !== job.id)]
      .map((id) => byId.get(id))
      .filter((entry): entry is DownloadJob => entry !== undefined);
    return { members, places };
  }

  // A job that could have searched by release but searches for the track
  // says why, once.
  _noteTrackSearch(job: DownloadJob, release: TrackerRelease | null | undefined) {
    if (!this.canSearchByRelease(job)) return;
    const reason = release ? OFF_RELEASE_REASON : NO_RELEASE_REASON;
    if (job.error === reason) return;
    job.error = reason;
    this._update(job);
    logger.info("downloads", "Searching for the track without its release", {
      jobId: job.id,
      reason,
    });
  }

  _enqueueDirectTransferPipeline(jobId: string) {
    const job = this.getJob(jobId);
    if (!job || job.status !== "pending" || this.isSlskdDispatched(jobId)) return false;
    const payload: PipelinePayload = {
      ...buildPipelinePayload(job),
      source: getShareDownload(jobId) ? "share" : "friend-library",
      manualSelection: true,
    };
    if (!isPipelinePayloadActive(payload)) return false;
    this.enqueuePipeline(payload);
    this.markSlskdDispatched(jobId);
    return true;
  }

  _reattachToActiveAlbumGrab(
    jobId: string,
    activeGrab: NonNullable<ReturnType<DownloadTracker["_activeAlbumGrab"]>>,
  ) {
    const { albumGroupJobIds, downloadAttemptId } = activeGrab.payload;
    const memberMap = this.getJobs(albumGroupJobIds);
    recordAlbumGrabQueued(
      activeGrab.payload,
      albumGroupJobIds
        .map((id) => memberMap.get(id))
        .filter((member): member is DownloadJob => Boolean(member)),
    );
    for (const memberId of albumGroupJobIds) {
      if (
        memberMap.get(memberId)?.status === "pending" &&
        getActiveDownloadAttemptId(memberId) === downloadAttemptId
      ) {
        this.setDownloading(memberId);
      }
    }
    if (jobId === activeGrab.payload.jobId) this.markSlskdDispatched(jobId);
    return true;
  }

  _publishPipelineWithRollback(jobId: string, payload: PipelinePayload, quick: boolean) {
    try {
      this.enqueuePipeline(payload);
    } catch (error) {
      if (quick) this.setPending(jobId);
      for (const memberId of payload.albumGroupJobIds || []) {
        if (memberId !== jobId) this.setPending(memberId);
        this.setAlbumGrabAttempted(memberId, false);
      }
      throw error;
    }
  }

  _configureNewPipelinePayload(
    jobId: string,
    job: DownloadJob,
    payload: PipelinePayload,
    quick: boolean,
    release: TrackerRelease | null | undefined,
    albumResearchJobIds?: string[],
  ) {
    const { members, places } = quick
      ? { members: [] as DownloadJob[], places: new Map<number, string>() }
      : this._releaseMembers(job, release, albumResearchJobIds);
    if (albumResearchJobIds && members.length === 0) return null;
    if (quick) {
      payload.quickSearch = true;
      payload.allowedSources = this.quickSearchSourcesDue(job);
      this.setDownloading(jobId);
    } else if (members.length > 0 && release) {
      this._holdForRelease(payload, members, places, release);
      if (albumResearchJobIds) payload.albumResearch = true;
    } else if (release !== undefined) {
      this._noteTrackSearch(job, release);
    }
    return members;
  }

  _recordQueuedAlbumGrabMembers(payload: PipelinePayload, members: DownloadJob[]) {
    if (payload.albumGrab !== true) return;
    const refreshed = this.getJobs(members.map((member) => member.id));
    recordAlbumGrabQueued(
      payload,
      members.map((member) => refreshed.get(member.id) ?? member),
    );
  }

  _enqueuePendingTrackPipeline(
    jobId: string,
    job: DownloadJob,
    release: TrackerRelease | null | undefined,
    albumResearchJobIds?: string[],
  ) {
    const quick = this.startsWithQuickSearch(job);
    if (release === undefined && !quick && this.canSearchByRelease(job)) {
      throw new Error(
        "A track that can search by release is queued only with the release it resolved to",
      );
    }
    const payload: PipelinePayload = buildPipelinePayload(job);
    if (!isPipelinePayloadActive(payload)) return false;
    const members = this._configureNewPipelinePayload(
      jobId,
      job,
      payload,
      quick,
      release,
      albumResearchJobIds,
    );
    if (!members) return false;
    this._publishPipelineWithRollback(jobId, payload, quick);
    this.markSlskdDispatched(jobId);
    this._recordQueuedAlbumGrabMembers(payload, members);
    return true;
  }

  // `release` is the manifest the job just resolved to, or null when it
  // resolved to none. A track that can search by release is never queued
  // without it, so no caller skips the one place that chooses a release.
  enqueueDownloadPipeline(
    jobId: string,
    {
      release,
      albumResearchJobIds,
    }: { release?: TrackerRelease | null; albumResearchJobIds?: string[] } = {},
  ) {
    if (getShareDownload(jobId) || getFriendLibraryDownload(jobId)) {
      return this._enqueueDirectTransferPipeline(jobId);
    }
    if (!isAnyDownloadSourceConfigured()) return false;
    const job = this.getJob(jobId);
    if (!job) return false;
    const activeGrab = job.albumGrabAttempted ? this._activeAlbumGrab(jobId) : null;
    if (activeGrab && ["pending", "downloading"].includes(job.status)) {
      return this._reattachToActiveAlbumGrab(jobId, activeGrab);
    }
    if (job.status !== "pending" || this.isSlskdDispatched(jobId)) return false;
    return this._enqueuePendingTrackPipeline(jobId, job, release, albumResearchJobIds);
  }

  _holdForRelease(
    payload: PipelineStep,
    members: DownloadJob[],
    places: Map<number, string>,
    release: TrackerRelease,
  ) {
    payload.albumGrab = true;
    payload.releaseMbid = release.releaseMbid;
    payload.albumGroupJobIds = members.map((member) => member.id);
    if (payload.upgrade === true) orderUpgradeAttempt(payload.downloadAttemptId);
    for (const member of members) {
      setActiveDownloadAttemptId(member.id, payload.downloadAttemptId);
      this.setAlbumGrabAttempted(member.id, true);
      if (member.id !== payload.jobId) this.setDownloading(member.id);
    }
    this.pinRelease(release, places);
  }

  // Pins each track to its place on the release, so its file is named by its
  // position there, including a track that had no number.
  pinRelease(release: ReleaseManifest, places: Map<number, string>) {
    for (const [index, id] of places) {
      const place = release.tracks[index];
      this.updateMetadata(id, {
        releaseMbid: release.releaseMbid,
        ...(place?.trackNumber && { trackNumber: place.trackNumber, discNumber: place.discNumber }),
      });
    }
  }

  // NZBGet puts two downloads of one release in one folder, where the first
  // import leaves the second short of the release. Usenet titles do not name
  // a pressing, so two pressings of an album can pick one NZB. An upgrade's
  // release attempt therefore waits while one that started before it still
  // downloads an upgrade of the same album by release, and then downloads
  // the release whole.
  upgradeAttemptAhead(payload: PipelineStep) {
    const order = upgradeAttemptOrder.get(payload.downloadAttemptId);
    const albumMbid = this.getJob(payload.jobId)?.albumMbid;
    if (order === undefined || !albumMbid) return false;
    return selectActiveUpgradesByAlbumMbidStmt
      .all(albumMbid)
      .some(
        (row) =>
          row.id !== null &&
          (upgradeAttemptOrder.get(getActiveDownloadAttemptId(row.id)) ?? Infinity) < order,
      );
  }

  // An upgrade attempt that searches for its track no longer downloads its
  // release, so no later attempt waits for it.
  endUpgradeReleaseDownload(attemptId: string | null | undefined) {
    upgradeAttemptOrder.delete(attemptId);
  }

  // After its quick search found nothing to import, a track request tries
  // its release the way a queued track does. Returns the attempt, or null
  // when the track searches for itself.
  searchByReleaseAfterQuickSearch<Step extends PipelineStep>(
    payload: Step,
    release: TrackerRelease | null | undefined,
  ) {
    const job = this.getJob(payload.jobId);
    if (!job || !["pending", "downloading"].includes(job.status)) return null;
    const { members, places } = this._releaseMembers(job, release);
    if (members.length === 0 || !release) {
      this._noteTrackSearch(job, release);
      return null;
    }
    const attempt = { ...payload };
    this._holdForRelease(attempt, members, places, release);
    const refreshed = this.getJobs(members.map((member) => member.id));
    recordAlbumGrabQueued(
      attempt,
      members.map((member) => refreshed.get(member.id) ?? member),
    );
    return attempt;
  }

  async enqueueManualSelection(jobId: string, selection: ManualSelection) {
    const release = await this._manualPickRelease(jobId, selection);
    const job = this.getJob(jobId);
    if (!job || !isMissingJobStatus(job.status) || job.upgradeForJobId) return false;
    if (job.status === "cancelled") {
      if (job.requestGroupId) return false;
      restoreDownloadJobCancellations([jobId]);
    }
    try {
      return db.transaction(() => this._queueManualPick(job, selection, release))();
    } catch {
      this.setFailed(jobId, "Manual download could not be queued");
      return false;
    }
  }

  // The release a picked album result downloads for a track of an album
  // request: the one the manual search searched with.
  async _manualPickRelease(jobId: string, selection: ManualSelection) {
    const job = this.getJob(jobId);
    if (!job?.albumMbid || !job.requestGroupId) return null;
    if (selection.source === "slskd" || !isAlbumGrabSourceId(selection.source)) return null;
    const { contractSource } = await import("../download/nativeSources.ts");
    if (contractSource(selection.source)?.tracks) return null;
    const { attemptRelease } = await import("../releaseResolver.ts");
    return attemptRelease({}, job);
  }

  _queueManualPick(
    job: DownloadJob,
    selection: ManualSelection,
    release: TrackerRelease | null = null,
  ) {
    const payload = buildManualPayload(job, selection);
    if (!this.setPending(job.id, "Manual download queued", { asRetryCycle: false })) return false;
    const members = release ? this._holdManualPickAlbum(payload, job, release) : [];
    this.markSlskdDispatched(job.id);
    this.enqueuePipeline(payload);
    this._recordQueuedAlbumGrabMembers(payload, members);
    return true;
  }

  // The album's other failed tracks of the request join the picked release's
  // download when the release lists them, judged as they would be once
  // pending. A track that cannot join is left as it was.
  _holdManualPickAlbum(payload: PipelinePayload, job: DownloadJob, release: TrackerRelease) {
    const failed = this._toJobs(selectFailedByAlbumMbidStmt.all(String(job.albumMbid))).filter(
      (entry) => entry.id !== job.id && entry.requestGroupId === job.requestGroupId,
    );
    const asPending = failed.map((entry) => ({
      ...entry,
      status: "pending" as const,
      quickSearchedSources: [],
    }));
    const ids = [job.id, ...failed.map((entry) => entry.id)];
    const { members, places } = this._releaseMembers(job, release, ids, () => asPending);
    if (members.length < 2) return [];
    for (const member of members) {
      if (member.id !== job.id) this.setPending(member.id, member.error);
    }
    this._holdForRelease(payload, members, places, release);
    return members;
  }

  async enqueueManualReviewSelection(jobId: string, selection: ManualSelection, blockedAt: number) {
    const job = this.getJob(jobId);
    if (job?.status !== "blocked" || job.completedAt !== blockedAt) return false;
    if (job.upgradeForJobId && this.getJob(job.upgradeForJobId)?.status !== "done") return false;
    const playlistId = job.playlistId || job.playlistType;
    const attempt = {
      jobId,
      playlistId,
      playlistGeneration: job.playlistGeneration,
      downloadAttemptId: getActiveDownloadAttemptId(jobId),
    };
    return withPlaylistMutationLock(playlistId, async () => {
      if (
        !isPipelinePayloadActive(attempt) ||
        this.getJob(jobId)?.status !== "blocked" ||
        (job.upgradeForJobId && this.getJob(job.upgradeForJobId)?.status !== "done")
      ) {
        return false;
      }
      try {
        if (!db.transaction(() => this._queueManualPick(job, selection))()) return false;
      } catch {
        this.clearSlskdDispatched(jobId);
        return false;
      }
      await discardReviewFile(job);
      return true;
    });
  }

  enqueueManualReplacementSelection(jobId: string, selection: ManualSelection) {
    const sourceJob = this.getJob(jobId);
    if (sourceJob?.status !== "done") return false;
    const replacementJobId = this.addReplacementSearchJob(sourceJob);
    if (!replacementJobId) return false;
    const replacementJob = this.getJob(replacementJobId);
    if (!replacementJob) return false;
    const payload = buildManualPayload(replacementJob, selection);
    this.markSlskdDispatched(replacementJobId);
    try {
      this.enqueuePipeline(payload);
      return true;
    } catch {
      this.removeJob(replacementJobId);
      return false;
    }
  }

  // The jobs a queued step still carries for their current attempt. The
  // dispatched mark lives in memory, so a new process takes it back for each
  // step's own job. The album tracks it holds stay unmarked to take it over.
  _queuedSteps() {
    const leaders = new Set<string>();
    const held = new Set<string>();
    for (const { payload } of downloadPipelineQueue.list()) {
      const step = v.safeParse(queuedStepSchema, payload);
      if (!step.success) continue;
      const { jobId, albumGroupJobIds, downloadAttemptId } = step.output;
      for (const id of [jobId, ...albumGroupJobIds]) {
        if (getActiveDownloadAttemptId(id) !== downloadAttemptId) continue;
        held.add(id);
        if (id === jobId) leaders.add(id);
      }
    }
    return { leaders, held };
  }

  _load() {
    failUnreadableJobsStmt.run();
    const queued = this._queuedSteps();
    this.slskdDispatched = new Set([...this.slskdDispatched, ...queued.leaders]);
    for (const row of selectInterruptedStmt.all()) {
      const job = this._toJob(row);
      if (job.status === "downloading" && queued.held.has(job.id)) continue;
      if (this._isInterruptedCancellation(job)) {
        job.status = "cancelled";
        job.completedAt = Date.now();
      } else {
        job.status = "pending";
      }
      job.startedAt = null;
      job.stagingPath = null;
      this._store(job);
    }
    for (const row of selectEndedWithHeldReviewStmt.all()) {
      this._dropHeldForReview(this._toJob(row));
    }
    for (const row of selectOrphanedPendingUpgradesStmt.all()) {
      if (row.id) this.removeJob(row.id);
    }
  }

  _trackMetadataSqlArgs(job: DownloadJob) {
    return [
      job.albumName ?? null,
      job.reason ?? null,
      job.artistMbid ?? null,
      job.albumMbid ?? null,
      job.releaseMbid ?? null,
      job.trackMbid ?? null,
      job.releaseYear ?? null,
      job.durationMs ?? null,
      job.trackNumber ?? null,
      job.discNumber ?? null,
      job.albumTrackCount ?? null,
      stringifyStringListJson(job.albumTrackTitles),
      stringifyStringListJson(job.artistAliases),
    ];
  }

  _qualitySqlArgs(job: DownloadJob) {
    return [
      job.qualityTier ?? null,
      job.qualityFormat ?? null,
      job.qualityBitrateKbps ?? null,
      job.qualitySampleRate ?? null,
      job.qualityBitDepth ?? null,
      job.qualityCheckedAt ?? null,
      job.qualityUpgradeCheckedAt ?? null,
      job.qualityUpgradeMisses ?? 0,
      job.upgradeForJobId ?? null,
      job.manualReplacementSearch ? 1 : 0,
    ];
  }

  _stateSqlArgs(job: DownloadJob) {
    return [
      job.status,
      job.stagingPath ?? null,
      job.finalPath ?? null,
      job.externalPath ?? null,
      job.error ?? null,
      job.startedAt ?? null,
      job.completedAt ?? null,
    ];
  }

  _tailInsertSqlArgs(job: DownloadJob) {
    return [
      job.requestKind === "album" ? "album" : "track",
      job.reusedLibraryFile ? 1 : 0,
      job.startedByPlaylist ?? null,
      job.cause?.kind ?? null,
      job.cause?.playlistId ?? null,
      job.status === "pending" && !job.manualReplacementSearch ? 1 : 0,
    ];
  }

  _insert(job: DownloadJob) {
    insertStmt.run(
      job.id,
      job.artistName,
      job.trackName,
      ...this._trackMetadataSqlArgs(job),
      job.playlistId || job.playlistType,
      job.playlistGeneration,
      job.playlistType || job.playlistId,
      job.requestGroupId ?? null,
      ...this._stateSqlArgs(job),
      job.createdAt,
      ...this._qualitySqlArgs(job),
      ...this._tailInsertSqlArgs(job),
    );
    if (job.playlistType === "library") markLibraryDownloadsChanged();
  }

  _update(job: DownloadJob) {
    this._store(job);
    recordAlbumTrackState(job);
  }

  _store(job: DownloadJob) {
    const keepQueueOrder = job.status === "pending" && !job.manualReplacementSearch ? 1 : 0;
    updateStmt.run(
      ...this._stateSqlArgs(job),
      ...this._trackMetadataSqlArgs(job),
      ...this._qualitySqlArgs(job),
      job.reusedLibraryFile ? 1 : 0,
      job.cause?.kind ?? null,
      job.cause?.playlistId ?? null,
      keepQueueOrder,
      isHeldUpgrade(job) ? 1 : keepQueueOrder,
      job.status === "done" ? 1 : 0,
      job.id,
    );
    if (ENDED_STATUSES.has(job.status)) this._dropHeldForReview(job);
    if (job.playlistType === "library") markLibraryDownloadsChanged();
  }

  _buildNewJobTrackFields(track: DownloadTrackInput) {
    const trimOrNull = (value: string | number | null | undefined) =>
      value ? String(value).trim() || null : null;
    return {
      albumName: trimOrNull(track.albumName),
      reason: trimOrNull(track.reason),
      artistMbid: trimOrNull(track.artistMbid),
      albumMbid: trimOrNull(track.albumMbid),
      releaseMbid: trimOrNull(track.releaseMbid),
      trackMbid: trimOrNull(track.trackMbid),
      releaseYear: trimOrNull(track.releaseYear),
      durationMs:
        track.durationMs != null && Number.isFinite(Number(track.durationMs))
          ? Math.max(0, Math.round(Number(track.durationMs)))
          : null,
      trackNumber: normalizePositiveInteger(track.trackNumber),
      discNumber: normalizePositiveInteger(track.discNumber),
      albumTrackCount: normalizePositiveInteger(track.albumTrackCount),
      albumTrackTitles: normalizeStringList(track.albumTrackTitles),
      artistAliases: normalizeStringList(track.artistAliases),
      requestGroupId: trimOrNull(track.requestGroupId),
    };
  }

  _resolveNewJobPlaylistGeneration(playlistId: string, generation: number | undefined) {
    return typeof generation === "number" && Number.isInteger(generation)
      ? generation
      : getPlaylistDownloadGeneration(playlistId);
  }

  _buildNewJobRecord(
    id: string,
    artistName: string,
    trackName: string,
    track: DownloadTrackInput,
    playlistType: string,
    options: AddJobOptions,
  ): DownloadJob {
    const playlistId = options.playlistId || playlistType;
    return {
      id,
      artistName,
      trackName,
      ...this._buildNewJobTrackFields(track),
      playlistId,
      playlistGeneration: this._resolveNewJobPlaylistGeneration(
        playlistId,
        options.playlistGeneration,
      ),
      playlistType,
      requestKind: options.requestKind === "album" ? "album" : "track",
      quickSearchedSources: [],
      status: options.saved ? "saved" : "pending",
      startedAt: null,
      completedAt: null,
      stagingPath: null,
      finalPath: null,
      externalPath: null,
      reusedLibraryFile: false,
      startedByPlaylist: options.startedByPlaylist ?? null,
      cause: options.cause ?? null,
      error: null,
      createdAt: Date.now(),
      retryCycle: false,
    };
  }

  addJob(
    track: DownloadTrackInput | null | undefined,
    playlistType: string,
    options: AddJobOptions = {},
  ) {
    if (!track) return null;
    const artistName = String(track.artistName || "").trim();
    const trackName = String(track.trackName || "").trim();
    if (!artistName || !trackName) return null;
    const id = randomUUID();
    const job = this._buildNewJobRecord(id, artistName, trackName, track, playlistType, options);
    this._insert(job);
    if (job.status !== "pending") return id;
    emitPluginEvent("download.queued", {
      jobId: job.id,
      track: {
        title: job.trackName,
        artist: job.artistName,
        album: job.albumName || null,
        mbid: job.trackMbid || null,
      },
    });
    this._announcePendingWork();
    return id;
  }

  ensureLibraryTrackJob(
    track: DownloadTrackInput,
    finalPath: string | null | undefined,
    { requireAvailableMedia = false }: { requireAvailableMedia?: boolean } = {},
  ) {
    const sourcePath = String(finalPath || "").trim();
    if (!sourcePath) return null;
    const resolvedPath = path.resolve(sourcePath);
    return db
      .transaction(() => {
        const existing = this.getDoneByFinalPath(resolvedPath).find(
          (job) => !job.upgradeForJobId && !linksLibraryFileIntoFlow(job),
        );
        if (existing) return existing;
        if (requireAvailableMedia && !hasAvailableLibraryMediaPathStmt.get(resolvedPath)) {
          return null;
        }
        const id = this.addJob(
          { ...track, reason: track.reason || "Aurral library track" },
          "library",
          { playlistId: "library", saved: true },
        );
        if (!id || !this.setDone(id, resolvedPath, track.albumName)) return null;
        return this.getJob(id);
      })
      .immediate();
  }

  addJobs(tracks: DownloadTrackInput[], playlistType: string, options: AddJobOptions = {}) {
    const ids = [];
    for (const track of tracks) {
      const id = this.addJob(track, playlistType, options);
      if (!id) continue;
      ids.push(id);
    }
    return ids;
  }

  findActiveUpgradeJob(sourceJob: Pick<DownloadJob, "finalPath"> | null | undefined) {
    if (!sourceJob?.finalPath) return null;
    const row = selectActiveUpgradeByPathStmt.get(path.resolve(sourceJob.finalPath));
    return row ? this._toJob(row) : null;
  }

  hasActiveLocalReplacement(sourceJob: Pick<DownloadJob, "finalPath"> | null | undefined) {
    if (!sourceJob?.finalPath) return false;
    return this.localReplacementPaths.has(path.resolve(sourceJob.finalPath));
  }

  async isReplacementActive(sourceJob: Pick<DownloadJob, "finalPath"> | null | undefined) {
    if (!sourceJob?.finalPath) return false;
    if (this.findActiveUpgradeJob(sourceJob)) return true;
    if (isDownloadOwnerProcess()) return this.hasActiveLocalReplacement(sourceJob);
    try {
      return Boolean(
        await requestDownloadOwner(
          "hasActiveLocalReplacement",
          [path.resolve(sourceJob.finalPath)],
          { timeoutMs: 5_000, startIfIdle: false },
        ),
      );
    } catch {
      return false;
    }
  }

  async withLocalReplacementReservation<T>(
    sourceJob: Pick<DownloadJob, "finalPath"> | null | undefined,
    operation: () => Promise<T>,
  ): Promise<T | null> {
    if (!sourceJob?.finalPath) return null;
    const key = path.resolve(sourceJob.finalPath);
    if (this.findActiveUpgradeJob(sourceJob) || this.localReplacementPaths.has(key)) return null;
    this.localReplacementPaths.add(key);
    try {
      return await operation();
    } finally {
      this.localReplacementPaths.delete(key);
    }
  }

  getUpgradesForJob(jobId: string) {
    return this._toJobs(selectUpgradesForJobStmt.all(jobId));
  }

  addUpgradeJob(sourceJob: DownloadJob | null | undefined) {
    if (!sourceJob?.id || sourceJob.status !== "done") return null;
    if (linksLibraryFileIntoFlow(sourceJob)) return null;
    if (this.findActiveUpgradeJob(sourceJob) || this.hasActiveLocalReplacement(sourceJob)) {
      return null;
    }
    const playlistId = sourceJob.playlistId || sourceJob.playlistType;
    const id = this.addJob(sourceJob, "quality-upgrade", {
      playlistId,
      playlistGeneration: sourceJob.playlistGeneration,
    });
    const job = this.getJob(id);
    if (!job) return null;
    job.upgradeForJobId = sourceJob.id;
    this._update(job);
    return id;
  }

  queueFirst(ids: string[]) {
    if (ids.length === 0) return;
    db.transaction(() => {
      let rank = Math.min(0, selectMinPendingRankStmt.get()?.minRank ?? 0);
      for (const id of [...ids].reverse()) {
        rank -= 1;
        setQueueOrderStmt.run(0, rank, id);
      }
    })();
  }

  addReplacementSearchJob(sourceJob: DownloadJob | null | undefined) {
    if (!sourceJob?.id || sourceJob.status !== "done") return null;
    if (linksLibraryFileIntoFlow(sourceJob)) return null;
    if (this.findActiveUpgradeJob(sourceJob) || this.hasActiveLocalReplacement(sourceJob)) {
      return null;
    }
    const playlistId = sourceJob.playlistId || sourceJob.playlistType;
    const id = this.addJob(sourceJob, "quality-upgrade", {
      playlistId,
      playlistGeneration: getPlaylistDownloadGeneration(playlistId),
    });
    const job = this.getJob(id);
    if (!job) return null;
    job.upgradeForJobId = sourceJob.id;
    job.manualReplacementSearch = true;
    this._update(job);
    return id;
  }

  _applyQuality(job: DownloadJob, quality: QualityUpdate) {
    job.qualityTier = quality.tier || null;
    job.qualityFormat = quality.format || null;
    job.qualityBitrateKbps = quality.bitrateKbps ?? null;
    job.qualitySampleRate = quality.sampleRate ?? null;
    job.qualityBitDepth = quality.bitDepth ?? null;
    job.qualityCheckedAt = quality.checkedAt ?? Date.now();
    if (quality.upgradeCheckedAt !== undefined) {
      job.qualityUpgradeCheckedAt = quality.upgradeCheckedAt;
      job.qualityUpgradeMisses = quality.upgradeMisses ?? 0;
    }
  }

  updateQuality(id: string, quality: QualityUpdate = {}) {
    const job = this.getJob(id);
    if (!job) return false;
    if (job.status === "done" && job.finalPath) {
      return this.updateQualityByPath(job.finalPath, quality) > 0;
    }
    this._applyQuality(job, quality);
    this._store(job);
    return true;
  }

  updateQualityByPath(finalPath: string, quality: QualityUpdate = {}) {
    const resolved = path.resolve(finalPath);
    const checkedAt = quality.checkedAt ?? Date.now();
    return db.transaction(() => {
      const result = updateQualityByPathStmt.run(
        quality.tier || null,
        quality.format || null,
        quality.bitrateKbps ?? null,
        quality.sampleRate ?? null,
        quality.bitDepth ?? null,
        checkedAt,
        resolved,
      );
      if (quality.upgradeCheckedAt !== undefined) {
        markQualityUpgradeCheckedByPathStmt.run(
          quality.upgradeCheckedAt,
          quality.upgradeMisses ?? 0,
          resolved,
        );
      }
      return Number(result.changes || 0);
    })();
  }

  syncQualityForPath(finalPath: string) {
    return db.transaction(() => {
      const knownQuality = this.getKnownQualityForPath(finalPath);
      if (!knownQuality) return false;
      this.updateQualityByPath(finalPath, knownQuality);
      return true;
    })();
  }

  getUnclassifiedDonePaths() {
    return new Set(
      selectUnclassifiedDonePathsStmt.all().map((row) => path.resolve(row.final_path)),
    );
  }

  _findLatestSiblingQuality(resolvedPath: string, excludeJobId?: string): QualityUpdate | null {
    let latestSibling: DownloadJob | null = null;
    for (const sibling of this.getDoneByFinalPath(resolvedPath)) {
      if (
        sibling.id === excludeJobId ||
        sibling.qualityCheckedAt == null ||
        sibling.qualityTier == null
      ) {
        continue;
      }
      if (!latestSibling || sibling.qualityCheckedAt >= (latestSibling.qualityCheckedAt ?? 0)) {
        latestSibling = sibling;
      }
    }
    if (!latestSibling) return null;
    return {
      tier: latestSibling.qualityTier,
      format: latestSibling.qualityFormat,
      bitrateKbps: latestSibling.qualityBitrateKbps,
      sampleRate: latestSibling.qualitySampleRate,
      bitDepth: latestSibling.qualityBitDepth,
      checkedAt: latestSibling.qualityCheckedAt,
      ...(latestSibling.qualityUpgradeCheckedAt != null && {
        upgradeCheckedAt: latestSibling.qualityUpgradeCheckedAt,
        upgradeMisses: latestSibling.qualityUpgradeMisses,
      }),
    };
  }

  getKnownQualityForPath(
    finalPath: string,
    excludeJobId?: string,
    readMedia?: () => { quality_json: string | null } | undefined,
  ): QualityUpdate | null {
    const resolvedPath = path.resolve(finalPath);
    const siblingQuality = this._findLatestSiblingQuality(resolvedPath, excludeJobId);
    if (siblingQuality) return siblingQuality;
    const row = readMedia ? readMedia() : mediaForCompletedPathStmt.get(resolvedPath);
    if (!row?.quality_json) return null;
    const stored = dbHelpers.readJSON(storedMediaQualitySchema, row.quality_json, resolvedPath);
    if (!stored) return null;
    const classified = classifyAudioQuality(
      {
        format: {
          codec: stored.format,
          bitrate: stored.bitrate,
          sampleRate: stored.sampleRate,
          bitsPerSample: stored.bitsPerSample,
        },
      },
      resolvedPath,
    );
    if (!classified.tier) return null;
    return { ...classified, checkedAt: Date.now() };
  }

  markQualityUpgradeChecked(id: string, { missed = false } = {}) {
    const job = this.getJob(id);
    if (!job) return false;
    const checkedAt = Date.now();
    const misses = (job.qualityUpgradeMisses ?? 0) + Number(missed);
    if (job.status === "done" && job.finalPath) {
      return (
        markQualityUpgradeCheckedByPathStmt.run(checkedAt, misses, path.resolve(job.finalPath))
          .changes > 0
      );
    }
    job.qualityUpgradeCheckedAt = checkedAt;
    job.qualityUpgradeMisses = misses;
    this._store(job);
    return true;
  }

  _applyReplacedFinalPathToJob(
    job: DownloadJob,
    resolvedFinalPath: string,
    quality: QualityUpdate | null | undefined,
    upgrade: DownloadJob | null,
  ) {
    const now = Date.now();
    job.finalPath = resolvedFinalPath;
    job.externalPath = null;
    this._applyQuality(job, { ...(quality ?? {}), checkedAt: now, upgradeCheckedAt: now });
    this._store(job);
    if (!upgrade) return;
    for (const key of DOWNLOAD_METADATA_KEYS) job[key] = upgrade[key] ?? null;
    job.downloadClientId = null;
    updateDownloadMetaStmt.run(...DOWNLOAD_METADATA_KEYS.map((key) => job[key] ?? null), job.id);
  }

  // Every job on the replaced file takes the upgrade's download details
  // without touching Activity, which keeps the original download's record.
  replaceFinalPath(
    sourcePath: string,
    finalPath: string,
    quality: QualityUpdate | null | undefined,
    upgradeJobId: string,
  ) {
    const upgrade = this.getJob(upgradeJobId);
    const metadataSource =
      upgrade && DOWNLOAD_METADATA_KEYS.some((key) => upgrade[key] != null) ? upgrade : null;
    const resolvedFinalPath = path.resolve(finalPath);
    const changed: DownloadJob[] = [];
    for (const job of this._toJobs(selectDoneByFinalPathStmt.all(path.resolve(sourcePath)))) {
      this._applyReplacedFinalPathToJob(job, resolvedFinalPath, quality, metadataSource);
      changed.push(job);
    }
    return changed;
  }

  updateFinalPath(id: string, finalPath: string) {
    const job = this.getJob(id);
    if (!job || job.status !== "done") return false;
    job.finalPath = path.resolve(finalPath);
    this._update(job);
    return true;
  }

  _applyTextAndPositionMetadata(job: DownloadJob, metadata: Partial<DownloadTrackInput>) {
    let changed = false;
    const textKeys: TextMetadataKey[] = [
      "albumName",
      "reason",
      "artistMbid",
      "albumMbid",
      "releaseMbid",
      "trackMbid",
      "releaseYear",
    ];
    for (const key of textKeys) {
      if (!(key in metadata)) continue;
      const nextValue = metadata[key] ? String(metadata[key]).trim() || null : null;
      if (job[key] !== nextValue) {
        job[key] = nextValue;
        changed = true;
      }
    }
    for (const key of ["trackNumber", "discNumber", "albumTrackCount"] as const) {
      if (!(key in metadata)) continue;
      const next = normalizePositiveInteger(metadata[key]);
      if (job[key] !== next) {
        job[key] = next;
        changed = true;
      }
    }
    return changed;
  }

  _applyListAndDurationMetadata(job: DownloadJob, metadata: Partial<DownloadTrackInput>) {
    let changed = false;
    if ("durationMs" in metadata) {
      const nextDuration =
        metadata.durationMs != null && Number.isFinite(Number(metadata.durationMs))
          ? Math.max(0, Math.round(Number(metadata.durationMs)))
          : null;
      if (job.durationMs !== nextDuration) {
        job.durationMs = nextDuration;
        changed = true;
      }
    }
    for (const key of ["artistAliases", "albumTrackTitles"] as const) {
      if (!(key in metadata)) continue;
      const nextList = normalizeStringList(metadata[key]);
      if (JSON.stringify(job[key]) !== JSON.stringify(nextList)) {
        job[key] = nextList;
        changed = true;
      }
    }
    return changed;
  }

  updateMetadata(id: string, metadata: Partial<DownloadTrackInput> = {}) {
    const job = this.getJob(id);
    if (!job || typeof metadata !== "object") return false;
    const textChanged = this._applyTextAndPositionMetadata(job, metadata);
    const listChanged = this._applyListAndDurationMetadata(job, metadata);
    const changed = textChanged || listChanged;
    if (changed) this._update(job);
    return changed;
  }

  getJob(id: string | null | undefined) {
    if (!id) return null;
    const row = selectJobStmt.get(id);
    return row ? this._toJob(row) : null;
  }

  getJobs(ids: string[]) {
    if (!ids.length) return new Map<string, DownloadJob>();
    const rows = selectJobsByIdStmt.all(JSON.stringify(ids.map(String)));
    return new Map(this._toJobs(rows).map((job) => [job.id, job]));
  }

  getJobStatusesByIds(ids: string[]) {
    const statuses = new Map<string, JobStatus>();
    if (!ids.length) return statuses;
    for (const row of selectJobStatusesByIdStmt.all(JSON.stringify(ids.map(String)))) {
      if (row.id) statuses.set(row.id, storedJobState(row).status);
    }
    return statuses;
  }

  getJobDurationsByIds(ids: string[]) {
    const durations = new Map<string, number | null>();
    if (!ids.length) return durations;
    for (const row of selectJobDurationsByIdStmt.all(JSON.stringify(ids.map(String)))) {
      if (!row.id) continue;
      const durationMs =
        row.duration_ms != null && Number.isFinite(Number(row.duration_ms))
          ? Number(row.duration_ms)
          : null;
      durations.set(row.id, durationMs);
    }
    return durations;
  }

  getDoneJobDurationsByPlaylistTypes(playlistTypes: string[]) {
    const byPlaylist = new Map<string, { id: string; durationMs: number | null }[]>();
    if (!playlistTypes.length) return byPlaylist;
    for (const row of selectDoneJobDurationsByPlaylistTypesStmt.all(
      JSON.stringify(playlistTypes.map(String)),
    )) {
      if (!row.id || !row.owner_type) continue;
      const durationMs =
        row.duration_ms != null && Number.isFinite(Number(row.duration_ms))
          ? Number(row.duration_ms)
          : null;
      const list = byPlaylist.get(row.owner_type);
      const entry = { id: row.id, durationMs };
      if (list) list.push(entry);
      else byPlaylist.set(row.owner_type, [entry]);
    }
    return byPlaylist;
  }

  removeJob(id: string) {
    const job = this.getJob(id);
    if (!job) return false;
    discardReviewFiles([job]);
    cancelDownloadJob(id);
    this.clearSlskdPipelineState(id);
    deleteStmt.run(id);
    if (job.playlistType === "library") markLibraryDownloadsChanged();
    return true;
  }

  getNextPending(ownerTurns: OwnerTurns | null = null) {
    return this.getNextPendingMatching(() => true, ownerTurns);
  }

  _firstReady(rows: IterableIterator<DownloadJobsRow>, accepts: (job: DownloadJob) => boolean) {
    for (const row of rows) {
      if (
        !row.id ||
        this.slskdDispatched.has(row.id) ||
        row.slskd_batch_id ||
        row.slskd_search_id
      ) {
        continue;
      }
      const job = rowToJob(row);
      if (
        isPipelinePayloadActive({
          jobId: job.id,
          playlistId: job.playlistId || job.playlistType,
          playlistGeneration: job.playlistGeneration,
        }) &&
        accepts(job)
      ) {
        return { row, job };
      }
    }
    return null;
  }

  // Owners take turns. Within the first queue tier that has a job ready to run,
  // the owner served longest ago goes first (one never served counts as longest
  // ago), and its job is the first one in queue order. Between owners served
  // equally long ago, the earlier queue position wins.
  getNextPendingMatching(
    predicate: ((job: DownloadJob) => boolean) | null = null,
    ownerTurns: OwnerTurns | null = null,
  ) {
    const accepts = typeof predicate === "function" ? predicate : () => true;
    for (const retryCycle of [0, 1]) {
      let best: { row: DownloadJobsRow; job: DownloadJob; turn: number } | null = null;
      for (const { owner } of selectPendingOwnersStmt.all(retryCycle, retryCycle)) {
        const ready = this._firstReady(
          selectPendingByOwnerStmt.iterate(retryCycle, owner),
          accepts,
        );
        if (!ready) continue;
        const turn = ownerTurns?.get(owner) ?? 0;
        if (!best || isNextInTurn(turn, ready.row, best)) best = { ...ready, turn };
      }
      if (best) return best.job;
    }
    return null;
  }

  peekPending(limit = 10) {
    const max =
      Number.isFinite(Number(limit)) && Number(limit) > 0 ? Math.floor(Number(limit)) : 10;
    return selectPendingLimitStmt.all(max).map(rowToJob);
  }

  setDownloading(id: string, stagingPath: string | null = null) {
    const job = this.getJob(id);
    if (!job || this._isCancelledAlbumJob(job)) return false;
    job.status = "downloading";
    job.retryCycle = false;
    job.startedAt = Date.now();
    if (stagingPath) {
      job.stagingPath = stagingPath;
    }
    this._update(job);
    return true;
  }

  queueNewLibraryJobs(ids: string[], stagedRevision: number) {
    if (!db.inTransaction || this.getRevision() !== stagedRevision) return false;
    queueNewJobsStmt.run(JSON.stringify(ids));
    markLibraryDownloadsChanged();
    this._announcePendingWork();
    return true;
  }

  setPending(id: string, error: string | Error | null = null, options: PendingOptions = {}) {
    const job = this.getJob(id);
    if (!job || this._isCancelledAlbumJob(job)) return false;
    const previousStatus = job.status;
    const asRetryCycle = options.asRetryCycle === true;
    const resumeUpgrade = options.fromAlbumGrab && isHeldUpgrade(job) && !asRetryCycle;
    if (asRetryCycle) this.setAlbumGrabAttempted(id, false);
    if (ENDED_STATUSES.has(previousStatus)) this._setQuickSearchedSources(job, []);
    this.clearSlskdPipelineState(id);
    job.status = "pending";
    job.startedAt = null;
    job.completedAt = null;
    job.stagingPath = null;
    job.finalPath = null;
    job.reusedLibraryFile = false;
    job.retryCycle = asRetryCycle;
    job.error = errorText(error);
    if (options.cause) job.cause = options.cause;
    db.transaction(() => {
      this._store(job);
      if (!resumeUpgrade) pushPendingToBackStmt.run(asRetryCycle ? 1 : 0, id);
    })();
    recordAlbumTrackState(job);
    this._announcePendingWork();
    return true;
  }

  deferPendingToBack(
    id: string,
    error: string | Error | null = null,
    options: { keepRetryTier?: boolean } = {},
  ) {
    const job = this.getJob(id);
    if (!job || job.status !== "pending" || this._isCancelledAlbumJob(job)) return false;
    const keepRetryTier = options.keepRetryTier === true;
    const moveToRetryTier = keepRetryTier && job.retryCycle === true;
    job.retryCycle = moveToRetryTier;
    job.error = errorText(error);
    db.transaction(() => {
      this._store(job);
      pushPendingToBackStmt.run(moveToRetryTier ? 1 : 0, id);
    })();
    recordAlbumTrackState(job);
    return true;
  }

  _isCancelledAlbumJob(job: DownloadJob) {
    return Boolean(job.requestGroupId) && isDownloadJobCancelled(job.id);
  }

  _isInterruptedCancellation(job: DownloadJob) {
    return job.status === "cancel_requested" || this._isCancelledAlbumJob(job);
  }

  setCancelRequested(id: string) {
    const job = this.getJob(id);
    if (!job || job.status !== "downloading") return false;
    job.status = "cancel_requested";
    this._update(job);
    return true;
  }

  setCancelled(id: string) {
    const job = this.getJob(id);
    if (
      !job ||
      (!isFailedTrackRequest(job) &&
        !["pending", "downloading", "cancel_requested", "blocked"].includes(job.status))
    ) {
      return false;
    }
    this.clearSlskdPipelineState(id, { clearDownloadMetadata: false });
    job.status = "cancelled";
    job.retryCycle = false;
    job.startedAt = null;
    job.stagingPath = null;
    job.completedAt = Date.now();
    this._update(job);
    return true;
  }

  _applyDoneQuality(
    job: DownloadJob,
    resolvedPath: string,
    previousPath: string | null,
    appliedQuality: QualityUpdate | null,
    readMedia: () => { quality_json: string | null } | undefined,
  ) {
    if (appliedQuality) {
      this._applyQuality(job, appliedQuality);
      return;
    }
    if (job.qualityCheckedAt && resolvedPath === previousPath) return;
    const knownQuality = this.getKnownQualityForPath(resolvedPath, job.id, readMedia);
    if (knownQuality) {
      this._applyQuality(job, knownQuality);
    } else if (resolvedPath !== previousPath) {
      job.qualityTier = null;
      job.qualityFormat = null;
      job.qualityBitrateKbps = null;
      job.qualitySampleRate = null;
      job.qualityBitDepth = null;
      job.qualityCheckedAt = null;
    }
  }

  _createCompletedMediaReader(resolvedPath: string) {
    let loaded = false;
    let media:
      | { track_id: number; album_id: number | null; quality_json: string | null }
      | undefined;
    return () => {
      if (!loaded) {
        loaded = true;
        media = mediaForCompletedPathStmt.get(resolvedPath);
      }
      return media;
    };
  }

  _linkCompletedJobMedia(
    jobId: string,
    needsMediaLink: boolean,
    readMedia: () =>
      | { track_id: number; album_id: number | null; quality_json: string | null }
      | undefined,
  ) {
    if (!needsMediaLink) return;
    const linkedMedia = readMedia();
    if (linkedMedia) {
      flowPlaylistConfig.linkLibraryTrackForJob(jobId, linkedMedia.track_id, linkedMedia.album_id);
    }
  }

  _assignDoneJobFields(
    job: DownloadJob,
    resolvedPath: string,
    albumName: string | null | undefined,
    externalPath: string | null,
    reusedLibraryFile: boolean | undefined,
  ) {
    job.status = "done";
    job.retryCycle = false;
    job.error = null;
    job.completedAt = Date.now();
    this._setAlbumGrabFailures(job, 0);
    job.finalPath = resolvedPath;
    job.externalPath = externalPath ?? null;
    if (reusedLibraryFile !== undefined) job.reusedLibraryFile = reusedLibraryFile === true;
    job.albumName = String(albumName || "").trim() || job.albumName || null;
  }

  setDone(
    id: string,
    finalPath: string,
    albumName: string | null | undefined = null,
    externalPath: string | null = null,
    { reusedLibraryFile, quality }: { reusedLibraryFile?: boolean; quality?: QualityUpdate } = {},
  ) {
    const job = this.getJob(id);
    if (!job || this._isCancelledAlbumJob(job)) return false;
    const needsMediaLink = job.status === "downloading" || job.status === "blocked";
    const previousPath = job.finalPath;
    const resolvedPath = path.resolve(finalPath);
    this.clearSlskdPipelineState(id, { clearDownloadMetadata: false });
    this._assignDoneJobFields(job, resolvedPath, albumName, externalPath, reusedLibraryFile);
    const readMedia = this._createCompletedMediaReader(resolvedPath);
    const appliedQuality = quality
      ? { ...quality, checkedAt: quality.checkedAt ?? Date.now() }
      : null;
    db.transaction(() => {
      this._applyDoneQuality(job, resolvedPath, previousPath, appliedQuality, readMedia);
      this._update(job);
      if (appliedQuality) this.updateQualityByPath(resolvedPath, appliedQuality);
    })();
    this._linkCompletedJobMedia(job.id, needsMediaLink, readMedia);
    return true;
  }

  setSaved(id: string) {
    const job = this.getJob(id);
    if (!job || job.status !== "pending") return false;
    job.status = "saved";
    this._update(job);
    return true;
  }

  _finishWithError(
    id: string,
    status: "failed" | "blocked",
    error: string | Error | null,
    stagingPath: string | null = null,
  ) {
    const job = this.getJob(id);
    if (!job || this._isCancelledAlbumJob(job)) return false;
    this.clearSlskdPipelineState(id, { clearDownloadMetadata: false });
    job.status = status;
    job.retryCycle = false;
    job.completedAt = Date.now();
    if (status === "failed") this._setAlbumGrabFailures(job, 0);
    job.error = errorText(error);
    if (stagingPath) job.stagingPath = stagingPath;
    this._update(job);
    if (status === "failed") {
      emitPluginEvent("download.failed", {
        jobId: job.id,
        error: job.error || null,
        track: {
          title: job.trackName,
          artist: job.artistName,
          album: job.albumName || null,
          mbid: job.trackMbid || null,
        },
      });
    }
    return true;
  }

  setFailed(id: string, error: string | Error | null) {
    return this._finishWithError(id, "failed", error);
  }

  setBlocked(id: string, error: string | Error | null, stagingPath: string | null = null) {
    return this._finishWithError(id, "blocked", error, stagingPath);
  }

  recordDeniedSource(
    id: string,
    source: string | null | undefined,
    key: string | null | undefined,
    options: { explicit?: boolean } = {},
  ) {
    const job = this.getJob(id);
    if (!job) return false;
    return recordRejectedSource(job, source, key, options);
  }

  getByPlaylistType(playlistType: string, limit: number | null = null) {
    const max =
      Number.isFinite(Number(limit)) && Number(limit) > 0 ? Math.floor(Number(limit)) : null;
    const rows =
      max != null
        ? selectByPlaylistTypeLimitedStmt.all(playlistType, max)
        : selectByPlaylistTypeStmt.all(playlistType);
    return this._toJobs(rows);
  }

  getByPlaylistId(playlistId: string) {
    const safePlaylistId = String(playlistId || "").trim();
    if (!safePlaylistId) return [];
    return this._toJobs(selectByPlaylistIdStmt.all(safePlaylistId, safePlaylistId));
  }

  getByStatus(...statuses: JobStatus[]) {
    return this._toJobs(selectByStatusStmt.all(JSON.stringify(statuses)));
  }

  getWantedCandidates(
    preferredTiers: readonly string[],
    { downloadRoot, view }: { downloadRoot?: string; view?: "missing" | "upgrades" } = {},
  ) {
    const tiersJson = JSON.stringify(preferredTiers);
    let cutoffRows: WantedRow[] = [];
    if (view !== "missing") {
      if (downloadRoot) {
        const resolvedRoot = path.resolve(downloadRoot);
        const prefix = resolvedRoot.endsWith(path.sep) ? resolvedRoot : resolvedRoot + path.sep;
        cutoffRows = selectCutoffCandidatesInRootStmt.all(
          tiersJson,
          tiersJson,
          resolvedRoot,
          prefix,
          prefix,
        );
      } else {
        cutoffRows = selectCutoffCandidatesStmt.all(tiersJson, tiersJson);
      }
    }
    const missingRows = view === "upgrades" ? [] : selectMissingCandidatesStmt.all();
    return [...missingRows, ...cutoffRows].map((row) => ({
      ...rowToSummary(row),
      createdAt: row.created_at,
    }));
  }

  getActiveUpgradeTargets() {
    return selectActiveUpgradeTargetsStmt.all().map((row) => ({
      upgradeForJobId: row.upgrade_for_job_id,
      finalPath: row.final_path ? path.resolve(row.final_path) : null,
      status: row.status,
      playlistId: row.owner_id,
      playlistType: row.owner_type || row.owner_id,
    }));
  }

  resetDownloadingToPending() {
    let count = 0;
    const { held } = this._queuedSteps();
    for (const job of this._toJobs(selectInterruptedStmt.all())) {
      if (
        job.status === "cancel_requested" ||
        (job.status === "downloading" && this._isCancelledAlbumJob(job))
      ) {
        this.setCancelled(job.id);
        continue;
      }
      if (job.status === "downloading" && !held.has(job.id)) {
        this.clearSlskdPipelineState(job.id);
        job.status = "pending";
        job.startedAt = null;
        job.stagingPath = null;
        db.transaction(() => {
          this._store(job);
          pushPendingToBackStmt.run(0, job.id);
        })();
        recordAlbumTrackState(job);
        count++;
      }
    }
    return count;
  }

  getFailedTrackRequests(dueBefore: number) {
    return this._toJobs(selectFailedTrackRequestsStmt.all(dueBefore)).filter(isFailedTrackRequest);
  }

  getLibraryIssues() {
    return selectLibraryIssuesStmt.all();
  }

  getActiveLibraryRefs() {
    return selectActiveLibraryRefsStmt.all();
  }

  getLibraryDownloadStateFor(
    targets: Record<
      "albums" | "artists" | "trackMbids" | "trackNames",
      readonly string[] | undefined
    >,
  ) {
    const seen = new Set<string>();
    const tracks: (LibraryRef & { status: "pending" | "downloading" })[] = [];
    const issues: (LibraryRef & { id: string; status: "blocked" | "failed" })[] = [];
    for (const row of [
      ...queryTargetRows(selectScopedLibraryByMbidStmt, targets.trackMbids),
      ...selectScopedLibraryRowsByTrackNames(targets.trackNames),
    ]) {
      if (!row.id || seen.has(row.id)) continue;
      seen.add(row.id);
      if (row.status === "pending" || row.status === "downloading") {
        tracks.push({ ...row, status: row.status });
      } else if (row.status === "blocked" || row.status === "failed") {
        issues.push({ ...row, id: row.id, status: row.status });
      }
    }
    return {
      albums: queryTargetRows(selectActiveLibraryAlbumsStmt, targets.albums),
      artists: queryTargetRows(selectActiveLibraryArtistsStmt, targets.artists),
      tracks,
      issues,
    };
  }

  getByAlbumMbids(albumMbids: Iterable<unknown>) {
    const keys = new Set([...albumMbids].map(albumMbidKey).filter(Boolean));
    if (!keys.size) return [];
    return sortByCreatedAt(
      this._toJobs(selectByAlbumMbidsStmt.all(JSON.stringify([...keys]))).filter((job) =>
        keys.has(albumMbidKey(job.albumMbid)),
      ),
    );
  }

  getAll() {
    return this._toJobs(selectAllStmt.all());
  }

  isRequestGroupDone(requestGroupId: string) {
    const statuses = requestGroupStatusesStmt
      .all(requestGroupId)
      .map(({ status }) => status)
      .filter((status) => status !== "cancelled");
    return statuses.length > 0 && statuses.every((status) => status === "done");
  }

  /** Marks a whole-album download as announced. Null when it already was, or for single tracks. */
  announceAlbum(requestGroupId: string) {
    const [row] = announceAlbumStmt.all({ requestGroupId });
    return row ? { albumName: row.album_name ?? "", artistName: row.artist_name } : null;
  }

  hasPersistedJob(id: string | null | undefined) {
    return Boolean(selectJobStmt.get(id ?? null));
  }

  getActiveReuseNameRows() {
    return selectActiveReuseNamesStmt.all();
  }

  getActiveReuseJobsByTrackName(
    trackName: string | null | undefined,
    activeRows?: Pick<DownloadJobsRow, "id" | "track_name">[],
  ) {
    return this._jobsNamed(activeRows ?? selectActiveReuseNamesStmt.all(), trackNameKey(trackName));
  }

  getDoneByTrackName(trackName: string | null | undefined) {
    const key = trackNameKey(trackName);
    return this._jobsNamed(selectDoneNamesStmt.all(key), key);
  }

  _jobsNamed(rows: Pick<DownloadJobsRow, "id" | "track_name">[], key: string) {
    const ids = rows.filter((row) => trackNameKey(row.track_name) === key).map((row) => row.id);
    return ids.length ? this._toJobs(selectJobsByIdStmt.all(JSON.stringify(ids))) : [];
  }

  getByDownloadClientId(downloadClientId: string) {
    return this._toJobs(selectByDownloadClientIdStmt.all(downloadClientId));
  }

  getByReleaseGuid(releaseGuid: string) {
    return this._toJobs(selectByReleaseGuidStmt.all(releaseGuid));
  }

  // Reads only what matching compares, so a caller that checks every job loads
  // just the ones it needs.
  getDoneSummaries() {
    return selectDoneSummariesStmt.all().flatMap((row) => {
      const job = rowToSummary(row);
      return job.status === "done" ? [job] : [];
    });
  }

  getPlaylistSummaries(playlistType: string, statuses?: readonly JobStatus[]) {
    const rows = statuses
      ? selectPlaylistSummariesByStatusStmt.all(playlistType, JSON.stringify(statuses))
      : selectPlaylistSummariesStmt.all(playlistType);
    return rows.map(rowToSummary);
  }

  getLibrarySummariesByTrackNames(trackNames: readonly (string | null | undefined)[]) {
    const normalized = [
      ...new Set(
        trackNames
          .map((name) =>
            String(name || "")
              .trim()
              .toLowerCase(),
          )
          .filter(Boolean),
      ),
    ];
    if (!normalized.length) return [];
    const asciiNames = normalized.filter((name) => !/[^\x20-\x7e]/.test(name));
    const hasUnicode = asciiNames.length < normalized.length;
    const rows = asciiNames.length
      ? selectLibrarySummariesByNamesStmt.all(JSON.stringify(asciiNames))
      : [];
    if (!hasUnicode) return rows.map(rowToSummary);
    const wanted = new Set(normalized);
    const seen = new Set(rows.map((row) => row.id));
    for (const row of selectLibraryUnicodeSummariesStmt.all()) {
      if (
        !seen.has(row.id) &&
        wanted.has(
          String(row.track_name || "")
            .trim()
            .toLowerCase(),
        )
      ) {
        seen.add(row.id);
        rows.push(row);
      }
    }
    return rows.map(rowToSummary);
  }

  getWithUpgrades(ids: string[]) {
    return this._toJobs(selectWithUpgradesStmt.all({ ids: JSON.stringify(ids) }));
  }

  getUpgradesForFiles(filePaths: string[]) {
    return this._toJobs(
      selectUpgradesByPathsStmt.all(JSON.stringify(filePaths.map((entry) => path.resolve(entry)))),
    );
  }

  getDoneIds() {
    return selectDoneIdsStmt.all();
  }

  getDoneByFinalPath(finalPath: string) {
    return this._toJobs(selectDoneByFinalPathStmt.all(path.resolve(finalPath)));
  }

  getDoneByFinalPaths(finalPaths: string[]) {
    return this._toJobs(
      selectDoneByFinalPathsStmt.all(
        JSON.stringify(finalPaths.map((entry) => path.resolve(entry))),
      ),
    );
  }

  getDoneInFolder(folder: string) {
    const root = path.resolve(folder);
    const prefix = root.endsWith(path.sep) ? root : root + path.sep;
    const end = prefix.slice(0, -1) + String.fromCharCode(path.sep.charCodeAt(0) + 1);
    return this._toJobs(selectDoneInFolderStmt.all(prefix, end));
  }

  _collectStats() {
    const byPlaylist = new Map<string, TrackerStats>();
    const totals = emptyStats();
    for (const row of selectStatsStmt.all()) {
      const count = Number(row.count) || 0;
      let playlistStats = byPlaylist.get(row.owner_type);
      if (!playlistStats) {
        playlistStats = emptyStats();
        byPlaylist.set(row.owner_type, playlistStats);
      }
      if (isJobStatus(row.status)) {
        playlistStats[row.status] += count;
        playlistStats.total += count;
        totals[row.status] += count;
        totals.total += count;
      }
    }
    return { totals, byPlaylist: Object.fromEntries(byPlaylist) };
  }

  getStats() {
    return this._collectStats().totals;
  }

  getStatsSummary() {
    return this._collectStats();
  }

  getLatestUpgradeCheckedAt(playlistTypes: string[]) {
    if (playlistTypes.length === 0) return null;
    return selectLatestUpgradeCheckedAtStmt.get(JSON.stringify(playlistTypes))?.latest ?? null;
  }

  getStatsByPlaylistType(playlistTypes: string[] = []) {
    const { byPlaylist } = this._collectStats();
    if (Array.isArray(playlistTypes) && playlistTypes.length > 0) {
      return Object.fromEntries(
        playlistTypes.map((playlistType) => [
          playlistType,
          byPlaylist[String(playlistType)] || emptyStats(),
        ]),
      );
    }
    return byPlaylist;
  }

  getPlaylistTypeStats(playlistType: string) {
    const stats = emptyStats();
    for (const { status, count } of selectPlaylistStatsStmt.all(playlistType)) {
      if (!isJobStatus(status)) continue;
      stats[status] += count;
      stats.total += count;
    }
    return stats;
  }

  _deleteJobs(jobs: DownloadJob[]) {
    if (jobs.length === 0) return 0;
    const ids = jobs.map((job) => job.id);
    discardReviewFiles(jobs);
    cancelDownloadJobs(ids);
    deleteJobRows(ids);
    if (jobs.some((job) => job.playlistType === "library")) markLibraryDownloadsChanged();
    for (const id of ids) {
      this.slskdDispatched.delete(id);
    }
    return ids.length;
  }

  clearCompleted() {
    return this._deleteJobs(this._toJobs(selectCompletedToClearStmt.all()));
  }

  clearByPlaylistId(playlistId: string) {
    const safePlaylistId = String(playlistId || "").trim();
    if (!safePlaylistId) return 0;
    return this._deleteJobs(
      this._toJobs(selectByPlaylistIdStmt.all(safePlaylistId, safePlaylistId)),
    );
  }

  clearPendingByPlaylistType(playlistType: string) {
    return this._deleteJobs(this._toJobs(selectPendingByPlaylistTypeStmt.all(playlistType)));
  }

  clearAll() {
    const jobs = this.getAll();
    discardReviewFiles(jobs);
    this.slskdDispatched.clear();
    this.localReplacementPaths.clear();
    deleteAllStmt.run();
    clearRejectedSources();
    return jobs.length;
  }

  getRevision() {
    return persistedRevisionStmt.get()?.revision || 0;
  }
}

export const downloadTracker = new DownloadTracker();
