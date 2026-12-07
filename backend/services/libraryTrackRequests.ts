import { db } from "../config/db-sqlite.ts";
import { recordTrackJobQueued } from "./aurralHistoryService.ts";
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

const libraryTrackStmt = db.prepare("SELECT 1 FROM library_tracks WHERE mbid = ? LIMIT 1");

const sameText = (left: unknown, right: unknown) =>
  String(left || "").toLocaleLowerCase() === String(right || "").toLocaleLowerCase();

const UNFINISHED_STATUSES = JOB_STATUSES.filter(
  (status) => status !== "done" && status !== "failed",
);

type QueueHistoryUser = Parameters<typeof recordTrackJobQueued>[1];

export function findQueuedLibraryTrackJob({
  artistName,
  trackName,
  trackMbid = null,
}: Pick<DownloadTrackInput, "artistName" | "trackName" | "trackMbid">) {
  const match = downloadTracker
    .getPlaylistSummaries("library", UNFINISHED_STATUSES)
    .find((job) =>
      trackMbid
        ? job.trackMbid === trackMbid
        : sameText(job.artistName, artistName) && sameText(job.trackName, trackName),
    );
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
  const existingJob = findQueuedLibraryTrackJob(track);
  if (!existingJob) return null;
  if (existingJob.status === "saved") {
    downloadTracker.setPending(existingJob.id, null, { cause });
    recordTrackJobQueued(downloadTracker.getJob(existingJob.id), user);
    return { queued: true, jobId: existingJob.id };
  }
  if (!automatic) recordTrackJobQueued(existingJob);
  return { queued: true, jobId: existingJob.id, alreadyQueued: true as const };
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
  const alreadyOwned = getLibraryTrackOwnership({
    trackMbid: track.trackMbid,
    artistName: track.artistName,
    trackName: track.trackName,
  });
  if (alreadyOwned) return { alreadyOwned: true as const, queued: false };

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
