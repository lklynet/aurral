import { GUEST } from "../utils/server.ts";
import { useCallback, useEffect } from "react";
import { useQuery, type UseQueryResult } from "@tanstack/react-query";
import { useWebSocketChannel } from "./useWebSocket";
import { playlistStatusQueryOptions } from "../utils/playlistOrderQuery.ts";
import { queryClient, queryKeys } from "../queryClient.ts";
import type { PlaylistStatus } from "../utils/playlistStats.ts";
import type { WebSocketChannelMessage } from "../../../backend/services/websocketService.ts";

const ACTIVE_POLL_INTERVAL_MS = 4000;
const IDLE_POLL_INTERVAL_MS = 30000;

export function usePlaylistStatusQuery({ enabled = true } = {}) {
  const applyStatusMessage = useCallback((message: WebSocketChannelMessage) => {
    if (message.type !== "playlist_status") return;
    queryClient.setQueryData(queryKeys.playlistStatus, message.status);
  }, []);
  const { isConnected: socketConnected } = useWebSocketChannel("playlists", applyStatusMessage, {
    enabled,
  });
  useEffect(() => {
    if (enabled && socketConnected) {
      queryClient.invalidateQueries({ queryKey: queryKeys.playlistStatus });
    }
  }, [enabled, socketConnected]);
  const query: UseQueryResult<PlaylistStatus> = useQuery({
    ...playlistStatusQueryOptions(),
    enabled,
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
  const fetchStatus = useCallback(async () => {
    try {
      return (await query.refetch()).data || null;
    } catch {
      return null;
    }
  }, [query]);

  return { ...query, fetchStatus, socketConnected };
}
