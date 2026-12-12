import { useQuery } from "@tanstack/react-query";
import { DiscoverRail } from "../../components/DiscoverRail";
import { LibraryPlaylistCard } from "../../components/PlaylistCard";
import { useCatalogPlayback } from "../../hooks/useCatalogPlayback";
import { useAuth } from "../../contexts/AuthContext";
import { usePlaylistArtwork } from "../../hooks/usePlaylistArtwork.ts";
import { playlistStatusQueryOptions } from "../../queryOptions.ts";
import { formatTrackTotal } from "../playlists/playlistPageUtils";
import { getStaticPlaylistTrackCount } from "../../utils/playlistStats";

export function LibraryHomePlaylists() {
  const { hasPermission } = useAuth();
  const canSeePlaylists = hasPermission("accessPlaylists");
  const { data: status } = useQuery({ ...playlistStatusQueryOptions(), enabled: canSeePlaylists });
  const playbackFor = useCatalogPlayback();
  const { artworkUrlFor } = usePlaylistArtwork();
  const playlists = canSeePlaylists ? (status?.staticPlaylists ?? []) : [];
  if (!playlists.length) return null;
  return (
    <DiscoverRail title="Playlists" viewAllTo="/library/playlists">
      <div className="discover-playlist-cards">
        {playlists.map((playlist) => (
          <LibraryPlaylistCard
            key={playlist.id}
            playlist={playlist}
            playable={!!status?.staticPlaylistStats[playlist.id]?.done}
            playbackFor={playbackFor}
            artworkUrl={artworkUrlFor(playlist.id)}
            detail={formatTrackTotal(
              getStaticPlaylistTrackCount(playlist, status?.staticPlaylistStats[playlist.id]),
            )}
          />
        ))}
      </div>
    </DiscoverRail>
  );
}
