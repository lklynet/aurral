import { isSymbolTitle } from "../providers/metadataRanking.ts";
import { randomUUID } from "crypto";
import { asAppError } from "../../../lib/errors.ts";
import path from "node:path";
import type Database from "better-sqlite3";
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
  type DownloadTrackFields,
  buildTrackFileName,
  joinUnderRoot,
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

type CompletedMedia = { track_id: number; album_id: number | null; quality_json: string | null };
const mediaForCompletedPathStmt = db.prepare<[string], CompletedMedia>(`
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
  upgradeForJobId?: string;
  manualReplacementSearch?: boolean;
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
type QueuedAlbumGrabStep = v.InferOutput<typeof albumGrabStepSchema>;
const queuedAlbumGrabSteps = () =>
  downloadPipelineQueue.list().flatMap(({ payload }) => {
    const step = v.safeParse(albumGrabStepSchema, payload);
    return step.success ? [step.output] : [];
  });
type HeldForReview = {
  source: string;
  sourcePath: string;
  reason: string;
  transferId?: string | number | null;
  username?: string | null;
  metadata?: DownloadMetadata;
};
type DownloadMetadata = {
  [Key in DownloadMetadataKey]?:
    | string
    | null
    | (Key extends "downloadClientId" | "indexerId" ? number : never);
};
const JOBS_TABLE = "download_jobs";
const persistedRevisionStmt = db.prepare<[], Pick<DownloadJobsRevisionRow, "revision">>(
  "SELECT revision FROM download_jobs_revision WHERE id = 1",
);
const selectJobs = <Params extends unknown[]>(clauses: string) =>
  db.prepare<Params, DownloadJobsRow>(
    `SELECT * FROM ${JOBS_TABLE} ${clauses} ORDER BY created_at ASC, rowid ASC`,
  );
// Reads whole jobs, oldest first.
const jobsWhere = <Params extends unknown[]>(clauses: string) => {
  const statement = selectJobs<Params>(clauses);
  return (...params: Params): DownloadJob[] => statement.all(...params).map(rowToJob);
};
const IN_LIST = "IN (SELECT value FROM json_each(?))";
const UPGRADES = `${JOBS_TABLE} AS source
   JOIN ${JOBS_TABLE} AS upgrade ON upgrade.upgrade_for_job_id = source.id`;
const ACTIVE_UPGRADE = "upgrade.status IN ('pending', 'downloading', 'blocked')";
const selectJobStmt = db.prepare<[string | null], DownloadJobsRow>(
  `SELECT * FROM ${JOBS_TABLE} WHERE id = ?`,
);
const jobsById = jobsWhere<[string]>(`WHERE id ${IN_LIST}`);
const selectJobStatusesByIdStmt = db.prepare<
  [string],
  Pick<DownloadJobsRow, "id" | "status" | "final_path">
>(`SELECT id, status, final_path FROM ${JOBS_TABLE} WHERE id ${IN_LIST}`);
const selectJobDurationsByIdStmt = db.prepare<
  [string],
  Pick<DownloadJobsRow, "id" | "duration_ms">
>(`SELECT id, duration_ms FROM ${JOBS_TABLE} WHERE id ${IN_LIST}`);
const selectDoneJobDurationsByPlaylistTypesStmt = db.prepare<
  [string],
  Pick<DownloadJobsRow, "owner_type" | "id" | "duration_ms">
>(
  `SELECT owner_type, id, duration_ms FROM ${JOBS_TABLE}
   WHERE owner_type ${IN_LIST} AND status = 'done' AND final_path != ''
   ORDER BY created_at ASC, rowid ASC`,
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
const doneByFinalPath = jobsWhere<[string]>("WHERE status = 'done' AND final_path = ?");
const selectUnclassifiedDonePathsStmt = db.prepare<[], { final_path: string }>(
  `SELECT DISTINCT final_path FROM ${JOBS_TABLE}
   WHERE status = 'done' AND upgrade_for_job_id IS NULL AND quality_checked_at IS NULL AND final_path IS NOT NULL`,
);
const doneByFinalPaths = jobsWhere<[string]>(
  `INDEXED BY idx_download_jobs_final_path WHERE status = 'done' AND final_path ${IN_LIST}`,
);
const doneInFolder = jobsWhere<[string, string]>(
  `INDEXED BY idx_download_jobs_final_path
   WHERE status = 'done' AND final_path > ? AND final_path < ?`,
);
const selectDoneIdsStmt = db
  .prepare<[], string>(
    `SELECT id FROM ${JOBS_TABLE} WHERE status = 'done' AND final_path != '' ORDER BY id`,
  )
  .pluck();
const selectUpgradesByPathsStmt = db.prepare<[string], DownloadJobsRow>(
  `SELECT upgrade.* FROM ${UPGRADES}
   WHERE source.final_path ${IN_LIST}
   ORDER BY upgrade.created_at ASC, upgrade.rowid ASC`,
);
const selectActiveUpgradeByPathStmt = db.prepare<[string], DownloadJobsRow>(
  `SELECT upgrade.* FROM ${UPGRADES}
   WHERE source.final_path = ? AND ${ACTIVE_UPGRADE}
   ORDER BY upgrade.created_at ASC, upgrade.rowid ASC
   LIMIT 1`,
);
const hasAvailableLibraryMediaPathStmt = db.prepare<[string], { 1: number }>(
  `SELECT 1 FROM library_media_files WHERE path = ? AND available = 1 AND source != 'friend' LIMIT 1`,
);
const jobsWithUpgrades = jobsWhere<[string, string]>(
  `WHERE id ${IN_LIST} OR upgrade_for_job_id ${IN_LIST}`,
);
const selectActiveReuseNamesStmt = db.prepare<[], Pick<DownloadJobsRow, "id" | "track_name">>(
  `SELECT id, track_name FROM ${JOBS_TABLE}
   WHERE status IN ('pending', 'downloading') AND owner_type != 'library'`,
);
// Older searches discarded IDs when the catalogue stopped using a symbolic
// title. A sibling and a unique library entry must agree before a retry.
const detachedIdentity = db.prepare<
  [string, string, string, string],
  {
    albumMbid: string;
    releaseMbid: string | null;
    trackMbid: string;
    trackNumber: number;
    discNumber: number;
  }
>(`
 SELECT album.release_group_mbid AS albumMbid, track.mbid AS trackMbid,
        json_extract(album.metadata_json, '$.requestedRelease') AS releaseMbid,
        link.track_number AS trackNumber, link.disc_number AS discNumber
 FROM library_albums album JOIN library_artists artist ON artist.id=album.artist_id
 JOIN library_album_tracks link ON link.album_id=album.id
 JOIN library_tracks track ON track.id=link.track_id
 WHERE artist.mbid=? AND album.title=? AND track.title=? AND track.mbid IS NOT NULL
 AND EXISTS (SELECT 1 FROM download_jobs sibling WHERE sibling.request_group_id=?
   AND sibling.owner_type='library' AND sibling.album_mbid=album.release_group_mbid)
 LIMIT 2
`);

function recoverAlbumIdentity(job: DownloadJob) {
  if (
    job.playlistType === "library" &&
    job.requestKind === "album" &&
    job.requestGroupId &&
    !job.albumMbid &&
    !job.trackMbid &&
    job.artistMbid &&
    job.albumName &&
    isSymbolTitle(job.trackName)
  ) {
    const identities = detachedIdentity.all(
      job.artistMbid,
      job.albumName,
      job.trackName,
      job.requestGroupId,
    );
    const [identity] = identities;
    if (identity && identities.length === 1)
      return { ...identity, releaseMbid: job.releaseMbid || identity.releaseMbid };
  }
  return null;
}

const requestGroupStatusesStmt = db
  .prepare<[string], string>(
    `SELECT status FROM ${JOBS_TABLE}
     WHERE request_group_id = ? AND upgrade_for_job_id IS NULL AND status != 'cancelled'`,
  )
  .pluck();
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
const selectByPlaylistTypeStmt = db.prepare<[string, number], DownloadJobsRow>(
  `SELECT * FROM ${JOBS_TABLE} WHERE owner_type = ? ORDER BY created_at ASC, rowid ASC LIMIT ?`,
);
const jobsOfOwner = jobsWhere<[string, string]>("WHERE owner_id = ? OR owner_type = ?");
const jobsWithStatus = jobsWhere<[string]>(`WHERE status ${IN_LIST}`);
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
  "source_video_id",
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
      AND unwatched = 0
  )
  ORDER BY created_at DESC, sort_rowid DESC
`);
const CUTOFF_CANDIDATE_WHERE = `
   WHERE status = 'done'
     AND upgrade_for_job_id IS NULL
     AND final_path IS NOT NULL
     AND (quality_tier IS NULL OR quality_tier NOT IN (SELECT value FROM json_each(@tiers)))
     AND NOT EXISTS (
       SELECT 1 FROM ${JOBS_TABLE} AS preferred
       WHERE preferred.status = 'done'
         AND preferred.upgrade_for_job_id IS NULL
         AND preferred.final_path = ${JOBS_TABLE}.final_path
         AND preferred.quality_tier IN (SELECT value FROM json_each(@tiers))
         AND COALESCE(preferred.quality_checked_at, 0) >= COALESCE(${JOBS_TABLE}.quality_checked_at, 0)
     )`;
