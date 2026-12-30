import { GUEST } from "../utils/server.ts";
import { useCallback, useEffect, useMemo } from "react";
import { useQuery, type UseQueryResult } from "@tanstack/react-query";
import type { InferResponseType } from "hono/client";
import { isRecord } from "../../../lib/isRecord.ts";
import { useOptionalAuth } from "../contexts/AuthContext";
import { useAfterPaint } from "./useAfterPaint.ts";
import { useWebSocketChannel } from "./useWebSocket";
import type { playlistJobsClient } from "../utils/api/clients/playlistJobs.ts";
import { playlistStatusQueryOptions } from "../utils/playlistOrderQuery.ts";
import { queryClient, queryKeys } from "../queryClient.ts";
import type { PlaylistStatus } from "../utils/playlistStats.ts";
import { readStaleView, writeStaleView } from "../utils/staleViewCache.ts";
import type { WebSocketChannelMessage } from "../../../backend/services/websocketService.ts";

const ACTIVE_POLL_INTERVAL_MS = 4000;
const IDLE_POLL_INTERVAL_MS = 30000;

type PlaylistStatusResponse = InferResponseType<typeof playlistJobsClient.status.$get, 200>;

const isPlaylistStatus = (value: unknown): value is PlaylistStatusResponse =>
  isRecord(value) &&
  Array.isArray(value.flows) &&
  Array.isArray(value.staticPlaylists) &&
  isRecord(value.flowStats) &&
  isRecord(value.staticPlaylistStats) &&
  isRecord(value.worker) &&
  isRecord(value.hint);

export function usePlaylistStatusQuery({ enabled = true } = {}) {
  const userId = useOptionalAuth()?.user?.id;
  const afterPaint = useAfterPaint();
  const cacheKey = !GUEST && userId != null ? `playlists:status:${userId}` : null;
  const initialData = useMemo(
    () => (cacheKey ? (readStaleView(cacheKey, isPlaylistStatus) ?? undefined) : undefined),
    [cacheKey],
  );
  const applyStatusMessage = useCallback((message: WebSocketChannelMessage) => {
    if (message.type !== "playlist_status") return;
    queryClient.setQueryData(queryKeys.playlistStatus, message.status);
  }, []);
  const { isConnected: socketConnected } = useWebSocketChannel("playlists", applyStatusMessage, {
    enabled: enabled && afterPaint,
  });
  useEffect(() => {
    if (enabled && socketConnected) {
      queryClient.invalidateQueries({ queryKey: queryKeys.playlistStatus });
    }
  }, [enabled, socketConnected]);
  const query: UseQueryResult<PlaylistStatus> = useQuery({
    ...playlistStatusQueryOptions(),
    enabled,
    initialData,
    initialDataUpdatedAt: 0,
    refetchInterval: (currentQuery) => {
      if (GUEST || !enabled || socketConnected) return false;
      if (typeof document !== "undefined" && document.hidden) return false;
      const status = currentQuery.state.data;
      const active =
        status?.worker.running === true ||
        status?.hint.phase === "preparing" ||
        status?.hint.phase === "downloading";
      return active ? ACTIVE_POLL_INTERVAL_MS : IDLE_POLL_INTERVAL_MS;
    },
    refetchIntervalInBackground: false,
  });
  useEffect(() => {
    if (cacheKey && query.data && query.dataUpdatedAt > 0) {
      writeStaleView(cacheKey, query.data);
    }
  }, [cacheKey, query.data, query.dataUpdatedAt]);
  const fetchStatus = useCallback(async () => {
    try {
      return (await query.refetch()).data || null;
    } catch {
      return null;
    }
  }, [query]);

  return { ...query, fetchStatus, socketConnected };
}
