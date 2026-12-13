import { useCatalogPlayback } from "../hooks/useCatalogPlayback";
import { Link, useParams, useSearchParams } from "react-router";
import { useCollectionTint } from "../hooks/useCollectionTint.ts";
import { AlertCircle } from "../components/icons";
import RouteLink from "../components/RouteLink";
import { SkeletonLibraryGrid, SkeletonStatus } from "../components/Skeletons";
import StatePanel from "../components/StatePanel";
import { useDocumentTitle } from "../hooks/useDocumentTitle";
import { resolveAuthenticatedApiAssetUrl } from "../utils/api/core.ts";
import { BrowsePlaylistCard } from "./DiscoverPlaylistSection";
import { playlistCategoryPath, usePlaylistShelf, useSyncedPlaylistIds } from "./usePlaylistShelf";
import { useQuery } from "@tanstack/react-query";
import { useAuth } from "../contexts/AuthContext";
import { playlistDirectoryQueryOptions } from "../queryOptions";
import { decadeLabel } from "../../../lib/browsePlaylists.ts";
import { formatTrackTotal } from "./playlists/playlistPageUtils";
import type { BrowseShelfPlaylist } from "./DiscoverPlaylistSection";

function useDirectory(categoryId: string) {
  const { user } = useAuth();
  const [params] = useSearchParams();
  const {
    data: directory = [],
    error,
    refetch,
    isFetching,
  } = useQuery(playlistDirectoryQueryOptions(user?.id));
  const selected = directory.find((entry) => categoryId === "genre-" + entry.key);
  const decades = [
    ...new Set(selected?.decades ?? directory.flatMap(({ decades }) => decades)),
  ].sort((a, b) => b - a);
  const decade = decades.find(
    (year) =>
      categoryId === "decade-" + decadeLabel(year) ||
      (selected?.decades.includes(year) && params.get("year") === String(year)),
  );
  const first = directory[0];
  const available = decade
    ? directory.filter((entry) => entry.decades.includes(decade))
    : directory;
  return { error, isFetching, refetch, first, selected, decade, decades, available };
}

function PlaylistExplorer({
  categoryId,
  playlists,
}: {
  categoryId: string;
  playlists: BrowseShelfPlaylist[];
}) {
  const { error, isFetching, refetch, first, selected, decade, decades, available } =
    useDirectory(categoryId);
  const syncedId = useSyncedPlaylistIds();
  const playbackFor = useCatalogPlayback();
  const visible =
    selected && decade
      ? playlists.filter(({ id }) => id === `${decade}s-${selected.key}`)
      : playlists;
  if (error)
    return (
      <StatePanel
        role="alert"
        title="Couldn’t load genres"
        retrying={isFetching}
        onRetry={() => refetch()}
      />
    );
  return (
    <div className="playlist-explorer">
      <nav aria-label="Genres" className="playlist-explorer__genres">
        {decade && (
          <Link
            to={playlistCategoryPath("decade-" + decadeLabel(decade))}
            aria-current={!selected || undefined}
          >
            All genres
          </Link>
        )}
        {available.map(({ key, name }) => (
          <Link
            key={key}
            aria-current={selected?.key === key || undefined}
            to={playlistCategoryPath("genre-" + key) + (decade ? "?year=" + decade : "")}
          >
            {name}
          </Link>
        ))}
      </nav>
      <div>
        <nav aria-label="Decades" className="playlist-explorer__decades">
          {first && (
            <Link
              aria-current={!decade || undefined}
              to={playlistCategoryPath("genre-" + (selected ?? first).key)}
            >
              All decades
            </Link>
          )}
          {decades.map((year) => (
            <Link
              key={year}
              aria-current={year === decade || undefined}
              to={
                selected
                  ? playlistCategoryPath(categoryId) + "?year=" + year
                  : playlistCategoryPath("decade-" + decadeLabel(year))
              }
            >
              {decadeLabel(year)}
            </Link>
          ))}
        </nav>
        {visible.map((playlist) => (
          <BrowsePlaylistCard
            row
            key={playlist.id}
            playlist={playlist}
            detail="Aurral"
            count={formatTrackTotal(playlist.trackCount)}
            syncedId={syncedId(playlist)}
            playbackFor={playbackFor}
          />
        ))}
      </div>
    </div>
  );
}

function useCategory(id: string) {
  const { shelf, madeForYou, community, forYou } = usePlaylistShelf();
  if (id === "made-for-you")
    return {
      source: madeForYou,
      category: { name: "From your Library", playlists: madeForYou.data?.mixes },
    };
  if (id === "community")
    return {
      source: community,
      category: { name: "Community", playlists: community.data?.playlists },
    };
  if (id === "for-you") return { source: shelf, category: { name: "Discover", playlists: forYou } };
  const browse = shelf.data?.categories.find((entry) => entry.id === id);
  return { source: shelf, category: browse, browse };
}

export default function DiscoverPlaylistCategoryPage() {
  const categoryId = useParams().categoryId ?? "";
  const { category, source, browse } = useCategory(categoryId);
  const syncedId = useSyncedPlaylistIds();
  const playbackFor = useCatalogPlayback();
  useDocumentTitle(category?.name ?? "Playlists");
  const tint = useCollectionTint(
    resolveAuthenticatedApiAssetUrl(category?.playlists?.[0]?.artworkUrl),
  );

  const renderBody = () => {
    if (browse) return <PlaylistExplorer categoryId={categoryId} playlists={browse.playlists} />;
    if (category?.playlists?.length) {
      return (
        <div className="catalog-grid">
          {category.playlists.map((playlist) => (
            <BrowsePlaylistCard
              key={playlist.provider + ":" + playlist.id}
              playlist={playlist}
              syncedId={syncedId(playlist)}
              playbackFor={playbackFor}
            />
          ))}
        </div>
      );
    }
    if (source.isPending) {
      return (
        <SkeletonStatus label="Loading playlists">
          <SkeletonLibraryGrid count={12} kind="playlist" className="catalog-grid" />
        </SkeletonStatus>
      );
    }
    if (source.error) {
      return (
        <StatePanel
          role="alert"
          icon={<AlertCircle />}
          title="Couldn’t load playlists"
          message="Try again in a moment."
          retrying={source.isFetching}
          onRetry={() => source.refetch()}
        />
      );
    }
    return (
      <StatePanel role="status" title="No playlists here right now">
        <RouteLink className="btn btn-secondary" to="/discover/playlists">
          All playlists
        </RouteLink>
      </StatePanel>
    );
  };

  return (
    <div
      className="discover-playlists-page"
      style={tint ? { "--collection-tint": tint } : undefined}
    >
      <h1 className="page-title discover-playlists-page__title">
        {browse ? "Playlists" : (category?.name ?? "Playlists")}
      </h1>
      {renderBody()}
    </div>
  );
}
