import { skipToken, useQuery } from "@tanstack/react-query";
import { parseResponse } from "hono/client";
import { queryKeys } from "../queryClient";
import { apiPathOf } from "../utils/api/core.ts";
import { visualizerClient } from "../utils/api/clients/visualizer.ts";
import type { QueueEntry } from "../utils/audioQueue.ts";

function pulseLookup(track: QueueEntry) {
  const { libraryAlbumId, libraryTrackId } = track;
  if (libraryAlbumId != null && libraryTrackId != null) {
    return { libraryAlbumId: String(libraryAlbumId), libraryTrackId: String(libraryTrackId) };
  }
  const streamPath = apiPathOf(track.src ?? "");
  return streamPath ? { streamPath } : null;
}

export function useTrackPulse(track: QueueEntry, enabled: boolean) {
  const lookup = enabled ? pulseLookup(track) : null;
  const { data } = useQuery({
    queryKey: queryKeys.trackPulse(lookup),
    queryFn: lookup
      ? async ({ signal }) => {
          const { pulse } = await parseResponse(
            visualizerClient.pulse.$get({ query: lookup }, { init: { signal } }),
          );
          return (
            pulse && {
              fps: pulse.fps,
              levels: Uint8Array.from(atob(pulse.levels), (char) => char.charCodeAt(0)),
            }
          );
        }
      : skipToken,
    staleTime: Infinity,
  });
  return lookup ? (data ?? null) : null;
}
