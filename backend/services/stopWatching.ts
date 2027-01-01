import { db } from "../config/db-sqlite.ts";
import { isAlbumJob, jobMatchesTrack, stopWatchingTrack } from "./albumJobs.ts";
import {
  isDownloadOwnerProcess,
  requestDownloadOwner,
} from "./downloadJobs/downloadOwnerClient.ts";
import { isMissingJobStatus, type DownloadJob } from "./downloadJobs/downloadTracker.ts";
import { isLibraryFailure } from "./library/shared.ts";
import { libraryManager } from "./libraryManager.ts";

interface ListedTrack {
  albumId: number;
  trackId: number;
  mbid: string | null;
  title: string;
}

const tracksOfManagedAlbumStmt = db.prepare<[string, string], ListedTrack>(`
  SELECT album.id AS albumId, track.id AS trackId, track.mbid, track.title
  FROM library_albums AS album
  JOIN library_management AS management
    ON management.entity_kind = 'album' AND management.entity_id = album.id
  JOIN library_album_tracks AS link ON link.album_id = album.id
  JOIN library_tracks AS track ON track.id = link.track_id
  WHERE album.mbid = ? COLLATE NOCASE OR album.release_group_mbid = ? COLLATE NOCASE
`);

function libraryTracksOf(job: DownloadJob) {
  const albumMbid = isAlbumJob(job) && job.albumMbid?.trim();
  if (!albumMbid) return [];
  return tracksOfManagedAlbumStmt
    .all(albumMbid, albumMbid)
    .filter((track) => jobMatchesTrack(job, track));
}

// An album in the Library keeps which of its tracks it watches. Cancelling the
// job there would end the daily search for the album's other tracks too.
export async function stopWatchingMissingTrack(job: DownloadJob) {
  if (!isMissingJobStatus(job.status) || job.upgradeForJobId)
    return { statusCode: 409, error: "This track is no longer missing" };
  const listed = libraryTracksOf(job);
  for (const { trackId, albumId } of listed) {
    const result = await libraryManager.setTrackMonitoring(trackId, { monitored: false, albumId });
    if (isLibraryFailure(result)) return result;
  }
  if (listed.length) return null;
  const result = isDownloadOwnerProcess()
    ? await stopWatchingTrack(job.id)
    : await requestDownloadOwner("stopWatchingTrack", [job.id]);
  return "error" in result ? result : null;
}
