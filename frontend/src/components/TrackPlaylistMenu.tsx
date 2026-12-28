import { useMemo } from "react";
import { useQuery } from "@tanstack/react-query";
import { Plus } from "./icons";
import { DotLoader } from "./DotLoader";
import SearchLibraryCheck from "./SearchLibraryCheck";
import Tooltip from "./Tooltip";
import type { StaticPlaylist } from "../utils/playlistStats.ts";
import { playlistsContainingQueryOptions } from "../utils/playlistQueryOptions.ts";
import { useHiddenPlaylistTracks } from "../contexts/PlaylistBulkActions.ts";

type SharedPlaylist = StaticPlaylist;

export type PlaylistTrackIdentity = {
  artistName?: string | null;
  artist?: string | null;
  artist_name?: string | null;
  trackName?: string | null;
  title?: string | null;
  name?: string | null;
  track?: string | null;
  albumName?: string | null;
  album?: string | null;
  artistMbid?: string | null;
  artistId?: string | number | null;
  albumMbid?: string | null;
  releaseGroupMbid?: string | null;
  albumId?: string | number | null;
  trackMbid?: string | null;
  recordingMbid?: string | null;
  recordingId?: string | null;
  mbid?: string | null;
  releaseYear?: string | number | null;
  year?: string | number | null;
};

export type PlaylistSelection =
  | { mode: "new"; name: string }
  | { mode: "existing"; playlistId: string };

type PlaylistRemoval = { playlistId: string; jobId: string };

type TrackPlaylistPickerProps = {
  track?: PlaylistTrackIdentity | null;
  playlists?: SharedPlaylist[];
  loading?: boolean;
  saving?: boolean;
  error?: string;
  defaultNewPlaylistName?: string;
  excludedPlaylistIds?: string[];
  onSelect?: (target: PlaylistSelection) => void | Promise<void>;
  onRemove?: (removal: PlaylistRemoval) => void | Promise<void>;
};

function firstNonEmpty(...values: (string | number | null | undefined)[]) {
  for (const value of values) {
    if (value != null && String(value).trim()) return String(value).trim();
  }
  return "";
}

function normalizeTrackForSharedIdentity(track: PlaylistTrackIdentity | null | undefined) {
  if (!track || typeof track !== "object" || Array.isArray(track)) {
    return null;
  }
  const artistName = firstNonEmpty(track.artistName, track.artist, track.artist_name);
  const trackName = firstNonEmpty(track.trackName, track.title, track.name, track.track);
  if (!artistName || !trackName) return null;
  return {
    artistName,
    trackName,
    albumName: firstNonEmpty(track.albumName, track.album),
    artistMbid: firstNonEmpty(track.artistMbid, track.artistId),
    albumMbid: firstNonEmpty(track.albumMbid, track.releaseGroupMbid, track.albumId),
    trackMbid: firstNonEmpty(track.trackMbid, track.recordingMbid, track.recordingId, track.mbid),
    releaseYear: firstNonEmpty(track.releaseYear, track.year),
  };
}

function useAvailablePlaylists(playlists: SharedPlaylist[], excludedPlaylistIds: string[]) {
  return useMemo(() => {
    const excluded = new Set(
      (Array.isArray(excludedPlaylistIds) ? excludedPlaylistIds : [])
        .map((entry) => String(entry || "").trim())
        .filter(Boolean),
    );
    return (Array.isArray(playlists) ? playlists : []).filter(
      (playlist) =>
        playlist.importSource?.syncEnabled !== true &&
        !excluded.has(String(playlist.id || "").trim()),
    );
  }, [excludedPlaylistIds, playlists]);
}

function PlaylistPickerRow({
  playlist,
  jobId,
  alreadyAdded,
  saving,
  onSelect,
  onRemove,
}: {
  playlist: SharedPlaylist;
  jobId: string | null | undefined;
  alreadyAdded: boolean;
  saving: boolean;
  onSelect?: (target: PlaylistSelection) => void | Promise<void>;
  onRemove?: (removal: PlaylistRemoval) => void | Promise<void>;
}) {
  const canRemove = Boolean(alreadyAdded && jobId && onRemove);
  let tooltip: string | undefined;
  let ariaLabel = `Add to ${playlist.name}`;
  if (alreadyAdded) {
    tooltip = canRemove ? `Remove from ${playlist.name}` : `Already in ${playlist.name}`;
    ariaLabel = canRemove ? `Remove from ${playlist.name}` : `${playlist.name}, already added`;
  }
  return (
    <Tooltip content={tooltip}>
      <button
        type="button"
        className="artist-menu-item"
        onClick={() => {
          if (canRemove && jobId) {
            void onRemove?.({ playlistId: playlist.id, jobId });
            return;
          }
          void onSelect?.({ mode: "existing", playlistId: playlist.id });
        }}
        disabled={saving || (alreadyAdded && !canRemove)}
        aria-label={ariaLabel}
      >
        <span className="artist-track-title">{playlist.name}</span>
        {alreadyAdded ? (
          <SearchLibraryCheck size="sm" className="artist-playlist-menu__check" />
        ) : null}
      </button>
    </Tooltip>
  );
}

export function TrackPlaylistPickerContent({
  track = null,
  playlists = [],
  loading = false,
  saving = false,
  error = "",
  defaultNewPlaylistName = "Playlist",
  excludedPlaylistIds = [],
  onSelect,
  onRemove,
}: TrackPlaylistPickerProps) {
  const availablePlaylists = useAvailablePlaylists(playlists, excludedPlaylistIds);
  const { data: containing } = useQuery(
    playlistsContainingQueryOptions(normalizeTrackForSharedIdentity(track)),
  );
  const hidden = useHiddenPlaylistTracks();

  if (loading) {
    return (
      <div className="artist-menu-item">
        <DotLoader size="sm" label={null} />
        Loading playlists
      </div>
    );
  }

  return (
    <>
      <button
        type="button"
        className="artist-menu-item playlist-menu-new"
        onClick={() =>
          onSelect?.({
            mode: "new",
            name: defaultNewPlaylistName,
          })
        }
        disabled={saving}
      >
        <Plus className="artist-icon-sm" />
        <span className="artist-track-title">New playlist</span>
      </button>
      {availablePlaylists.length > 0 ? (
        <div className="artist-playlist-menu__scroll">
          {availablePlaylists.map((playlist) => {
            const jobId = containing?.get(playlist.id);
            const alreadyAdded = Boolean(jobId) && !hidden.get(playlist.id)?.has(jobId ?? "");
            return (
              <PlaylistPickerRow
                key={playlist.id}
                playlist={playlist}
                jobId={jobId}
                alreadyAdded={alreadyAdded}
                saving={saving}
                onSelect={onSelect}
                onRemove={onRemove}
              />
            );
          })}
        </div>
      ) : null}
      {error ? <div className="artist-error-text">{error}</div> : null}
    </>
  );
}
