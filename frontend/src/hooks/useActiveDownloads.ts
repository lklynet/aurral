import { useMemo } from "react";
import { useQuery } from "@tanstack/react-query";
import type { ActiveDownloadTrack } from "../utils/activeDownloads.ts";
import {
  createActiveDownloads,
  isAlbumDownloading,
  isArtistDownloading,
  isTrackDownloading,
} from "../utils/activeDownloads.ts";
import {
  activeDownloadsQuery,
  handleDownloadsMessage,
  handleScanMessage,
} from "../utils/activeDownloadsSync.ts";
import { useWebSocketChannel } from "./useWebSocket.ts";

export function useActiveDownloadsSync(enabled: boolean) {
  const { isDisconnected } = useWebSocketChannel("library-downloads", handleDownloadsMessage, {
    enabled,
  });
  useWebSocketChannel("library", handleScanMessage, { enabled });
  useQuery({ ...activeDownloadsQuery, enabled: enabled && isDisconnected });
}

export function useActiveDownloads() {
  const { data } = useQuery({ ...activeDownloadsQuery, enabled: false });
  return useMemo(() => {
    const state = data ?? createActiveDownloads();
    return {
      isAlbumDownloading: (albumMbid: string | null | undefined) =>
        isAlbumDownloading(state, albumMbid),
      isArtistDownloading: (artistMbid: string | null | undefined) =>
        isArtistDownloading(state, artistMbid),
      isTrackDownloading: (track: ActiveDownloadTrack | null | undefined) =>
        isTrackDownloading(state, track),
    };
  }, [data]);
}