const selectCutoffCandidatesStmt = db.prepare<
  { tiers: string; root: string | null; prefix: string | null },
  WantedRow
>(
  `SELECT ${wantedColumns} FROM ${JOBS_TABLE} INDEXED BY idx_download_jobs_done_quality
   ${CUTOFF_CANDIDATE_WHERE}
     AND (
       @root IS NULL
       OR final_path = @root
       OR substr(final_path, 1, length(@prefix)) = @prefix
       OR instr(final_path, '..') > 0
       OR (substr(final_path, 1, 1) != '/' AND substr(final_path, 2, 1) != ':')
     )
   ORDER BY created_at DESC, rowid DESC`,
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
   WHERE upgrade.upgrade_for_job_id IS NOT NULL AND ${ACTIVE_UPGRADE}`,
);
const selectSummaries = <Params extends unknown[]>(clauses: string) =>
  db.prepare<Params, SummaryRow>(
    `SELECT ${SUMMARY_COLUMNS.join(", ")} FROM ${JOBS_TABLE} ${clauses}
     ORDER BY created_at ASC, rowid ASC`,
  );
const selectDoneSummariesStmt = selectSummaries<[]>("WHERE status = 'done'");
const selectPlaylistSummariesStmt = selectSummaries<[string]>("WHERE owner_type = ?");
const selectPlaylistSummariesByStatusStmt = selectSummaries<[string, string]>(
  `WHERE owner_type = ? AND status ${IN_LIST}`,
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
const selectLibraryUnicodeSummariesStmt = selectSummaries<[]>(
  `INDEXED BY idx_download_jobs_library_unicode_name
   WHERE owner_type = 'library' AND upgrade_for_job_id IS NULL
     AND (track_name GLOB '*[^ -~]*' OR length(track_name) <> length(CAST(track_name AS BLOB)))`,
);
// The first or last place in the queue, read from the index of each retry tier.
const pendingRank = (edge: "MIN" | "MAX") => `(
    SELECT ${edge}(rank) FROM (${[0, 1]
      .map(
        (tier) => `SELECT ${edge}(queue_rank) AS rank FROM ${JOBS_TABLE}
        WHERE status = 'pending' AND manual_replacement_search = 0 AND retry_cycle = ${tier}`,
      )
      .join(" UNION ALL ")}))`;
const selectMinPendingRankStmt = db
  .prepare<[], number | null>(`SELECT ${pendingRank("MIN")}`)
  .pluck();
const selectMaxPendingRankStmt = db
  .prepare<[], number | null>(`SELECT ${pendingRank("MAX")}`)
  .pluck();
const nextPendingRank = () => Math.max(0, selectMaxPendingRankStmt.get() ?? 0) + 1;
const queueNewJobsStmt = db.prepare<[number, string]>(`
  UPDATE ${JOBS_TABLE} SET status = 'pending', queue_rank = ? + entry.key
  FROM json_each(?) AS entry WHERE ${JOBS_TABLE}.id = entry.value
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
const interruptedJobs = jobsWhere<[]>("WHERE status IN ('downloading', 'cancel_requested')");
const orphanedPendingUpgrades = jobsWhere<[]>(
  `AS upgrade WHERE status = 'pending' AND upgrade_for_job_id IS NOT NULL
     AND NOT EXISTS (
       SELECT 1 FROM ${JOBS_TABLE} AS source
       WHERE source.id = upgrade.upgrade_for_job_id AND source.status = 'done'
         AND source.final_path != ''
     )`,
);
const endedWithHeldReview = jobsWhere<[]>(
  "WHERE status IN ('done', 'failed', 'cancelled', 'blocked') AND held_for_review IS NOT NULL",
);
const completedToClear = jobsWhere<[]>(
  `AS job WHERE status = 'failed' OR (status = 'done' AND NOT EXISTS (
     SELECT 1 FROM ${UPGRADES} WHERE source.final_path = job.final_path AND ${ACTIVE_UPGRADE}
   ))`,
);
const pendingOfPlaylistType = jobsWhere<[string]>("WHERE owner_type = ? AND status = 'pending'");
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
// comes from the second half and is checked by trimmedKey in getByAlbumMbids.
const byAlbumMbids = jobsWhere<[string]>(
  `WHERE rowid IN (
     SELECT rowid FROM ${JOBS_TABLE}
     WHERE album_mbid IS NOT NULL AND lower(trim(album_mbid)) ${IN_LIST}
     UNION
     SELECT rowid FROM ${JOBS_TABLE} INDEXED BY idx_download_jobs_unicode_album_mbid
     WHERE (album_mbid GLOB '*[^ -~]*' OR length(album_mbid) <> length(CAST(album_mbid AS BLOB)))
   )`,
);
const pendingOfAlbum = jobsWhere<[string]>("WHERE album_mbid = ? AND status = 'pending'");
const failedOfAlbum = jobsWhere<[string]>(
  "WHERE album_mbid = ? AND status = 'failed' AND upgrade_for_job_id IS NULL",
);
const selectActiveUpgradeAttemptsStmt = db
  .prepare<[string], string | null>(
    `SELECT active_attempt_id FROM ${JOBS_TABLE}
     WHERE album_mbid = ? AND upgrade_for_job_id IS NOT NULL
       AND status IN ('pending', 'downloading')`,
  )
  .pluck();
const normalizeTargetKeys = (values: readonly (string | null | undefined)[] = []) => [
  ...new Set(values.map(trimmedKey).filter(Boolean)),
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
    if (!seen.has(row.id) && wanted.has(trimmedKey(row.track_name))) {
      seen.add(row.id);
      rows.push(row);
    }
  }
  return rows;
}

const trimmedKey = (value: unknown) =>
  String(value || "")
    .trim()
    .toLowerCase();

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
    sourceVideoId: row.source_video_id || null,
  };
  return Object.assign(summary, storedJobState(row));
}

export type JobSummary = DownloadJobState &
  Pick<DownloadJob, Exclude<keyof ReturnType<typeof rowToSummary>, keyof DownloadJobState>>;

// When each owner last had a job taken, as a rising counter. The worker keeps it.
type OwnerTurns = ReadonlyMap<string, number>;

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

type JobColumn = Exclude<keyof DownloadJobsRow, "revision">;
const field = <Key extends JobColumn, Value>(
  column: Key,
  read: (value: DownloadJobsRow[Key]) => Value,
) => ({ column, read: (row: DownloadJobsRow) => read(row[column]) });
const plain = <Key extends JobColumn>(column: Key) => field(column, (value) => value);
type ColumnOf<Value> = {
  [Key in JobColumn]: DownloadJobsRow[Key] extends Value ? Key : never;
}[JobColumn];
const text = (column: ColumnOf<string | null>) => field(column, textOrNull);
const position = (column: ColumnOf<number | null>) => field(column, normalizePositiveInteger);
const list = (column: ColumnOf<string | null>) => field(column, parseStringListJson);
const flag = (column: ColumnOf<number>) => field(column, (value) => value === 1);

