import { extname } from "node:path";
import { db } from "../config/db-sqlite.ts";
import type { LibraryTracksRow } from "../db/rows.ts";
import type { RequestUser } from "../middleware/requestUser.ts";
import { canAccessCollections } from "../../lib/permissions.ts";
import { downloadTracker, type DownloadJob } from "./downloadJobs/downloadTracker.ts";
import { playlistAccessFor } from "./downloadJobs/jobAccess.ts";
import { libraryTagsByPath } from "./libraryTrackLookup.ts";
import { directLibraryPlaylistTracks } from "./playlists/playlistJobs.ts";
import { queueTrackLookup } from "./queueTracks.ts";

type LibraryPathTag = ReturnType<typeof libraryTagsByPath> extends Map<string, infer T> ? T : never;

const libraryTagFields = (job: DownloadJob, tag: LibraryPathTag | undefined) => {
  if (tag) {
    return {
      title: tag.trackName,
      artist: tag.artistName,
      album: tag.albumName,
      libraryTrackId: tag.libraryTrackId,
      libraryAlbumId: tag.libraryAlbumId,
      libraryArtistId: tag.libraryArtistId,
      artworkUrl: `/api/library/artwork/album/${tag.libraryAlbumId}`,
      artworkSource: "album" as const,
    };
  }
  return {
    title: job.trackName || "Unknown Track",
    artist: job.artistName || "Unknown Artist",
    album: job.albumName || "Unknown Album",
    libraryTrackId: null,
    libraryAlbumId: null,
    libraryArtistId: null,
    artworkUrl: null,
    artworkSource: null,
  };
};

export const jobQueueTrack = (job: DownloadJob, libraryTag?: LibraryPathTag) => ({
  id: String(job.id),
  streamPath: `/playlists/stream/${encodeURIComponent(job.id)}`,
  streamFormat:
    extname(job.finalPath || "")
      .slice(1)
      .toLowerCase() || null,
  quality: null,
  durationMs: job.durationMs ?? null,
  artistMbid: job.artistMbid ?? null,
  albumMbid: job.albumMbid ?? null,
  trackMbid: job.trackMbid ?? null,
  ...libraryTagFields(job, libraryTag),
});

type QueueRef = {
  songId?: string;
  trackId?: number;
  albumId?: number;
  jobId?: string;
} | null;

const recordings = db.prepare<[string], Pick<LibraryTracksRow, "id" | "mbid">>(`
  SELECT id, mbid FROM library_tracks
  WHERE mbid COLLATE NOCASE IN (SELECT value FROM json_each(?))
  ORDER BY id
`);

function recordingIds(refs: QueueRef[]) {
  const ids = new Map<string, number[]>();
  const mbids = new Set(
    refs.flatMap((ref) => (ref?.songId ? [ref.songId.slice("song:recording:".length)] : [])),
  );
  if (mbids.size) {
    for (const { id, mbid } of recordings.all(JSON.stringify([...mbids]))) {
      if (!mbid) continue;
      const key = `song:recording:${mbid.toLowerCase()}`;
      const matches = ids.get(key) ?? [];
      matches.push(id);
      ids.set(key, matches);
    }
  }
  return ids;
}

export function resolveQueueTracks(user: RequestUser, refs: QueueRef[]) {
  const playlistAccess = canAccessCollections(user);
  const jobIds = playlistAccess ? [...new Set(refs.flatMap((ref) => ref?.jobId ?? []))] : [];
  const jobs = downloadTracker.getJobs(jobIds);
  const direct = directLibraryPlaylistTracks(jobIds.filter((id) => !jobs.has(id)));
  const access = playlistAccessFor(user);
  const allowed = access.accessibleJobs(jobs.values());
  const tags = libraryTagsByPath(
    [...jobs.values()].filter((job) => allowed.has(job.id)).map((job) => job.finalPath),
  );
  const songs = recordingIds(refs);
  const trackIds = new Set([
    ...refs.flatMap((ref) => ref?.trackId ?? []),
    ...[...songs.values()].flat(),
    ...[...direct.values()].map((row) => row.track_id),
  ]);
  const lookup = queueTrackLookup([...trackIds]);
  const libraryTrack = (ref: NonNullable<QueueRef>) => {
    const current = ref.trackId ? lookup(ref.trackId, ref.albumId) : null;
    if (!ref.songId) return current;
    const ids = songs.get(ref.songId.toLowerCase()) ?? [];
    if (current && ref.trackId && (ids.includes(ref.trackId) || !current.trackMbid)) return current;
    for (const id of ids) {
      const track = lookup(id, ref.albumId);
      if (track) return track;
    }
    return null;
  };
  const playlistTrack = (member: NonNullable<ReturnType<typeof direct.get>>) => {
    if (!member.path || !access.canAccessStatic(member.playlist_id)) return null;
    const track = lookup(member.track_id, member.album_id, undefined, member.matched_file_id);
    return track
      ? { ...track, streamPath: `/playlists/stream/${encodeURIComponent(member.membership_id)}` }
      : null;
  };
  return refs.map((ref) => {
    if (!ref?.jobId) return ref ? libraryTrack(ref) : null;
    if (!playlistAccess) return null;
    const member = direct.get(ref.jobId);
    if (member) return playlistTrack(member);
    const job = jobs.get(ref.jobId);
    if (!job) return libraryTrack(ref);
    if (!allowed.has(job.id) || job.status !== "done" || !job.finalPath) return null;
    return jobQueueTrack(job, tags.get(job.finalPath));
  });
}
