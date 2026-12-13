import { useCollectionTint } from "../hooks/useCollectionTint";
import { AlertCircle } from "../components/icons";
import RouteLink from "../components/RouteLink";
import StatePanel from "../components/StatePanel";
import { useDocumentTitle } from "../hooks/useDocumentTitle";
import { resolveAuthenticatedApiAssetUrl } from "../utils/api/core";
import { DiscoverPlaylistSection, type BrowseShelfPlaylist } from "./DiscoverPlaylistSection";
import { DiscoverMixes } from "./DiscoverMixes";
import { playlistCategoryPath, usePlaylistShelf } from "./usePlaylistShelf";

export default function DiscoverPlaylistsPage() {
  useDocumentTitle("Playlists");
  const { madeForYou, shelf, community, forYou } = usePlaylistShelf();
  const browse = shelf.data?.categories ?? [];
  const genre = browse.find((category) => category.group === "genre");
  const decades = browse.filter((category) => category.group === "decade");
  const picks = new Set(forYou.map(({ provider, id }) => provider + ":" + id));
  const unseen = ({ provider, id }: BrowseShelfPlaylist) => !picks.has(provider + ":" + id);
  const throwbacks = decades.flatMap((category) => category.playlists.filter(unseen).slice(0, 1));
  const lead = madeForYou.data?.mixes[0] ?? forYou[0];
  const tint = useCollectionTint(resolveAuthenticatedApiAssetUrl(lead?.artworkUrl));

  return (
    <div
      className="discover-playlists-page"
      style={tint ? { "--collection-tint": tint } : undefined}
    >
      <header className="playlist-browse-heading">
        <h1 className="page-title">Playlists</h1>
        {genre && (
          <RouteLink className="section-show-all" to={playlistCategoryPath(genre.id)}>
            Genres
          </RouteLink>
        )}
        {decades[0] && (
          <RouteLink className="section-show-all" to={playlistCategoryPath(decades[0].id)}>
            Decades
          </RouteLink>
        )}
      </header>
      <DiscoverMixes />
      <DiscoverPlaylistSection
        title="Discover"
        playlists={forYou}
        viewAllTo={playlistCategoryPath("for-you")}
      />
      {shelf.error && (
        <StatePanel
          role="alert"
          icon={<AlertCircle />}
          title="Couldn’t load playlists"
          message="Try again in a moment."
          retrying={shelf.isFetching}
          onRetry={() => shelf.refetch()}
        />
      )}
      <DiscoverPlaylistSection
        title="Community"
        playlists={community.data?.playlists.filter(unseen)}
        viewAllTo={playlistCategoryPath("community")}
      />
      <DiscoverPlaylistSection title="Throwbacks" playlists={throwbacks} />
    </div>
  );
}
