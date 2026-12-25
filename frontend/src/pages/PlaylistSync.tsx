import { GUEST } from "../utils/server.ts";
import { useState } from "react";
import { parseResponse, type InferResponseType } from "hono/client";
import type { BrowseProvider, PlaylistUpdateCadence } from "../../../lib/browsePlaylists.ts";
import { RefreshCw } from "../components/icons";
import { ConfirmModal } from "../components/ConfirmModal";
import { useAuth } from "../contexts/AuthContext";
import { useToast } from "../contexts/ToastContext";
import { queryClient, queryKeys } from "../queryClient";
import { browsePlaylistQueryOptions } from "../queryOptions";
import { discoveryClient } from "../utils/api/clients/discovery";
import { getApiErrorMessage } from "../utils/api/errors";
import { formatTrackTotal } from "./playlists/playlistPageUtils";

export type LoadedBrowsePlaylist = InferResponseType<
  (typeof discoveryClient.playlists)[":provider"][":playlistId"]["$get"],
  200
>;

type SyncSource = Pick<LoadedBrowsePlaylist, "name" | "tracks"> & {
  updateCadence?: PlaylistUpdateCadence | null;
};

const cadenceSentence: Record<PlaylistUpdateCadence, string> = {
  daily: "The playlist updates daily.",
  weekly: "The playlist updates weekly.",
  monthly: "The playlist updates monthly.",
};

function syncedToast(
  result: { alreadyAdded?: boolean; name: string },
  cadence?: PlaylistUpdateCadence | null,
) {
  if (result.alreadyAdded) return `${result.name} is already in your playlists`;
  if (cadence && cadence !== "daily") return `${result.name} will stay in sync`;
  return `${result.name} will sync daily`;
}

function syncSummary({ tracks, updateCadence }: SyncSource) {
  const owned = tracks.filter((track) => track.owned).length;
  const missing = tracks.length - owned;
  const cadence = updateCadence ? cadenceSentence[updateCadence] : "The playlist syncs daily.";
  if (!tracks.length)
    return `This playlist is empty. ${cadence} New tracks may download as it changes.`;
  if (!owned) return `Aurral will try to download ${formatTrackTotal(missing)}. ${cadence}`;
  const remaining = missing === 1 ? "the remaining track" : `the other ${missing}`;
  const downloads = missing ? ` and try to download ${remaining}` : "";
  return `Aurral will use ${formatTrackTotal(owned)} from your Library${downloads}. ${cadence}`;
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
      const cadence = source?.updateCadence;
      setSource(null);
      showSuccess(syncedToast(result, cadence));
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

  return { canSync: !GUEST && hasPermission("accessPlaylists"), busy, requestSync, dialog };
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
  if (!canSync) return null;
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
