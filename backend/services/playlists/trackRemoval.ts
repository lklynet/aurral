import { db } from "../../config/db-sqlite.ts";
import type { PlaylistTracksRow } from "../../db/rows.ts";
import { withPlaylistMutationLock } from "../downloadJobs/downloadLocks.ts";
import { downloadTracker, type DownloadJob } from "../downloadJobs/downloadTracker.ts";
import {
  flowPlaylistConfig,
  invalidateFlowPlaylistConfigCache,
  type StaticPlaylist,
} from "./flowPlaylistConfig.ts";
import { playlistManager } from "./playlistManager.ts";
import type { StaticPlaylistSelection } from "./bulkOperationStore.ts";

function playlistsWithMissingDownloads() {
  invalidateFlowPlaylistConfigCache();
  const playlists = flowPlaylistConfig.getStaticPlaylists();
  const referencedIds = [
    ...new Set(
      playlists.flatMap((playlist) =>
        playlist.tracks
          .map((track) => track.canonicalJobId)
          .filter((id): id is string => typeof id === "string" && id.length > 0),
      ),
    ),
  ];
  const existing = downloadTracker.getJobs(referencedIds);
  return playlists
    .map((playlist) => ({
      playlist,
      tracks: playlist.tracks.filter(
        (track) => !track.canonicalJobId || existing.has(track.canonicalJobId),
      ),
    }))
    .filter(({ playlist, tracks }) => tracks.length < playlist.tracks.length);
}

export async function removePlaylistTracksWithoutDownloads() {
  const playlistIds = playlistsWithMissingDownloads().map(({ playlist }) => playlist.id);
  if (!playlistIds.length) return [];
  const repairedIds = await withPlaylistMutationLock(playlistIds, () =>
    playlistsWithMissingDownloads()
      .filter(
        ({ playlist, tracks }) =>
          playlistIds.includes(playlist.id) &&
          flowPlaylistConfig.updateStaticPlaylist(playlist.id, { tracks }),
      )
      .map(({ playlist }) => playlist.id),
  );
  playlistManager.requestPlaylistSync(repairedIds);
  return repairedIds;
}

const deletedMembershipsStmt = db.prepare<
  [string],
  Pick<PlaylistTracksRow, "playlist_id" | "membership_id">
>(`
  SELECT pt.playlist_id, pt.membership_id FROM playlist_tracks AS pt
  WHERE pt.canonical_job_id IS NULL
    AND pt.library_track_id IN (
      SELECT track_id FROM library_media_files WHERE path IN (SELECT value FROM json_each(?))
    )
    AND NOT EXISTS (
      SELECT 1 FROM library_media_files AS media
      WHERE media.track_id = pt.library_track_id AND media.available = 1
        AND media.source NOT IN ('flow', 'friend')
    )
`);

// A song a playlist takes straight from the Library has no download to remove,
// so deleting its file takes it out here. Otherwise the next scan would list it
// as missing.
export async function removeDeletedFilesFromPlaylists(paths: string[]) {
  const rows = deletedMembershipsStmt.all(JSON.stringify(paths));
  if (!rows.length) return;
  const deletedByPlaylist = Map.groupBy(rows, (row) => row.playlist_id);
  const playlistIds = [...deletedByPlaylist.keys()];
  await withPlaylistMutationLock(playlistIds, () => {
    invalidateFlowPlaylistConfigCache();
    for (const [id, memberships] of deletedByPlaylist) {
      const playlist = flowPlaylistConfig.getStaticPlaylist(id);
      if (!playlist) continue;
      const deleted = new Set(memberships.map((row) => row.membership_id));
      const tracks = playlist.tracks.filter(
        (track) => track.canonicalJobId || !deleted.has(track.membershipId),
      );
      flowPlaylistConfig.updateStaticPlaylist(id, { tracks });
    }
  });
  playlistManager.requestPlaylistSync(playlistIds);
}

export function captureStaticPlaylistSelection(
  playlist: StaticPlaylist,
  jobId: string,
): StaticPlaylistSelection | null {
  const track = playlist.tracks.find(
    (entry) => (entry.canonicalJobId || entry.membershipId) === jobId,
  );
  if (!track) return null;
  if (track.canonicalJobId && !downloadTracker.getJob(track.canonicalJobId)) return null;
  return {
    jobId,
    membershipId: track.membershipId || null,
  };
}

export function isStaticPlaylistSelectionCurrent(
  selection: StaticPlaylistSelection,
  playlist: StaticPlaylist,
  job: DownloadJob | null | undefined,
) {
  return Boolean(
    playlist.tracks.some(
      (track) =>
        (track.canonicalJobId
          ? job && track.canonicalJobId === job.id
          : track.membershipId === selection.jobId) &&
        (!selection.membershipId || track.membershipId === selection.membershipId),
    ),
  );
}
