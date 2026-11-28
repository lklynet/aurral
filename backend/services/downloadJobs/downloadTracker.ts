import { randomUUID } from "crypto";
import { unknownList } from "../../../lib/unknownList.ts";
import { asAppError } from "../../../lib/errors.ts";
import path from "node:path";
import * as v from "valibot";
import { db, dbHelpers } from "../../config/db-sqlite.ts";
import { listOf } from "../../db/helpers/storedSchemas.ts";
import type { DownloadJobsRevisionRow, DownloadJobsRow } from "../../db/rows.ts";
import { downloadPipelineQueue } from "../jobs/queues.ts";
import type { PipelinePayload } from "../downloadPipeline.ts";
import type { DownloadSource } from "../download/downloadSource.ts";
import {
  getQuickSearchSources,
  isAlbumGrabSourceConfigured,
  isAnyDownloadSourceConfigured,
} from "../downloadSourceService.ts";
import {
  normalizePositiveInteger,
  normalizeStringList,
  parseStringListJson,
  sanitizePathPart,
  stringifyStringListJson,
  type DownloadTrackFields,
} from "../downloadUtils.ts";
import { buildTrackDestination } from "../downloadPaths.ts";
import { upgradeSourceIds } from "../downloadSourceService.ts";
import { flowPlaylistConfig } from "../playlists/flowPlaylistConfig.ts";
import { isPlaylistOwnerActive } from "./playlistOwnerStatus.ts";
import { isDownloadOwnerProcess, requestDownloadOwner } from "./downloadOwnerClient.ts";
import { logger } from "../logger.ts";
import { getShareDownload } from "../shareLinks/downloadStore.ts";
import { recordAlbumGrabQueued, recordAlbumTrackState } from "../albumGrabActivity.ts";
import { mapRequest, type ReleaseManifest } from "../releaseManifest.ts";
import {
  cancelDownloadJob,
  beginDownloadAttempt,
  getActiveDownloadAttemptId,
  setActiveDownloadAttemptId,
  cancelDownloadJobs,
  getPlaylistDownloadGeneration,
  isDownloadJobCancelled,
  isPipelinePayloadActive,
} from "./downloadCancellation.ts";
import { discardReviewFile, discardHeldFile } from "./reviewFiles.ts";

export const NO_RELEASE_REASON =
  "The requested release could not be resolved; searching for the track";
export const OFF_RELEASE_REASON = "Track is not on the requested release; searching for the track";

export type DownloadTrackInput = DownloadTrackFields & {
  reason?: string | null;
  requestGroupId?: string | null;
};

