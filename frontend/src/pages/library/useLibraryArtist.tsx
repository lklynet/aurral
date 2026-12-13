import { useQuery } from "@tanstack/react-query";
import { useNavigate, useSearchParams } from "react-router";
import { TrackList } from "../../components/TrackList";
import { useConnectedFriendLibraries } from "../../hooks/useFriendLibraries.ts";
import {
  newestReleaseFirst,
  releaseTypeOf,
  type LibraryAlbum,
  type LibraryArtist,
} from "../../utils/libraryPageData.ts";
import { ARTIST_TRACK_LIMIT, libraryViewQueryOptions } from "../../utils/libraryViewQuery.ts";
import { useFriendLibrariesRefresh, useLibraryViewData } from "./libraryShared.tsx";
import { useLibraryActions } from "./useLibraryActions.tsx";
import { libraryArtistPlayback } from "./LibraryCards";
import { useLibraryCards } from "./useLibraryCards.tsx";
import { useLibraryRescan } from "./libraryRescans.ts";
import { LibraryScanProgress } from "./LibraryScanProgress.tsx";

const isSingle = (album: LibraryAlbum) => ["Single", "EP"].includes(releaseTypeOf(album) ?? "");

function buildArtistSections(artist: LibraryArtist, albums: LibraryAlbum[]) {
  const owned = albums
    .filter((album) => String(album.artistId) === String(artist.id))
    .sort(newestReleaseFirst);
  const { mbid } = artist;
  const appearsOn = mbid
    ? albums
        .filter((album) => !owned.includes(album) && album.creditedArtistMbids?.includes(mbid))
        .sort(newestReleaseFirst)
    : [];
  const releases = owned.filter((album) => !isSingle(album));
  const sections = [
    { title: "Albums", albums: releases, showArtist: false },
    { title: "Singles and EPs", albums: owned.filter(isSingle), showArtist: false },
    { title: "Appears on", albums: appearsOn, showArtist: true },
  ].filter((section) => section.albums.length);
  return { owned, sections };
}

function useArtistLibraryData(artistId: string) {
  const [searchParams] = useSearchParams();
  const navigate = useNavigate();
  const forcePreview = import.meta.env.DEV && searchParams.get("preview") === "1";
  const options = libraryViewQueryOptions({ artistId, preview: forcePreview });
  const query = useQuery(options);
  const view = useLibraryViewData(query.data, forcePreview);
  const actions = useLibraryActions({
    ...view,
    libraryQueryKey: options.queryKey,
    forcePreview,
    onRemoved(removal) {
      if (removal.kind === "artist" && String(removal.entity.id) === artistId) {
        navigate(forcePreview ? "/library/artists?preview=1" : "/library/artists");
      }
    },
  });
  const { byId } = useConnectedFriendLibraries(!forcePreview);
  const { renderAlbumCard, artistMbidMenuItems, modals, playbackFor } = useLibraryCards({
    actions,
    library: view.library,
    isPreviewLibrary: forcePreview,
    connectedFriendsById: byId,
    artistId,
  });
  const rescan = useLibraryRescan();
  useFriendLibrariesRefresh();
  const artist = actions.artistsById.get(artistId);
  const state = {
    loading: query.isLoading,
    error: query.error,
    retry: query.refetch,
  };
  return {
    state,
    artist,
    actions,
    artistTracks: query.data?.artistTracks,
    albums: view.library.albums,
    searchParams,
    playbackFor,
    renderAlbumCard,
    artistMbidMenuItems,
    modals,
    scanProgress: rescan && <LibraryScanProgress status={rescan.status} subject={rescan.label} />,
  };
}

function artistSongs(artist: LibraryArtist, data: ReturnType<typeof useArtistLibraryData>) {
  const { artistTracks, actions, albums, playbackFor } = data;
  const name = artist.name || "Unknown Artist";
  const { owned, sections } = buildArtistSections(
    artist,
    albums.filter((album) => actions.albumAvailability(album).available > 0),
  );
  const mostPlayed = artistTracks?.mostPlayed;
  const tracks = artistTracks
    ? artistTracks.trackIds
        .map((id) => actions.tracksById.get(String(id)))
        .filter((track) => track !== undefined)
    : owned.flatMap(actions.getAlbumTracks);
  const trackTotal = artistTracks?.total ?? tracks.length;
  const visible = tracks.slice(0, ARTIST_TRACK_LIMIT);

  const playback = trackTotal ? libraryArtistPlayback(artist, actions, playbackFor) : null;
  return { name, owned, sections, mostPlayed, trackTotal, visible, playback };
}

export function useLibraryArtist(artistId: string) {
  const data = useArtistLibraryData(artistId);
  const {
    state,
    artist,
    actions,
    searchParams,
    renderAlbumCard,
    artistMbidMenuItems,
    modals,
    scanProgress,
  } = data;
  if (!artist) return { ...state, local: undefined };
  const { name, owned, sections, mostPlayed, trackTotal, visible, playback } = artistSongs(
    artist,
    data,
  );
  return {
    ...state,
    local: {
      artist,
      actions,
      modals,
      playback,
      matchItems: artistMbidMenuItems(artist),
      scanProgress,
      id: String(artist.id),
      mbid: data.artistTracks ? (artist.mbid ?? undefined) : undefined,
      name,
      coverUrl: artist.coverUrl,
      albumCount: owned.length,
      trackCount: trackTotal,
      visibleCount: visible.length,
      trackLabel: mostPlayed ? "Most played" : "Tracks",
      songs: visible.length ? (
        <TrackList
          label={mostPlayed ? `${name} most played` : `${name} tracks`}
          variant="compact"
          highlightKey={searchParams.get("track")}
          selectionMenu={actions.trackSelectionMenu(visible)}
          rows={visible.map((track, index) => {
            const row = actions.buildLibraryTrackRow(track, index, visible);
            return { ...row, ...playback?.track(track.id), subtitle: row.album?.label };
          })}
        />
      ) : null,
      albums: sections.map(({ title, albums, showArtist }) => {
        const showType = new Set(albums.map(releaseTypeOf)).size > 1;
        return (
          <div key={title} className="artist-owned-releases">
            {title !== "Albums" ? <h3 className="artist-section-title">{title}</h3> : null}
            <div className="native-library-grid">
              {albums.map((album) =>
                renderAlbumCard(album, { showArtist, showType, showTotal: false }),
              )}
            </div>
          </div>
        );
      }),
    },
  };
}

export type LocalArtist = NonNullable<ReturnType<typeof useLibraryArtist>["local"]>;
