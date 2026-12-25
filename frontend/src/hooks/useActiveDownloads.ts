import { GUEST } from "../utils/server.ts";
import { useMemo } from "react";
import { useQuery } from "@tanstack/react-query";
import { parseResponse } from "hono/client";
import { queryClient, queryKeys } from "../queryClient.ts";
import { libraryDownloadsClient } from "../utils/api/clients/libraryDownloads.ts";
import { refreshTrackAvailability } from "../utils/libraryScanRefresh";
import { isWebSocketOpen } from "../utils/webSocketConnection";
import type { ActiveDownloadTrack, ActiveDownloads } from "../utils/activeDownloads.ts";
import {
  ACTIVE_DOWNLOAD_POLL_MS,
  activeDownloadsPollInterval,
  hasActiveDownloads,
  indexActiveDownloads,
  isAlbumDownloading,
  isArtistDownloading,
  isTrackDownloading,
  trackDownload,
  normalizeActiveDownloads,
  shouldRefetchActiveDownloads,
} from "../utils/activeDownloads.ts";
import { useWebSocketStatus } from "./useWebSocket.ts";

const fetchActiveDownloads = async ({ signal }: { signal: AbortSignal }) => {
  const previous = queryClient.getQueryData<ActiveDownloads>(queryKeys.activeDownloads);
  const next = normalizeActiveDownloads(
    await parseResponse(
      libraryDownloadsClient.downloads.state.$get(undefined, { init: { signal } }),
    ),
  );
  if (!isWebSocketOpen() && previous?.tracks.length) {
    const index = sharedIndex(next);
    if (previous.tracks.some((track) => !isTrackDownloading(index, track)))
      refreshTrackAvailability();
  }
  return next;
};

const indexes = new WeakMap<object, ReturnType<typeof indexActiveDownloads>>();

const sharedIndex = (data: Parameters<typeof indexActiveDownloads>[0]) => {
  if (!data) return indexActiveDownloads(data);
  const cached = indexes.get(data);
  if (cached) return cached;
  const index = indexActiveDownloads(data);
  indexes.set(data, index);
  return index;
};

export const refetchActiveDownloads = (reconnected = false) => {
  if (typeof document !== "undefined" && !shouldRefetchActiveDownloads(document.visibilityState)) {
    return;
  }
  if (
    reconnected &&
    queryClient.getQueryData<ActiveDownloads>(queryKeys.activeDownloads)?.tracks.length
  )
    refreshTrackAvailability();
  void queryClient.invalidateQueries({ queryKey: queryKeys.activeDownloads });
};

export function currentTrackDownload(track: ActiveDownloadTrack) {
  const current = queryClient.getQueryData<ActiveDownloads>(queryKeys.activeDownloads);
  return current && trackDownload(sharedIndex(current), track);
}

export function useActiveDownloads() {
  const isConnected = useWebSocketStatus();

  const { data } = useQuery({
    queryKey: queryKeys.activeDownloads,
    queryFn: fetchActiveDownloads,
    enabled: !GUEST,
    staleTime: ACTIVE_DOWNLOAD_POLL_MS,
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
      trackDownload: (track: ActiveDownloadTrack) => trackDownload(index, track),
    };
  }, [data]);
}
