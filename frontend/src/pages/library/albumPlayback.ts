import { queryClient, queryKeys } from "../../queryClient.ts";
import { buildAuthenticatedApiUrl } from "../../utils/api/core.ts";
import { getLibraryPage } from "../../utils/api/endpoints/library.ts";
import {
  firstAvailableFile,
  type LibraryAlbum,
  type LibraryArtist,
} from "../../utils/libraryPageData.ts";
import { LIBRARY_PAGE_SIZE } from "../../utils/libraryViewQuery.ts";
import type { LibraryPageTrack } from "./libraryShared.tsx";
import { resolveTrackArtistIdentity } from "./trackArtistLink.ts";

function resolveLibraryStreamUrl(
  file: ReturnType<typeof firstAvailableFile>,
  album: LibraryAlbum | null | undefined,
  trackId: string | number,
) {
  if (file?.previewUrl) return file.previewUrl;
  if (!file || !album) return "";
  return buildAuthenticatedApiUrl(
    `/library/stream/${encodeURIComponent(album.id)}/${encodeURIComponent(trackId)}`,
  );
}

function buildPlayableTrackIdentity(
  track: LibraryPageTrack,
  album: LibraryAlbum | null | undefined,
  artist: LibraryArtist | null | undefined,
  file: ReturnType<typeof firstAvailableFile>,
) {
  const hasStreamRef = Boolean(file && album);
  const { artistMbid, libraryArtistId } = resolveTrackArtistIdentity(track, album, artist);
  return {
    artistMbid,
    albumMbid: album?.releaseGroupMbid || album?.mbid || null,
    trackMbid: track.mbid || null,
    libraryTrackId: hasStreamRef ? track.id : null,
    libraryAlbumId: hasStreamRef && album ? album.id : null,
    libraryArtistId,
  };
}

function resolvePlayableDisplayMeta(
  track: LibraryPageTrack,
  album: LibraryAlbum | null | undefined,
  artist: LibraryArtist | null | undefined,
) {
  return {
    artist: track.artistName || artist?.name || "Unknown Artist",
    album: album?.title || track.albumName || "Unknown Album",
    artwork: track.artworkUrl || album?.coverUrl || "",
    artworkSource: track.artworkUrl ? "track" : "album",
  };
}

export function buildPlayableLibraryTrack(
  track: LibraryPageTrack,
  album: LibraryAlbum | null | undefined,
  artist: LibraryArtist | null | undefined,
) {
  const file = firstAvailableFile(track, album?.id);
  return {
    id: track.id,
    title: track.title,
    ...resolvePlayableDisplayMeta(track, album, artist),
    src: resolveLibraryStreamUrl(file, album, track.id),
    streamFormat: file?.format || null,
    quality: file?.quality || null,
    ...buildPlayableTrackIdentity(track, album, artist, file),
    durationMs: Number(track.durationMs || file?.durationMs || 0) || null,
    recordHistory: true,
  };
}

export function fetchAlbumTracks(albumId: number, releaseGroupMbid?: string | null) {
  return queryClient.fetchQuery({
    queryKey: queryKeys.libraryAlbumTracks(String(albumId), releaseGroupMbid),
    queryFn: async ({ signal }) => {
      const pages = [];
      for (let number = 1; ; number += 1) {
        const page = await getLibraryPage(
          {
            kind: "tracks",
            albumId,
            page: number,
            pageSize: LIBRARY_PAGE_SIZE,
            availableOnly: false,
          },
          { signal },
        );
        pages.push(page);
        if (!page.hasMore || !page.tracks.length) break;
      }
      return {
        tracks: pages.flatMap((page) => (Array.isArray(page.tracks) ? page.tracks : [])),
        page: {
          ...pages[0],
          artists: pages.flatMap((page) => page.artists),
          albums: pages.flatMap((page) => page.albums),
        },
      };
    },
    staleTime: 5 * 60 * 1000,
  });
}

export async function playableAlbumTracks(albumId: number, releaseGroupMbid?: string | null) {
  const { tracks, page } = await fetchAlbumTracks(albumId, releaseGroupMbid);
  const album = page.albums.find((entry) => entry.id === albumId);
  const artist = page.artists.find((entry) => entry.id === album?.artistId);
  return tracks
    .map((track) => buildPlayableLibraryTrack(track, album, artist))
    .filter((track) => track.src);
}
