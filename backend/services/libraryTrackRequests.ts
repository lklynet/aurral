import { db } from "../config/db-sqlite.ts";
import { dbOps } from "../db/helpers/index.ts";
import type { RequestUser } from "../middleware/requestUser.ts";
import { jobActionsFor } from "./downloadJobs/jobAccess.ts";
import { recordTrackJobQueued, requesterFromMetadata, stableId } from "./aurralHistoryService.ts";
import { clearTrackMonitoringExclusion } from "./monitoringStore.ts";
import {
  downloadTracker,
  JOB_STATUSES,
  type DownloadTrackInput,
  type JobCause,
} from "./downloadJobs/downloadTracker.ts";
import { asAppError } from "../../lib/errors.ts";
import { getLibraryTrackOwnership } from "./libraryQueryService.ts";
import { logger } from "./logger.ts";
import { keepInLibrary } from "./playlists/playlistLibrary.ts";
import { downloadWorker } from "./downloadJobs/downloadWorker.ts";
import { reuseTrackForPlaylist } from "./downloadJobs/fileReuse.ts";
import { libraryManager } from "./libraryManager.ts";

export function libraryDownloadIssues(
  user: RequestUser,
  issues = downloadTracker.getLibraryIssues(),
) {
  const history =
    user.role === "admin" || issues.length === 0
      ? null
      : dbOps.getAurralHistoryByIds(issues.map((row) => stableId("track_download", row.id)));
  return issues.map((row) => {
    const { canControl, canReview } = jobActionsFor(
      user,
      { id: row.id, playlistType: "library", playlistId: "library" },
      () =>
        requesterFromMetadata(history?.get(stableId("track_download", row.id))?.metadata)?.userId,
    );
    return {
      mbid: row.track_mbid,
      artistName: row.artist_name,
      trackName: row.track_name,
      albumMbid: row.album_mbid,
      albumName: row.album_name,
      status: row.status,
      jobId: (row.status === "blocked" ? canReview : canControl) ? row.id : null,
    };
  });
}

const libraryTrackStmt = db.prepare("SELECT 1 FROM library_tracks WHERE mbid = ? LIMIT 1");

const sameText = (left: unknown, right: unknown) =>
  String(left || "").toLocaleLowerCase() === String(right || "").toLocaleLowerCase();

const UNFINISHED_STATUSES = JOB_STATUSES.filter(
  (status) => status !== "done" && status !== "failed",
);

type QueueHistoryUser = Parameters<typeof recordTrackJobQueued>[1];

function jobMatchesAlbumScope(
  job: Pick<DownloadTrackInput, "albumMbid" | "albumName">,
  albumMbid: string | null | undefined,
  albumName: string | null | undefined,
) {
  const wantedMbid = String(albumMbid || "").trim();
  const wantedName = String(albumName || "").trim();
  if (wantedMbid) {
    if (job.albumMbid) return sameText(job.albumMbid, wantedMbid);
    return Boolean(wantedName) && Boolean(job.albumName) && sameText(job.albumName, wantedName);
  }
  if (wantedName) return Boolean(job.albumName) && sameText(job.albumName, wantedName);
  return true;
}

export function findQueuedLibraryTrackJob(
  {
    artistName,
    trackName,
    trackMbid = null,
    albumMbid = null,
    albumName = null,
  }: Pick<DownloadTrackInput, "artistName" | "trackName" | "trackMbid" | "albumMbid" | "albumName">,
  { includeCancelled = true } = {},
) {
  const match = downloadTracker.getPlaylistSummaries("library", UNFINISHED_STATUSES).find((job) => {
    if (!includeCancelled && job.status === "cancelled") return false;
    const sameTrack = trackMbid
      ? job.trackMbid === trackMbid
      : sameText(job.artistName, artistName) && sameText(job.trackName, trackName);
    return sameTrack && jobMatchesAlbumScope(job, albumMbid, albumName);
  });
  return match ? downloadTracker.getJob(match.id) : null;
}

