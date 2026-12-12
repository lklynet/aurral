import { useCatalogFavorite } from "../hooks/useCatalogFavorites";
import { Link } from "react-router";
import { DiscoverRail } from "../components/DiscoverRail";
import { PlaylistCard } from "../components/PlaylistCard";
import { Check, RefreshCw } from "../components/icons";
import Tooltip from "../components/Tooltip";
import { useAuth } from "../contexts/AuthContext";
import { useCatalogPlayback, type CatalogPlayback } from "../hooks/useCatalogPlayback";
import { useQuery } from "@tanstack/react-query";
import { browsePlaylistQueryOptions } from "../queryOptions";
import { playlistPlaybackCounts } from "../utils/trackAvailability";
import { mapPreviewTracks } from "./deezerPreviewTracks";
import { usePlaylistSync, type LoadedBrowsePlaylist } from "./PlaylistSync";
import { browsePlaylistPath, playlistPath } from "../navigation/playlistPaths.ts";
import { resolveAuthenticatedApiAssetUrl } from "../utils/api/core.ts";
import { formatTrackTotal, playlistPlaybackDetail } from "./playlists/playlistPageUtils";
import type { BrowseProvider } from "../../../lib/browsePlaylists.ts";
import { useSyncedPlaylistIds } from "./usePlaylistShelf";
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

type PlaylistSummary = Omit<BrowseShelfPlaylist, "curator" | "trackCount" | "artworkUrl"> &
  Partial<Pick<BrowseShelfPlaylist, "curator" | "trackCount" | "artworkUrl">>;

function playlistDetail(
  playlist: PlaylistSummary,
  counts: ReturnType<typeof playlistPlaybackCounts> | null,
) {
  const { trackCount, provider, curator } = playlist;
  if (provider === "community" && curator)
    return (
      <>
        <CuratorLink curator={curator} />
        {trackCount != null && " · " + formatTrackTotal(trackCount)}
      </>
    );
  if (counts?.full || counts?.previews) return playlistPlaybackDetail(counts);
  if (trackCount == null) return "Playlist";
  return provider === "mix" ? `${trackCount} in Library` : formatTrackTotal(trackCount);
}

function playbackCounts(playlist: LoadedBrowsePlaylist) {
  return playlistPlaybackCounts(mapPreviewTracks(playlist.tracks, playlist.id));
}

export function BrowsePlaylistCard({
  playlist,
  syncedId,
  playbackFor,
  row,
  detail,
}: {
  playlist: PlaylistSummary;
  syncedId?: string;
  playbackFor: CatalogPlayback;
  row?: boolean;
  detail?: string;
}) {
  const { provider, id, name, artworkUrl, trackCount } = playlist;
  const { user } = useAuth();
  const { canSync, busy, requestSync, dialog } = usePlaylistSync(provider, id);
  const { data: counts = null } = useQuery({
    ...browsePlaylistQueryOptions(user?.id, provider, id),
    enabled: false,
    select: playbackCounts,
  });
  const item = { kind: "playlist" as const, id, name, provider, artworkUrl };
  const favorite = useCatalogFavorite(item);
  const playable = counts ? counts.full + counts.previews > 0 : trackCount !== 0;
  const sync = syncedId
    ? { id: "open-sync", label: "Open synced playlist", icon: Check, to: playlistPath(syncedId) }
    : {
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
          state: { seed: { name, artworkUrl, trackCount } },
        }}
        name={name}
        artworkUrl={resolveAuthenticatedApiAssetUrl(artworkUrl)}
        detail={detail ?? playlistDetail(playlist, counts)}
        favorite={favorite}
        playback={playable ? playbackFor({ ...item, playFull: Boolean(counts?.full) }) : null}
        sync={canSync ? sync : undefined}
        badge={
          syncedId && (
            <Tooltip content="Synced to your playlists">
              <span
                className="playlist-card__claim"
                role="img"
                aria-label="Synced to your playlists"
                tabIndex={0}
              >
                <RefreshCw strokeWidth={2.5} aria-hidden="true" />
              </span>
            </Tooltip>
          )
        }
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
  const syncedId = useSyncedPlaylistIds();
  const playbackFor = useCatalogPlayback();
  if (playlists.length === 0) return null;
  return (
    <DiscoverRail title={title} className={className} viewAllTo={viewAllTo}>
      <div className="discover-playlist-cards">
        {playlists.map((playlist) => (
          <BrowsePlaylistCard
            key={playlist.provider + ":" + playlist.id}
            playlist={playlist}
            syncedId={syncedId(playlist)}
            playbackFor={playbackFor}
          />
        ))}
      </div>
    </DiscoverRail>
  );
}
