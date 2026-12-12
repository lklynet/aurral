import { useCallback, useState } from "react";
import { useQuery, type UseQueryResult } from "@tanstack/react-query";
import { playlistStatusQueryOptions } from "../utils/playlistOrderQuery.ts";
import { useToast } from "../contexts/ToastContext";
import { useAuth } from "../contexts/AuthContext";
import { queryClient, queryKeys } from "../queryClient.ts";
import type { PlaylistStatus, StaticPlaylist } from "../utils/playlistStats.ts";
import { asApiError, type ApiError } from "../utils/api/core.ts";

function extractPlaylistLoadError(err: unknown) {
  const failure = asApiError(err);
  const data = failure?.response?.data;
  const body = typeof data === "object" && data ? data : undefined;
  const bodyError = typeof body?.error === "string" ? body.error : undefined;
  return body?.message || bodyError || failure?.message || "Failed to load playlists";
}

export function useStaticPlaylists() {
  const { showError } = useToast();
  const [playlistsError, setPlaylistsError] = useState("");
  const { hasPermission } = useAuth();
  const canUsePlaylists = hasPermission("accessPlaylists");
  const query: UseQueryResult<PlaylistStatus, ApiError> = useQuery({
    ...playlistStatusQueryOptions(),
    enabled: canUsePlaylists,
  });
  const staticPlaylists: StaticPlaylist[] = Array.isArray(query.data?.staticPlaylists)
    ? query.data.staticPlaylists
    : [];
  const { refetch } = query;
  const setStaticPlaylists = useCallback(
    (next: StaticPlaylist[] | ((current: StaticPlaylist[]) => StaticPlaylist[])) => {
      queryClient.setQueryData<Partial<PlaylistStatus>>(queryKeys.playlistStatus, (current) => ({
        ...(current || {}),
        staticPlaylists: typeof next === "function" ? next(current?.staticPlaylists || []) : next,
      }));
    },
    [],
  );

  const loadStaticPlaylists = useCallback(async () => {
    if (!canUsePlaylists) return null;
    setPlaylistsError("");
    try {
      const { data } = await refetch({ throwOnError: true });
      return Array.isArray(data?.staticPlaylists) ? data.staticPlaylists : [];
    } catch (err) {
      const message = extractPlaylistLoadError(err);
      setPlaylistsError(message);
      showError(message);
      return null;
    }
  }, [canUsePlaylists, refetch, showError]);

  const queryErrorData = query.error?.response?.data;
  const queryErrorMessage =
    typeof queryErrorData === "object" && queryErrorData ? queryErrorData.message : undefined;
  return {
    canUsePlaylists,
    staticPlaylists,
    setStaticPlaylists,
    playlistsLoading: query.isLoading,
    playlistsError: playlistsError || queryErrorMessage || query.error?.message || "",
    setPlaylistsError,
    loadStaticPlaylists,
  };
}
