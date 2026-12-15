import { createContext, useCallback, useEffect, useState, type ReactNode } from "react";
import { useActiveDownloads } from "../hooks/useActiveDownloads";
import { useTrackOwnership, type DownloadTrack } from "../hooks/useTrackOwnership";
import { isPlayingFullTrack, normalizeStreamQueueTrack } from "../utils/audioQueue";
import { useAudioConnect, useAudioQueue } from "./audioQueueContext";
import { useAuth } from "./AuthContext";
import { useLounge } from "./LoungeContext";
import { useToast } from "./ToastContext";

type OfferPlayback = (track: DownloadTrack, message: string, queued: boolean) => void;

export const DownloadPlaybackContext = createContext<OfferPlayback | null>(null);

type Request = { track: DownloadTrack; id: string; userId?: number };

function PlayWhenReady({ request, enabled }: { request: Request; enabled: boolean }) {
  const { track, id } = request;
  const { currentTrack, isPlaying, isStarting, playDownloaded } = useAudioQueue();
  const entryId = currentTrack?.entryId ?? null;
  const playing = isPlaying || isStarting;
  const [start] = useState({ entryId, playing });
  const { removeToast, showInfo } = useToast();
  const { trackDownload } = useActiveDownloads();
  const status = trackDownload(track)?.status;
  const downloading = status === "pending" || status === "downloading";
  const cancelled = !enabled || start.entryId !== entryId || start.playing !== playing;
  const { data, isFetchedAfterMount, isFetching, isError } = useTrackOwnership(track, {
    enabled: !status && !cancelled,
    staleTime: 0,
  });
  const owned = isFetchedAfterMount && !isError ? data?.owned : null;

  useEffect(() => {
    if (cancelled || !playDownloaded) return removeToast(id);
    if (status === "blocked" || status === "failed") {
      removeToast(id);
      showInfo(
        status === "blocked"
          ? `${track.trackName} needs review`
          : `Couldn’t download ${track.trackName}`,
      );
      return;
    }
    if (isFetching || (downloading && !owned)) return;
    removeToast(id);
    if (owned) playDownloaded(normalizeStreamQueueTrack(owned), start.entryId);
    else showInfo(`${track.trackName} isn’t available to play`);
  }, [
    cancelled,
    downloading,
    id,
    isFetching,
    owned,
    playDownloaded,
    removeToast,
    showInfo,
    start,
    status,
    track,
  ]);
  return null;
}

export function DownloadPlaybackProvider({ children }: { children: ReactNode }) {
  const { user, hasPermission } = useAuth();
  const { lounge } = useLounge();
  const { isControllingRemote } = useAudioConnect();
  const { currentTrack, isPlaying } = useAudioQueue();
  const { showInfo, showSuccess, removeToast } = useToast();
  const [offers, setOffers] = useState<Request[]>([]);
  const [request, setRequest] = useState<Request | null>(null);
  const userId = user?.id;
  const available = hasPermission("addAlbum") && !lounge && !isControllingRemote;

  const play = useCallback(
    (track: DownloadTrack) => {
      const id = showInfo({
        message: `${track.trackName} will play when ready`,
        duration: Infinity,
        action: { label: "Save only", onClick: () => removeToast(id) },
        onClose: () => setRequest((current) => (current?.id === id ? null : current)),
      });
      setRequest({ id, userId, track });
    },
    [removeToast, showInfo, userId],
  );

  const offerPlayback = useCallback<OfferPlayback>(
    (track, message, queued) => {
      const id = showSuccess({
        message,
        duration: 8000,
        action: {
          label: queued ? "Play when ready" : "Play",
          onClick: () => {
            removeToast(id);
            play(track);
          },
        },
        onClose: () => setOffers((current) => current.filter((offer) => offer.id !== id)),
      });
      setOffers((current) => [...current, { id, userId, track }]);
    },
    [play, removeToast, showSuccess, userId],
  );

  useEffect(() => {
    for (const offer of offers) {
      if (
        !available ||
        offer.userId !== userId ||
        isPlayingFullTrack(offer.track, { currentTrack, isPlaying })
      ) {
        removeToast(offer.id);
      }
    }
  }, [available, currentTrack, isPlaying, offers, removeToast, userId]);

  useEffect(() => {
    if (request) return () => removeToast(request.id);
  }, [request, removeToast]);

  return (
    <DownloadPlaybackContext.Provider value={available ? offerPlayback : null}>
      {children}
      {request && (
        <PlayWhenReady
          key={request.id}
          request={request}
          enabled={available && request.userId === userId}
        />
      )}
    </DownloadPlaybackContext.Provider>
  );
}
