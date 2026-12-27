import { useEffect, useMemo, useSyncExternalStore } from "react";
import { useQuery } from "@tanstack/react-query";
import { parseResponse } from "hono/client";
import { useAuth } from "../contexts/AuthContext.tsx";
import { queryClient, queryKeys } from "../queryClient.ts";
import {
  ACTIVE_DOWNLOAD_POLL_MS,
  activeDownloadsPollInterval,
  hasActiveDownloads,
  indexActiveDownloads,
  isAlbumDownloading,
  isArtistDownloading,
  isTrackDownloading,
  normalizeActiveDownloads,
  trackDownload,
  trackRecordingId,
  type ActiveDownloadTrack,
  type ActiveDownloads,
} from "../utils/activeDownloads.ts";
import {
  createScopedDownloadStore,
  formatDownloadTargetKey,
  type TargetKind,
} from "../utils/activeDownloadsStore.ts";
import { libraryDownloadsClient } from "../utils/api/clients/libraryDownloads.ts";
import { refreshTrackAvailability } from "../utils/libraryScanRefresh";
import { GUEST } from "../utils/server.ts";
import { isWebSocketOpen } from "../utils/webSocketConnection";
import { useWebSocketStatus } from "./useWebSocket.ts";

const indexes = new WeakMap<object, ReturnType<typeof indexActiveDownloads>>();

function sharedIndex(data: Parameters<typeof indexActiveDownloads>[0]) {
  if (!data) return indexActiveDownloads(data);
  const cached = indexes.get(data);
  if (cached) return cached;
  const index = indexActiveDownloads(data);
  indexes.set(data, index);
  return index;
}

const getCachedDownloads = () =>
  queryClient.getQueryData<ActiveDownloads>(queryKeys.activeDownloads);

const downloadStore = createScopedDownloadStore({
  getCached: getCachedDownloads,
  setCached: (data) => {
    queryClient.setQueryData(queryKeys.activeDownloads, data);
  },
  invalidate: (refetch = true) => {
    void queryClient.invalidateQueries(
      { queryKey: queryKeys.activeDownloads, ...(!refetch && { refetchType: "none" }) },
      { cancelRefetch: false },
    );
  },
  postBatch: async (batch, signal) =>
    normalizeActiveDownloads(
      await parseResponse(
        libraryDownloadsClient.downloads.state.$post({ json: batch }, { init: { signal } }),
      ),
    ),
  getAll: async (signal) =>
    normalizeActiveDownloads(
      await parseResponse(
        libraryDownloadsClient.downloads.state.$get(undefined, { init: { signal } }),
      ),
    ),
  onOfflineComplete: (previous, next) => {
    if (isWebSocketOpen() || !hasActiveDownloads(previous)) return;
    const index = sharedIndex(next);
    const trackFinished = previous?.tracks.some((track) => !isTrackDownloading(index, track));
    const albumFinished = previous?.albums.some((id) => !isAlbumDownloading(index, id));
    if (trackFinished || albumFinished) refreshTrackAvailability();
  },
  onReconnectedActive: () => {
    if (hasActiveDownloads(getCachedDownloads())) refreshTrackAvailability();
  },
  getVisibilityState: () =>
    typeof document !== "undefined" ? document.visibilityState : "visible",
});

export const refetchActiveDownloads = (reconnected = false) => downloadStore.refetch(reconnected);

export function currentTrackDownload(track: ActiveDownloadTrack) {
  const current = getCachedDownloads();
  return current && trackDownload(sharedIndex(current), track);
}

export function useActiveDownloads(scopeKey?: string | number | null) {
  const scoped = useAuth().hasFeature("scopedDownloadState");
  const isConnected = useWebSocketStatus();
  // A new key starts a new scope, so targets from the last one are dropped.
  const scopeToken = useMemo(() => Object.freeze({ scopeKey }), [scopeKey]);
  const resolvedTick = useSyncExternalStore(
    downloadStore.subscribeResolved,
    downloadStore.getResolvedVersion,
    downloadStore.getResolvedVersion,
  );

  useEffect(() => {
    downloadStore.setScopedMode(scoped);
    if (!scoped) return;
    downloadStore.attachScope(scopeToken);
    return () => downloadStore.detachScope(scopeToken);
  }, [scopeToken, scoped]);

  const { data, isError } = useQuery({
    queryKey: queryKeys.activeDownloads,
    queryFn: ({ signal }) => downloadStore.fetch(scoped, signal),
    enabled: !GUEST,
    staleTime: ACTIVE_DOWNLOAD_POLL_MS,
    refetchInterval: (query) =>
      activeDownloadsPollInterval(isConnected, hasActiveDownloads(query.state.data)),
  });

  return useMemo(() => {
    const index = sharedIndex(data);
    const canBePending = scoped && !GUEST && !isError && resolvedTick >= 0;

    const watch = (kind: TargetKind, raw: string | null | undefined) => {
      if (!scoped) return "";
      const key = formatDownloadTargetKey(kind, raw);
      if (key) downloadStore.recordTarget(scopeToken, key);
      return key;
    };

    const isKeyPending = (kind: TargetKind, raw: string | null | undefined) => {
      const key = watch(kind, raw);
      return canBePending && Boolean(key) && !downloadStore.isResolved(key);
    };

    return {
      isAlbumDownloading: (albumMbid: string | null | undefined) => {
        watch("album", albumMbid);
        return isAlbumDownloading(index, albumMbid);
      },
      isArtistDownloading: (artistMbid: string | null | undefined) => {
        watch("artist", artistMbid);
        return isArtistDownloading(index, artistMbid);
      },
      trackDownload: (track: ActiveDownloadTrack) => {
        watch("trackMbid", trackRecordingId(track));
        watch("trackName", track.trackName ?? track.title);
        return trackDownload(index, track);
      },
      isAlbumStatePending: (albumMbid: string | null | undefined) =>
        isKeyPending("album", albumMbid),
      isTrackStatePending: (track: ActiveDownloadTrack) => {
        const recordingPending = isKeyPending("trackMbid", trackRecordingId(track));
        const namePending = isKeyPending("trackName", track.trackName ?? track.title);
        return recordingPending || namePending;
      },
    };
  }, [data, isError, resolvedTick, scopeToken, scoped]);
}