// Every stored field of a job, the column it lives in and how it is read.
const STORED_FIELDS = {
  id: field("id", requireRowId),
  artistName: plain("artist_name"),
  trackName: plain("track_name"),
  albumName: text("album_name"),
  reason: text("reason"),
  artistMbid: text("artist_mbid"),
  albumMbid: text("album_mbid"),
  releaseMbid: text("release_mbid"),
  trackMbid: text("track_mbid"),
  releaseYear: text("release_year"),
  durationMs: field("duration_ms", finiteNumberOrNull),
  trackNumber: position("track_number"),
  discNumber: position("disc_number"),
  albumTrackCount: position("album_track_count"),
  albumTrackTitles: list("album_track_titles"),
  artistAliases: list("artist_aliases"),
  playlistGeneration: field("playlist_generation", Number),
  requestGroupId: text("request_group_id"),
  requestKind: field("request_kind", (value): RequestKind =>
    value === "album" ? "album" : "track",
  ),
  albumGrabAttempted: flag("album_grab_attempted"),
  quickSearchedSources: list("quick_searched_sources"),
  heldForReview: field("held_for_review", parseHeldForReview),
  albumGrabFailures: plain("album_grab_failures"),
  startedAt: plain("started_at"),
  completedAt: plain("completed_at"),
  stagingPath: plain("staging_path"),
  externalPath: text("external_path"),
  reusedLibraryFile: flag("reused_library_file"),
  startedByPlaylist: text("started_by_playlist"),
  error: plain("error"),
  createdAt: plain("created_at"),
  downloadSource: text("download_source"),
  downloadClient: text("download_client"),
  downloadClientId: text("download_client_id"),
  releaseGuid: text("release_guid"),
  releaseTitle: text("release_title"),
  indexerId: text("indexer_id"),
  indexerName: text("indexer_name"),
  slskdSearchId: text("slskd_search_id"),
  slskdBatchId: text("slskd_batch_id"),
  remoteUsername: text("remote_username"),
  remoteFilename: text("remote_filename"),
  qualityTier: text("quality_tier"),
  qualityFormat: text("quality_format"),
  qualityBitrateKbps: plain("quality_bitrate_kbps"),
  qualitySampleRate: plain("quality_sample_rate_hz"),
  qualityBitDepth: plain("quality_bit_depth"),
  qualityCheckedAt: plain("quality_checked_at"),
  qualityUpgradeCheckedAt: plain("quality_upgrade_checked_at"),
  qualityUpgradeMisses: plain("quality_upgrade_misses"),
  upgradeForJobId: text("upgrade_for_job_id"),
  manualReplacementSearch: flag("manual_replacement_search"),
  sourceVideoId: text("source_video_id"),
  unwatched: flag("unwatched"),
};
type StoredFields = {
  [Key in keyof typeof STORED_FIELDS]: ReturnType<(typeof STORED_FIELDS)[Key]["read"]>;
};
const FIELD_READERS = Object.entries(STORED_FIELDS);

function readFields(row: DownloadJobsRow): StoredFields;
function readFields(row: DownloadJobsRow): object {
  const fields: Record<string, unknown> = {};
  for (const [key, { read }] of FIELD_READERS) fields[key] = read(row);
  return fields;
}

// The rejected sources are read only when a search asks for them.
class RejectedSources {
  readonly #row: DownloadJobsRow;
  constructor(row: DownloadJobsRow) {
    this.#row = row;
  }
  get deniedRemoteSources(): RejectedSourceEntry[] {
    const { artist_name: artistName, track_name: trackName } = this.#row;
    const { album_mbid: albumMbid, track_mbid: trackMbid } = this.#row;
    return getRejectedSourcesForTarget({ artistName, trackName, albumMbid, trackMbid });
  }
}

const rowToJob = (row: DownloadJobsRow) =>
  Object.assign(
    new RejectedSources(row),
    readFields(row),
    {
      playlistId: row.owner_id || row.owner_type,
      playlistType: row.owner_type || row.owner_id || "",
      cause: storedCause(row),
      retryCycle: row.status === "pending" && row.retry_cycle === 1,
    },
    storedJobState(row),
  );

type RowJob = ReturnType<typeof rowToJob>;
// A job that was never stored may leave these out.
type RowOnlyJobKey =
  | "deniedRemoteSources"
  | "albumGrabAttempted"
  | "heldForReview"
  | "albumGrabFailures"
  | DownloadMetadataKey
  | "slskdSearchId"
  | "slskdBatchId"
  | "upgradeForJobId"
  | "manualReplacementSearch"
  | "unwatched"
  | Extract<keyof StoredFields, `quality${string}`>;
export type DownloadJob = Omit<RowJob, RowOnlyJobKey | keyof DownloadJobState> &
  Partial<Pick<RowJob, RowOnlyJobKey>> &
  DownloadJobState;
export type JobFields<Key extends keyof DownloadJob> = { [K in Key]?: DownloadJob[K] | null };

type JobValues = Partial<
  { [Key in keyof StoredFields]: StoredFields[Key] | null } & {
    status: JobStatus;
    finalPath: string | null;
    cause: JobCause | null;
    retryCycle: boolean;
    queueRank: number;
    attemptId: string | null;
  }
>;
const COLUMNS: Record<string, string> = {
  ...Object.fromEntries(FIELD_READERS.map(([key, { column }]) => [key, column])),
  status: "status",
  finalPath: "final_path",
  retryCycle: "retry_cycle",
  queueRank: "queue_rank",
  attemptId: "active_attempt_id",
};
const toColumn = (value: unknown) => {
  if (typeof value === "boolean") return Number(value);
  return typeof value === "object" && value !== null ? JSON.stringify(value) : (value ?? null);
};
function columnsOf({ cause, ...values }: JobValues) {
  const columns: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(values)) {
    const column = COLUMNS[key];
    if (column) columns[column] = toColumn(value);
  }
  if (cause !== undefined) {
    columns.cause = cause?.kind ?? null;
    columns.cause_playlist_id = cause?.playlistId ?? null;
  }
  return columns;
}

const writes = new Map<string, Database.Statement<unknown[]>>();
function write(sql: string, params: unknown[]) {
  let statement = writes.get(sql);
  if (!statement) writes.set(sql, (statement = db.prepare<unknown[]>(sql)));
  return statement.run(...params).changes;
}
const insert = (columns: Record<string, unknown>) =>
  write(
    `INSERT INTO ${JOBS_TABLE} (${Object.keys(columns).join(", ")})
     VALUES (${Object.keys(columns).fill("?").join(", ")})`,
    Object.values(columns),
  );
// Writes only the given columns, of one job or of every finished job on a file.
function update(columns: Record<string, unknown>, where: string, value: string) {
  const names = Object.keys(columns);
  if (names.length === 0) return 0;
  return write(
    `UPDATE ${JOBS_TABLE} SET ${names.map((name) => `${name} = ?`).join(", ")} WHERE ${where} = ?`,
    [...Object.values(columns), value],
  );
}
const saveFields = (id: string, values: JobValues) => update(columnsOf(values), "id", id) > 0;
const saveDoneFile = (finalPath: string, values: JobValues) =>
  update(columnsOf(values), "status = 'done' AND final_path", path.resolve(finalPath));
const deleteJobsStmt = db.prepare<[string]>(`DELETE FROM ${JOBS_TABLE} WHERE id ${IN_LIST}`);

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
type DownloadMetadataKey = (typeof DOWNLOAD_METADATA_KEYS)[number];
function metadataOf(job: Partial<Record<DownloadMetadataKey, string | number | null>>) {
  const metadata: Partial<Record<DownloadMetadataKey, string | null>> = {};
  for (const key of DOWNLOAD_METADATA_KEYS) metadata[key] = String(job[key] ?? "").trim() || null;
  return metadata;
}
const NO_SEARCH = { slskdSearchId: null, slskdBatchId: null };
const NO_DOWNLOAD = { ...NO_SEARCH, ...metadataOf({}) };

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

function countInto(stats: TrackerStats, status: string, count: number) {
  if (!isJobStatus(status)) return;
  stats[status] += count;
  stats.total += count;
}

const eventTrack = (
  job: Pick<DownloadJob, "trackName" | "artistName" | "albumName" | "trackMbid">,
) => ({
  title: job.trackName,
  artist: job.artistName,
  album: job.albumName,
  mbid: job.trackMbid,
});
const resolvedPaths = (files: string[]) => JSON.stringify(files.map((file) => path.resolve(file)));
const folderPrefix = (folder: string) => (folder.endsWith(path.sep) ? folder : folder + path.sep);
const startedNow = () =>
  ({ status: "downloading", startedAt: Date.now(), retryCycle: false }) as const;

type ReleasePlaces = {
  release: TrackerRelease;
  members: DownloadJob[];
  places: Map<number, string>;
};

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

// Only a waiting job keeps its place in the queue, and a finished one ends its attempt.
function columnsOfStatus(job: DownloadJob) {
  const queued = job.status === "pending" && !job.manualReplacementSearch;
  return {
    ...(!queued && { retry_cycle: 0 }),
    ...(!queued && !isHeldUpgrade(job) && { queue_rank: 0 }),
    ...(job.status === "done" && { active_attempt_id: null }),
    ...(job.status !== "cancelled" && { unwatched: 0 }),
  };
}

const trimOrNull = (value: string | number | null | undefined) =>
  value ? String(value).trim() || null : null;

function resolvedNames(metadata: Partial<DownloadTrackInput>) {
  const artistName = metadata.artistName?.trim();
  const trackName = metadata.trackName?.trim();
  return { ...(artistName && { artistName }), ...(trackName && { trackName }) };
}

const trackFieldsOf = (track: Partial<DownloadTrackInput>) => ({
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
  sourceVideoId: trimOrNull(track.sourceVideoId),
});

const placeOn = (release: ReleaseManifest, index: number) => {
  const place = release.tracks[index];
  return {
    releaseMbid: release.releaseMbid,
    ...(place?.trackNumber && { trackNumber: place.trackNumber, discNumber: place.discNumber }),
  };
};

