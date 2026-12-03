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

const unmonitoredFilePathsByListStmt = db
  .prepare<[string], string>(`
  SELECT media.path
  FROM json_each(?) AS wanted
  CROSS JOIN library_media_files AS media
  JOIN library_tracks AS track ON track.id = media.track_id
  WHERE media.source = 'aurral'
    AND media.path = wanted.value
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

const unmonitoredTracksByAlbumMbidsStmt = db.prepare<[string, string], UnmonitoredTrack>(`
  SELECT album.mbid AS albumMbid, album.release_group_mbid AS releaseGroupMbid,
    track.mbid, track.title
  FROM library_albums AS album
  JOIN library_management AS management
    ON management.entity_kind = 'album' AND management.entity_id = album.id
  JOIN library_album_tracks AS link ON link.album_id = album.id
  JOIN library_tracks AS track ON track.id = link.track_id
  WHERE (
      album.mbid IN (SELECT value FROM json_each(?))
      OR album.release_group_mbid IN (SELECT value FROM json_each(?))
    )
    AND NOT (${monitoredTrackCondition("track")})
`);

const albumKey = (value: string | null | undefined) =>
  String(value || "")
    .trim()
    .toLowerCase();

type UnmonitoredJobTarget = JobFields<
  "finalPath" | "albumMbid" | "playlistType" | "trackMbid" | "trackName"
>;

export function indexUnmonitoredJobs(jobs?: readonly (UnmonitoredJobTarget | null | undefined)[]) {
  if (jobs && jobs.length === 0) return () => false;

  let filePaths: Set<string>;
  let trackRows: UnmonitoredTrack[];
  if (jobs) {
    const resolvedPaths = [
      ...new Set(
        jobs.map((job) => (job?.finalPath ? path.resolve(job.finalPath) : "")).filter(Boolean),
      ),
    ];
    filePaths = resolvedPaths.length
      ? new Set(unmonitoredFilePathsByListStmt.all(JSON.stringify(resolvedPaths)))
      : new Set<string>();
    const rawAlbumMbids = [
      ...new Set(
        jobs
          .filter((job): job is UnmonitoredJobTarget => Boolean(job && isAlbumJob(job)))
          .flatMap((job) => {
            const trimmed = String(job.albumMbid || "").trim();
            if (!trimmed) return [];
            const lower = trimmed.toLowerCase();
            return trimmed === lower ? [trimmed] : [trimmed, lower];
          }),
      ),
    ];
    if (rawAlbumMbids.length) {
      const json = JSON.stringify(rawAlbumMbids);
      trackRows = unmonitoredTracksByAlbumMbidsStmt.all(json, json);
    } else {
      trackRows = [];
    }
  } else {
    filePaths = new Set(unmonitoredFilePathsStmt.all());
    trackRows = unmonitoredTracksStmt.all();
  }

  const tracksByAlbum = new Map<string, UnmonitoredTrack[]>();
  for (const track of trackRows) {
    for (const key of new Set(
      [track.albumMbid, track.releaseGroupMbid].filter(Boolean).map(albumKey),
    )) {
      const tracks = tracksByAlbum.get(key);
      if (tracks) tracks.push(track);
      else tracksByAlbum.set(key, [track]);
    }
  }
  return (job: UnmonitoredJobTarget | null | undefined) => {
    if (job?.finalPath && filePaths.has(path.resolve(job.finalPath))) return true;
    if (!job || !isAlbumJob(job)) return false;
    const key = albumKey(job.albumMbid);
    if (!key) return false;
    return (tracksByAlbum.get(key) || []).some((track) => jobMatchesTrack(job, track));
  };
}
