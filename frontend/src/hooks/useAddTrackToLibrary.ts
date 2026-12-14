import { refreshTrackAvailability } from "../utils/libraryScanRefresh";
import {
  indexActiveDownloads,
  isTrackDownloading,
  type ActiveDownloadTrack,
} from "../utils/activeDownloads";
import { queryClient } from "../queryClient";
import { useContext, useMemo } from "react";
import { DownloadPlaybackContext } from "../contexts/DownloadPlayback";
import { useMutation, useMutationState } from "@tanstack/react-query";
import { useToast } from "../contexts/ToastContext";
import { downloadTrackToLibrary } from "../utils/api/endpoints/library.ts";
import { formatTrackDownloadMessage } from "../utils/trackDownloadLabel.ts";
import { getApiErrorMessage } from "../utils/api/errors.ts";
import type { DownloadTrack } from "./useTrackOwnership";

const pending = { mutationKey: ["library", "add-track"], status: "pending" } as const;

function isTrack(value: unknown): value is ActiveDownloadTrack {
  return !!value && typeof value === "object" && "trackName" in value && "artistName" in value;
}

export function useSubmittingTrack() {
  const variables = useMutationState({
    filters: pending,
    select: (mutation) => mutation.state.variables,
  });
  return useMemo(() => {
    if (!variables.length) return () => false;
    const index = indexActiveDownloads({ tracks: variables.filter(isTrack) });
    return (track: ActiveDownloadTrack) => isTrackDownloading(index, track);
  }, [variables]);
}

export function useAddTrackToLibrary() {
  const { showError, showSuccess, removeToast } = useToast();
  const playWhenReady = useContext(DownloadPlaybackContext);
  const { mutateAsync: downloadTrack } = useMutation({
    mutationKey: pending.mutationKey,
    mutationFn: downloadTrackToLibrary,
  });

  return async (payload: DownloadTrack) => {
    if (!payload.artistName || !payload.trackName) {
      showError("Track details are incomplete");
      return;
    }
    const requests = queryClient.getMutationCache().findAll(pending);
    if (requests.length) {
      const tracks = requests.map((request) => request.state.variables).filter(isTrack);
      if (isTrackDownloading(indexActiveDownloads({ tracks }), payload)) return;
    }
    try {
      const result = await downloadTrack(payload);
      if (!result.queued) refreshTrackAvailability();
      const message = formatTrackDownloadMessage(payload.trackName, result);
      if (playWhenReady && (result.queued || result.alreadyOwned || "reused" in result)) {
        const id = showSuccess({
          message,
          duration: 8000,
          action: {
            label: result.queued ? "Play when ready" : "Play",
            onClick: () => {
              removeToast(id);
              playWhenReady(payload);
            },
          },
        });
      } else showSuccess(message);
      return result;
    } catch (err) {
      showError(getApiErrorMessage(err, "Couldn’t add the track to your Library"));
    }
  };
}
