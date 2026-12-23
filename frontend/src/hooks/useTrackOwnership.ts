import { GUEST } from "../utils/server.ts";
import { useQuery } from "@tanstack/react-query";
import { parseResponse } from "hono/client";
import { libraryDownloadsClient } from "../utils/api/clients/libraryDownloads";
import type { downloadTrackToLibrary } from "../utils/api/endpoints/library";

export type DownloadTrack = Parameters<typeof downloadTrackToLibrary>[0];

export function useTrackOwnership(
  track?: DownloadTrack,
  options?: { enabled: boolean; staleTime: number },
) {
  const lookup =
    track?.artistName && track.trackName
      ? {
          artistName: track.artistName,
          trackName: track.trackName,
          albumName: track.albumName || undefined,
          albumMbid: track.albumMbid || undefined,
          artistMbid: track.artistMbid || undefined,
          trackMbid: track.trackMbid || undefined,
          durationMs: track.durationMs ? String(Math.round(track.durationMs)) : undefined,
        }
      : null;
  return useQuery({
    queryKey: ["library", "preview-track", lookup],
    ...options,
    enabled: !GUEST && !!lookup && options?.enabled !== false,
    queryFn: ({ signal }) =>
      lookup &&
      parseResponse(
        libraryDownloadsClient.downloads.track.$get({ query: lookup }, { init: { signal } }),
      ),
  });
}
