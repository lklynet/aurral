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

export function useHistoryServers() {
  const { user } = useAuth();
  return useQuery({
    queryKey: queryKeys.historyServers(user?.id),
    queryFn: ({ signal }) => parseResponse(historyServersClient.$get({}, { init: { signal } })),
    refetchInterval: ({ state }) =>
      state.data?.servers.some((server) => !server.lastSyncedAt) ? 2000 : false,
  });
}
