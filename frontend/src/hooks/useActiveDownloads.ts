import { useMemo } from "react";
import { useQuery } from "@tanstack/react-query";
import { parseResponse } from "hono/client";
import { queryKeys } from "../queryClient.ts";
import { libraryDownloadsClient } from "../utils/api/clients/libraryDownloads.ts";
import type { ActiveDownloadTrack } from "../utils/activeDownloads.ts";
import {
  hasActiveDownloads,
  indexActiveDownloads,
  isAlbumDownloading,
  isArtistDownloading,
  isTrackDownloading,
  normalizeActiveDownloads,
} from "../utils/activeDownloads.ts";

const ACTIVE_POLL_MS = 5_000;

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

export function useActiveDownloads() {
  const { data } = useQuery({
    queryKey: queryKeys.activeDownloads,
    queryFn: fetchActiveDownloads,
    staleTime: ACTIVE_POLL_MS,
    refetchInterval: (query) => (hasActiveDownloads(query.state.data) ? ACTIVE_POLL_MS : false),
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
