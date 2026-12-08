import { useEffect, useMemo } from "react";
import { useQuery } from "@tanstack/react-query";
import { parseResponse } from "hono/client";
import { queryClient, queryKeys } from "../queryClient.ts";
import { libraryDownloadsClient } from "../utils/api/clients/libraryDownloads.ts";
import type { ActiveDownloadTrack } from "../utils/activeDownloads.ts";
import {
  activeDownloadsPollInterval,
  hasActiveDownloads,
  indexActiveDownloads,
  isAlbumDownloading,
  isArtistDownloading,
  isTrackDownloading,
  normalizeActiveDownloads,
  shouldRefetchActiveDownloads,
} from "../utils/activeDownloads.ts";
import { useWebSocketChannel } from "./useWebSocket.ts";

const fetchActiveDownloads = async ({ signal }: { signal: AbortSignal }) =>
  normalizeActiveDownloads(
    await parseResponse(
      libraryDownloadsClient.downloads.active.$get(undefined, { init: { signal } }),
    ),
  );

const indexes = new WeakMap<object, ReturnType<typeof indexActiveDownloads>>();

const sharedIndex = (data: Parameters<typeof indexActiveDownloads>[0]) => {
  if (!data) return indexActiveDownloads(data);
  const cached = indexes.get(data);
  if (cached) return cached;
  const index = indexActiveDownloads(data);
  indexes.set(data, index);
  return index;
};

const refetchActiveDownloads = () => {
  if (typeof document !== "undefined" && !shouldRefetchActiveDownloads(document.visibilityState)) {
    return;
  }
  void queryClient.invalidateQueries({ queryKey: queryKeys.activeDownloads });
};

export function useActiveDownloads() {
  const { isConnected } = useWebSocketChannel("library", (message) => {
    if (message.type === "library_downloads_changed") refetchActiveDownloads();
  });

  useEffect(() => {
    if (isConnected) refetchActiveDownloads();
  }, [isConnected]);

  const { data } = useQuery({
    queryKey: queryKeys.activeDownloads,
    queryFn: fetchActiveDownloads,
    staleTime: 5_000,
    refetchInterval: (query) =>
      activeDownloadsPollInterval(isConnected, hasActiveDownloads(query.state.data)),
  });
  return useMemo(() => {
    const index = sharedIndex(data);
    return {
      isAlbumDownloading: (albumMbid: string | null | undefined) =>
        isAlbumDownloading(index, albumMbid),
      isArtistDownloading: (artistMbid: string | null | undefined) =>
        isArtistDownloading(index, artistMbid),
      isTrackDownloading: (track: ActiveDownloadTrack | null | undefined) =>
        isTrackDownloading(index, track),
    };
  }, [data]);
}
