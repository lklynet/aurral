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
    membershipId: track?.membershipId || null,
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
