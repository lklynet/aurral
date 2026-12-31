import { lazy, Suspense, useEffect, useMemo } from "react";
import { useQuery } from "@tanstack/react-query";
import { parseResponse, type InferResponseType } from "hono/client";
import { libraryAlbumPath } from "../../../lib/albumPath.ts";
import { DiscoverRail } from "../components/DiscoverRail";
import { ShowFeedTile } from "../components/DiscoverFeed";
import { AlbumCard } from "../components/AlbumCard";
import { GUEST } from "../utils/server.ts";
import { useCatalogPlayback } from "../hooks/useCatalogPlayback";
import { useAuth } from "../contexts/AuthContext";
import { useAfterPaint } from "../hooks/useAfterPaint.ts";
import { useNearbyShows } from "../hooks/useNearbyShows";
import { useWebSocketChannel } from "../hooks/useWebSocket";
import { queryClient, queryKeys } from "../queryClient";
import { libraryMiscClient } from "../utils/api/clients/libraryMisc.ts";
import {
  fetchLibraryPage,
  libraryPageParams,
  type LibraryPageResponse,
} from "../utils/api/endpoints/library.ts";
import { readStaleView, writeStaleView } from "../utils/staleViewCache.ts";
import { isRecord } from "../../../lib/isRecord.ts";
import { ReleaseCard } from "./DiscoverCards";
import { DiscoverPlaylistSection, type BrowseShelfPlaylist } from "./DiscoverPlaylistSection";
import { playlistCategoryPath } from "./usePlaylistShelf";
import { useReleaseAlbumAction } from "./useReleaseAlbumAction";

const NearbyLocationControl = lazy(() => import("../components/NearbyLocationControl"));

const recentAlbums = { kind: "albums", page: 1, pageSize: 20, sort: "newest" } as const;
const playedAlbums = { kind: "albums", page: 1, pageSize: 6, sort: "played" } as const;

type RecentReleasesResponse = InferResponseType<
  (typeof libraryMiscClient)["recent-releases"]["$get"],
  200
>;

const isLibraryPageResponse = (value: unknown): value is LibraryPageResponse =>
  isRecord(value) &&
  Array.isArray(value.albums) &&
  Array.isArray(value.artists) &&
  typeof value.total === "number";

const isRecentReleasesResponse = (value: unknown): value is RecentReleasesResponse =>
  Array.isArray(value);

function useAlbumPage(name: string, page: typeof recentAlbums | typeof playedAlbums) {
  const { user } = useAuth();
  const cacheKey = user?.id != null ? `discover:${name}:${user.id}` : null;
  const initialData = useMemo(
    () => (cacheKey ? (readStaleView(cacheKey, isLibraryPageResponse) ?? undefined) : undefined),
    [cacheKey],
  );
  const { data } = useQuery({
    queryKey: queryKeys.libraryPage(libraryPageParams(page)),
    queryFn: ({ signal }) => fetchLibraryPage(page, { signal }),
    enabled: !GUEST,
    initialData,
    initialDataUpdatedAt: 0,
    staleTime: 15_000,
  });
  useEffect(() => {
    if (cacheKey && data) writeStaleView(cacheKey, data);
  }, [cacheKey, data]);
  return data;
}

/** The albums played last, as tiles in full rows of two. */
export function JumpBackIn() {
  const playbackFor = useCatalogPlayback();
  const albums = useAlbumPage("played-albums", playedAlbums)?.albums ?? [];
  const tiles = albums.slice(0, albums.length - (albums.length % 2));
  if (!tiles.length) return null;
  return (
    <section className="jump-back-in">
      <h2 className="artist-section-title--discover">Jump back in</h2>
      <div className="jump-back-in__tiles">
        {tiles.map((album) => (
          <AlbumCard
            key={album.id}
            row
            name={album.title}
            artistName={album.albumArtist}
            detail=""
            mbid={album.releaseGroupMbid}
            libraryId={album.id}
            link={{ to: libraryAlbumPath(album) }}
            coverUrl={album.coverUrl}
            playbackFor={playbackFor}
          />
        ))}
      </div>
    </section>
  );
}

export function RecentlyAdded({ maxItems }: { maxItems?: number } = {}) {
  const playbackFor = useCatalogPlayback();
  const data = useAlbumPage("recent-albums", recentAlbums);
  if (!data?.albums.length) return null;
  const albums = maxItems !== undefined ? data.albums.slice(0, maxItems) : data.albums;
  return (
    <DiscoverRail title="Recently added" viewAllTo="/library/albums?sort=newest">
      {albums.map((album) => (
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

export function PlaylistsForYou({ forYou }: { forYou: BrowseShelfPlaylist[] }) {
  return (
    <DiscoverPlaylistSection
      title="Playlists you might like"
      playlists={forYou}
      viewAllTo={playlistCategoryPath("for-you")}
    />
  );
}

export function NewReleases() {
  const playbackFor = useCatalogPlayback();
  const { user } = useAuth();
  const afterPaint = useAfterPaint();
  const action = useReleaseAlbumAction();
  const cacheKey = user?.id != null ? `discover:recent-releases:${user.id}` : null;
  const initialData = useMemo(
    () => (cacheKey ? (readStaleView(cacheKey, isRecentReleasesResponse) ?? undefined) : undefined),
    [cacheKey],
  );
  const { data } = useQuery({
    queryKey: [...queryKeys.releases(), "rail", user?.id],
    queryFn: ({ signal }) =>
      parseResponse(libraryMiscClient["recent-releases"].$get(undefined, { init: { signal } })),
    enabled: afterPaint,
    initialData,
    initialDataUpdatedAt: 0,
    staleTime: 5 * 60 * 1000,
  });
  useEffect(() => {
    if (cacheKey && data) writeStaleView(cacheKey, data);
  }, [cacheKey, data]);
  useWebSocketChannel(
    "library",
    (msg) => {
      if (msg.type === "release_metadata_refreshed")
        queryClient.invalidateQueries({ queryKey: queryKeys.releases() });
    },
    { enabled: afterPaint },
  );
  if (!data?.length) return null;
  return (
    <DiscoverRail title="New releases from your artists" viewAllTo="/discover/releases">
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
  const afterPaint = useAfterPaint();
  const { data, loading, error, control } = useNearbyShows({ enabled: afterPaint });
  if (!afterPaint || loading) return null;
  if (!data?.location || error) {
    return (
      <section className="artist-discover-rail shows-location-prompt">
        <div>
          <h2 className="artist-section-title--discover">Shows near you</h2>
          <p className="shows-location-description" role={error ? "alert" : undefined}>
            {error || "Find concerts by artists you listen to."}
          </p>
        </div>
        <Suspense fallback={null}>
          <NearbyLocationControl {...control} />
        </Suspense>
      </section>
    );
  }
  if (!data.shows.length) return null;
  return (
    <DiscoverRail title="Shows near you" viewAllTo="/shows">
      {data.shows.map((show) => (
        <ShowFeedTile key={show.id} show={show} feedStyle="wide" />
      ))}
    </DiscoverRail>
  );
}
