import { CatalogFavoriteButton } from "../components/CatalogFavoriteButton";
import { Link } from "react-router";
import { DiscoverRail } from "../components/DiscoverRail";
import PlaylistCard from "../components/PlaylistCard";
import { browsePlaylistPath } from "../navigation/playlistPaths.ts";
import { resolveAuthenticatedApiAssetUrl } from "../utils/api/core.ts";
import { formatTrackTotal } from "./playlists/playlistPageUtils";
import type { BrowseProvider } from "../../../lib/browsePlaylists.ts";
import { usePlaylistClaims } from "./usePlaylistShelf";
import { friendPath } from "../../../lib/profilePaths.ts";

export interface BrowseShelfPlaylist {
  provider: BrowseProvider;
  id: string;
  name: string;
  artworkUrl: string | null;
  trackCount: number;
  curator: string | null;
}

export function CuratorLink({ curator }: { curator: string }) {
  return (
    <Link className="playlist-card__curator" to={friendPath(curator.replace(/^@/, ""))}>
      {curator}
    </Link>
  );
}

export const browsePlaylistMeta = (playlist: BrowseShelfPlaylist) =>
  playlist.provider === "community" && playlist.curator ? (
    <>
      <CuratorLink curator={playlist.curator} /> · {formatTrackTotal(playlist.trackCount)}
    </>
  ) : (
    formatTrackTotal(playlist.trackCount)
  );

export function BrowsePlaylistCard({
  playlist,
  claim,
}: {
  playlist: BrowseShelfPlaylist;
  claim?: "synced" | "saved";
}) {
  const { provider, id, name, artworkUrl, trackCount } = playlist;
  return (
    <PlaylistCard
      to={browsePlaylistPath(provider, id)}
      state={{ seed: { name, artworkUrl, trackCount } }}
      name={name}
      artworkUrl={resolveAuthenticatedApiAssetUrl(artworkUrl) || null}
      meta={browsePlaylistMeta(playlist)}
      action={<CatalogFavoriteButton item={{ kind: "playlist", id, name, provider, artworkUrl }} />}
      claim={claim}
    />
  );
}

export function DiscoverPlaylistSection({
  title,
  playlists = [],
  viewAllTo,
}: {
  title: string;
  playlists?: BrowseShelfPlaylist[];
  viewAllTo?: string;
}) {
  const claimOf = usePlaylistClaims();
  if (playlists.length === 0) return null;
  return (
    <DiscoverRail title={title} viewAllTo={viewAllTo}>
      <div className="discover-playlist-cards">
        {playlists.map((playlist) => (
          <BrowsePlaylistCard
            key={playlist.provider + ":" + playlist.id}
            playlist={playlist}
            claim={claimOf(playlist)}
          />
        ))}
      </div>
    </DiscoverRail>
  );
}
