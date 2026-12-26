import { useShareMenuItem } from "../hooks/useShareAction.ts";
import { GUEST } from "../utils/server.ts";
import listenBrainz from "../../images/logos/listenbrainz-color.svg";
import { playlistTasteKey } from "../../../lib/tasteProfile.ts";
import { useTasteMenuItem } from "../hooks/useTasteMenuItem";
import { useCatalogFavorite } from "../hooks/useCatalogFavorites";
import { Link } from "react-router";
import { DiscoverRail } from "../components/DiscoverRail";
import { LibraryPlaylistCard, PlaylistCard } from "../components/PlaylistCard";
import { RefreshCw } from "../components/icons";
import { useAuth } from "../contexts/AuthContext";
import { useCatalogPlayback, type CatalogPlayback } from "../hooks/useCatalogPlayback";
import { useQuery } from "@tanstack/react-query";
import { browsePlaylistQueryOptions } from "../queryOptions";
import { playlistPlaybackCounts } from "../utils/trackAvailability";
import { mapPreviewTracks } from "./deezerPreviewTracks";
import { usePlaylistSync, type LoadedBrowsePlaylist } from "./PlaylistSync";
import { browsePlaylistPath } from "../navigation/playlistPaths.ts";
import { resolveAuthenticatedApiAssetUrl } from "../utils/api/core.ts";
import { formatTrackTotal } from "./playlists/playlistPageUtils";
import {
  playlistSourceIdentity,
  playlistSourceLabel,
  type BrowseProvider,
} from "../../../lib/browsePlaylists.ts";
import { useSyncedPlaylists, type SyncedPlaylist } from "./usePlaylistShelf";
import { friendPath } from "../../../lib/profilePaths.ts";

export interface BrowseShelfPlaylist {
  provider: BrowseProvider;
  id: string;
  name: string;
  updatedAt?: string | null;
  description?: string | null;
  artworkUrl: string | null;
  trackCount: number;
  curator: string | null;
}

export function CuratorLink({ curator }: { curator: string }) {
  if (GUEST) return <span>{curator}</span>;
  return (
    <Link className="playlist-card__curator" to={friendPath(curator.replace(/^@/, ""))}>
      {curator}
    </Link>
  );
}

type PlaylistSummary = Omit<BrowseShelfPlaylist, "curator" | "trackCount" | "artworkUrl"> & {
  curator?: string | null;
  trackCount?: number | null;
  artworkUrl?: string | null;
};

function playlistDetail({
  provider,
  curator,
  trackCount,
  description,
  updatedAt,
}: PlaylistSummary) {
  const source = playlistSourceLabel[provider];
  if (provider === "listenbrainz")
    return (
      <>
        <img className="listenbrainz-mark" src={listenBrainz} alt="" width="12" height="13" />{" "}
        {source}
        {updatedAt &&
          " · " +
            new Date(updatedAt).toLocaleDateString(undefined, { month: "short", day: "numeric" })}
      </>
    );
  if (provider === "community" && curator)
    return (
      <>
        {source} · <CuratorLink curator={curator} />
      </>
    );
  const tagline = description?.trim();
  if ((provider === "discovery" || provider === "mix") && tagline) return tagline;
  return trackCount == null ? source : `${source} · ${formatTrackTotal(trackCount)}`;
}

function playbackCounts(playlist: LoadedBrowsePlaylist) {
  return playlistPlaybackCounts(mapPreviewTracks(playlist.tracks, playlist.id));
}

interface BrowseCardProps {
  playlist: PlaylistSummary;
  playbackFor: CatalogPlayback;
  row?: boolean;
  detail?: string;
}

export function BrowsePlaylistCard({
  synced,
  ...props
}: BrowseCardProps & { synced?: SyncedPlaylist }) {
  if (!synced) return <CatalogPlaylistCard {...props} />;
  const { playlist, detail, ...card } = props;
  return (
    <LibraryPlaylistCard
      {...card}
      {...synced}
      detail={detail ?? playlistDetail({ ...playlist, trackCount: synced.playlist.trackCount })}
    />
  );
}

function CatalogPlaylistCard({ playlist, playbackFor, row, detail }: BrowseCardProps) {
  const { provider, id, name, artworkUrl, trackCount } = playlist;
  const { user } = useAuth();
  const { canSync, busy, requestSync, dialog } = usePlaylistSync(provider, id);
  const { data: counts = null } = useQuery({
    ...browsePlaylistQueryOptions(user?.id, provider, id),
    enabled: false,
    select: playbackCounts,
  });
  const item = {
    kind: "playlist" as const,
    id,
    name,
    provider,
    artworkUrl,
    curator: playlist.curator,
    trackCount,
  };
  const favorite = useCatalogFavorite(item);
  const share = useShareMenuItem();
  const tasteItem = useTasteMenuItem();
  const action = GUEST
    ? share({ kind: "playlist", provider, playlistId: id }, name)
    : tasteItem(playlistTasteKey(playlistSourceIdentity(item)));
  const playable = counts ? counts.full + counts.previews > 0 : trackCount !== 0;
  const sync = {
    id: "sync",
    label: "Sync playlist",
    icon: RefreshCw,
    disabled: busy,
    onSelect: () => requestSync(),
  };
  return (
    <>
      <PlaylistCard
        row={row}
        link={{
          to: browsePlaylistPath(provider, id),
          state: {
            seed: {
              name,
              description: playlist.description ?? undefined,
              artworkUrl,
              trackCount: trackCount ?? undefined,
            },
          },
        }}
        name={name}
        artworkUrl={resolveAuthenticatedApiAssetUrl(artworkUrl)}
        detail={detail ?? playlistDetail(playlist)}
        favorite={favorite}
        playback={playable ? playbackFor({ ...item, fullTrackCount: counts?.full }) : null}
        sync={canSync ? sync : undefined}
        items={action ? [action] : []}
      />
      {dialog}
    </>
  );
}

export function DiscoverPlaylistSection({
  title,
  className,
  playlists = [],
  viewAllTo,
}: {
  title: string;
  className?: string;
  playlists?: BrowseShelfPlaylist[];
  viewAllTo?: string;
}) {
  const { findSynced } = useSyncedPlaylists();
  const playbackFor = useCatalogPlayback();
  if (playlists.length === 0) return null;
  return (
    <DiscoverRail title={title} className={className} viewAllTo={viewAllTo}>
      <div className="discover-playlist-cards">
        {playlists.map((playlist) => (
          <BrowsePlaylistCard
            key={playlist.provider + ":" + playlist.id}
            playlist={playlist}
            synced={findSynced(playlist)}
            playbackFor={playbackFor}
          />
        ))}
      </div>
    </DiscoverRail>
  );
}
