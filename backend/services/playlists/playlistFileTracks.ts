import fs from "node:fs/promises";
import path from "node:path";
import { db } from "../../config/db-sqlite.ts";
import { playlistJobEntries } from "./playlistJobs.ts";
import { flowPlaylistConfig } from "./flowPlaylistConfig.ts";
import type { PlaylistTrack } from "./playlistTracks.ts";

async function isFile(filePath: string) {
  try {
    return (await fs.stat(filePath)).isFile();
  } catch {
    return false;
  }
}

const liveLibraryTrackStmt = db.prepare<
  [number, number | null],
  {
    path: string;
    title: string;
    artist_name: string | null;
    album_title: string | null;
    album_artist: string | null;
    duration_ms: number | null;
    mbid: string | null;
  }
>(`
  SELECT media.path, track.title, track.artist_name,
         album.title AS album_title, artist.name AS album_artist,
         media.duration_ms, track.mbid
  FROM library_media_files AS media
  JOIN library_tracks AS track ON track.id = media.track_id
  LEFT JOIN library_albums AS album ON album.id = media.album_id
  LEFT JOIN library_artists AS artist ON artist.id = album.artist_id
  WHERE media.track_id = ? AND media.available = 1 AND media.source != 'flow'
  ORDER BY (media.album_id IS ?) DESC, (media.source = 'aurral') DESC, media.path
`);

async function resolveStaticTrackEntry(
  track: PlaylistTrack,
  job: ReturnType<typeof playlistJobEntries>[number]["job"] | undefined,
) {
  if (track.libraryTrackId) {
    for (const live of liveLibraryTrackStmt.all(
      track.libraryTrackId,
      track.libraryAlbumId ?? null,
    )) {
      if (!(await isFile(live.path))) continue;
      const artist = String(live.artist_name || live.album_artist || track.artistName || "").trim();
      const title = String(live.title || track.trackName || "").trim();
      const album = String(live.album_title || track.albumName || "").trim();
      const durationMs = live.duration_ms ?? track.durationMs ?? job?.durationMs ?? null;
      const mbid = live.mbid || track.trackMbid || job?.trackMbid || null;
      return {
        path: path.resolve(live.path),
        title: title || "Unknown Track",
        artist: artist || "Unknown Artist",
        ...(album && { album }),
        ...(durationMs != null && { durationMs }),
        ...(mbid && { mbid }),
      };
    }
  }
  if (!job || job.status !== "done" || !job.finalPath) return null;
  if (!(await isFile(job.finalPath))) return null;
  return {
    path: path.resolve(job.finalPath),
    title: String(job.trackName || "").trim() || "Unknown Track",
    artist: String(job.artistName || "").trim() || "Unknown Artist",
    ...(job.albumName && { album: job.albumName }),
    ...(job.durationMs != null && { durationMs: job.durationMs }),
    ...(job.trackMbid && { mbid: job.trackMbid }),
  };
}

export async function collectPlaylistFileTracks(entityId: string) {
  const staticPlaylist = flowPlaylistConfig.getStaticPlaylist(entityId);
  const tracks = [];
  if (staticPlaylist) {
    const jobByTrackIndex = new Map(
      playlistJobEntries(staticPlaylist).map(({ job, trackIndex }) => [trackIndex, job]),
    );
    for (let i = 0; i < staticPlaylist.tracks.length; i += 1) {
      const resolved = await resolveStaticTrackEntry(
        staticPlaylist.tracks[i]!,
        jobByTrackIndex.get(i),
      );
      if (resolved) tracks.push(resolved);
    }
    return tracks;
  }
  for (const { job } of playlistJobEntries({ id: entityId })) {
    if (job.status !== "done") continue;
    if (!(await isFile(job.finalPath))) continue;
    tracks.push({
      path: path.resolve(job.finalPath),
      title: String(job.trackName || "").trim() || "Unknown Track",
      artist: String(job.artistName || "").trim() || "Unknown Artist",
      ...(job.albumName && { album: job.albumName }),
      ...(job.durationMs != null && { durationMs: job.durationMs }),
      ...(job.trackMbid && { mbid: job.trackMbid }),
    });
  }
  return tracks;
}
