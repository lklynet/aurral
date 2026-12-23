import { albumPath } from "../../../lib/albumPath.ts";
import { resolveAlbumPath, resolveArtistPath } from "../navigation/resolveLinks.ts";
import { clipUrl } from "../utils/previewPlayback.ts";
import { buildAuthenticatedApiUrl, resolveAuthenticatedApiAssetUrl } from "../utils/api/core.ts";

type OwnedTrack = {
  streamPath: string;
  streamFormat: string | null;
  libraryTrackId: number;
  libraryAlbumId: number;
  artworkUrl: string | null;
  artistMbid: string | null;
  albumMbid: string | null;
  trackMbid: string | null;
};

type DeezerPreviewTrack = {
  artistName: string;
  trackName: string;
  albumName: string | null;
  durationMs: number | null;
  preview_url: string | null;
  artworkUrl: string | null;
  deezerAlbumId: string | null;
  artistMbid?: string | null;
  albumMbid?: string | null;
  trackMbid?: string | null;
  owned?: OwnedTrack | null;
  reason?: string | null;
};

function resolveOwnedFields(track: DeezerPreviewTrack, owned: OwnedTrack | null) {
  return {
    streamUrl: owned
      ? buildAuthenticatedApiUrl(owned.streamPath)
      : clipUrl(
          track.preview_url,
          track.artistName,
          track.trackName,
          track.durationMs,
          track.albumName,
        ) || null,
    streamFormat: owned?.streamFormat ?? null,
    artworkUrl: resolveAuthenticatedApiAssetUrl(owned?.artworkUrl || track.artworkUrl) || null,
    libraryTrackId: owned?.libraryTrackId ?? null,
    libraryAlbumId: owned?.libraryAlbumId ?? null,
  };
}

function resolvePreviewMbids(track: DeezerPreviewTrack, owned: OwnedTrack | null) {
  return {
    artistMbid: owned?.artistMbid ?? track.artistMbid ?? null,
    albumMbid: owned?.albumMbid ?? track.albumMbid ?? null,
    trackMbid: owned?.trackMbid ?? track.trackMbid ?? null,
  };
}

function resolvePreviewText(track: DeezerPreviewTrack) {
  return {
    artistName: track.artistName || "Unknown Artist",
    trackName: track.trackName || "Unknown Track",
    albumName: track.albumName || null,
    durationMs: track.durationMs || null,
    reason: track.reason || null,
    deezerAlbumId: track.deezerAlbumId || null,
  };
}

function mapSinglePreviewTrack(
  track: DeezerPreviewTrack,
  index: number,
  sourceId: string,
  ownedIds: Set<number>,
) {
  const owned = track.owned ?? null;
  const libraryId = owned && !ownedIds.has(owned.libraryTrackId) ? owned.libraryTrackId : null;
  if (libraryId !== null) ownedIds.add(libraryId);
  return {
    id: libraryId === null ? `deezer-${sourceId}-${index}` : String(libraryId),
    ...resolvePreviewText(track),
    status: "done" as const,
    isPreview: !owned,
    libraryOwned: Boolean(owned),
    ...resolveOwnedFields(track, owned),
    ...resolvePreviewMbids(track, owned),
    resolvesLinks: true,
  };
}

export const mapPreviewTracks = (tracks: DeezerPreviewTrack[] | undefined, sourceId: string) => {
  const ownedIds = new Set<number>();
  return (Array.isArray(tracks) ? tracks : []).map((track, index) =>
    mapSinglePreviewTrack(track, index, sourceId, ownedIds),
  );
};

export type PreviewTrack = ReturnType<typeof mapPreviewTracks>[number];

export function getPreviewArtistLink(track: PreviewTrack) {
  if (track.artistMbid) {
    return {
      to: `/artist/${encodeURIComponent(track.artistMbid)}`,
      state: { artistName: track.artistName },
    };
  }
  const to = resolveArtistPath({ name: track.artistName });
  return to ? { to } : null;
}

export function getPreviewAlbumLink(track: PreviewTrack) {
  if (track.albumMbid) {
    return {
      to: albumPath(track.albumMbid),
      state: {
        ...(track.artistMbid && { artistMbid: track.artistMbid }),
        artistName: track.artistName,
        focusReleaseGroup: { id: track.albumMbid, title: track.albumName || "" },
      },
    };
  }
  const to = resolveAlbumPath({
    artistName: track.artistName,
    albumName: track.albumName,
    deezerAlbumId: track.deezerAlbumId,
    trackName: track.trackName,
  });
  return to ? { to } : null;
}