const qualityFieldsOf = (quality: QualityUpdate) => ({
  qualityTier: quality.tier || null,
  qualityFormat: quality.format || null,
  qualityBitrateKbps: quality.bitrateKbps ?? null,
  qualitySampleRate: quality.sampleRate ?? null,
  qualityBitDepth: quality.bitDepth ?? null,
  qualityCheckedAt: quality.checkedAt ?? Date.now(),
  ...(quality.upgradeCheckedAt !== undefined && {
    qualityUpgradeCheckedAt: quality.upgradeCheckedAt,
    qualityUpgradeMisses: quality.upgradeMisses ?? 0,
  }),
});

// Where the job's file goes, under the Library folder.
export function downloadDestinationForJob(
  job: Pick<DownloadJob, "artistName" | "albumName" | "albumMbid"> &
    Partial<Pick<DownloadJob, "artistMbid" | "releaseYear">> &
    JobFields<"playlistId" | "playlistType">,
) {
  const owner = job.playlistId || job.playlistType;
  return buildTrackDestination(
    owner,
    sanitizePathPart(job.artistName, "Unknown Artist"),
    sanitizePathPart(job.albumName, "Unknown Album"),
    { ephemeral: Boolean(flowPlaylistConfig.getFlow(owner)), album: job },
  );
}

export const finalPathForJob = (
  job: Parameters<typeof downloadDestinationForJob>[0] & Parameters<typeof buildTrackFileName>[0],
  ext: string,
) =>
  joinUnderRoot(
    resolveDownloadRoot(),
    downloadDestinationForJob(job),
    buildTrackFileName(job, ext),
  );

export const pipelineTrackOf = (job: Omit<DownloadJob, "playlistId" | "playlistType">) => ({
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
  sourceVideoId: job.sourceVideoId ?? null,
});

