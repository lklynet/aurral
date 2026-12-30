import { catalogPreviewPath } from "../../../../lib/deezerPreview.ts";
import { GUEST } from "../server.ts";
import { buildAuthenticatedApiUrl, resolveAuthenticatedApiAssetUrl } from "./core.ts";
import type { PlaylistTrackStatus } from "../trackAvailability.ts";
import type { PlaylistCoverPick } from "./clients/playlistArtwork.ts";

type PlaylistArtworkField = {
  artworkUrl?: string | null;
  customArtworkUrl?: string | null;
  defaultArtworkUrl?: string | null;
};

export function getPlaylistTrackStreamUrl(job: {
  id: string;
  status: PlaylistTrackStatus;
  artistName?: string | null;
  trackName?: string | null;
  albumName?: string | null;
  durationMs?: number | null;
  libraryAlbumId?: number;
  libraryTrackId?: number;
  usePlaylistStream?: boolean;
}) {
  if (GUEST)
    return catalogPreviewPath(job.artistName, job.trackName, job.durationMs, job.albumName);
  if (job.status === "done" && !job.usePlaylistStream && job.libraryAlbumId && job.libraryTrackId) {
    return buildAuthenticatedApiUrl(`/library/stream/${job.libraryAlbumId}/${job.libraryTrackId}`);
  }
  if (!job.id || (job.status !== "done" && job.status !== "saved")) return null;
  return buildAuthenticatedApiUrl(`/playlists/stream/${encodeURIComponent(job.id)}`);
}

export const getStagingStreamUrl = (jobId: string) =>
  buildAuthenticatedApiUrl(`/playlists/staging-stream/${encodeURIComponent(jobId)}`);

export const getManualSearchPreviewUrl = (jobId: string, sessionId: string, resultId: string) =>
  buildAuthenticatedApiUrl(`/playlists/jobs/${encodeURIComponent(jobId)}/manual-search/preview`, {
    sessionId,
    resultId,
  });

export const getLibraryFileStreamUrl = (
  jobId: string,
  fileId: number,
  playlistId?: string | null,
  mode?: "missing" | "replacement" | "review",
) => {
  const params: Record<string, string> = {};
  if (playlistId) params.playlistId = playlistId;
  if (mode && mode !== "missing") params.mode = mode;
  return buildAuthenticatedApiUrl(
    `/playlists/jobs/${encodeURIComponent(jobId)}/library-files/${fileId}/stream`,
    Object.keys(params).length > 0 ? params : undefined,
  );
};

export const getPlaylistArtworkUrl = (playlistId: string, version: string | number = "current") =>
  buildAuthenticatedApiUrl(`/playlists/artwork/${encodeURIComponent(playlistId)}`, { v: version });

export const getPlaylistArtworkPreviewUrl = (
  playlistId: string,
  title: string,
  pick: PlaylistCoverPick,
) =>
  buildAuthenticatedApiUrl(`/playlists/artwork/${encodeURIComponent(playlistId)}/preview`, {
    title,
    ...pick,
  });

export const getPlaylistTrackArtworkUrl = (
  playlistId: string,
  jobId: string,
  version: string | number = "current",
) =>
  buildAuthenticatedApiUrl(`/playlists/track-artwork/${encodeURIComponent(jobId)}`, {
    playlistId,
    v: version,
  });

export const withAuthenticatedTrackArtwork = <T extends PlaylistArtworkField>({
  artworkUrl,
  customArtworkUrl,
  defaultArtworkUrl,
  ...job
}: T) => ({
  ...job,
  artworkUrl: artworkUrl ? resolveAuthenticatedApiAssetUrl(artworkUrl) : null,
  customArtworkUrl: customArtworkUrl ? resolveAuthenticatedApiAssetUrl(customArtworkUrl) : null,
  defaultArtworkUrl: defaultArtworkUrl ? resolveAuthenticatedApiAssetUrl(defaultArtworkUrl) : null,
});
