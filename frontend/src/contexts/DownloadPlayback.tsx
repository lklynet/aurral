import {
  createContext,
  useCallback,
  useEffect,
  useLayoutEffect,
  useState,
  type ReactNode,
} from "react";
import { useActiveDownloads } from "../hooks/useActiveDownloads";
import { useTrackOwnership, type DownloadTrack } from "../hooks/useTrackOwnership";
import {
  canFinishDownloadPlayback,
  downloadPlaybackAction,
  normalizeStreamQueueTrack,
} from "../utils/audioQueue";
import { useAudioConnect, useAudioQueue } from "./audioQueueContext";
import { useAuth } from "./AuthContext";
import { useLounge } from "./LoungeContext";
import { useToast } from "./ToastContext";

type OfferPlayback = (track: DownloadTrack, message: string, queued: boolean) => void;

export const DownloadPlaybackContext = createContext<OfferPlayback | null>(null);

type Offer = { track: DownloadTrack; id: string; userId?: number; queued: boolean };
type Request = { track: DownloadTrack; id: string; userId?: number; mode: "play" | "queue" };

function DownloadWhenReady({ request, enabled }: { request: Request; enabled: boolean }) {
  const { track, id, mode } = request;
  const player = useAudioQueue();
  const { playDownloaded, queueNext } = player;
  const [start] = useState(() => ({
    entryId: player.currentTrack?.entryId ?? null,
    playing: player.isPlaying || player.isStarting,
  }));
  const { removeToast, showInfo } = useToast();
  const { trackDownload } = useActiveDownloads();
  const status = trackDownload(track)?.status;
  const downloading = status === "pending" || status === "downloading";
  const cancelled = !enabled || !canFinishDownloadPlayback(request, start, player);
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
    if (!owned) {
      showInfo(`${track.trackName} isn’t available to play`);
      return;
    }
    const full = normalizeStreamQueueTrack(owned);
    if (mode === "queue") queueNext(full);
    else playDownloaded(full, start.entryId);
  }, [
    cancelled,
    downloading,
    id,
    isFetching,
    mode,
    owned,
    playDownloaded,
    queueNext,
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
  const { currentTrack, currentIndex, isPlaying, isStarting } = useAudioQueue();
  const { showInfo, showSuccess, removeToast, setToastAction } = useToast();
  const [offers, setOffers] = useState<Offer[]>([]);
  const [request, setRequest] = useState<Request | null>(null);
  const userId = user?.id;
  const available = hasPermission("addAlbum") && !lounge && !isControllingRemote;

  const requestPlayback = useCallback(
    (track: DownloadTrack, mode: Request["mode"]) => {
      const id = showInfo({
        message:
          mode === "queue"
            ? `${track.trackName} will be queued next when ready`
            : `${track.trackName} will play when ready`,
        duration: Infinity,
        action: { label: "Save only", onClick: () => removeToast(id) },
        onClose: () => setRequest((current) => (current?.id === id ? null : current)),
      });
      setRequest({ id, userId, track, mode });
    },
    [removeToast, showInfo, userId],
  );

  const offerPlayback = useCallback<OfferPlayback>(
    (track, message, queued) => {
      const id = showSuccess({
        message,
        duration: 8000,
        onClose: () => setOffers((current) => current.filter((offer) => offer.id !== id)),
      });
      setOffers((current) => [...current, { id, userId, track, queued }]);
    },
    [showSuccess, userId],
  );

  useLayoutEffect(() => {
    for (const { id, userId: owner, track, queued } of offers) {
      const mode = downloadPlaybackAction(track, {
        currentTrack,
        currentIndex,
        isPlaying,
        isStarting,
      });
      if (!available || owner !== userId || !mode) {
        removeToast(id);
        continue;
      }
      const labels = queued
        ? { play: "Play when ready", queue: "Queue when ready" }
        : { play: "Play", queue: "Play next" };
      setToastAction(id, {
        label: labels[mode],
        onClick: () => {
          removeToast(id);
          requestPlayback(track, mode);
        },
      });
    }
  }, [
    available,
    currentTrack,
    currentIndex,
    isPlaying,
    isStarting,
    offers,
    removeToast,
    requestPlayback,
    setToastAction,
    userId,
  ]);

  useEffect(() => {
    if (request) return () => removeToast(request.id);
  }, [request, removeToast]);

  return (
    <DownloadPlaybackContext.Provider value={available ? offerPlayback : null}>
      {children}
      {request && (
        <DownloadWhenReady
          key={request.id}
          request={request}
          enabled={available && request.userId === userId}
        />
      )}
    </DownloadPlaybackContext.Provider>
  );
}
