import fs from "node:fs/promises";
import path from "node:path";
import { asAppError } from "../../../lib/errors.ts";
import { cancelTrackDownload } from "../albumJobs.ts";
import { withPlaylistMutationLock } from "../downloadJobs/downloadLocks.ts";
import {
  isDownloadOwnerProcess,
  requestDownloadOwner,
} from "../downloadJobs/downloadOwnerClient.ts";
import { downloadTracker, type DownloadJob } from "../downloadJobs/downloadTracker.ts";
import { downloadWorker } from "../downloadJobs/downloadWorker.ts";
import { buildLibraryTrackPath } from "../downloadPaths.ts";
import { isAurralOwnedPath } from "../qualityProfile.ts";
import { flowPlaylistConfig } from "./flowPlaylistConfig.ts";
import { playlistManager } from "./playlistManager.ts";
import type { PlaylistTrack } from "./playlistTracks.ts";

// A row is keyed to its recording, so an edit is an UPDATE: the row keeps its
// id, createdAt and file, and no dedupe search runs.
export type TrackEdit = {
  artistName?: string;
  trackName?: string;
  albumName?: string | null;
  artistMbid?: string | null;
  albumMbid?: string | null;
  trackMbid?: string | null;
  releaseMbid?: string | null;
  releaseYear?: string | null;
  durationMs?: number | null;
  trackNumber?: number | null;
  discNumber?: number | null;
};

export type TrackEditResult =
  | { kind: "missingPlaylist" }
  | { kind: "missingJob" }
  | { kind: "inFlight"; status: string; forceable: boolean }
  | { kind: "updated"; job: DownloadJob };

// blocked has a staging file but no transfer to stop, so force is enough.
const IN_FLIGHT_STATUSES: ReadonlySet<string> = new Set(["downloading", "blocked", "queued"]);

// Any of these moves where the file is meant to be, or what it is called.
const PATH_FIELDS = [
  "artistName",
  "albumName",
  "albumMbid",
  "trackName",
  "trackNumber",
  "discNumber",
] as const;

const changesPath = (edit: TrackEdit) => PATH_FIELDS.some((key) => key in edit);

async function cancelTransfer(jobId: string) {
  if (isDownloadOwnerProcess()) return cancelTrackDownload(jobId);
  return requestDownloadOwner("cancelTrackDownload", [jobId]);
}

const isInsideAurral = (job: DownloadJob) =>
  job.status === "done" && Boolean(job.finalPath) && isAurralOwnedPath(job.finalPath);

// The row has to point at the path the new identity derives. The file is moved
// with it, so the row, the file and the playlist file never disagree; when the
// caller already put a copy there (or the file is gone) only the row moves.
async function retargetFinalPath(job: DownloadJob) {
  if (!isInsideAurral(job) || !job.finalPath) return;
  const previousPath = job.finalPath;
  const nextPath = buildLibraryTrackPath(
    downloadWorker.downloadRoot,
    job,
    path.extname(previousPath),
    job,
  );
  if (nextPath === previousPath) return;
  try {
    await fs.mkdir(path.dirname(nextPath), { recursive: true });
    await fs.rename(previousPath, nextPath);
  } catch (error) {
    if (asAppError(error)?.code !== "ENOENT") throw error;
  }
  downloadTracker.updateFinalPath(job.id, nextPath);
}

async function applyEdit(
  playlistId: string,
  jobId: string,
  edit: TrackEdit,
): Promise<TrackEditResult> {
  const playlist = flowPlaylistConfig.getStaticPlaylist(playlistId);
  if (!playlist) return { kind: "missingPlaylist" };
  const job = downloadTracker.getJob(jobId);
  const index = playlist.tracks.findIndex((track) => track.canonicalJobId === jobId);
  if (!job || index < 0) return { kind: "missingJob" };
  const { artistName, trackName, ...metadata } = edit;
  downloadTracker.setTrackNames(jobId, { artistName, trackName });
  downloadTracker.updateMetadata(jobId, metadata);
  const updated = downloadTracker.getJob(jobId)!;
  if (changesPath(edit)) {
    await retargetFinalPath(updated);
  }
  const tracks = playlist.tracks.map((track, position) =>
    position === index ? { ...track, ...(edit as Partial<PlaylistTrack>) } : track,
  );
  flowPlaylistConfig.updateStaticPlaylist(playlistId, { tracks });
  return { kind: "updated", job: updated };
}

export async function editStaticPlaylistTrack({
  playlistId,
  jobId,
  edit,
  force = false,
}: {
  playlistId: string;
  jobId: string;
  edit: TrackEdit;
  force?: boolean;
}): Promise<TrackEditResult> {
  const playlist = flowPlaylistConfig.getStaticPlaylist(playlistId);
  if (!playlist) return { kind: "missingPlaylist" };
  const job = downloadTracker.getJob(jobId);
  if (!job || !playlist.tracks.some((track) => track.canonicalJobId === jobId)) {
    return { kind: "missingJob" };
  }
  if (IN_FLIGHT_STATUSES.has(job.status)) {
    if (!force) return { kind: "inFlight", status: job.status, forceable: true };
    if (job.status === "downloading") {
      const stopped = await cancelTransfer(jobId);
      if ("cleanupFailed" in stopped && stopped.cleanupFailed) {
        return { kind: "inFlight", status: "cancel_requested", forceable: false };
      }
    }
  }
  const result = await withPlaylistMutationLock(playlistId, () =>
    applyEdit(playlistId, jobId, edit),
  );
  if (result.kind === "updated") {
    await playlistManager.syncPlaylists({ entityIds: [playlistId] });
  }
  return result;
}
