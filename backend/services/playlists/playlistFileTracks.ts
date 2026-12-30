import fs from "node:fs/promises";
import path from "node:path";
import { db } from "../../config/db-sqlite.ts";
import { libraryTagsByPath } from "../libraryTrackLookup.ts";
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

type PlaylistJobEntry = ReturnType<typeof playlistJobEntries>[number]["job"];

function formatFileTrackEntry({
  filePath,
  title,
  artist,
  album,
  durationMs,
  mbid,
}: {
  filePath: string;
  title: string;
  artist: string;
  album: string;
  durationMs: number | null;
  mbid: string | null;
}) {
  return {
    path: path.resolve(filePath),
    title: title || "Unknown Track",
    artist: artist || "Unknown Artist",
    ...(album && { album }),
    ...(durationMs != null && { durationMs }),
    ...(mbid && { mbid }),
  };
}

const firstNonEmpty = (...values: (string | null | undefined)[]) => {
  for (const value of values) {
    const trimmed = String(value || "").trim();
    if (trimmed) return trimmed;
  }
  return "";
};

async function resolveLiveLibraryTrackEntry(
  track: PlaylistTrack,
  job: PlaylistJobEntry | undefined,
) {
  if (!track.libraryTrackId) return null;
  for (const live of liveLibraryTrackStmt.all(track.libraryTrackId, track.libraryAlbumId ?? null)) {
    if (!(await isFile(live.path))) continue;
    return formatFileTrackEntry({
      filePath: live.path,
      title: firstNonEmpty(live.title, track.trackName),
      artist: firstNonEmpty(live.artist_name, live.album_artist, track.artistName),
      album: firstNonEmpty(live.album_title, track.albumName),
      durationMs: live.duration_ms ?? track.durationMs ?? job?.durationMs ?? null,
      mbid: firstNonEmpty(live.mbid, track.trackMbid, job?.trackMbid) || null,
    });
  }
  return null;
}

async function resolveJobTrackEntry(job: PlaylistJobEntry | undefined) {
  if (!job || job.status !== "done" || !job.finalPath) return null;
  if (!(await isFile(job.finalPath))) return null;
  return formatFileTrackEntry({
    filePath: job.finalPath,
    title: String(job.trackName || "").trim(),
    artist: String(job.artistName || "").trim(),
    album: job.albumName || "",
    durationMs: job.durationMs ?? null,
    mbid: job.trackMbid || null,
  });
}

async function resolveStaticTrackEntry(track: PlaylistTrack, job: PlaylistJobEntry | undefined) {
  return (await resolveLiveLibraryTrackEntry(track, job)) ?? resolveJobTrackEntry(job);
}

export async function collectPlaylistFileTracks(entityId: string) {
  const staticPlaylist = flowPlaylistConfig.getStaticPlaylist(entityId);
  const tracks = [];
  if (staticPlaylist) {
    const jobByTrackIndex = new Map(
      playlistJobEntries(staticPlaylist).map(({ job, trackIndex }) => [trackIndex, job]),
    );
    for (const [index, track] of staticPlaylist.tracks.entries()) {
      const resolved = await resolveStaticTrackEntry(track, jobByTrackIndex.get(index));
      if (resolved) tracks.push(resolved);
    }
    return tracks;
  }
  for (const { job } of playlistJobEntries({ id: entityId })) {
    const resolved = await resolveJobTrackEntry(job);
    if (resolved) tracks.push(resolved);
  }
  return tracks;
}

/** Every song in a playlist or flow, downloaded or not. */
export const playlistSongs = (entityId: string) =>
  flowPlaylistConfig.getStaticPlaylist(entityId)?.tracks ??
  playlistJobEntries({ id: entityId }).map(({ job }) => job);

/** The Library tracks a playlist or flow plays, in its order. */
export function playlistLibraryTrackIds(entityId: string) {
  const staticPlaylist = flowPlaylistConfig.getStaticPlaylist(entityId);
  const jobs = playlistJobEntries(staticPlaylist ?? { id: entityId });
  const tags = libraryTagsByPath(jobs.map(({ job }) => job.finalPath));
  return [
    ...new Set([
      ...(staticPlaylist?.tracks ?? []).flatMap((track) => track.libraryTrackId ?? []),
      ...[...tags.values()].map((track) => track.libraryTrackId),
    ]),
  ];
}
