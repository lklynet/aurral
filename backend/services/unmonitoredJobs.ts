import path from "path";
import { db } from "../config/db-sqlite.ts";
import { isAlbumJob, jobMatchesTrack } from "./albumJobs.ts";
import type { JobFields } from "./downloadJobs/downloadTracker.ts";
import { monitoredTrackCondition } from "./monitoring.ts";

interface UnmonitoredTrack {
  albumMbid: string | null;
  releaseGroupMbid: string | null;
  mbid: string | null;
  title: string;
}

const unmonitoredFilePathsStmt = db
  .prepare<[], string>(`
  SELECT media.path
  FROM library_media_files AS media
  JOIN library_tracks AS track ON track.id = media.track_id
  WHERE media.source = 'aurral'
    AND NOT (${monitoredTrackCondition("track")})
`)
  .pluck();

const unmonitoredTracksStmt = db.prepare<[], UnmonitoredTrack>(`
  SELECT album.mbid AS albumMbid, album.release_group_mbid AS releaseGroupMbid,
    track.mbid, track.title
  FROM library_album_tracks AS link
  JOIN library_albums AS album ON album.id = link.album_id
  JOIN library_tracks AS track ON track.id = link.track_id
  JOIN library_management AS management
    ON management.entity_kind = 'album' AND management.entity_id = album.id
  WHERE NOT (${monitoredTrackCondition("track")})
`);

const albumKey = (value: string | null | undefined) =>
  String(value || "")
    .trim()
    .toLowerCase();

export function indexUnmonitoredJobs() {
  const filePaths = new Set(unmonitoredFilePathsStmt.all());
  const tracksByAlbum = new Map<string, UnmonitoredTrack[]>();
  for (const track of unmonitoredTracksStmt.all()) {
    for (const key of new Set(
      [track.albumMbid, track.releaseGroupMbid].filter(Boolean).map(albumKey),
    )) {
      const tracks = tracksByAlbum.get(key);
      if (tracks) tracks.push(track);
      else tracksByAlbum.set(key, [track]);
    }
  }
  return (
    job:
      | JobFields<"finalPath" | "albumMbid" | "playlistType" | "trackMbid" | "trackName">
      | null
      | undefined,
  ) => {
    if (job?.finalPath && filePaths.has(path.resolve(job.finalPath))) return true;
    if (!job || !isAlbumJob(job)) return false;
    const key = albumKey(job.albumMbid);
    if (!key) return false;
    return (tracksByAlbum.get(key) || []).some((track) => jobMatchesTrack(job, track));
  };
}
