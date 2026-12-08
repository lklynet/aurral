import { useState } from "react";
import ArtworkImage from "../components/ArtworkImage";
import { useCollectionTint } from "../hooks/useCollectionTint.ts";
import { AlertCircle } from "../components/icons";
import RouteLink from "../components/RouteLink";
import { SkeletonShape, SkeletonStatus } from "../components/Skeletons";
import StatePanel from "../components/StatePanel";
import { useDocumentTitle } from "../hooks/useDocumentTitle";
import { resolveAuthenticatedApiAssetUrl } from "../utils/api/core.ts";
import { useArtworkWash } from "../utils/imageColors.ts";
import { DiscoverPlaylistSection, type BrowseShelfPlaylist } from "./DiscoverPlaylistSection";
import { playlistCategoryPath, usePlaylistCategories } from "./usePlaylistShelf";

const FEATURED_TILES = [
  ["mood", 0, 4],
  ["decade", 0, 2],
  ["genre", 0, 2],
  ["mood", 4, 5],
  ["genre", 2, 3],
] as const;

function CategoryTile({
  id,
  name,
  playlists,
}: {
  id: string;
  name: string;
  playlists: BrowseShelfPlaylist[];
}) {
  const cover = resolveAuthenticatedApiAssetUrl(playlists[0]?.artworkUrl) || null;
  const wash = useArtworkWash(cover);
  return (
    <RouteLink
      to={playlistCategoryPath(id)}
      className="playlist-category-tile"
      style={wash ? { "--tile-wash": `light-dark(${wash.light}, ${wash.dark})` } : undefined}
    >
      <span className="playlist-category-tile__name">{name}</span>
      {cover && (
        <ArtworkImage src={cover} alt="" className="playlist-category-tile__cover" loading="lazy" />
      )}
    </RouteLink>
  );
}

function PlaylistBrowseSection({
  browse,
  featured,
  loading,
  showAll,
  onToggleShowAll,
}: {
  browse: ReturnType<typeof usePlaylistCategories>["browse"];
  featured: ReturnType<typeof usePlaylistCategories>["browse"];
  loading: boolean;
  showAll: boolean;
  onToggleShowAll: () => void;
}) {
  if (loading && browse.length === 0) {
    return (
      <SkeletonStatus
        label="Loading playlists"
        className="playlist-category-grid playlist-category-grid--featured"
      >
        {Array.from({ length: 10 }, (_, index) => (
          <SkeletonShape key={index} className="playlist-category-tile" />
        ))}
      </SkeletonStatus>
    );
  }
  if (browse.length === 0) return null;
  const tiles = showAll ? browse : featured;
  return (
    <section className="playlist-browse" aria-labelledby="playlist-browse-title">
      <div className="artist-discover-rail__header">
        <h2 id="playlist-browse-title" className="artist-section-title--discover">
          Browse
        </h2>
        {browse.length > featured.length && (
          <button
            type="button"
            className="section-show-all"
            aria-expanded={showAll}
            onClick={onToggleShowAll}
          >
            {showAll ? "Fewer categories" : "All categories"}
          </button>
        )}
      </div>
      <div
        className={`playlist-category-grid${showAll ? "" : " playlist-category-grid--featured"}`}
      >
        {tiles.map((category) => (
          <CategoryTile key={category.id} {...category} />
        ))}
      </div>
    </section>
  );
}

function resolveLeadPlaylistArtwork(
  madeForYou: ReturnType<typeof usePlaylistCategories>["madeForYou"],
  shelf: ReturnType<typeof usePlaylistCategories>["shelf"],
  browse: ReturnType<typeof usePlaylistCategories>["browse"],
) {
  const lead = madeForYou.data?.playlists[0] ?? shelf.data?.forYou[0] ?? browse[0]?.playlists[0];
  return resolveAuthenticatedApiAssetUrl(lead?.artworkUrl);
}

export default function DiscoverPlaylistsPage() {
  useDocumentTitle("Playlists");
  const { browse, madeForYou, shelf, community } = usePlaylistCategories();
  const [showAll, setShowAll] = useState(false);
  const featured = FEATURED_TILES.flatMap(([group, start, end]) =>
    browse.filter((category) => category.group === group).slice(start, end),
  );
  const moods = browse.filter((category) => category.group === "mood").slice(0, 2);
  const throwbacks = browse
    .filter((category) => category.group === "decade")
    .flatMap((category) => category.playlists.slice(0, 1));
  const loading = madeForYou.isPending || shelf.isPending;
  const tint = useCollectionTint(resolveLeadPlaylistArtwork(madeForYou, shelf, browse));

  return (
    <div
      className="discover-playlists-page"
      style={tint ? { "--collection-tint": tint } : undefined}
    >
      <h1 className="page-title discover-playlists-page__title">Playlists</h1>
      <DiscoverPlaylistSection
        title="Made for you"
        playlists={madeForYou.data?.playlists}
        viewAllTo={playlistCategoryPath("made-for-you")}
      />
      <DiscoverPlaylistSection
        title="Your genres"
        playlists={shelf.data?.forYou}
        viewAllTo={playlistCategoryPath("for-you")}
      />
      <DiscoverPlaylistSection
        title="Community"
        playlists={community.data?.playlists}
        viewAllTo={playlistCategoryPath("community")}
      />
      <PlaylistBrowseSection
        browse={browse}
        featured={featured}
        loading={loading}
        showAll={showAll}
        onToggleShowAll={() => setShowAll(!showAll)}
      />
      {shelf.error && (
        <StatePanel
          role="alert"
          icon={<AlertCircle />}
          title="Couldn’t load playlists"
          message="Deezer didn’t respond. Try again in a moment."
          retrying={shelf.isFetching}
          onRetry={() => shelf.refetch()}
        />
      )}
      {moods.map((category) => (
        <DiscoverPlaylistSection
          key={category.id}
          title={category.name}
          playlists={category.playlists}
          viewAllTo={playlistCategoryPath(category.id)}
        />
      ))}
      <DiscoverPlaylistSection title="Throwbacks" playlists={throwbacks} />
    </div>
  );
}
