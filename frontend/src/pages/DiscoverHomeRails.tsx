import { useQuery } from "@tanstack/react-query";
import { parseResponse } from "hono/client";
import { libraryAlbumPath } from "../../../lib/albumPath.ts";
import { DiscoverRail } from "../components/DiscoverRail";
import { ShowFeedTile } from "../components/DiscoverFeed";
import { AlbumCard } from "../components/AlbumCard";
import { useCatalogPlayback } from "../hooks/useCatalogPlayback";
import { useAuth } from "../contexts/AuthContext";
import { useNearbyShows } from "../hooks/useNearbyShows";
import { useWebSocketChannel } from "../hooks/useWebSocket";
import { queryClient, queryKeys } from "../queryClient";
import { libraryMiscClient } from "../utils/api/clients/libraryMisc.ts";
import { fetchLibraryPage, libraryPageParams } from "../utils/api/endpoints/library.ts";
import { ReleaseCard } from "./DiscoverCards";
import { DiscoverPlaylistSection } from "./DiscoverPlaylistSection";
import { playlistCategoryPath, usePlaylistShelf } from "./usePlaylistShelf";
import { useReleaseAlbumAction } from "./useReleaseAlbumAction";

const recentAlbums = { kind: "albums", page: 1, pageSize: 20, sort: "newest" } as const;

export function RecentlyAdded() {
  const playbackFor = useCatalogPlayback();
  const { data } = useQuery({
    queryKey: queryKeys.libraryPage(libraryPageParams(recentAlbums)),
    queryFn: ({ signal }) => fetchLibraryPage(recentAlbums, { signal }),
    staleTime: 15_000,
  });
  if (!data?.albums.length) return null;
  return (
    <DiscoverRail title="Recently added" viewAllTo="/library/albums?sort=newest">
      {data.albums.map((album) => (
        <AlbumCard
          key={album.id}
          name={album.title}
          artistName={album.albumArtist}
          artistId={data.artists.find((artist) => artist.id === album.artistId)?.mbid}
          mbid={album.releaseGroupMbid}
          libraryId={album.id}
          link={{ to: libraryAlbumPath(album) }}
          coverUrl={album.coverUrl}
          playbackFor={playbackFor}
        />
      ))}
    </DiscoverRail>
  );
}

export function PlaylistsForYou() {
  const { data } = usePlaylistShelf("featured");
  const shelf = data?.forYou.length
    ? { id: "for-you", playlists: data.forYou }
    : data?.categories.find((category) => category.playlists.length);
  if (!shelf) return null;
  return (
    <DiscoverPlaylistSection
      title="Playlists for you"
      playlists={shelf.playlists}
      viewAllTo={playlistCategoryPath(shelf.id)}
    />
  );
}

export function NewReleases() {
  const playbackFor = useCatalogPlayback();
  const { user } = useAuth();
  const action = useReleaseAlbumAction();
  const { data } = useQuery({
    queryKey: [...queryKeys.releases(), "rail", user?.id],
    queryFn: ({ signal }) =>
      parseResponse(libraryMiscClient["recent-releases"].$get(undefined, { init: { signal } })),
    staleTime: 5 * 60 * 1000,
  });
  useWebSocketChannel("library", (msg) => {
    if (msg.type === "release_metadata_refreshed")
      queryClient.invalidateQueries({ queryKey: queryKeys.releases() });
  });
  if (!data?.length) return null;
  return (
    <DiscoverRail title="New releases" viewAllTo="/discover/releases">
      {data.map((album) => (
        <ReleaseCard
          key={album.id || album.releaseGroupMbid}
          album={album}
          action={action}
          playbackFor={playbackFor}
        />
      ))}
    </DiscoverRail>
  );
}

export function ShowsNearYou() {
  const { bootstrap } = useAuth();
  const { data } = useNearbyShows({ enabled: bootstrap?.ticketmasterConfigured === true });
  if (!data?.shows.length) return null;
  return (
    <DiscoverRail title="Shows near you" viewAllTo="/shows">
      {data.shows.map((show) => (
        <ShowFeedTile key={show.id} show={show} feedStyle="wide" />
      ))}
    </DiscoverRail>
  );
}
