import { HISTORY_SERVERS } from "../utils/api/endpoints/listeningHistory.ts";
import { useQuery } from "@tanstack/react-query";
import { parseResponse } from "hono/client";
import { useAuth } from "../contexts/AuthContext";
import { queryKeys } from "../queryClient.ts";
import { historyServersClient } from "../utils/api/clients/historyServers.ts";
import { plexClient } from "../utils/api/clients/plex.ts";

export function usePlex(enabled = true) {
  const { user } = useAuth();
  return useQuery({
    enabled,
    queryKey: queryKeys.plex(user?.id),
    queryFn: ({ signal }) => parseResponse(plexClient.$get({}, { init: { signal } })),
  });
}

export function useHistoryServers(enabled = true) {
  const { user } = useAuth();
  return useQuery({
    enabled,
    queryKey: queryKeys.historyServers(user?.id),
    queryFn: ({ signal }) => parseResponse(historyServersClient.$get({}, { init: { signal } })),
    refetchInterval: ({ state }) =>
      state.data?.servers.some((server) => !server.lastSyncedAt) ? 2000 : false,
  });
}

export function useVisibleHistoryServers(enabled = true) {
  const { user, hasFeature } = useAuth();
  const canManage = user?.role === "admin";
  const supportsShared = hasFeature("sharedHistoryServers");
  const historyServers = useHistoryServers(enabled);
  const plex = usePlex(enabled && !canManage);
  const configured = supportsShared ? historyServers.data?.configured : undefined;
  const shownHistoryServers = HISTORY_SERVERS.filter(
    (id) =>
      canManage ||
      (id === "plex" && plex.data?.connected) ||
      (id !== "plex" && configured?.[id].configured) ||
      historyServers.data?.servers.some((server) => server.provider === id),
  );
  return { historyServers, shownHistoryServers };
}
