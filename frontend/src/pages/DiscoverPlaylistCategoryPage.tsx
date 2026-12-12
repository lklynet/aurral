import { useCatalogPlayback } from "../hooks/useCatalogPlayback";
import { useParams } from "react-router";
import { useCollectionTint } from "../hooks/useCollectionTint.ts";
import { AlertCircle } from "../components/icons";
import RouteLink from "../components/RouteLink";
import { SkeletonLibraryGrid, SkeletonStatus } from "../components/Skeletons";
import StatePanel from "../components/StatePanel";
import { useDocumentTitle } from "../hooks/useDocumentTitle";
import { resolveAuthenticatedApiAssetUrl } from "../utils/api/core.ts";
import { BrowsePlaylistCard } from "./DiscoverPlaylistSection";
import { usePlaylistCategories, useSyncedPlaylistIds } from "./usePlaylistShelf";

function resolveCategorySource<T, U, V>(categoryId: string, madeForYou: T, community: U, shelf: V) {
  if (categoryId === "made-for-you") return madeForYou;
  if (categoryId === "community") return community;
  return shelf;
}

export default function DiscoverPlaylistCategoryPage() {
  const categoryId = useParams().categoryId ?? "";
  const { categories, madeForYou, shelf, community } = usePlaylistCategories();
  const syncedId = useSyncedPlaylistIds();
  const playbackFor = useCatalogPlayback();
  const category = categories.find((entry) => entry.id === categoryId);
  const source = resolveCategorySource(categoryId, madeForYou, community, shelf);
  useDocumentTitle(category?.name ?? "Playlists");
  const tint = useCollectionTint(
    resolveAuthenticatedApiAssetUrl(category?.playlists[0]?.artworkUrl),
  );

  const renderBody = () => {
    if (category) {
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
          message="Deezer didn’t respond. Try again in a moment."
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
      <h1 className="page-title discover-playlists-page__title">{category?.name ?? "Playlists"}</h1>
      {renderBody()}
    </div>
  );
}