async function tryMonitorExistingTrack(
  track: DownloadTrackInput,
  libraryTrackId: unknown,
  user: QueueHistoryUser,
) {
  const monitoredTrack = await libraryManager.monitorTrack({
    libraryTrackId,
    trackMbid: track.trackMbid,
    albumMbid: track.albumMbid,
    albumName: track.albumName,
  });
  if (!monitoredTrack) return null;
  for (const jobId of monitoredTrack.queuedJobIds) {
    recordTrackJobQueued(downloadTracker.getJob(jobId), user);
  }
  return {
    queued: monitoredTrack.queuedJobIds.length > 0,
    jobId: monitoredTrack.queuedJobIds[0] || null,
    monitored: true as const,
  };
}

async function enqueueNewLibraryTrackJob(
  track: DownloadTrackInput,
  cause: JobCause,
  user: QueueHistoryUser,
) {
  const jobId = downloadTracker.addJob(track, "library", { saved: true, cause });
  if (!jobId) return { error: "Track details are incomplete", statusCode: 400 };

  try {
    const reuse = await reuseTrackForPlaylist(track, "library", {
      downloadRoot: downloadWorker.downloadRoot,
      existingJobId: jobId,
      targetPlaylistType: "library",
      skipHistory: true,
    });
    if (reuse.reused) return { queued: false, reused: true as const, jobId };
  } catch (error) {
    logger.warn("library", "Track reuse failed; leaving acquisition queued", {
      error: asAppError(error)?.message,
    });
  }

  downloadTracker.setPending(jobId);
  recordTrackJobQueued(downloadTracker.getJob(jobId), user);
  return { queued: true, jobId };
}

function reuseOrRecordExistingTrackJob(
  track: DownloadTrackInput,
  cause: JobCause,
  automatic: boolean,
  user: QueueHistoryUser,
) {
  const existingJob = findQueuedLibraryTrackJob(
    automatic
      ? { artistName: track.artistName, trackName: track.trackName, trackMbid: track.trackMbid }
      : track,
    { includeCancelled: automatic },
  );
  if (!existingJob) return null;
  if (existingJob.status === "saved") {
    downloadTracker.setPending(existingJob.id, null, { cause });
    recordTrackJobQueued(downloadTracker.getJob(existingJob.id), user);
    return { queued: true, jobId: existingJob.id };
  }
  if (!automatic) recordTrackJobQueued(existingJob);
  return { queued: true, jobId: existingJob.id, alreadyQueued: true as const };
}

function isTrackAlreadyOwned(track: DownloadTrackInput, automatic: boolean) {
  return getLibraryTrackOwnership({
    trackMbid: track.trackMbid,
    artistName: track.artistName,
    trackName: track.trackName,
    ...(!automatic && {
      source: "local",
      albumMbid: track.albumMbid,
      releaseMbid: track.releaseMbid,
      albumName: track.albumName,
    }),
  });
}

// Asking for a track is the user's way to want it again, so it also clears an
// exclusion left by deleting it. An automatic request from artist monitoring
// leaves exclusions and tracks the Library already lists alone.
export async function requestLibraryTrack(
  track: DownloadTrackInput,
  options: {
    libraryTrackId?: unknown;
    user?: QueueHistoryUser;
    automatic?: boolean;
  } = {},
) {
  const automatic = options.automatic === true;
  const user = options.user ?? null;
  if (!automatic) {
    keepInLibrary(track);
    clearTrackMonitoringExclusion({
      mbid: track.trackMbid,
      artistMbid: track.artistMbid,
      artistName: track.artistName,
      title: track.trackName,
    });
  }
  if (isTrackAlreadyOwned(track, automatic)) return { alreadyOwned: true as const, queued: false };

  if (automatic) {
    if (track.trackMbid && libraryTrackStmt.get(track.trackMbid)) {
      return { queued: false, skipped: true as const };
    }
  } else {
    const monitored = await tryMonitorExistingTrack(track, options.libraryTrackId ?? null, user);
    if (monitored) return monitored;
  }

  const cause: JobCause = { kind: automatic ? "monitoring" : "request", playlistId: null };
  const existing = reuseOrRecordExistingTrackJob(track, cause, automatic, user);
  return existing ?? enqueueNewLibraryTrackJob(track, cause, user);
}