type RequestKind = "album" | "track";
type TrackerRelease = ReleaseManifest & { groupReleaseMbids?: string[] };
const JOB_STATUSES = [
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
type TrackerStats = Record<JobStatus | "total", number>;
export type DownloadJobState =
  | { status: "done"; finalPath: string }
  | { status: Exclude<JobStatus, "done">; finalPath: string | null };
type DeniedRemoteSource = [source: string, key: string];
type JobRedirect = { fromJobId: string; toJobId: string; dispatched: boolean };
const STORED_CAUSES = ["request", "monitoring", "missing", "playlist", "share"] as const;
export type JobCause = { kind: (typeof STORED_CAUSES)[number]; playlistId: string | null };
export type DownloadCause = {
  kind: JobCause["kind"] | "upgrade" | "flow";
  playlistId: string | null;
};
type PendingOptions = { asRetryCycle?: boolean; cause?: JobCause };
type QualityUpdate = {
  tier?: string | null;
  format?: string | null;
  bitrateKbps?: number | null;
  sampleRate?: number | null;
  bitDepth?: number | null;
  checkedAt?: number | null;
  upgradeCheckedAt?: number | null;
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
type AlbumGrabAttempt = Omit<ReturnType<typeof downloadPipelineQueue.list>[number], "payload"> & {
  payload: PipelineStep & { albumGroupJobIds: string[] };
};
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

const parseDeniedSources = (raw: string | null): DeniedRemoteSource[] =>
  dbHelpers.readJSON(listOf(v.tuple([v.string(), v.string()])), raw, "denied download sources") ??
  [];

const JOBS_TABLE = "download_jobs";
const dataVersionStmt = db.prepare<[], { data_version: number }>("PRAGMA data_version");
const persistedRevisionStmt = db.prepare<[], Pick<DownloadJobsRevisionRow, "revision">>(
  "SELECT revision FROM download_jobs_revision WHERE id = 1",
);
const liveJobStmt = db.prepare<unknown[], DownloadJobsRow>(
  `SELECT * FROM ${JOBS_TABLE} WHERE id = ?`,
);
const liveJobsByIdStmt = db.prepare<[string], DownloadJobsRow>(
  `SELECT * FROM ${JOBS_TABLE} WHERE id IN (SELECT value FROM json_each(?)) ORDER BY created_at, id`,
);
// SQLite's lower() and trim() only match JavaScript's for printable ASCII, so
// names with any other character, including NUL, which GLOB stops at, come back
// too and are compared in JavaScript.
const liveDoneNamesStmt = db.prepare<[string], Pick<DownloadJobsRow, "id" | "track_name">>(
  `SELECT id, track_name FROM ${JOBS_TABLE} INDEXED BY idx_download_jobs_done_name
   WHERE status = 'done' AND final_path IS NOT NULL
     AND lower(trim(coalesce(track_name, ''))) = ?
   UNION
   SELECT id, track_name FROM ${JOBS_TABLE} INDEXED BY idx_download_jobs_done_unicode_name
   WHERE status = 'done' AND final_path IS NOT NULL AND (track_name GLOB '*[^ -~]*' OR length(track_name) <> length(CAST(track_name AS BLOB)))`,
);
const liveDonePathsStmt = db.prepare<[string], Pick<DownloadJobsRow, "id" | "final_path">>(
  `SELECT id, final_path FROM ${JOBS_TABLE}
   WHERE status = 'done' AND final_path IS NOT NULL AND instr(final_path, ?) > 0`,
);
const trackNameKey = (value: unknown) =>
  String(value || "")
    .trim()
    .toLowerCase();
const requestGroupStatusesStmt = db.prepare<[string], Pick<DownloadJobsRow, "status">>(
  `SELECT status FROM ${JOBS_TABLE} WHERE request_group_id = ? AND upgrade_for_job_id IS NULL`,
);
const livePlaylistJobsStmt = db.prepare<unknown[], DownloadJobsRow>(
  `SELECT * FROM ${JOBS_TABLE} WHERE owner_type = ? ORDER BY created_at, id`,
);
const livePlaylistIdJobsStmt = db.prepare<unknown[], DownloadJobsRow>(
  `SELECT * FROM ${JOBS_TABLE}
   WHERE owner_id = ? OR owner_type = ?
   ORDER BY created_at, id`,
);
const livePlaylistJobsLimitedStmt = db.prepare<unknown[], DownloadJobsRow>(
  `SELECT * FROM ${JOBS_TABLE} WHERE owner_type = ? ORDER BY created_at, id LIMIT ?`,
);
const liveStatusJobsStmt = db.prepare<unknown[], DownloadJobsRow>(
  `SELECT * FROM ${JOBS_TABLE} WHERE status = ? ORDER BY created_at, id`,
);
const liveStatsStmt = db.prepare<[], { owner_type: string; status: string; count: number }>(
  `SELECT owner_type, status, COUNT(*) AS count FROM ${JOBS_TABLE} GROUP BY owner_type, status`,
);
const liveNextPendingStmt = db.prepare<[], DownloadJobsRow>(
  `SELECT * FROM ${JOBS_TABLE} WHERE status = 'pending' AND upgrade_for_job_id IS NULL
   ORDER BY created_at, id LIMIT 1`,
);
const liveDoneWithPathStmt = db.prepare<unknown[], DownloadJobsRow>(
  `SELECT * FROM ${JOBS_TABLE} WHERE status = 'done' AND final_path IS NOT NULL
   ORDER BY created_at, id LIMIT ?`,
);
const livePendingStmt = db.prepare<unknown[], DownloadJobsRow>(
  `SELECT * FROM ${JOBS_TABLE} WHERE status = 'pending' AND upgrade_for_job_id IS NULL
   ORDER BY created_at, id LIMIT ?`,
);
const liveActivePlaylistStmt = db.prepare(
  `SELECT 1 FROM ${JOBS_TABLE} WHERE owner_type = ?
   AND status IN ('pending', 'downloading') LIMIT 1`,
);
const liveActivePlaylistJobsStmt = db.prepare<unknown[], DownloadJobsRow>(
  `SELECT * FROM ${JOBS_TABLE} WHERE status IN ('pending', 'downloading')
   AND COALESCE(NULLIF(owner_type, ''), owner_id) = ?
   ORDER BY created_at, id`,
);
const liveAlbumJobsStmt = db.prepare<[], DownloadJobsRow & { album_mbid: string }>(
  `SELECT * FROM ${JOBS_TABLE} WHERE album_mbid IS NOT NULL AND album_mbid != ''`,
);

const storedHeldFileSchema = v.looseObject({
  source: v.string(),
  sourcePath: v.pipe(v.string(), v.nonEmpty()),
  reason: v.string(),
  transferId: v.optional(v.nullable(v.union([v.string(), v.number()]))),
  username: v.optional(v.nullable(v.string())),
  metadata: v.optional(v.record(v.string(), v.nullable(v.union([v.string(), v.number()])))),
});

const heldForReviewSchema = v.custom<HeldForReview>((input) => v.is(storedHeldFileSchema, input));

const parseHeldForReview = (value: string | null) =>
  dbHelpers.readJSON(heldForReviewSchema, value, "held download");

export const jobStatusSchema = v.picklist(JOB_STATUSES);

function storedJobState(row: DownloadJobsRow): DownloadJobState {
  const status = v.is(jobStatusSchema, row.status) ? row.status : "failed";
  if (status !== "done") return { status, finalPath: row.final_path };
  if (row.final_path) return { status, finalPath: row.final_path };
  return { status: "failed", finalPath: null };
}

const storedCause = (row: DownloadJobsRow): JobCause | null => {
  const kind = STORED_CAUSES.find((stored) => stored === row.cause);
  return kind ? { kind, playlistId: row.cause_playlist_id || null } : null;
};

function rowToJob(row: DownloadJobsRow) {
  const job = {
    id: row.id!,
    artistName: row.artist_name,
    trackName: row.track_name,
    albumName: row.album_name || null,
    reason: row.reason || null,
    artistMbid: row.artist_mbid || null,
    albumMbid: row.album_mbid || null,
    releaseMbid: row.release_mbid || null,
    trackMbid: row.track_mbid || null,
    releaseYear: row.release_year || null,
    durationMs:
      row.duration_ms != null && Number.isFinite(Number(row.duration_ms))
        ? Number(row.duration_ms)
        : null,
    trackNumber: normalizePositiveInteger(row.track_number),
    discNumber: normalizePositiveInteger(row.disc_number),
    albumTrackCount: normalizePositiveInteger(row.album_track_count),
    albumTrackTitles: parseStringListJson(row.album_track_titles),
    artistAliases: parseStringListJson(row.artist_aliases),
    playlistId: row.owner_id || row.owner_type,
    playlistGeneration: Number(row.playlist_generation ?? 0),
    playlistType: row.owner_type || row.owner_id,
    requestGroupId: row.request_group_id || null,
    requestKind: row.request_kind === "album" ? ("album" as const) : ("track" as const),
    albumGrabAttempted: row.album_grab_attempted === 1,
    quickSearchedSources: parseStringListJson(row.quick_searched_sources),
    heldForReview: parseHeldForReview(row.held_for_review),
    albumGrabFailures: Number(row.album_grab_failures) || 0,
    status: row.status,
    startedAt: row.started_at,
    completedAt: row.completed_at,
    stagingPath: row.staging_path,
    finalPath: row.final_path,
    externalPath: row.external_path || null,
    reusedLibraryFile: row.reused_library_file === 1,
    startedByPlaylist: row.started_by_playlist || null,
    cause: storedCause(row),
    error: row.error,
    createdAt: row.created_at,
    downloadSource: row.download_source || null,
    downloadClient: row.download_client || null,
    downloadClientId: row.download_client_id || null,
    releaseGuid: row.release_guid || null,
    releaseTitle: row.release_title || null,
    indexerId: row.indexer_id || null,
    indexerName: row.indexer_name || null,
    slskdSearchId: row.slskd_search_id || null,
    slskdBatchId: row.slskd_batch_id || null,
    remoteUsername: row.remote_username || null,
    remoteFilename: row.remote_filename || null,
    deniedRemoteSources: parseDeniedSources(row.denied_remote_sources),
    qualityTier: row.quality_tier || null,
    qualityFormat: row.quality_format || null,
    qualityBitrateKbps: row.quality_bitrate_kbps ?? null,
    qualitySampleRate: row.quality_sample_rate_hz ?? null,
    qualityBitDepth: row.quality_bit_depth ?? null,
    qualityCheckedAt: row.quality_checked_at ?? null,
    qualityUpgradeCheckedAt: row.quality_upgrade_checked_at ?? null,
    upgradeForJobId: row.upgrade_for_job_id || null,
    manualReplacementSearch: row.manual_replacement_search === 1,
    retryCycle: false,
  };
  return Object.assign(job, storedJobState(row));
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
    upgrade_for_job_id,
    manual_replacement_search,
    request_kind,
    reused_library_file,
    started_by_playlist,
    cause,
    cause_playlist_id
  )
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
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
      upgrade_for_job_id = ?,
      manual_replacement_search = ?,
      reused_library_file = ?,
      cause = ?,
      cause_playlist_id = ?
  WHERE id = ?
`);

const deleteStmt = db.prepare(`DELETE FROM ${JOBS_TABLE} WHERE id = ?`);
const setTrackNamesStmt = db.prepare<[string, string, string]>(
  `UPDATE ${JOBS_TABLE} SET artist_name = ?, track_name = ? WHERE id = ?`,
);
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
const updateAlbumGrabFailuresStmt = db.prepare(
  `UPDATE ${JOBS_TABLE} SET album_grab_failures = ? WHERE id = ?`,
);
const deleteAllStmt = db.prepare(`DELETE FROM ${JOBS_TABLE}`);
const selectAllStmt = db.prepare<[], DownloadJobsRow>(
  `SELECT * FROM ${JOBS_TABLE} ORDER BY created_at ASC, id ASC`,
);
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

const updateDeniedSourcesStmt = db.prepare(`
  UPDATE ${JOBS_TABLE}
  SET denied_remote_sources = ?
  WHERE id = ?
`);

const sortByCreatedAt = <T extends DownloadJob>(jobs: T[]): T[] =>
  jobs.sort((a, b) => {
    const aCreated = Number(a?.createdAt ?? 0);
    const bCreated = Number(b?.createdAt ?? 0);
    if (aCreated !== bCreated) return aCreated - bCreated;
    return String(a?.id || "").localeCompare(String(b?.id || ""));
  });

// The order upgrade release attempts started in, by attempt ID, while each
// still downloads its release.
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
const triesRelease = (job: DownloadJob) => !job.manualReplacementSearch && !job.albumGrabAttempted;
const searchesByRelease = (job: DownloadJob) => Boolean(job?.albumMbid) && triesRelease(job);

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
      albumTrackTitles: job.albumTrackTitles || [],
      artistAliases: job.artistAliases || [],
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
    releaseMbid?: string | null;
    albumGroupJobIds?: string[] | null;
    candidateIndex?: number;
    manualSelection?: boolean;
  };

// The files these jobs hold for review: a blocked job's file, unless only
// the file a job keeps while it searches on is wanted.
function discardReviewFiles(
  jobs: DownloadJob[],
  { heldOnly = false }: { heldOnly?: boolean } = {},
) {
  const reviewed = heldOnly
    ? []
    : jobs.filter((job) => job?.status === "blocked" && job.stagingPath).map((job) => ({ ...job }));
  const held = jobs
    .filter((job) => job?.heldForReview && job.heldForReview.sourcePath !== job.stagingPath)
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

export const downloadCause = (
  job: Pick<DownloadJob, "cause" | "playlistType" | "upgradeForJobId" | "manualReplacementSearch">,
): DownloadCause | null => {
  if (job.manualReplacementSearch) return { kind: "request", playlistId: null };
  if (job.upgradeForJobId) return { kind: "upgrade", playlistId: null };
  if (job.playlistType !== "library") return { kind: "flow", playlistId: job.playlistType };
  return job.cause;
};

export class DownloadTracker {
  declare enqueuePipeline: (payload: PipelinePayload) => unknown;
  declare jobs: Map<string, DownloadJob>;
  declare jobsByTrackName: Map<string, Set<DownloadJob>>;
  declare jobsByFinalPath: Map<string, Set<DownloadJob>>;
  declare upgradesBySource: Map<string, Set<DownloadJob>>;
  declare statsByPlaylistType: Map<string, TrackerStats>;
  declare globalStats: TrackerStats;
  declare pendingFreshQueue: Set<string>;
  declare pendingRetryQueue: Set<string>;
  declare pendingSet: Set<string>;
  declare pendingRetrySet: Set<string>;
  declare slskdDispatched: Set<string>;
  declare revision: number;
  declare externalDataVersion: number | undefined;
  declare externalJobsRevision: number | undefined;
  declare loaded: boolean;
  declare pendingWorkListener: (() => unknown) | null;
  declare pendingWorkAnnounced: boolean;

  constructor({
    enqueuePipeline = (payload) => downloadPipelineQueue.enqueue(payload),
  }: { enqueuePipeline?: (payload: PipelinePayload) => unknown } = {}) {
    this.enqueuePipeline = enqueuePipeline;
    this.jobs = new Map();
    this.jobsByTrackName = new Map();
    this.jobsByFinalPath = new Map();
    this.upgradesBySource = new Map();
    this.statsByPlaylistType = new Map();
    this.globalStats = this._emptyStats();
    this.pendingFreshQueue = new Set();
    this.pendingRetryQueue = new Set();
    this.pendingSet = new Set();
    this.pendingRetrySet = new Set();
    this.slskdDispatched = new Set();
    this.revision = 0;
    this.loaded = false;
    this.pendingWorkListener = isDownloadOwnerProcess()
      ? null
      : () => requestDownloadOwner("startIfPending", []);
    this.pendingWorkAnnounced = false;
    if (isDownloadOwnerProcess()) this._ensureLoaded();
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

  _ensureLoaded() {
    if (this.loaded) return;
    this.loaded = true;
    this._load();
    this.externalDataVersion = dataVersionStmt.get()?.data_version;
    this.externalJobsRevision = persistedRevisionStmt.get()?.revision;
  }

  _refreshExternalChanges() {
    if (this.externalDataVersion === undefined) return;
    if (process.env.NODE_ENV === "test" || process.env.AURRAL_TEST_SERVER === "1") return;
    const version = dataVersionStmt.get()?.data_version;
    if (version === this.externalDataVersion) return;
    this.externalDataVersion = version;
    const jobsRevision = persistedRevisionStmt.get()?.revision;
    if (jobsRevision === this.externalJobsRevision) return;
    this.externalJobsRevision = jobsRevision;
    this.reconcileCommittedJobs();
  }

  reconcileCommittedJobs(redirects: JobRedirect[] = []) {
    const previousJobs = this.jobs;
    const previousRetryIds = this.pendingRetrySet;
    const nextJobs = new Map<string, DownloadJob>();
    for (const row of selectAllStmt.all()) {
      const fresh = rowToJob(row);
      const previous = previousJobs.get(fresh.id);
      fresh.retryCycle = previous?.retryCycle === true || previousRetryIds.has(fresh.id);
      if (previous) Object.assign(previous, fresh);
      nextJobs.set(fresh.id, previous || fresh);
    }
    this.jobs = nextJobs;
    this.slskdDispatched = new Set([...this.slskdDispatched].filter((id) => nextJobs.has(id)));
    for (const { fromJobId, toJobId, dispatched } of redirects) {
      this.slskdDispatched.delete(fromJobId);
      if (dispatched && nextJobs.has(toJobId)) this.slskdDispatched.add(toJobId);
    }
    this._rebuildStatsByPlaylistType();
    for (const id of previousRetryIds) {
      const job = nextJobs.get(id);
      if (!job || job.status !== "pending") continue;
      this.pendingRetrySet.add(id);
      this.pendingFreshQueue.delete(id);
      this.pendingRetryQueue.add(id);
    }
    this._touchRevision();
    this.externalDataVersion = dataVersionStmt.get()?.data_version;
    this.externalJobsRevision = persistedRevisionStmt.get()?.revision;
  }

  _touchRevision() {
    this.revision += 1;
  }

  isSlskdDispatched(id: string) {
    const job = this.jobs.get(id);
    return this.slskdDispatched.has(id) || !!job?.slskdBatchId || !!job?.slskdSearchId;
  }

  setStartedByPlaylist(id: string, playlistId: string | null) {
    const job = this.jobs.get(id);
    if (!job || job.startedByPlaylist === playlistId) return false;
    job.startedByPlaylist = playlistId;
    updateStartedByPlaylistStmt.run(playlistId, id);
    this._touchRevision();
    return true;
  }

  setAlbumGrabAttempted(id: string, attempted: boolean) {
    const job = this.jobs.get(id);
    if (!job) return false;
    job.albumGrabAttempted = attempted === true;
    updateAlbumGrabAttemptedStmt.run(job.albumGrabAttempted ? 1 : 0, id);
    return true;
  }

  // A quick source counts as searched once its search ends, so a search cut
  // off by a restart runs again.
  recordQuickSearched(id: string, source: string) {
    const job = this.jobs.get(id);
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
    const job = this.jobs.get(id);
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
    const job = this.jobs.get(id);
    if (!job || !["album", "track"].includes(kind)) return false;
    job.requestKind = kind;
    updateRequestKindStmt.run(kind, id);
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
    const job = this.jobs.get(id);
    if (job) {
      if (clearDownloadMetadata) {
        for (const key of DOWNLOAD_METADATA_KEYS) job[key] = null;
      }
      job.slskdSearchId = null;
      job.slskdBatchId = null;
    }
    if (clearDownloadMetadata) {
      clearSlskdMetaStmt.run(id);
    } else {
      clearTransientPipelineMetaStmt.run(id);
    }
  }

  releaseFromPipeline(id: string) {
    this.clearSlskdPipelineState(id);
    if (this.jobs.get(id)?.status === "pending") this._announcePendingWork();
  }

  updateDownloadMetadata(
    id: string,
    metadata: Partial<Record<DownloadMetadataKey, string | number | null>> = {},
  ) {
    const job = this.jobs.get(id);
    if (!job || !metadata || typeof metadata !== "object") return false;
    const values = Object.fromEntries(
      DOWNLOAD_METADATA_KEYS.map((key) => [key, String(metadata[key] ?? "").trim() || null]),
    );
    const movedSource = values.downloadSource && values.downloadSource !== job.downloadSource;
    for (const key of DOWNLOAD_METADATA_KEYS) {
      if (movedSource || values[key]) job[key] = values[key];
    }
    updateDownloadMetaStmt.run(...DOWNLOAD_METADATA_KEYS.map((key) => job[key] ?? null), id);
    recordAlbumTrackState(job);
    return true;
  }

  // A job done with a shared download no longer counts as one taking a
  // track from it.
  releaseDownloadClient(id: string) {
    const job = this.jobs.get(id);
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
      (downloadPipelineQueue.list() as AlbumGrabAttempt[]).find(
        (entry) =>
          entry.payload?.albumGrab === true &&
          entry.payload.downloadAttemptId === attemptId &&
          entry.payload.albumGroupJobIds?.includes(jobId),
      ) || null
    );
  }

  isInActiveAlbumGrab(jobId: string) {
    return Boolean(this._activeAlbumGrab(jobId));
  }

  releaseFromAlbumGrab(id: string, reason: string | null = null, options: PendingOptions = {}) {
    setActiveDownloadAttemptId(id, null);
    return this.setPending(id, reason, options);
  }

  // Album attempts that ended on a step that failed every retry since the
  // job last finished or failed.
  recordAlbumGrabFailure(id: string) {
    const job = this.jobs.get(id);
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
  _releaseMembers(job: DownloadJob, release: TrackerRelease | null | undefined) {
    const listed = (pin: string) =>
      !release!.groupReleaseMbids || release!.groupReleaseMbids.includes(String(pin).toLowerCase());
    const pinnedElsewhere = (entry: DownloadJob) =>
      entry.releaseMbid && entry.releaseMbid !== release!.releaseMbid && listed(entry.releaseMbid);
    const ownerActive = (entry: DownloadJob) =>
      isPlaylistOwnerActive(entry.playlistId || entry.playlistType);
    const fits = (entry: DownloadJob) =>
      entry.albumMbid === job.albumMbid && searchesByRelease(entry) && !pinnedElsewhere(entry);
    const joins = (entry: DownloadJob) =>
      entry.status === "pending" &&
      fits(entry) &&
      (job.upgradeForJobId
        ? Boolean(entry.upgradeForJobId) && ownerActive(entry)
        : (entry.requestGroupId || null) === (job.requestGroupId || null) &&
          !entry.upgradeForJobId &&
          !this.startsWithQuickSearch(entry));
    const none = { members: [], places: new Map<number, string>() };
    if (!release || !fits(job) || !isAlbumGrabSourceConfigured(job)) return none;
    if (job.upgradeForJobId && !ownerActive(job)) return none;
    const candidates =
      job.requestGroupId || job.upgradeForJobId
        ? this.getAll().filter((entry) => entry.id === job.id || joins(entry))
        : [job];
    const places = mapRequest(release, candidates).wanted;
    const ids = [...places.values()];
    if (!ids.includes(job.id)) return none;
    return {
      members: [job.id, ...ids.filter((id) => id !== job.id)].map((id) => this.jobs.get(id)!),
      places,
    };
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

  // `release` is the manifest the job just resolved to, or null when it
  // resolved to none. A track that can search by release is never queued
  // without it, so no caller skips the one place that chooses a release.
  enqueueDownloadPipeline(jobId: string, { release }: { release?: TrackerRelease | null } = {}) {
    if (getShareDownload(jobId)) {
      const job = this.jobs.get(jobId);
      if (!job || job.status !== "pending" || this.isSlskdDispatched(jobId)) return false;
      const payload: PipelinePayload = {
        ...buildPipelinePayload(job),
        source: "share",
        manualSelection: true,
      };
      if (!isPipelinePayloadActive(payload)) return false;
      this.enqueuePipeline(payload);
      this.markSlskdDispatched(jobId);
      return true;
    }
    if (!isAnyDownloadSourceConfigured()) return false;
    const job = this.jobs.get(jobId);
    if (!job) return false;
    const activeGrab = job.albumGrabAttempted ? this._activeAlbumGrab(jobId) : null;
    if (activeGrab && ["pending", "downloading"].includes(job.status)) {
      const { albumGroupJobIds, downloadAttemptId } = activeGrab.payload;
      recordAlbumGrabQueued(
        activeGrab.payload,
        albumGroupJobIds
          .map((id) => this.jobs.get(id))
          .filter((member): member is DownloadJob => Boolean(member)),
      );
      for (const memberId of albumGroupJobIds) {
        if (
          this.jobs.get(memberId)?.status === "pending" &&
          getActiveDownloadAttemptId(memberId) === downloadAttemptId
        ) {
          this.setDownloading(memberId);
        }
      }
      if (jobId === activeGrab.payload.jobId) this.markSlskdDispatched(jobId);
      return true;
    }
    if (job.status !== "pending" || this.isSlskdDispatched(jobId)) return false;
    const quick = this.startsWithQuickSearch(job);
    if (release === undefined && !quick && this.canSearchByRelease(job)) {
      throw new Error(
        "A track that can search by release is queued only with the release it resolved to",
      );
    }
    const payload: PipelinePayload = buildPipelinePayload(job);
    if (!isPipelinePayloadActive(payload)) return false;
    const { members, places } = quick
      ? { members: [], places: new Map<number, string>() }
      : this._releaseMembers(job, release);
    if (quick) {
      payload.quickSearch = true;
      payload.allowedSources = this.quickSearchSourcesDue(job);
      this.setDownloading(jobId);
    } else if (members.length > 0) {
      this._holdForRelease(payload, members, places, release!);
    } else if (release !== undefined) {
      this._noteTrackSearch(job, release);
    }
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
    this.markSlskdDispatched(jobId);
    if (payload.albumGrab === true) recordAlbumGrabQueued(payload, members);
    return true;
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
    const albumMbid = this.jobs.get(payload.jobId)?.albumMbid;
    if (order === undefined || !albumMbid) return false;
    return this.getAll().some(
      (job) =>
        job.upgradeForJobId &&
        job.albumMbid === albumMbid &&
        ["pending", "downloading"].includes(job.status) &&
        (upgradeAttemptOrder.get(getActiveDownloadAttemptId(job.id)) ?? Infinity) < order,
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
    const job = this.jobs.get(payload.jobId);
    if (!job || !["pending", "downloading"].includes(job.status)) return null;
    const { members, places } = this._releaseMembers(job, release);
    if (members.length === 0) {
      this._noteTrackSearch(job, release);
      return null;
    }
    const attempt = { ...payload };
    this._holdForRelease(attempt, members, places, release!);
    recordAlbumGrabQueued(attempt, members);
    return attempt;
  }

  enqueueManualSelection(jobId: string, selection: ManualSelection) {
    const job = this.jobs.get(jobId);
    if (!job || job.status !== "failed" || job.upgradeForJobId) return false;
    const payload = buildManualPayload(job, selection);
    if (!this.setPending(jobId, "Manual download queued", { asRetryCycle: false })) return false;
    // Reserve the job before publishing it so automatic dispatch cannot claim it
    // during the queue handoff.
    this.markSlskdDispatched(jobId);
    try {
      this.enqueuePipeline(payload);
      return true;
    } catch {
      // Preserve the manual workflow on failure: the result session remains
      // available and the job cannot fall through to automatic selection.
      this.setFailed(jobId, "Manual download could not be queued");
      return false;
    }
  }

  enqueueManualReplacementSelection(jobId: string, selection: ManualSelection) {
    const sourceJob = this.jobs.get(jobId);
    if (sourceJob?.status !== "done") return false;
    const replacementJobId = this.addReplacementSearchJob(sourceJob);
    if (!replacementJobId) return false;
    const payload = buildManualPayload(this.jobs.get(replacementJobId)!, selection);
    this.markSlskdDispatched(replacementJobId);
    try {
      this.enqueuePipeline(payload);
      return true;
    } catch {
      this.removeJob(replacementJobId);
      return false;
    }
  }

  _emptyStats(): TrackerStats {
    return {
      total: 0,
      pending: 0,
      downloading: 0,
      blocked: 0,
      done: 0,
      failed: 0,
      cancel_requested: 0,
      cancelled: 0,
      saved: 0,
    };
  }

  _cloneStats(stats: Partial<TrackerStats> | null | undefined) {
    return {
      total: Number(stats?.total || 0),
      pending: Number(stats?.pending || 0),
      downloading: Number(stats?.downloading || 0),
      blocked: Number(stats?.blocked || 0),
      done: Number(stats?.done || 0),
      failed: Number(stats?.failed || 0),
      cancel_requested: Number(stats?.cancel_requested || 0),
      cancelled: Number(stats?.cancelled || 0),
      saved: Number(stats?.saved || 0),
    };
  }

  _getOrCreatePlaylistStats(playlistType: string | null | undefined) {
    const key = String(playlistType || "");
    let stats = this.statsByPlaylistType.get(key);
    if (!stats) {
      stats = this._emptyStats();
      this.statsByPlaylistType.set(key, stats);
    }
    return stats;
  }

  _applyStatusDelta(
    playlistType: string | null | undefined,
    fromStatus: JobStatus | null,
    toStatus: JobStatus | null,
  ) {
    if (playlistType) {
      const stats = this._getOrCreatePlaylistStats(playlistType);
      if (fromStatus && stats[fromStatus] > 0) {
        stats[fromStatus] -= 1;
        stats.total = Math.max(0, stats.total - 1);
      }
      if (toStatus) {
        stats[toStatus] = (stats[toStatus] || 0) + 1;
        stats.total += 1;
      }
      if (stats.total <= 0) {
        this.statsByPlaylistType.delete(String(playlistType));
      }
    }
    if (fromStatus && this.globalStats[fromStatus] > 0) {
      this.globalStats[fromStatus] -= 1;
      this.globalStats.total = Math.max(0, this.globalStats.total - 1);
    }
    if (toStatus) {
      this.globalStats[toStatus] = (this.globalStats[toStatus] || 0) + 1;
      this.globalStats.total += 1;
    }
  }

  _rebuildStatsByPlaylistType() {
    this.jobsByTrackName.clear();
    this.jobsByFinalPath.clear();
    this.upgradesBySource.clear();
    this.statsByPlaylistType.clear();
    this.globalStats = this._emptyStats();
    this.pendingFreshQueue = new Set();
    this.pendingRetryQueue = new Set();
    this.pendingSet = new Set();
    this.pendingRetrySet = new Set();
    for (const job of this.jobs.values()) {
      this._indexJob(job);
      this._applyStatusDelta(job.playlistType, null, job.status);
      if (job.status === "pending" && !job.manualReplacementSearch) {
        this.pendingFreshQueue.add(job.id);
        this.pendingSet.add(job.id);
      }
    }
  }

  _removeFromPendingQueues(id: string) {
    this.pendingFreshQueue.delete(id);
    this.pendingRetryQueue.delete(id);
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
    const rows = selectAllStmt.all();
    const queued = this._queuedSteps();
    this.slskdDispatched = new Set([...this.slskdDispatched, ...queued.leaders]);
    for (const row of rows) {
      const job = rowToJob(row);
      if (
        ((job.status === "downloading" && !queued.held.has(job.id)) ||
          job.status === "cancel_requested") &&
        (process.env.AURRAL_BACKGROUND_WORKER_GROUP === "downloads" ||
          process.env.NODE_ENV === "test" ||
          process.env.AURRAL_TEST_SERVER === "1")
      ) {
        if (this._isInterruptedCancellation(job)) {
          job.status = "cancelled";
          job.completedAt = Date.now();
        } else {
          job.status = "pending";
        }
        job.startedAt = null;
        job.stagingPath = null;
        updateStmt.run(
          job.status,
          job.stagingPath,
          job.finalPath,
          job.externalPath ?? null,
          job.error,
          job.startedAt,
          job.completedAt,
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
          job.qualityTier ?? null,
          job.qualityFormat ?? null,
          job.qualityBitrateKbps ?? null,
          job.qualitySampleRate ?? null,
          job.qualityBitDepth ?? null,
          job.qualityCheckedAt ?? null,
          job.qualityUpgradeCheckedAt ?? null,
          job.upgradeForJobId ?? null,
          job.manualReplacementSearch ? 1 : 0,
          job.reusedLibraryFile ? 1 : 0,
          job.cause?.kind ?? null,
          job.cause?.playlistId ?? null,
          job.id,
        );
      }
      this.jobs.set(job.id, job);
      if (ENDED_STATUSES.has(job.status)) this._dropHeldForReview(job);
    }
    if (
      process.env.AURRAL_BACKGROUND_WORKER_GROUP === "downloads" ||
      process.env.NODE_ENV === "test" ||
      process.env.AURRAL_TEST_SERVER === "1"
    ) {
      for (const job of this.jobs.values()) {
        if (job.status === "pending" && job.upgradeForJobId && !job.manualReplacementSearch) {
          this.removeJob(job.id);
        }
      }
    }
    this._rebuildStatsByPlaylistType();
  }

  _insert(job: DownloadJob) {
    const createdAt = job.createdAt ?? Date.now();
    job.createdAt = createdAt;
    insertStmt.run(
      job.id,
      job.artistName,
      job.trackName,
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
      job.playlistId || job.playlistType,
      job.playlistGeneration ?? 0,
      job.playlistType || job.playlistId,
      job.requestGroupId ?? null,
      job.status,
      job.stagingPath ?? null,
      job.finalPath ?? null,
      job.externalPath ?? null,
      job.error ?? null,
      job.startedAt ?? null,
      job.completedAt ?? null,
      createdAt,
      job.qualityTier ?? null,
      job.qualityFormat ?? null,
      job.qualityBitrateKbps ?? null,
      job.qualitySampleRate ?? null,
      job.qualityBitDepth ?? null,
      job.qualityCheckedAt ?? null,
      job.qualityUpgradeCheckedAt ?? null,
      job.upgradeForJobId ?? null,
      job.manualReplacementSearch ? 1 : 0,
      job.requestKind === "album" ? "album" : "track",
      job.reusedLibraryFile ? 1 : 0,
      job.startedByPlaylist ?? null,
      job.cause?.kind ?? null,
      job.cause?.playlistId ?? null,
    );
    this._touchRevision();
  }

  _update(job: DownloadJob) {
    this._store(job);
    recordAlbumTrackState(job);
    this._touchRevision();
  }

  _store(job: DownloadJob) {
    updateStmt.run(
      job.status,
      job.stagingPath ?? null,
      job.finalPath ?? null,
      job.externalPath ?? null,
      job.error ?? null,
      job.startedAt ?? null,
      job.completedAt ?? null,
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
      job.qualityTier ?? null,
      job.qualityFormat ?? null,
      job.qualityBitrateKbps ?? null,
      job.qualitySampleRate ?? null,
      job.qualityBitDepth ?? null,
      job.qualityCheckedAt ?? null,
      job.qualityUpgradeCheckedAt ?? null,
      job.upgradeForJobId ?? null,
      job.manualReplacementSearch ? 1 : 0,
      job.reusedLibraryFile ? 1 : 0,
      job.cause?.kind ?? null,
      job.cause?.playlistId ?? null,
      job.id,
    );
    if (ENDED_STATUSES.has(job.status)) this._dropHeldForReview(job);
  }

  addJob(
    track: DownloadTrackInput | null | undefined,
    playlistType: string,
    options: AddJobOptions = {},
  ) {
    const id = randomUUID();
    const artistName = String(track?.artistName || "").trim();
    const trackName = String(track?.trackName || "").trim();
    if (!artistName || !trackName) {
      return null;
    }
    const playlistId = options?.playlistId || playlistType;
    const job: DownloadJob = {
      id,
      artistName,
      trackName,
      albumName: track?.albumName ? String(track.albumName).trim() : null,
      reason: track?.reason ? String(track.reason).trim() : null,
      artistMbid: track?.artistMbid ? String(track.artistMbid).trim() : null,
      albumMbid: track?.albumMbid ? String(track.albumMbid).trim() : null,
      releaseMbid: track?.releaseMbid ? String(track.releaseMbid).trim() || null : null,
      trackMbid: track?.trackMbid ? String(track.trackMbid).trim() : null,
      releaseYear: track?.releaseYear ? String(track.releaseYear).trim() : null,
      durationMs:
        track?.durationMs != null && Number.isFinite(Number(track.durationMs))
          ? Math.max(0, Math.round(Number(track.durationMs)))
          : null,
      trackNumber: normalizePositiveInteger(track?.trackNumber),
      discNumber: normalizePositiveInteger(track?.discNumber),
      albumTrackCount: normalizePositiveInteger(track?.albumTrackCount),
      albumTrackTitles: normalizeStringList(track?.albumTrackTitles),
      artistAliases: normalizeStringList(track?.artistAliases),
      playlistId,
      playlistGeneration: Number.isInteger(options?.playlistGeneration)
        ? options.playlistGeneration!
        : getPlaylistDownloadGeneration(playlistId),
      playlistType,
      requestGroupId: track?.requestGroupId ? String(track.requestGroupId).trim() || null : null,
      requestKind: options?.requestKind === "album" ? "album" : "track",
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
    this._insert(job);
    this.jobs.set(id, job);
    this._indexJob(job);
    this._applyStatusDelta(playlistType, null, job.status);
    if (job.status !== "pending") return id;
    this.pendingFreshQueue.add(id);
    this.pendingSet.add(id);
    this.pendingRetrySet.delete(id);
    this._announcePendingWork();
    return id;
  }

  ensureLibraryTrackJob(track: DownloadTrackInput, finalPath: string | null | undefined) {
    const sourcePath = String(finalPath || "").trim();
    if (!sourcePath) return null;
    const resolvedPath = path.resolve(sourcePath);
    const existing = this.getDoneByFinalPath(resolvedPath).find((job) => !job.upgradeForJobId);
    if (existing) return existing;

    const id = this.addJob(
      { ...track, reason: track?.reason || "Aurral library track" },
      "library",
      { playlistId: "library" },
    );
    if (!id || !this.setDone(id, resolvedPath, track?.albumName)) return null;
    return this.jobs.get(id) || null;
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
    for (const source of this.jobsByFinalPath.get(path.resolve(sourceJob.finalPath)) ?? []) {
      for (const upgrade of this.upgradesBySource.get(source.id) ?? []) {
        if (["pending", "downloading", "blocked"].includes(upgrade.status)) return upgrade;
      }
    }
    return null;
  }

  addUpgradeJob(sourceJob: DownloadJob | null | undefined) {
    if (!sourceJob?.id || sourceJob.status !== "done") return null;
    if (this.findActiveUpgradeJob(sourceJob)) return null;
    const playlistId = sourceJob.playlistId || sourceJob.playlistType;
    const id = this.addJob(sourceJob, "quality-upgrade", {
      playlistId,
      playlistGeneration: sourceJob.playlistGeneration,
    });
    const job = this.jobs.get(id!)!;
    job.upgradeForJobId = sourceJob.id;
    this._indexJob(job);
    job.deniedRemoteSources = [...(sourceJob.deniedRemoteSources ?? [])];
    this._update(job);
    updateDeniedSourcesStmt.run(JSON.stringify(job.deniedRemoteSources), id);
    return id;
  }

  queueFirst(ids: string[]) {
    const first = ids.filter((id) => this.pendingSet.has(id));
    this.pendingFreshQueue = new Set([...first, ...this.pendingFreshQueue]);
  }

  addReplacementSearchJob(sourceJob: DownloadJob | null | undefined) {
    if (!sourceJob?.id || sourceJob.status !== "done") return null;
    if (this.findActiveUpgradeJob(sourceJob)) return null;
    const playlistId = sourceJob.playlistId || sourceJob.playlistType;
    const id = this.addJob(sourceJob, "quality-upgrade", {
      playlistId,
      playlistGeneration: getPlaylistDownloadGeneration(playlistId),
    });
    const job = this.jobs.get(id!)!;
    job.upgradeForJobId = sourceJob.id;
    this._indexJob(job);
    job.manualReplacementSearch = true;
    this.pendingSet.delete(job.id);
    this.pendingRetrySet.delete(job.id);
    this._removeFromPendingQueues(job.id);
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
    }
  }

  updateQuality(id: string, quality: QualityUpdate = {}) {
    const job = this.jobs.get(id);
    if (!job) return false;
    this._applyQuality(job, quality);
    this._store(job);
    this._touchRevision();
    return true;
  }

  markQualityUpgradeChecked(id: string, checkedAt = Date.now()) {
    const job = this.jobs.get(id);
    if (!job) return false;
    job.qualityUpgradeCheckedAt = checkedAt;
    this._store(job);
    this._touchRevision();
    return true;
  }

  // Every job on the replaced file takes the upgrade's download details
  // without touching Activity, which keeps the original download's record.
  replaceFinalPath(
    sourcePath: string,
    finalPath: string,
    quality: QualityUpdate | null | undefined,
    upgradeJobId: string,
  ) {
    const upgrade = this.jobs.get(upgradeJobId);
    const hasUpgradeMetadata = Boolean(
      upgrade && DOWNLOAD_METADATA_KEYS.some((key) => upgrade[key] != null),
    );
    const changed = [];
    for (const job of this.jobs.values()) {
      if (job.status !== "done" || job.finalPath !== sourcePath) continue;
      this._setFinalPath(job, finalPath);
      job.externalPath = null;
      job.qualityTier = quality?.tier || null;
      job.qualityFormat = quality?.format || null;
      job.qualityBitrateKbps = quality?.bitrateKbps ?? null;
      job.qualitySampleRate = quality?.sampleRate ?? null;
      job.qualityBitDepth = quality?.bitDepth ?? null;
      job.qualityCheckedAt = Date.now();
      job.qualityUpgradeCheckedAt = Date.now();
      this._store(job);
      if (hasUpgradeMetadata && upgrade) {
        for (const key of DOWNLOAD_METADATA_KEYS) job[key] = upgrade[key] ?? null;
        job.downloadClientId = null;
        updateDownloadMetaStmt.run(
          ...DOWNLOAD_METADATA_KEYS.map((key) => job[key] ?? null),
          job.id,
        );
      }
      changed.push(job);
    }
    if (changed.length > 0) this._touchRevision();
    return changed;
  }

  updateFinalPath(id: string, finalPath: string) {
    const job = this.jobs.get(id);
    if (!job || job.status !== "done") return false;
    this._setFinalPath(job, finalPath);
    this._update(job);
    return true;
  }

  // artist_name and track_name are not in updateStmt, because only an edit of
  // an existing row changes them.
  setTrackNames(
    id: string,
    { artistName, trackName }: { artistName?: unknown; trackName?: unknown } = {},
  ) {
    const job = this.jobs.get(id);
    if (!job) return false;
    const nextArtist = artistName === undefined ? job.artistName : String(artistName).trim();
    const nextTrack = trackName === undefined ? job.trackName : String(trackName).trim();
    if (nextArtist === job.artistName && nextTrack === job.trackName) return false;
    job.artistName = nextArtist;
    job.trackName = nextTrack;
    setTrackNamesStmt.run(nextArtist, nextTrack, id);
    this._touchRevision();
    return true;
  }

  updateMetadata(id: string, metadata: Partial<DownloadTrackInput> = {}) {
    const job = this.jobs.get(id);
    if (!job || !metadata || typeof metadata !== "object") return false;
    let changed = false;
    const assignString = (key: TextMetadataKey) => {
      if (!(key in metadata)) return;
      const nextValue = metadata[key] ? String(metadata[key]).trim() || null : null;
      if (job[key] !== nextValue) {
        job[key] = nextValue;
        changed = true;
      }
    };
    assignString("albumName");
    assignString("reason");
    assignString("artistMbid");
    assignString("albumMbid");
    assignString("releaseMbid");
    assignString("trackMbid");
    assignString("releaseYear");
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
    if ("artistAliases" in metadata) {
      const nextAliases = normalizeStringList(metadata.artistAliases);
      const previousSerialized = JSON.stringify(job.artistAliases || []);
      const nextSerialized = JSON.stringify(nextAliases);
      if (previousSerialized !== nextSerialized) {
        job.artistAliases = nextAliases;
        changed = true;
      }
    }
    for (const key of ["trackNumber", "discNumber"] as const) {
      if (!(key in metadata)) continue;
      const next = normalizePositiveInteger(metadata[key]);
      if (job[key] !== next) {
        job[key] = next;
        changed = true;
      }
    }
    if ("albumTrackCount" in metadata) {
      const nextTrackCount = normalizePositiveInteger(metadata.albumTrackCount);
      if (job.albumTrackCount !== nextTrackCount) {
        job.albumTrackCount = nextTrackCount;
        changed = true;
      }
    }
    if ("albumTrackTitles" in metadata) {
      const nextTitles = normalizeStringList(metadata.albumTrackTitles);
      const previousSerialized = JSON.stringify(job.albumTrackTitles || []);
      const nextSerialized = JSON.stringify(nextTitles);
      if (previousSerialized !== nextSerialized) {
        job.albumTrackTitles = nextTitles;
        changed = true;
      }
    }
    if (changed) {
      this._update(job);
    }
    return changed;
  }

  getJob(id: string | null | undefined) {
    return this.jobs.get(id!) || null;
  }

  getJobs(ids: string[]) {
    return new Map(ids.flatMap((id) => this.jobs.get(id) ?? []).map((job) => [job.id, job]));
  }

  removeJob(id: string) {
    const job = this.jobs.get(id);
    if (!job) return false;
    discardReviewFiles([job]);
    cancelDownloadJob(id);
    this.clearSlskdPipelineState(id);
    this.jobs.delete(id);
    const key = trackNameKey(job.trackName);
    const sameName = this.jobsByTrackName.get(key);
    sameName?.delete(job);
    if (sameName?.size === 0) this.jobsByTrackName.delete(key);
    this._unindexFinalPath(job);
    const sourceId = job.upgradeForJobId;
    const upgrades = sourceId ? this.upgradesBySource.get(sourceId) : undefined;
    upgrades?.delete(job);
    if (sourceId && upgrades?.size === 0) this.upgradesBySource.delete(sourceId);
    this.pendingSet.delete(id);
    this.pendingRetrySet.delete(id);
    this._removeFromPendingQueues(id);
    this._applyStatusDelta(job.playlistType, job.status, null);
    deleteStmt.run(id);
    this._touchRevision();
    return true;
  }

  _pickPendingFromQueue(queue: Set<string>, lastPlaylistType: string | null = null) {
    let fallback: DownloadJob | null = null;
    for (const nextId of queue) {
      if (!this.pendingSet.has(nextId)) {
        continue;
      }
      const job = this.jobs.get(nextId);
      if (!job || job.status !== "pending") {
        continue;
      }
      if (lastPlaylistType && String(job.playlistType || "") === String(lastPlaylistType || "")) {
        fallback ??= job;
        continue;
      }
      return job;
    }
    return fallback;
  }

  getNextPending(lastPlaylistType: string | null = null) {
    return this.getNextPendingMatching(() => true, lastPlaylistType);
  }

  _shouldSkipForWorker(job: DownloadJob | undefined) {
    return job?.status === "pending" && this.isSlskdDispatched(job.id);
  }

  getNextPendingMatching(
    predicate: ((job: DownloadJob) => boolean) | null = null,
    lastPlaylistType: string | null = null,
  ) {
    const accepts = typeof predicate === "function" ? predicate : () => true;
    const canProcess = (job: DownloadJob | null | undefined) =>
      job &&
      job.status === "pending" &&
      !this._shouldSkipForWorker(job) &&
      isPipelinePayloadActive({
        jobId: job.id,
        playlistId: job.playlistId || job.playlistType,
        playlistGeneration: job.playlistGeneration,
      }) &&
      accepts(job);
    const alternate =
      lastPlaylistType &&
      this.statsByPlaylistType.get(lastPlaylistType)?.pending !== this.globalStats.pending
        ? lastPlaylistType
        : null;
    const nextFresh = this._pickPendingFromQueue(this.pendingFreshQueue, alternate);
    if (canProcess(nextFresh)) return nextFresh;
    const nextRetry = this._pickPendingFromQueue(this.pendingRetryQueue, alternate);
    if (canProcess(nextRetry)) return nextRetry;
    if (this.pendingSet.size > 0) {
      for (const id of this.pendingSet) {
        const job = this.jobs.get(id);
        if (canProcess(job)) return job;
      }
    }
    return null;
  }

  peekPending(limit = 10) {
    const max =
      Number.isFinite(Number(limit)) && Number(limit) > 0 ? Math.floor(Number(limit)) : 10;
    const jobs = [];
    for (const queue of [this.pendingFreshQueue, this.pendingRetryQueue]) {
      for (const id of queue) {
        if (jobs.length >= max) return jobs;
        if (!this.pendingSet.has(id)) continue;
        const job = this.jobs.get(id);
        if (!job || job.status !== "pending") continue;
        jobs.push(job);
      }
    }
    return jobs;
  }

  setDownloading(id: string, stagingPath: string | null = null) {
    const job = this.jobs.get(id);
    if (!job || this._isCancelledAlbumJob(job)) return false;
    const previousStatus = job.status;
    this.pendingSet.delete(id);
    this.pendingRetrySet.delete(id);
    this._removeFromPendingQueues(id);
    job.status = "downloading";
    job.startedAt = Date.now();
    if (stagingPath) {
      job.stagingPath = stagingPath;
    }
    this._update(job);
    this._applyStatusDelta(job.playlistType, previousStatus, job.status);
    return true;
  }

  setPending(id: string, error: string | Error | null = null, options: PendingOptions = {}) {
    const job = this.jobs.get(id);
    if (!job || this._isCancelledAlbumJob(job)) return false;
    const previousStatus = job.status;
    const asRetryCycle = options?.asRetryCycle === true;
    if (asRetryCycle) this.setAlbumGrabAttempted(id, false);
    if (ENDED_STATUSES.has(previousStatus)) this._setQuickSearchedSources(job, []);
    this.clearSlskdPipelineState(id);
    job.status = "pending";
    job.startedAt = null;
    job.completedAt = null;
    job.stagingPath = null;
    this._setFinalPath(job, null);
    job.reusedLibraryFile = false;
    job.retryCycle = asRetryCycle;
    job.error = typeof error === "string" ? error : (error && error.message) || null;
    if (options.cause) job.cause = options.cause;
    this._update(job);
    this._applyStatusDelta(job.playlistType, previousStatus, job.status);
    this.pendingSet.add(id);
    this._removeFromPendingQueues(id);
    if (asRetryCycle) {
      this.pendingRetrySet.add(id);
      this.pendingRetryQueue.add(id);
    } else {
      this.pendingRetrySet.delete(id);
      this.pendingFreshQueue.add(id);
    }
    this._announcePendingWork();
    return true;
  }

  deferPendingToBack(
    id: string,
    error: string | Error | null = null,
    options: { keepRetryTier?: boolean } = {},
  ) {
    const job = this.jobs.get(id);
    if (!job || job.status !== "pending" || this._isCancelledAlbumJob(job)) return false;
    const keepRetryTier = options?.keepRetryTier === true;
    const currentlyRetryTier = this.pendingRetrySet.has(id);
    const moveToRetryTier = keepRetryTier ? currentlyRetryTier : false;
    job.error = typeof error === "string" ? error : (error && error.message) || null;
    this._update(job);
    this._removeFromPendingQueues(id);
    this.pendingSet.add(id);
    if (moveToRetryTier) {
      this.pendingRetrySet.add(id);
      this.pendingRetryQueue.add(id);
    } else {
      this.pendingRetrySet.delete(id);
      this.pendingFreshQueue.add(id);
    }
    return true;
  }

  _isCancelledAlbumJob(job: DownloadJob) {
    return Boolean(job?.requestGroupId) && isDownloadJobCancelled(job.id);
  }

  _isInterruptedCancellation(job: DownloadJob) {
    return job.status === "cancel_requested" || this._isCancelledAlbumJob(job);
  }

  setCancelRequested(id: string) {
    const job = this.jobs.get(id);
    if (!job || job.status !== "downloading") return false;
    job.status = "cancel_requested";
    this._update(job);
    this._applyStatusDelta(job.playlistType, "downloading", job.status);
    return true;
  }

  setCancelled(id: string) {
    const job = this.jobs.get(id);
    if (!job || !["pending", "downloading", "cancel_requested"].includes(job.status)) {
      return false;
    }
    const previousStatus = job.status;
    this.clearSlskdPipelineState(id, { clearDownloadMetadata: false });
    this.pendingSet.delete(id);
    this.pendingRetrySet.delete(id);
    this._removeFromPendingQueues(id);
    job.status = "cancelled";
    job.retryCycle = false;
    job.startedAt = null;
    job.stagingPath = null;
    job.completedAt = Date.now();
    this._update(job);
    this._applyStatusDelta(job.playlistType, previousStatus, job.status);
    return true;
  }

  setDone(
    id: string,
    finalPath: string,
    albumName: string | null | undefined = null,
    externalPath: string | null = null,
    { reusedLibraryFile, quality }: { reusedLibraryFile?: boolean; quality?: QualityUpdate } = {},
  ) {
    const job = this.jobs.get(id);
    if (!job || this._isCancelledAlbumJob(job)) return false;
    const previousStatus = job.status;
    this.clearSlskdPipelineState(id, { clearDownloadMetadata: false });
    this.pendingSet.delete(id);
    this.pendingRetrySet.delete(id);
    this._removeFromPendingQueues(id);
    job.status = "done";
    job.retryCycle = false;
    job.error = null;
    job.completedAt = Date.now();
    this._setAlbumGrabFailures(job, 0);
    this._setFinalPath(job, finalPath);
    job.externalPath = externalPath ?? null;
    if (reusedLibraryFile !== undefined) job.reusedLibraryFile = reusedLibraryFile === true;
    if (quality) this._applyQuality(job, quality);
    const safeAlbum = String(albumName || "").trim();
    if (safeAlbum) {
      job.albumName = safeAlbum;
    } else if (!job.albumName) {
      job.albumName = null;
    }
    this._update(job);
    this._applyStatusDelta(job.playlistType, previousStatus, job.status);
    return true;
  }

  setSaved(id: string) {
    const job = this.jobs.get(id);
    if (!job || job.status !== "pending") return false;
    this.pendingSet.delete(id);
    this.pendingRetrySet.delete(id);
    this._removeFromPendingQueues(id);
    job.status = "saved";
    this._update(job);
    this._applyStatusDelta(job.playlistType, "pending", "saved");
    return true;
  }

  setFailed(id: string, error: string | Error | null) {
    const job = this.jobs.get(id);
    if (!job || this._isCancelledAlbumJob(job)) return false;
    const previousStatus = job.status;
    this.clearSlskdPipelineState(id, { clearDownloadMetadata: false });
    this.pendingSet.delete(id);
    this.pendingRetrySet.delete(id);
    this._removeFromPendingQueues(id);
    job.status = "failed";
    job.retryCycle = false;
    job.completedAt = Date.now();
    this._setAlbumGrabFailures(job, 0);
    job.error = typeof error === "string" ? error : (error && error.message) || null;
    this._update(job);
    this._applyStatusDelta(job.playlistType, previousStatus, job.status);
    return true;
  }

  setBlocked(id: string, error: string | Error | null, stagingPath: string | null = null) {
    const job = this.jobs.get(id);
    if (!job || this._isCancelledAlbumJob(job)) return false;
    const previousStatus = job.status;
    this.clearSlskdPipelineState(id, { clearDownloadMetadata: false });
    this.pendingSet.delete(id);
    this.pendingRetrySet.delete(id);
    this._removeFromPendingQueues(id);
    job.status = "blocked";
    job.retryCycle = false;
    job.completedAt = Date.now();
    job.error = typeof error === "string" ? error : (error && error.message) || null;
    if (stagingPath) job.stagingPath = stagingPath;
    this._update(job);
    this._applyStatusDelta(job.playlistType, previousStatus, job.status);
    return true;
  }

  recordDeniedSource(
    id: string,
    source: string | null | undefined,
    key: string | null | undefined,
  ) {
    const job = this.jobs.get(id);
    if (!job) return false;
    const safeSource = String(source || "").trim();
    const safeKey = String(key || "").trim();
    if (!safeSource || !safeKey) return false;
    const sources = Array.isArray(job.deniedRemoteSources) ? [...job.deniedRemoteSources] : [];
    const duplicate = sources.some(
      (entry) => Array.isArray(entry) && entry[0] === safeSource && entry[1] === safeKey,
    );
    if (duplicate) return false;
    sources.push([safeSource, safeKey]);
    job.deniedRemoteSources = sources;
    updateDeniedSourcesStmt.run(JSON.stringify(sources), id);
    this._touchRevision();
    return true;
  }

  getByPlaylistType(playlistType: string, limit: number | null = null) {
    const jobs = [];
    const max =
      Number.isFinite(Number(limit)) && Number(limit) > 0 ? Math.floor(Number(limit)) : null;
    for (const job of this.jobs.values()) {
      if (job.playlistType === playlistType) {
        jobs.push(job);
        if (max != null && jobs.length >= max) {
          break;
        }
      }
    }
    if (max != null) {
      return jobs;
    }
    return sortByCreatedAt(jobs);
  }

  getByPlaylistId(playlistId: string) {
    const safePlaylistId = String(playlistId || "").trim();
    if (!safePlaylistId) return [];
    return sortByCreatedAt(
      [...this.jobs.values()].filter(
        (job) => job.playlistId === safePlaylistId || job.playlistType === safePlaylistId,
      ),
    );
  }

  getByStatus(status: JobStatus) {
    const jobs = [];
    for (const job of this.jobs.values()) {
      if (job.status === status) {
        jobs.push(job);
      }
    }
    return jobs;
  }

  resetDownloadingToPending() {
    let count = 0;
    const { held } = this._queuedSteps();
    for (const job of this.jobs.values()) {
      if (
        job.status === "cancel_requested" ||
        (job.status === "downloading" && this._isCancelledAlbumJob(job))
      ) {
        this.setCancelled(job.id);
        continue;
      }
      if (job.status === "downloading" && !held.has(job.id)) {
        const previousStatus = job.status;
        this.clearSlskdPipelineState(job.id);
        job.status = "pending";
        job.startedAt = null;
        job.stagingPath = null;
        this._update(job);
        this._applyStatusDelta(job.playlistType, previousStatus, job.status);
        this.pendingSet.add(job.id);
        this._removeFromPendingQueues(job.id);
        if (job.retryCycle === true) {
          this.pendingRetrySet.add(job.id);
          this.pendingRetryQueue.add(job.id);
        } else {
          this.pendingRetrySet.delete(job.id);
          this.pendingFreshQueue.add(job.id);
        }
        count++;
      }
    }
    return count;
  }

  getActiveByPlaylistType(playlistType: string) {
    return sortByCreatedAt(
      [...this.jobs.values()].filter(
        (job) =>
          job.playlistType === playlistType &&
          (job.status === "pending" || job.status === "downloading"),
      ),
    );
  }

  getByAlbumMbid(matches: (albumMbid: string) => boolean) {
    return sortByCreatedAt(
      [...this.jobs.values()].filter((job) => job.albumMbid && matches(job.albumMbid)),
    );
  }

  hasActiveJobsForPlaylist(playlistType: string) {
    for (const job of this.jobs.values()) {
      if (job.playlistType !== playlistType) continue;
      if (job.status === "pending" || job.status === "downloading") {
        return true;
      }
    }
    return false;
  }

  getAll() {
    return sortByCreatedAt(Array.from(this.jobs.values()));
  }

  isRequestGroupDone(requestGroupId: string) {
    const statuses = requestGroupStatusesStmt
      .all(requestGroupId)
      .map(({ status }) => status)
      .filter((status) => status !== "cancelled");
    return statuses.length > 0 && statuses.every((status) => status === "done");
  }

  hasPersistedJob(id: string | null | undefined) {
    return Boolean(liveJobStmt.get(id ?? null));
  }

  _indexJob(job: DownloadJob) {
    const key = trackNameKey(job.trackName);
    const sameName = this.jobsByTrackName.get(key);
    if (sameName) sameName.add(job);
    else this.jobsByTrackName.set(key, new Set([job]));
    this._indexFinalPath(job);
    if (!job.upgradeForJobId) return;
    const upgrades = this.upgradesBySource.get(job.upgradeForJobId);
    if (upgrades) upgrades.add(job);
    else this.upgradesBySource.set(job.upgradeForJobId, new Set([job]));
  }

  _unindexFinalPath(job: DownloadJob) {
    if (!job.finalPath) return;
    const pathKey = path.resolve(job.finalPath);
    const sameFile = this.jobsByFinalPath.get(pathKey);
    sameFile?.delete(job);
    if (sameFile?.size === 0) this.jobsByFinalPath.delete(pathKey);
  }

  _indexFinalPath(job: DownloadJob) {
    if (!job.finalPath) return;
    const pathKey = path.resolve(job.finalPath);
    const sameFile = this.jobsByFinalPath.get(pathKey);
    if (sameFile) sameFile.add(job);
    else this.jobsByFinalPath.set(pathKey, new Set([job]));
  }

  _setFinalPath(job: DownloadJob, finalPath: string | null) {
    this._unindexFinalPath(job);
    job.finalPath = finalPath;
    this._indexFinalPath(job);
  }

  getActiveReuseJobsByTrackName(trackName: string | null | undefined) {
    return [...(this.jobsByTrackName.get(trackNameKey(trackName)) ?? [])].filter(isActiveReuseJob);
  }

  getDoneByTrackName(trackName: string | null | undefined) {
    return [...(this.jobsByTrackName.get(trackNameKey(trackName)) ?? [])].filter(
      (job) => job.status === "done",
    );
  }

  getDoneByFinalPath(finalPath: string) {
    return [...(this.jobsByFinalPath.get(path.resolve(finalPath)) ?? [])].filter(
      (job) => job.status === "done",
    );
  }

  getDoneWithFinalPath(limit = 500) {
    const max =
      Number.isFinite(Number(limit)) && Number(limit) > 0 ? Math.floor(Number(limit)) : 500;
    const jobs = [];
    for (const job of this.jobs.values()) {
      if (job?.status !== "done") {
        continue;
      }
      jobs.push(job);
      if (jobs.length >= max) break;
    }
    return jobs;
  }

  getStats() {
    return this._cloneStats(this.globalStats);
  }

  getStatsByPlaylistType(playlistTypes: string[] = []) {
    const statsByType: Record<string, TrackerStats> = {};
    if (Array.isArray(playlistTypes) && playlistTypes.length > 0) {
      for (const playlistType of playlistTypes) {
        statsByType[playlistType] = this._cloneStats(
          this.statsByPlaylistType.get(String(playlistType)) || this._emptyStats(),
        );
      }
      return statsByType;
    }
    for (const [playlistType, stats] of this.statsByPlaylistType.entries()) {
      statsByType[playlistType] = this._cloneStats(stats);
    }
    return statsByType;
  }

  getPlaylistTypeStats(playlistType: string) {
    return this._cloneStats(
      this.statsByPlaylistType.get(String(playlistType)) || this._emptyStats(),
    );
  }

  _deleteJobsWhere(
    matches: (job: DownloadJob, id: string) => boolean,
    { cleanPending = false }: { cleanPending?: boolean } = {},
  ) {
    const toDelete: string[] = [];
    for (const [id, job] of this.jobs.entries()) {
      if (matches(job, id)) {
        toDelete.push(id);
      }
    }
    discardReviewFiles(toDelete.map((id) => this.jobs.get(id)!));
    cancelDownloadJobs(toDelete);
    deleteJobRows(toDelete);
    for (const id of toDelete) {
      this.jobs.delete(id);
      if (cleanPending) {
        this.pendingSet.delete(id);
        this.pendingRetrySet.delete(id);
        this._removeFromPendingQueues(id);
      }
    }
    if (toDelete.length > 0) {
      this._rebuildStatsByPlaylistType();
      this._touchRevision();
    }
    return toDelete.length;
  }

  clearCompleted() {
    return this._deleteJobsWhere(
      (job) =>
        (job.status === "done" || job.status === "failed") &&
        !(job.status === "done" && this.findActiveUpgradeJob(job)),
    );
  }

  clearByPlaylistId(playlistId: string) {
    const safePlaylistId = String(playlistId || "").trim();
    if (!safePlaylistId) return 0;
    return this._deleteJobsWhere(
      (job) => job.playlistId === safePlaylistId || job.playlistType === safePlaylistId,
    );
  }

  clearPendingByPlaylistType(playlistType: string) {
    return this._deleteJobsWhere(
      (job) => job.playlistType === playlistType && job.status === "pending",
      { cleanPending: true },
    );
  }

  clearAll() {
    const count = this.jobs.size;
    discardReviewFiles([...this.jobs.values()]);
    this.jobs.clear();
    this.jobsByTrackName.clear();
    this.jobsByFinalPath.clear();
    this.upgradesBySource.clear();
    this.statsByPlaylistType.clear();
    this.globalStats = this._emptyStats();
    this.pendingFreshQueue = new Set();
    this.pendingRetryQueue = new Set();
    this.pendingSet = new Set();
    this.pendingRetrySet = new Set();
    deleteAllStmt.run();
    this._touchRevision();
    return count;
  }

  getRevision() {
    return this.revision;
  }
}

const liveJobs = (rows: DownloadJobsRow[]) => rows.map(rowToJob);
const liveJobsById = (rows: Pick<DownloadJobsRow, "id">[]) =>
  rows.length ? liveJobs(liveJobsByIdStmt.all(JSON.stringify(rows.map((row) => row.id)))) : [];
const emptyLiveStats = () => ({
  total: 0,
  pending: 0,
  downloading: 0,
  blocked: 0,
  done: 0,
  failed: 0,
});

const isAlbumMatcher = (value: unknown): value is (albumMbid: string) => boolean =>
  typeof value === "function";

const isLiveStatus = (status: string): status is keyof ReturnType<typeof emptyLiveStats> =>
  status in emptyLiveStats();

const isActiveReuseJob = (job: DownloadJob) =>
  job.playlistType !== "library" && (job.status === "pending" || job.status === "downloading");

function readTrackerFromDatabase(name: string, args: unknown[]): unknown {
  const [first, second] = args;
  if (name === "getJob") {
    const row = liveJobStmt.get(first ?? null);
    return row ? rowToJob(row) : null;
  }
  if (name === "getJobs") {
    const rows = liveJobsByIdStmt.all(JSON.stringify(unknownList(first).map(String)));
    return new Map(liveJobs(rows).map((job) => [job.id, job]));
  }
  if (name === "getAll") return liveJobs(selectAllStmt.all());
  if (name === "getActiveReuseJobsByTrackName") {
    const key = trackNameKey(first);
    return liveJobs([
      ...liveStatusJobsStmt.all("pending"),
      ...liveStatusJobsStmt.all("downloading"),
    ]).filter((job) => isActiveReuseJob(job) && trackNameKey(job.trackName) === key);
  }
  if (name === "getDoneByTrackName") {
    const key = trackNameKey(first);
    return liveJobsById(
      liveDoneNamesStmt.all(key).filter((row) => trackNameKey(row.track_name) === key),
    );
  }
  if (name === "getDoneByFinalPath") {
    const resolved = path.resolve(String(first));
    return liveJobsById(
      liveDonePathsStmt
        .all(path.basename(resolved))
        .filter((row) => row.final_path !== null && path.resolve(row.final_path) === resolved),
    );
  }
  if (name === "getByPlaylistType") {
    const limit = Number(second);
    const rows =
      Number.isFinite(limit) && limit > 0
        ? livePlaylistJobsLimitedStmt.all(first ?? null, Math.floor(limit))
        : livePlaylistJobsStmt.all(first ?? null);
    return liveJobs(rows);
  }
  if (name === "getByPlaylistId") {
    return liveJobs(livePlaylistIdJobsStmt.all(first ?? null, first ?? null));
  }
  if (name === "getByStatus") return liveJobs(liveStatusJobsStmt.all(first ?? null));
  if (name === "getDoneWithFinalPath") {
    const limit =
      Number.isFinite(Number(first)) && Number(first) > 0 ? Math.floor(Number(first)) : 500;
    return liveJobs(liveDoneWithPathStmt.all(limit));
  }
  if (name === "getNextPending") {
    const row = liveNextPendingStmt.get();
    return row ? rowToJob(row) : null;
  }
  if (name === "peekPending") {
    const limit =
      Number.isFinite(Number(first)) && Number(first) > 0 ? Math.floor(Number(first)) : 10;
    return liveJobs(livePendingStmt.all(limit));
  }
  if (name === "hasActiveJobsForPlaylist") {
    return !!liveActivePlaylistStmt.get(first ?? null);
  }
  if (name === "getActiveByPlaylistType")
    return liveJobs(liveActivePlaylistJobsStmt.all(first ?? null));
  if (name === "getByAlbumMbid") {
    const jobs: ReturnType<typeof rowToJob>[] = [];
    for (const row of liveAlbumJobsStmt.iterate()) {
      if (!isAlbumMatcher(first)) throw new TypeError("first is not a function");
      if (first(row.album_mbid)) jobs.push(rowToJob(row));
    }
    return sortByCreatedAt(jobs);
  }
  if (name === "getRevision") return persistedRevisionStmt.get()?.revision || 0;
  if (name === "getStats" || name === "getStatsByPlaylistType" || name === "getPlaylistTypeStats") {
    const byPlaylist: Partial<Record<string, ReturnType<typeof emptyLiveStats>>> = {};
    const totals = emptyLiveStats();
    for (const row of liveStatsStmt.all()) {
      const count = Number(row.count) || 0;
      const playlistStats = (byPlaylist[row.owner_type] ||= emptyLiveStats());
      if (isLiveStatus(row.status)) {
        playlistStats[row.status] += count;
        playlistStats.total += count;
        totals[row.status] += count;
        totals.total += count;
      }
    }
    if (name === "getStats") return totals;
    if (name === "getPlaylistTypeStats") return byPlaylist[String(first)] || emptyLiveStats();
    const ids = unknownList(first).map(String);
    if (ids.length === 0) return byPlaylist;
    return Object.fromEntries(ids.map((id) => [id, byPlaylist[id] || emptyLiveStats()]));
  }
  return undefined;
}

const LIVE_READ_METHODS = new Set([
  "getJob",
  "getJobs",
  "getAll",
  "getActiveReuseJobsByTrackName",
  "getDoneByTrackName",
  "getDoneByFinalPath",
  "getByPlaylistType",
  "getByPlaylistId",
  "getByStatus",
  "getDoneWithFinalPath",
  "getNextPending",
  "peekPending",
  "hasActiveJobsForPlaylist",
  "getActiveByPlaylistType",
  "getByAlbumMbid",
  "getRevision",
  "getStats",
  "getStatsByPlaylistType",
  "getPlaylistTypeStats",
]);

for (const name of Object.getOwnPropertyNames(DownloadTracker.prototype)) {
  if (name === "constructor" || name.startsWith("_")) continue;
  const original: unknown = Reflect.get(DownloadTracker.prototype, name);
  if (typeof original !== "function") continue;
  Reflect.set(
    DownloadTracker.prototype,
    name,
    function (this: DownloadTracker, ...args: unknown[]): unknown {
      if (
        LIVE_READ_METHODS.has(name) &&
        (process.env.AURRAL_LIVE_DOWNLOAD_READS === "1" ||
          (process.env.NODE_ENV !== "test" &&
            process.env.AURRAL_TEST_SERVER !== "1" &&
            process.env.AURRAL_BACKGROUND_WORKER_GROUP !== "downloads"))
      ) {
        return readTrackerFromDatabase(name, args);
      }
      this._ensureLoaded();
      this._refreshExternalChanges();
      const result: unknown = original.apply(this, args);
      return result;
    },
  );
}

export const downloadTracker = new DownloadTracker();
