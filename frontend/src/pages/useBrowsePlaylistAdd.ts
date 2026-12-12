import { useState } from "react";
import type { BrowseProvider } from "../../../lib/browsePlaylists.ts";
import type { browsePlaylistQueryOptions } from "../queryOptions.ts";
import { parseResponse } from "hono/client";
import { discoveryClient } from "../utils/api/clients/discovery.ts";
import { useToast } from "../contexts/ToastContext";
import { queryClient, queryKeys } from "../queryClient.ts";
import { getApiErrorMessage } from "../utils/api/errors.ts";

export const SAVE_COPY: Record<
  BrowseProvider,
  { add: string; open: string; added: (name: string) => string; unavailable: string }
> = {
  deezer: {
    add: "Add synced playlist",
    open: "Open synced playlist",
    added: (name) => `Added ${name} to your playlists. It syncs with Deezer daily.`,
    unavailable: "Deezer no longer has this playlist.",
  },
  discovery: {
    add: "Add synced playlist",
    open: "Open synced playlist",
    added: (name) =>
      `Added ${name} to your playlists. It syncs daily, and missing songs will download.`,
    unavailable: "This playlist was replaced by a newer one.",
  },
  mix: {
    add: "Add synced playlist",
    open: "Open synced playlist",
    added: (name) => `Added ${name} to your playlists. It syncs daily.`,
    unavailable: "This mix was replaced by a newer one.",
  },
  community: {
    add: "Add synced playlist",
    open: "Open synced playlist",
    added: (name) =>
      `Added ${name} to your playlists. It syncs daily, and missing songs will download.`,
    unavailable: "This playlist is no longer public.",
  },
};

export function useBrowsePlaylistAdd({
  provider,
  playlistId,
  queryKey,
  copy,
}: {
  provider: BrowseProvider;
  playlistId: string;
  queryKey: ReturnType<typeof browsePlaylistQueryOptions>["queryKey"];
  copy: (typeof SAVE_COPY)[BrowseProvider];
}) {
  const { showSuccess, showError } = useToast();
  const [adding, setAdding] = useState(false);
  const [savedPlaylistId, setSavedPlaylistId] = useState<string | null>(null);

  const handleAdd = async () => {
    setAdding(true);
    try {
      const result = await parseResponse(
        discoveryClient.playlists[":provider"][":playlistId"].library.$post({
          param: { provider, playlistId: encodeURIComponent(playlistId) },
        }),
      );
      setSavedPlaylistId(result.playlistId);
      void queryClient.invalidateQueries({ queryKey });
      void queryClient.invalidateQueries({ queryKey: queryKeys.trendingPrefix });
      showSuccess(
        result.alreadyAdded
          ? `${result.name} is already in your playlists`
          : copy.added(result.name),
      );
    } catch (err) {
      showError(
        getApiErrorMessage(err, "Couldn't add this playlist. Nothing was added. Try again."),
      );
    } finally {
      setAdding(false);
    }
  };

  return { adding, savedPlaylistId, handleAdd };
}
