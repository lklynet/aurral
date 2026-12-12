import { useState } from "react";
import { parseResponse, type InferResponseType } from "hono/client";
import type { BrowseProvider } from "../../../lib/browsePlaylists.ts";
import { Check, RefreshCw } from "../components/icons";
import { ConfirmModal } from "../components/ConfirmModal";
import RouteLink from "../components/RouteLink";
import { useAuth } from "../contexts/AuthContext";
import { useToast } from "../contexts/ToastContext";
import { playlistPath } from "../navigation/playlistPaths";
import { queryClient, queryKeys } from "../queryClient";
import { browsePlaylistQueryOptions } from "../queryOptions";
import { useSyncedPlaylistIds } from "./usePlaylistShelf";
import { discoveryClient } from "../utils/api/clients/discovery";
import { getApiErrorMessage } from "../utils/api/errors";
import { formatTrackTotal } from "./playlists/playlistPageUtils";

export type LoadedBrowsePlaylist = InferResponseType<
  (typeof discoveryClient.playlists)[":provider"][":playlistId"]["$get"],
  200
>;

type SyncSource = Pick<LoadedBrowsePlaylist, "name" | "tracks">;

function syncSummary({ tracks }: SyncSource) {
  const owned = tracks.filter((track) => track.owned).length;
  const missing = tracks.length - owned;
  if (!tracks.length)
    return "This playlist is empty. It updates daily and new tracks may download.";
  if (!owned)
    return `Aurral will try to download ${formatTrackTotal(missing)}. The playlist updates daily.`;
  const remaining = missing === 1 ? "the remaining track" : `the other ${missing}`;
  const downloads = missing ? ` and try to download ${remaining}` : "";
  return `Aurral will use ${formatTrackTotal(owned)} from your Library${downloads}. The playlist updates daily.`;
}

export function usePlaylistSync(provider: BrowseProvider, playlistId: string) {
  const { user, hasPermission } = useAuth();
  const { showSuccess, showError } = useToast();
  const [source, setSource] = useState<SyncSource | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const requestSync = async (loaded?: SyncSource) => {
    setBusy(true);
    setError(null);
    try {
      const playlist =
        loaded ??
        (await queryClient.fetchQuery(browsePlaylistQueryOptions(user?.id, provider, playlistId)));
      setSource(playlist);
    } catch (err) {
      showError(getApiErrorMessage(err, "Couldn’t load this playlist. Try again."));
    } finally {
      setBusy(false);
    }
  };

  const sync = async () => {
    setBusy(true);
    setError(null);
    try {
      const result = await parseResponse(
        discoveryClient.playlists[":provider"][":playlistId"].library.$post({
          param: { provider, playlistId: encodeURIComponent(playlistId) },
        }),
      );
      await queryClient.invalidateQueries({ queryKey: queryKeys.playlistStatus });
      setSource(null);
      showSuccess(
        result.alreadyAdded
          ? `${result.name} is already in your playlists`
          : `${result.name} will sync daily`,
      );
    } catch (err) {
      setError(getApiErrorMessage(err, "Couldn’t sync this playlist. Try again."));
    } finally {
      setBusy(false);
    }
  };

  const dialog = source ? (
    <ConfirmModal
      open
      title={`Sync ${source.name}?`}
      body={syncSummary(source)}
      confirmLabel="Sync playlist"
      busyLabel="Syncing…"
      tone="primary"
      busy={busy}
      error={error}
      onCancel={() => setSource(null)}
      onConfirm={sync}
    />
  ) : null;

  return { canSync: hasPermission("accessPlaylists"), busy, requestSync, dialog };
}

export function PlaylistSyncAction({
  provider,
  playlistId,
  playlist,
}: {
  provider: BrowseProvider;
  playlistId: string;
  playlist: SyncSource;
}) {
  const { canSync, requestSync, dialog } = usePlaylistSync(provider, playlistId);
  const syncedId = useSyncedPlaylistIds();
  if (!canSync) return null;
  const libraryPlaylistId = syncedId({ provider, id: playlistId });
  if (libraryPlaylistId) {
    return (
      <RouteLink
        to={playlistPath(libraryPlaylistId)}
        className="playlist-sync"
        aria-label="Open synced playlist"
      >
        <Check aria-hidden="true" />
        Synced
      </RouteLink>
    );
  }
  return (
    <>
      <button
        type="button"
        className="playlist-sync"
        aria-label="Sync playlist"
        onClick={() => void requestSync(playlist)}
      >
        <RefreshCw aria-hidden="true" />
        Sync
      </button>
      {dialog}
    </>
  );
}