function buildPipelinePayload(job: DownloadJob) {
  const recordingMbidAliases: string[] = [];
  const automaticUpgrade = Boolean(job.upgradeForJobId) && !job.manualReplacementSearch;
  return {
    phase: "search",
    downloadAttemptId: beginDownloadAttempt(job.id),
    jobId: job.id,
    playlistId: job.playlistId || job.playlistType,
    playlistGeneration: job.playlistGeneration,
    track: { ...pipelineTrackOf(job), recordingMbidAliases },
    attempt: 0,
    destination: downloadDestinationForJob(job),
    upgrade: automaticUpgrade,
    upgradeForJobId: job.upgradeForJobId || null,
    manualReplacementSearch: job.manualReplacementSearch === true,
    allowedSources: automaticUpgrade ? upgradeSourceIds() : null,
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

function directTransferSource(jobId: string) {
  if (getShareDownload(jobId)) return "share";
  return getFriendLibraryDownload(jobId) ? "friend-library" : null;
}

function newJobFields(track: DownloadTrackInput, playlistId: string, options: AddJobOptions) {
  return {
    id: randomUUID(),
    artistName: trimOrNull(track.artistName) ?? "",
    trackName: trimOrNull(track.trackName) ?? "",
    ...trackFieldsOf(track),
    requestGroupId: trimOrNull(track.requestGroupId),
    playlistGeneration: options.playlistGeneration ?? getPlaylistDownloadGeneration(playlistId),
    requestKind: options.requestKind ?? "track",
    startedByPlaylist: options.startedByPlaylist ?? null,
    cause: options.cause ?? null,
    upgradeForJobId: options.upgradeForJobId ?? null,
    manualReplacementSearch: options.manualReplacementSearch === true,
    status: options.saved ? ("saved" as const) : ("pending" as const),
    createdAt: Date.now(),
  };
}

export class DownloadTracker {
  declare enqueuePipeline: (payload: PipelinePayload) => unknown;
  declare pendingWorkListener: (() => unknown) | null;
  slskdDispatched = new Set<string>();
  localReplacementPaths = new Set<string>();
  pendingWorkAnnounced = false;

  constructor({
    enqueuePipeline = (payload) => downloadPipelineQueue.enqueue(payload),
  }: { enqueuePipeline?: (payload: PipelinePayload) => unknown } = {}) {
    this.enqueuePipeline = enqueuePipeline;
    this.pendingWorkListener = pendingWorkListenerForProcess();
    if (isDownloadOwnerProcess()) this._load();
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

  // Every change to a stored job goes through here. A job that ended keeps no
  // file held for review, unless that file went to review.
  _change(job: DownloadJob, changes: JobValues, { activity = true } = {}) {
    const values = { ...changes };
    const { downloadSource, downloadClient } = job;
    Object.assign(job, values);
    if (ENDED_STATUSES.has(job.status) && job.heldForReview) {
      discardReviewFiles([{ ...job }], { heldOnly: true });
      job.heldForReview = values.heldForReview = null;
    }
    update({ ...columnsOf(values), ...(values.status && columnsOfStatus(job)) }, "id", job.id);
    if (job.playlistType === "library") markLibraryDownloadsChanged();
    // Activity still names the source a track left when it was queued again.
    if (activity)
      recordAlbumTrackState(
        values.status === "pending" ? { ...job, downloadSource, downloadClient } : job,
      );
    return true;
  }

  // A job whose album request was cancelled takes no further step.
  _openJob(id: string) {
    const job = this.getJob(id);
    return job && !this._isCancelledAlbumJob(job) ? job : null;
  }

  _isCancelledAlbumJob(job: DownloadJob) {
    return Boolean(job.requestGroupId) && isDownloadJobCancelled(job.id);
  }

  reconcileCommittedJobs(redirects: JobRedirect[] = []) {
    for (const { fromJobId, toJobId, dispatched } of redirects) {
      this.slskdDispatched.delete(fromJobId);
      if (dispatched) this.slskdDispatched.add(toJobId);
    }
    const existing = this.getJobStatusesByIds([...this.slskdDispatched]);
    this.slskdDispatched = new Set(existing.keys());
  }

  isSlskdDispatched(id: string) {
    return this.slskdDispatched.has(id) || Boolean(this.getJob(id)?.slskdSearchId);
  }

  markSlskdDispatched(id: string) {
    this.slskdDispatched.add(id);
  }

  clearSlskdDispatched(id: string) {
    this.slskdDispatched.delete(id);
  }

  clearSlskdPipelineState(id: string) {
    this.clearSlskdDispatched(id);
    saveFields(id, NO_DOWNLOAD);
  }

  releaseFromPipeline(id: string) {
    this.clearSlskdPipelineState(id);
    if (this.getJob(id)?.status === "pending") this._announcePendingWork();
  }

  setStartedByPlaylist(id: string, startedByPlaylist: string | null) {
    const job = this.getJob(id);
    if (!job || job.startedByPlaylist === startedByPlaylist) return false;
    return saveFields(id, { startedByPlaylist });
  }

  fillSourceVideoId(id: string | null | undefined, sourceVideoId: string | null | undefined) {
    const job = sourceVideoId ? this.getJob(id) : null;
    if (job && !job.sourceVideoId) saveFields(job.id, { sourceVideoId });
  }

  setAlbumGrabAttempted(id: string, albumGrabAttempted: boolean) {
    return saveFields(id, { albumGrabAttempted });
  }

  setRequestKind(id: string, requestKind: RequestKind) {
    return saveFields(id, { requestKind });
  }

  setRequestGroupId(id: string, requestGroupId: string | null) {
    return saveFields(id, { requestGroupId: trimOrNull(requestGroupId) });
  }

  // A quick source counts as searched once its search ends, so a search cut
  // off by a restart runs again.
  recordQuickSearched(id: string, source: string) {
    const job = this.getJob(id);
    if (!job || job.quickSearchedSources.includes(source)) return false;
    return saveFields(id, { quickSearchedSources: [...job.quickSearchedSources, source] });
  }

  // A file a source holds for review stays with the job until the job ends,
  // so a restart or an attempt that hands the job back does not lose it. The
  // job's next attempt carries it on.
  keepHeldForReview(id: string, held: HeldForReviewDraft | null) {
    const job = this.getJob(id);
    if (!job || ENDED_STATUSES.has(job.status) || !hasSourcePath(held)) return false;
    if (job.heldForReview?.sourcePath === held.sourcePath) return true;
    return saveFields(id, { heldForReview: held });
  }

  updateDownloadMetadata(
    id: string,
    metadata: Partial<Record<DownloadMetadataKey, string | number | null>> = {},
  ) {
    const job = this.getJob(id);
    if (!job || typeof metadata !== "object") return false;
    const given = metadataOf(metadata);
    const movedSource = given.downloadSource && given.downloadSource !== job.downloadSource;
    const values: typeof given = {};
    for (const key of DOWNLOAD_METADATA_KEYS) {
      if ((movedSource || given[key]) && given[key] !== job[key]) values[key] = given[key];
    }
    if (saveFields(id, values)) recordAlbumTrackState(Object.assign(job, values));
    return true;
  }

  // A job done with a shared download no longer counts as one taking a
  // track from it.
  releaseDownloadClient(id: string) {
    if (this.getJob(id)?.downloadClientId) saveFields(id, { downloadClientId: null });
  }

  // The queued album attempt this job is still part of. A job released from
  // an attempt no longer shares its download attempt, so a step of that
  // attempt that is still queued cannot claim it again.
  _activeAlbumGrab(jobId: string) {
    const attemptId = getActiveDownloadAttemptId(jobId);
    if (!attemptId) return null;
    return (
      queuedAlbumGrabSteps().find(
        (step) => step.downloadAttemptId === attemptId && step.albumGroupJobIds.includes(jobId),
      ) || null
    );
  }

  // A track an album attempt holds behind its leading track, which alone uses
  // the attempt's download.
  isAlbumGrabFollower(jobId: string) {
    const grab = this._activeAlbumGrab(jobId);
    return grab !== null && grab.jobId !== jobId;
  }

  // A track stops naming its attempt once it is done, so an attempt still
  // importing after its leading track landed is known by its queued step.
  leadsQueuedAlbumGrab(jobId: string) {
    return queuedAlbumGrabSteps().some((step) => step.jobId === jobId);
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
    const albumGrabFailures = (job.albumGrabFailures || 0) + 1;
    saveFields(id, { albumGrabFailures });
    return albumGrabFailures;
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
    pending = () => pendingOfAlbum(String(job.albumMbid)),
  ): ReleasePlaces | null {
    if (!release || !job.albumMbid) return null;
    if (!albumResearchJobIds && !isAlbumGrabSourceConfigured(job)) return null;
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
    if (!fits(job) || (job.upgradeForJobId && !ownerActive(job))) return null;
    const candidates =
      job.requestGroupId || job.upgradeForJobId
        ? [job, ...pending().filter((entry) => entry.id !== job.id && joins(entry))]
        : [job];
    const byId = new Map(candidates.map((entry) => [entry.id, entry]));
    const places = mapRequest(release, candidates).wanted;
    const ids = [...places.values()];
    if (!ids.includes(job.id)) return null;
    const members = [job.id, ...ids.filter((id) => id !== job.id)]
      .map((id) => byId.get(id))
      .filter((entry): entry is DownloadJob => entry !== undefined);
    return { release, members, places };
  }

  // A job that could have searched by release but searches for the track
  // says why, once.
  _noteTrackSearch(job: DownloadJob, release: TrackerRelease | null | undefined) {
    if (!this.canSearchByRelease(job)) return;
    const error = release ? OFF_RELEASE_REASON : NO_RELEASE_REASON;
    if (job.error === error) return;
    this._change(job, { error });
    logger.info("downloads", "Searching for the track without its release", {
      jobId: job.id,
      reason: error,
    });
  }

  _recordQueuedGrab(step: Pick<PipelineStep, "jobId" | "albumGrab" | "albumGroupJobIds">) {
    const members = [...this.getJobs(step.albumGroupJobIds ?? []).values()];
    recordAlbumGrabQueued(step, members);
    return members;
  }

  _reattachToActiveAlbumGrab(jobId: string, grab: QueuedAlbumGrabStep) {
    for (const { id, status } of this._recordQueuedGrab(grab)) {
      if (status === "pending" && getActiveDownloadAttemptId(id) === grab.downloadAttemptId)
        this.setDownloading(id);
    }
    if (jobId === grab.jobId) this.markSlskdDispatched(jobId);
    return true;
  }

  // Puts the job and the tracks that join it into the queue, or nothing at all.
  _queueTrack(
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
    const held = quick ? null : this._releaseMembers(job, release, albumResearchJobIds);
    if (albumResearchJobIds && !held) return false;
    if (quick) {
      payload.quickSearch = true;
      payload.allowedSources = this.quickSearchSourcesDue(job);
      this.setDownloading(job.id);
    } else if (held) {
      this._holdForRelease(payload, held);
      if (albumResearchJobIds) payload.albumResearch = true;
    } else if (release !== undefined) {
      this._noteTrackSearch(job, release);
    }
    this.enqueuePipeline(payload);
    return true;
  }

  _queueDirectTransfer(job: DownloadJob, source: "share" | "friend-library") {
    const payload = { ...buildPipelinePayload(job), source, manualSelection: true };
    if (!isPipelinePayloadActive(payload)) return false;
    this.enqueuePipeline(payload);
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
    const directSource = directTransferSource(jobId);
    if (!directSource && !isAnyDownloadSourceConfigured()) return false;
    const job = this.getJob(jobId);
    if (!job) return false;
    const activeGrab = job.albumGrabAttempted ? this._activeAlbumGrab(jobId) : null;
    if (activeGrab && ["pending", "downloading"].includes(job.status)) {
      return this._reattachToActiveAlbumGrab(jobId, activeGrab);
    }
    if (job.status !== "pending" || this.isSlskdDispatched(jobId)) return false;
    const queued = db.transaction(() =>
      directSource
        ? this._queueDirectTransfer(job, directSource)
        : this._queueTrack(job, release, albumResearchJobIds),
    )();
    if (queued) this.markSlskdDispatched(jobId);
    return queued;
  }

  // Gives every track of the attempt its place on the release, so its file is
  // named by its position there, including a track that had no number.
  _holdForRelease(payload: PipelineStep, { release, members, places }: ReleasePlaces) {
    payload.albumGrab = true;
    payload.releaseMbid = release.releaseMbid;
    payload.albumGroupJobIds = members.map((member) => member.id);
    if (payload.upgrade === true) orderUpgradeAttempt(payload.downloadAttemptId);
    const jobs = this.getJobs(payload.albumGroupJobIds);
    for (const [index, id] of places) {
      const job = jobs.get(id);
      if (!job) continue;
      this._change(job, {
        attemptId: payload.downloadAttemptId ?? null,
        albumGrabAttempted: true,
        ...placeOn(release, index),
        ...(id !== payload.jobId && !this._isCancelledAlbumJob(job) && startedNow()),
      });
    }
    this._recordQueuedGrab(payload);
  }

  pinRelease(release: ReleaseManifest, places: Map<number, string>) {
    for (const [index, id] of places) this.updateMetadata(id, placeOn(release, index));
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
    return selectActiveUpgradeAttemptsStmt
      .all(albumMbid)
      .some((attemptId) => (upgradeAttemptOrder.get(attemptId) ?? Infinity) < order);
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
    const held = this._releaseMembers(job, release);
    if (!held) {
      this._noteTrackSearch(job, release);
      return null;
    }
    const attempt = { ...payload };
    db.transaction(() => this._holdForRelease(attempt, held))();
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
    if (this._queueManualPick(() => job, selection, release)) return true;
    this.setFailed(jobId, "Manual download could not be queued");
    return false;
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

  // Queues the picked download, or leaves every job as it was.
  _queueManualPick(
    pick: () => DownloadJob | null,
    selection: ManualSelection,
    release: TrackerRelease | null = null,
  ) {
    try {
      const jobId = db.transaction(() => {
        const job = pick();
        if (!job) return null;
        const payload = buildManualPayload(job, selection);
        if (job.status !== "pending" && !this.setPending(job.id, "Manual download queued"))
          return null;
        if (release) this._holdManualPickAlbum(payload, job, release);
        this.enqueuePipeline(payload);
        return job.id;
      })();
      if (jobId) this.markSlskdDispatched(jobId);
      return jobId !== null;
    } catch {
      return false;
    }
  }

  // The album's other failed tracks of the request join the picked release's
  // download when the release lists them, judged as they would be once
  // pending. A track that cannot join is left as it was.
  _holdManualPickAlbum(payload: PipelinePayload, job: DownloadJob, release: TrackerRelease) {
    const failed = failedOfAlbum(String(job.albumMbid)).filter(
      (entry) => entry.id !== job.id && entry.requestGroupId === job.requestGroupId,
    );
    const asPending = failed.map((entry) => ({
      ...entry,
      status: "pending" as const,
      quickSearchedSources: [],
    }));
    const ids = [job.id, ...failed.map((entry) => entry.id)];
    const held = this._releaseMembers(job, release, ids, () => asPending);
    if (!held || held.members.length < 2) return;
    for (const member of held.members) {
      if (member.id !== job.id) this.setPending(member.id, member.error);
    }
    this._holdForRelease(payload, held);
  }

  async enqueueManualReviewSelection(jobId: string, selection: ManualSelection, blockedAt: number) {
    const inReview = () => {
      const job = this.getJob(jobId);
      if (job?.status !== "blocked" || job.completedAt !== blockedAt) return null;
      if (job.upgradeForJobId && this.getJob(job.upgradeForJobId)?.status !== "done") return null;
      return job;
    };
    const job = inReview();
    if (!job) return false;
    const { playlistGeneration } = job;
    const playlistId = job.playlistId || job.playlistType;
    const downloadAttemptId = getActiveDownloadAttemptId(jobId);
    return withPlaylistMutationLock(playlistId, async () => {
      if (!isPipelinePayloadActive({ jobId, playlistId, playlistGeneration, downloadAttemptId }))
        return false;
      if (!this._queueManualPick(inReview, selection)) return false;
      await discardReviewFile(job);
      return true;
    });
  }

  enqueueManualReplacementSelection(jobId: string, selection: ManualSelection) {
    return this._queueManualPick(
      () => this.getJob(this.addReplacementSearchJob(this.getJob(jobId))),
      selection,
    );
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
    this.slskdDispatched = this.slskdDispatched.union(queued.leaders);
    this._recoverInterrupted(queued.held, { activity: false });
    for (const job of endedWithHeldReview()) this._change(job, {}, { activity: false });
    this._deleteJobs(orphanedPendingUpgrades());
  }

  resetDownloadingToPending() {
    return this._recoverInterrupted(this._queuedSteps().held, { toBack: true });
  }

  // Jobs that no queued step carries on start over, and those being cancelled
  // end. After a restart they keep their place, which is first unless an album
  // attempt held them, and after a stop they go to the back.
  _recoverInterrupted(held: Set<string>, { toBack = false, activity = true }) {
    let count = 0;
    for (const job of interruptedJobs()) {
      const cancelled = job.status === "cancel_requested" || this._isCancelledAlbumJob(job);
      if (!cancelled && held.has(job.id)) continue;
      this.clearSlskdDispatched(job.id);
      const stopped = { startedAt: null, stagingPath: null };
      if (cancelled) {
        const status = "cancelled";
        this._change(job, { ...stopped, status, completedAt: Date.now() }, { activity });
        continue;
      }
      const place = toBack && { queueRank: nextPendingRank() };
      const values = { ...stopped, ...NO_DOWNLOAD, ...place, status: "pending" } as const;
      this._change(job, values, { activity });
      count++;
    }
    return count;
  }

  addJob(
    track: DownloadTrackInput | null | undefined,
    playlistType: string,
    options: AddJobOptions = {},
  ) {
    if (!track) return null;
    const playlistId = options.playlistId || playlistType;
    const fields = newJobFields(track, playlistId, options);
    const { id, status } = fields;
    if (!fields.artistName || !fields.trackName) return null;
    const queued = status === "pending" && !fields.manualReplacementSearch;
    insert({
      ...columnsOf(fields),
      owner_id: playlistId,
      owner_type: playlistType,
      queue_rank: queued ? nextPendingRank() : 0,
    });
    if (playlistType === "library") markLibraryDownloadsChanged();
    if (status !== "pending") return id;
    emitPluginEvent("download.queued", { jobId: id, track: eventTrack(fields) });
    this._announcePendingWork();
    return id;
  }

  addJobs(tracks: DownloadTrackInput[], playlistType: string, options: AddJobOptions = {}) {
    return tracks
      .map((track) => this.addJob(track, playlistType, options))
      .filter((id) => id !== null);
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

  findActiveUpgradeJob(sourceJob: Pick<DownloadJob, "finalPath"> | null | undefined) {
    if (!sourceJob?.finalPath) return null;
    const row = selectActiveUpgradeByPathStmt.get(path.resolve(sourceJob.finalPath));
    return row ? rowToJob(row) : null;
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

  // One download at a time may replace a finished file.
  _addReplacementOf(sourceJob: DownloadJob | null | undefined, options: AddJobOptions) {
    if (!sourceJob?.id || sourceJob.status !== "done") return null;
    if (linksLibraryFileIntoFlow(sourceJob)) return null;
    if (this.findActiveUpgradeJob(sourceJob) || this.hasActiveLocalReplacement(sourceJob)) {
      return null;
    }
    return this.addJob(sourceJob, "quality-upgrade", {
      ...options,
      playlistId: sourceJob.playlistId || sourceJob.playlistType,
      upgradeForJobId: sourceJob.id,
    });
  }

  addUpgradeJob(sourceJob: DownloadJob | null | undefined) {
    return this._addReplacementOf(sourceJob, {
      playlistGeneration: sourceJob?.playlistGeneration,
    });
  }

  addReplacementSearchJob(sourceJob: DownloadJob | null | undefined) {
    return this._addReplacementOf(sourceJob, { manualReplacementSearch: true });
  }

  queueFirst(ids: string[]) {
    if (ids.length === 0) return;
    db.transaction(() => {
      const rank = Math.min(0, selectMinPendingRankStmt.get() ?? 0) - ids.length;
      for (const [index, id] of ids.entries())
        saveFields(id, { retryCycle: false, queueRank: rank + index });
    })();
  }

  updateQuality(id: string, quality: QualityUpdate = {}) {
    const job = this.getJob(id);
    if (!job) return false;
    if (job.status === "done" && job.finalPath) {
      return this.updateQualityByPath(job.finalPath, quality) > 0;
    }
    return this._change(job, qualityFieldsOf(quality), { activity: false });
  }

  updateQualityByPath(finalPath: string, quality: QualityUpdate = {}) {
    return saveDoneFile(finalPath, qualityFieldsOf(quality));
  }

  syncQualityForPath(finalPath: string) {
    return db.transaction(() => {
      const knownQuality = this.getKnownQualityForPath(finalPath);
      return Boolean(knownQuality) && this.updateQualityByPath(finalPath, knownQuality ?? {}) >= 0;
    })();
  }

  getUnclassifiedDonePaths() {
    return new Set(
      selectUnclassifiedDonePathsStmt.all().map((row) => path.resolve(row.final_path)),
    );
  }

  // What another job on this file or the Library already measured.
  getKnownQualityForPath(
    finalPath: string,
    excludeJobId?: string,
    media = mediaForCompletedPathStmt.get(path.resolve(finalPath)),
  ): QualityUpdate | null {
    const resolvedPath = path.resolve(finalPath);
    const latest = this.getDoneByFinalPath(resolvedPath)
      .filter((job) => job.id !== excludeJobId && job.qualityCheckedAt && job.qualityTier)
      .sort((a, b) => (a.qualityCheckedAt ?? 0) - (b.qualityCheckedAt ?? 0))
      .at(-1);
    if (latest) {
      return {
        tier: latest.qualityTier,
        format: latest.qualityFormat,
        bitrateKbps: latest.qualityBitrateKbps,
        sampleRate: latest.qualitySampleRate,
        bitDepth: latest.qualityBitDepth,
        checkedAt: latest.qualityCheckedAt,
        ...(latest.qualityUpgradeCheckedAt != null && {
          upgradeCheckedAt: latest.qualityUpgradeCheckedAt,
          upgradeMisses: latest.qualityUpgradeMisses,
        }),
      };
    }
    if (!media?.quality_json) return null;
    const stored = dbHelpers.readJSON(storedMediaQualitySchema, media.quality_json, resolvedPath);
    if (!stored) return null;
    const { format: codec, bitrate, sampleRate, bitsPerSample } = stored;
    const classified = classifyAudioQuality(
      { format: { codec, bitrate, sampleRate, bitsPerSample } },
      resolvedPath,
    );
    return classified.tier ? { ...classified, checkedAt: Date.now() } : null;
  }

  markQualityUpgradeChecked(id: string, { missed = false } = {}) {
    const job = this.getJob(id);
    if (!job) return false;
    const values = {
      qualityUpgradeCheckedAt: Date.now(),
      qualityUpgradeMisses: (job.qualityUpgradeMisses ?? 0) + Number(missed),
    };
    if (job.status === "done" && job.finalPath) return saveDoneFile(job.finalPath, values) > 0;
    return this._change(job, values, { activity: false });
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
    const now = Date.now();
    const values = {
      finalPath: path.resolve(finalPath),
      externalPath: null,
      ...qualityFieldsOf({ ...quality, checkedAt: now, upgradeCheckedAt: now }),
      ...(upgrade &&
        DOWNLOAD_METADATA_KEYS.some((key) => upgrade[key] != null) && {
          ...metadataOf(upgrade),
          downloadClientId: null,
        }),
    };
    const jobs = this.getDoneByFinalPath(sourcePath);
    for (const job of jobs) this._change(job, values, { activity: false });
    return jobs;
  }

  updateFinalPath(id: string, finalPath: string) {
    const job = this.getJob(id);
    if (!job || job.status !== "done") return false;
    return this._change(job, { finalPath: path.resolve(finalPath) });
  }

  updateMetadata(
    id: string,
    metadata: Partial<DownloadTrackInput> = {},
    { useResolvedNames = false } = {},
  ) {
    const job = this.getJob(id);
    if (!job || typeof metadata !== "object") return false;
    const values: JobValues & Record<string, unknown> = trackFieldsOf(metadata);
    if (useResolvedNames) Object.assign(values, resolvedNames(metadata));
    const stored = columnsOf(job);
    for (const key of Object.keys(values)) {
      if (!(key in metadata) || toColumn(values[key]) === stored[COLUMNS[key] ?? ""])
        delete values[key];
    }
    return Object.keys(values).length > 0 && this._change(job, values);
  }

  getJob(id: string | null | undefined): DownloadJob | null {
    const row = id ? selectJobStmt.get(id) : null;
    return row ? rowToJob(row) : null;
  }

  getJobs(ids: string[]): Map<string, DownloadJob> {
    if (!ids.length) return new Map();
    return new Map(jobsById(JSON.stringify(ids.map(String))).map((job) => [job.id, job]));
  }

  getJobStatusesByIds(ids: string[]) {
    const rows = ids.length ? selectJobStatusesByIdStmt.all(JSON.stringify(ids.map(String))) : [];
    return new Map(rows.map((row) => [requireRowId(row.id), storedJobState(row).status]));
  }

  getJobDurationsByIds(ids: string[]) {
    const rows = ids.length ? selectJobDurationsByIdStmt.all(JSON.stringify(ids.map(String))) : [];
    return new Map(rows.map((row) => [requireRowId(row.id), finiteNumberOrNull(row.duration_ms)]));
  }

  getDoneJobDurationsByPlaylistTypes(playlistTypes: string[]) {
    const byPlaylist = new Map<string, { id: string; durationMs: number | null }[]>();
    if (!playlistTypes.length) return byPlaylist;
    for (const row of selectDoneJobDurationsByPlaylistTypesStmt.all(
      JSON.stringify(playlistTypes.map(String)),
    )) {
      byPlaylist
        .getOrInsert(row.owner_type ?? "", [])
        .push({ id: requireRowId(row.id), durationMs: finiteNumberOrNull(row.duration_ms) });
    }
    return byPlaylist;
  }

  // Owners take turns. Within the first queue tier that has a job ready to run,
  // the owner served longest ago goes first (one never served counts as longest
  // ago), and its job is the first one in queue order. Between owners served
  // equally long ago, the earlier queue position wins.
  getNextPendingMatching(
    accepts: ((job: DownloadJob) => boolean) | null = null,
    ownerTurns: OwnerTurns | null = null,
  ) {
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

  getNextPending(ownerTurns: OwnerTurns | null = null) {
    return this.getNextPendingMatching(null, ownerTurns);
  }

  _firstReady(
    rows: IterableIterator<DownloadJobsRow>,
    accepts: ((job: DownloadJob) => boolean) | null,
  ) {
    for (const row of rows) {
      if (!row.id || this.slskdDispatched.has(row.id) || row.slskd_search_id) continue;
      const job = rowToJob(row);
      const { id: jobId, playlistGeneration } = job;
      const playlistId = job.playlistId || job.playlistType;
      if (
        isPipelinePayloadActive({ jobId, playlistId, playlistGeneration }) &&
        (!accepts || accepts(job))
      )
        return { row, job };
    }
    return null;
  }

  peekPending(limit = 10): DownloadJob[] {
    return selectPendingLimitStmt.all(limit).map(rowToJob);
  }

  setDownloading(id: string, stagingPath: string | null = null) {
    const job = this._openJob(id);
    if (!job) return false;
    return this._change(job, { ...startedNow(), ...(stagingPath && { stagingPath }) });
  }

  queueNewLibraryJobs(ids: string[], stagedRevision: number) {
    if (!db.inTransaction || this.getRevision() !== stagedRevision) return false;
    queueNewJobsStmt.run(nextPendingRank(), JSON.stringify(ids));
    markLibraryDownloadsChanged();
    this._announcePendingWork();
    return true;
  }

  setPending(id: string, error: string | Error | null = null, options: PendingOptions = {}) {
    const job = this._openJob(id);
    if (!job) return false;
    const retryCycle = options.asRetryCycle === true;
    const keepsPlace = options.fromAlbumGrab && isHeldUpgrade(job) && !retryCycle;
    this.clearSlskdDispatched(id);
    this._change(job, {
      ...NO_DOWNLOAD,
      ...recoverAlbumIdentity(job),
      ...(ENDED_STATUSES.has(job.status) && { quickSearchedSources: [] }),
      ...(retryCycle && { albumGrabAttempted: false }),
      ...(options.cause && { cause: options.cause }),
      ...(!keepsPlace && { queueRank: nextPendingRank() }),
      retryCycle,
      status: "pending",
      startedAt: null,
      completedAt: null,
      stagingPath: null,
      finalPath: null,
      reusedLibraryFile: false,
      error: errorText(error),
    });
    this._announcePendingWork();
    return true;
  }

  deferPendingToBack(
    id: string,
    error: string | Error | null = null,
    { keepRetryTier = false }: { keepRetryTier?: boolean } = {},
  ) {
    const job = this._openJob(id);
    if (job?.status !== "pending") return false;
    return this._change(job, {
      retryCycle: keepRetryTier && job.retryCycle,
      queueRank: nextPendingRank(),
      error: errorText(error),
    });
  }

  setCancelRequested(id: string) {
    const job = this.getJob(id);
    return job?.status === "downloading" && this._change(job, { status: "cancel_requested" });
  }

  setSaved(id: string) {
    const job = this.getJob(id);
    return job?.status === "pending" && this._change(job, { status: "saved" });
  }

  // Ends the job. Its source and candidate stay on it for Activity.
  _end(job: DownloadJob, values: JobValues) {
    this.clearSlskdDispatched(job.id);
    const completedAt = Date.now();
    return this._change(job, { ...NO_SEARCH, retryCycle: false, completedAt, ...values });
  }

  setCancelled(id: string) {
    const job = this.getJob(id);
    const active = ["pending", "downloading", "cancel_requested", "blocked"];
    if (!job || !active.includes(job.status)) return false;
    return this._end(job, { status: "cancelled", startedAt: null, stagingPath: null });
  }

  // Keeps a missing track off Missing until it is asked for again.
  stopWatching(id: string) {
    const job = this.getJob(id);
    if (!job || !isMissingJobStatus(job.status) || job.upgradeForJobId) return false;
    return this._end(job, {
      status: "cancelled",
      unwatched: true,
      startedAt: null,
      stagingPath: null,
    });
  }

  setDone(
    id: string,
    finalPath: string,
    albumName: string | null | undefined = null,
    externalPath: string | null = null,
    { reusedLibraryFile, quality }: { reusedLibraryFile?: boolean; quality?: QualityUpdate } = {},
  ) {
    const job = this._openJob(id);
    if (!job) return false;
    const needsMediaLink = job.status === "downloading" || job.status === "blocked";
    const resolvedPath = path.resolve(finalPath);
    const media = mediaForCompletedPathStmt.get(resolvedPath);
    db.transaction(() => {
      const measured = quality && qualityFieldsOf(quality);
      if (measured) saveDoneFile(resolvedPath, measured);
      this._end(job, {
        ...(measured ?? this._knownDoneQuality(job, resolvedPath, media)),
        ...(reusedLibraryFile !== undefined && { reusedLibraryFile }),
        status: "done",
        error: null,
        albumGrabFailures: 0,
        finalPath: resolvedPath,
        externalPath,
        albumName: trimOrNull(albumName) ?? job.albumName,
      });
    })();
    if (needsMediaLink && media)
      flowPlaylistConfig.linkLibraryTrackForJob(id, media.track_id, media.album_id);
    return true;
  }

  _knownDoneQuality(job: DownloadJob, finalPath: string, media: CompletedMedia | undefined) {
    const sameFile = job.finalPath === finalPath;
    if (sameFile && job.qualityCheckedAt) return {};
    const known = this.getKnownQualityForPath(finalPath, job.id, media);
    if (known) return qualityFieldsOf(known);
    return sameFile ? {} : { ...qualityFieldsOf({}), qualityCheckedAt: null };
  }

  setFailed(id: string, error: string | Error | null) {
    const job = this._openJob(id);
    if (!job) return false;
    this._end(job, { status: "failed", albumGrabFailures: 0, error: errorText(error) });
    emitPluginEvent("download.failed", { jobId: id, error: job.error, track: eventTrack(job) });
    return true;
  }

  setBlocked(id: string, error: string | Error | null, stagingPath: string | null = null) {
    const job = this._openJob(id);
    if (!job) return false;
    const status = "blocked";
    return this._end(job, { status, error: errorText(error), ...(stagingPath && { stagingPath }) });
  }

  recordDeniedSource(
    id: string,
    source: string | null | undefined,
    key: string | null | undefined,
    options: { explicit?: boolean } = {},
  ) {
    const job = this.getJob(id);
    return job !== null && recordRejectedSource(job, source, key, options);
  }

  getAll = jobsWhere<[]>("");
  getByDownloadClientId = jobsWhere<[string]>("WHERE download_client_id = ?");
  getByReleaseGuid = jobsWhere<[string]>("WHERE release_guid = ?");
  getUpgradesForJob = jobsWhere<[string]>("WHERE upgrade_for_job_id = ?");
  getLibraryIssues = () => selectLibraryIssuesStmt.all();
  getActiveLibraryRefs = () => selectActiveLibraryRefsStmt.all();
  getActiveReuseNameRows = () => selectActiveReuseNamesStmt.all();
  getDoneIds = () => selectDoneIdsStmt.all();

  getByPlaylistType(playlistType: string, limit: number | null = null): DownloadJob[] {
    return selectByPlaylistTypeStmt.all(playlistType, limit ? limit : -1).map(rowToJob);
  }

  getByPlaylistId(playlistId: string): DownloadJob[] {
    const id = String(playlistId || "").trim();
    return id ? jobsOfOwner(id, id) : [];
  }

  getByStatus(...statuses: JobStatus[]): DownloadJob[] {
    return jobsWithStatus(JSON.stringify(statuses));
  }

  getWantedCandidates(
    preferredTiers: readonly string[],
    { downloadRoot, view }: { downloadRoot?: string; view?: "missing" | "upgrades" } = {},
  ) {
    const root = downloadRoot ? path.resolve(downloadRoot) : null;
    const tiers = JSON.stringify(preferredTiers);
    const missing = view === "upgrades" ? [] : selectMissingCandidatesStmt.all();
    const upgradable =
      view === "missing"
        ? []
        : selectCutoffCandidatesStmt.all({ tiers, root, prefix: root && folderPrefix(root) });
    return [...missing, ...upgradable].map((row) => ({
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

  getFailedTrackRequests(dueBefore: number): DownloadJob[] {
    return selectFailedTrackRequestsStmt.all(dueBefore).map(rowToJob).filter(isFailedTrackRequest);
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

  detachedAlbumJob(
    group: string | null,
    artist: string | null,
    album: string,
    title: string,
    trackMbid: string | null,
  ) {
    if (!group || !trackMbid || !artist || !isSymbolTitle(title)) return null;
    const row = db
      .prepare<[string, string, string, string], Pick<DownloadJobsRow, "id">>(`
 SELECT id FROM download_jobs WHERE owner_type='library' AND request_kind='album'
 AND request_group_id=? AND artist_mbid=? AND album_name=? AND track_name=?
 AND album_mbid IS NULL AND track_mbid IS NULL AND upgrade_for_job_id IS NULL
 ORDER BY status IN ('pending', 'downloading', 'cancel_requested') DESC, created_at DESC, rowid DESC LIMIT 1
 `)
      .get(group, artist, album, title);
    const job = row?.id ? this.getJob(row.id) : null;
    return job && recoverAlbumIdentity(job)?.trackMbid === trackMbid ? job : null;
  }

  getByAlbumMbids(albumMbids: Iterable<unknown>): DownloadJob[] {
    const keys = new Set([...albumMbids].map(trimmedKey).filter(Boolean));
    if (!keys.size) return [];
    return byAlbumMbids(JSON.stringify([...keys])).filter((job) =>
      keys.has(trimmedKey(job.albumMbid)),
    );
  }

  isRequestGroupDone(requestGroupId: string) {
    const statuses = requestGroupStatusesStmt.all(requestGroupId);
    return statuses.length > 0 && statuses.every((status) => status === "done");
  }

  /** Marks a whole-album download as announced. Null when it already was, or for single tracks. */
  announceAlbum(requestGroupId: string) {
    const [row] = announceAlbumStmt.all({ requestGroupId });
    return row ? { albumName: row.album_name ?? "", artistName: row.artist_name } : null;
  }

  getActiveReuseJobsByTrackName(
    trackName: string | null | undefined,
    activeRows = selectActiveReuseNamesStmt.all(),
  ) {
    return this._jobsNamed(activeRows, trimmedKey(trackName));
  }

  getDoneByTrackName(trackName: string | null | undefined) {
    const key = trimmedKey(trackName);
    return this._jobsNamed(selectDoneNamesStmt.all(key), key);
  }

  _jobsNamed(rows: Pick<DownloadJobsRow, "id" | "track_name">[], key: string): DownloadJob[] {
    const ids = rows.filter((row) => trimmedKey(row.track_name) === key).map((row) => row.id);
    return ids.length ? jobsById(JSON.stringify(ids)) : [];
  }

  // Reads only what matching compares, so a caller that checks every job loads
  // just the ones it needs.
  getDoneSummaries() {
    return selectDoneSummariesStmt
      .all()
      .map(rowToSummary)
      .filter((job) => job.status === "done");
  }

  getPlaylistSummaries(playlistType: string, statuses?: readonly JobStatus[]) {
    const rows = statuses
      ? selectPlaylistSummariesByStatusStmt.all(playlistType, JSON.stringify(statuses))
      : selectPlaylistSummariesStmt.all(playlistType);
    return rows.map(rowToSummary);
  }

  getLibrarySummariesByTrackNames(trackNames: readonly (string | null | undefined)[]) {
    const wanted = new Set(trackNames.map(trimmedKey).filter(Boolean));
    const ascii = [...wanted].filter((name) => !/[^\x20-\x7e]/.test(name));
    const rows = ascii.length ? selectLibrarySummariesByNamesStmt.all(JSON.stringify(ascii)) : [];
    if (ascii.length < wanted.size) {
      const seen = new Set(rows.map((row) => row.id));
      for (const row of selectLibraryUnicodeSummariesStmt.all()) {
        if (!seen.has(row.id) && wanted.has(trimmedKey(row.track_name))) rows.push(row);
      }
    }
    return rows.map(rowToSummary);
  }

  getWithUpgrades(ids: string[]): DownloadJob[] {
    const list = JSON.stringify(ids);
    return jobsWithUpgrades(list, list);
  }

  getUpgradesForFiles(filePaths: string[]): DownloadJob[] {
    return selectUpgradesByPathsStmt.all(resolvedPaths(filePaths)).map(rowToJob);
  }

  getDoneByFinalPath(finalPath: string): DownloadJob[] {
    return doneByFinalPath(path.resolve(finalPath));
  }

  getDoneByFinalPaths(finalPaths: string[]): DownloadJob[] {
    return doneByFinalPaths(resolvedPaths(finalPaths));
  }

  getDoneInFolder(folder: string): DownloadJob[] {
    const prefix = folderPrefix(path.resolve(folder));
    return doneInFolder(
      prefix,
      prefix.slice(0, -1) + String.fromCharCode(path.sep.charCodeAt(0) + 1),
    );
  }

  getStatsSummary() {
    const byPlaylist: Record<string, TrackerStats> = {};
    const totals = emptyStats();
    for (const { owner_type, status, count } of selectStatsStmt.all()) {
      const stats = (byPlaylist[owner_type] ??= emptyStats());
      countInto(stats, status, count);
      countInto(totals, status, count);
    }
    return { totals, byPlaylist };
  }

  getStats() {
    return this.getStatsSummary().totals;
  }

  getStatsByPlaylistType(playlistTypes: string[] = []) {
    const { byPlaylist } = this.getStatsSummary();
    if (playlistTypes.length === 0) return byPlaylist;
    return Object.fromEntries(
      playlistTypes.map((type) => [type, byPlaylist[type] ?? emptyStats()]),
    );
  }

  getPlaylistTypeStats(playlistType: string) {
    const stats = emptyStats();
    for (const { status, count } of selectPlaylistStatsStmt.all(playlistType))
      countInto(stats, status, count);
    return stats;
  }

  getLatestUpgradeCheckedAt(playlistTypes: string[]) {
    if (playlistTypes.length === 0) return null;
    return selectLatestUpgradeCheckedAtStmt.get(JSON.stringify(playlistTypes))?.latest ?? null;
  }

  _deleteJobs(jobs: DownloadJob[]) {
    if (jobs.length === 0) return 0;
    const ids = jobs.map((job) => job.id);
    discardReviewFiles(jobs);
    cancelDownloadJobs(ids);
    deleteJobsStmt.run(JSON.stringify(ids));
    if (jobs.some((job) => job.playlistType === "library")) markLibraryDownloadsChanged();
    for (const id of ids) this.slskdDispatched.delete(id);
    return ids.length;
  }

  removeJob(id: string) {
    const job = this.getJob(id);
    return job !== null && this._deleteJobs([job]) > 0;
  }

  clearCompleted() {
    return this._deleteJobs(completedToClear());
  }

  clearByPlaylistId(playlistId: string) {
    return this._deleteJobs(this.getByPlaylistId(playlistId));
  }

  clearPendingByPlaylistType(playlistType: string) {
    return this._deleteJobs(pendingOfPlaylistType(playlistType));
  }

  clearAll() {
    const count = this._deleteJobs(this.getAll());
    this.slskdDispatched.clear();
    this.localReplacementPaths.clear();
    clearRejectedSources();
    return count;
  }

  getRevision() {
    return persistedRevisionStmt.get()?.revision || 0;
  }
}

export const downloadTracker = new DownloadTracker();
