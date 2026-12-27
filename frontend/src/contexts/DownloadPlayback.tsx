import {
  createContext,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { skipToken, useQuery } from "@tanstack/react-query";
import { queryKeys } from "../queryClient";
import type { ReadyQueueTrack } from "../../../backend/services/queueTracks";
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

type Download = { track: DownloadTrack; jobId: string | null; requestedAt: number };
type OfferPlayback = (download: Download, message: string, queued: boolean) => void;

export const DownloadPlaybackContext = createContext<OfferPlayback | null>(null);

type Offer = Download & { id: string; userId?: number; queued: boolean };
type Request = Download & { id: string; userId?: number; mode: "play" | "queue" };

function downloadFailureNotice(status: string | undefined, trackName: string | null | undefined) {
  if (status === "blocked") return `${trackName} needs review`;
  if (status === "failed") return `Couldn’t download ${trackName}`;
  return null;
}

function isTrackDownloadActive(status: string | undefined, pending: boolean) {
  return status === "pending" || status === "downloading" || (!status && pending);
}

function DownloadWhenReady({ request, enabled }: { request: Request; enabled: boolean }) {
  const { track, id, mode, jobId, requestedAt } = request;
  const player = useAudioQueue();
  const { playDownloaded, queueNext } = player;
  const [start] = useState(() => ({
    entryId: player.currentTrack?.entryId ?? null,
    playing: player.isPlaying || player.isStarting,
  }));
  const finishedRef = useRef(false);
  const ready = useQuery<ReadyQueueTrack>({
    queryKey: queryKeys.readyDownload(jobId),
    queryFn: skipToken,
  });
  const readyOwned = ready.dataUpdatedAt >= requestedAt ? ready.data : undefined;
  const { removeToast, showInfo } = useToast();
  const { trackDownload, isTrackStatePending } = useActiveDownloads();
  const status = trackDownload(track)?.status;
  const downloading = isTrackDownloadActive(status, isTrackStatePending(track));
  const cancelled = !enabled || !canFinishDownloadPlayback(request, start, player);
  const { data, isFetchedAfterMount, isFetching, isError } = useTrackOwnership(track, {
    enabled: !readyOwned && !status && !cancelled,
    staleTime: 0,
  });
  const owned = readyOwned ?? (isFetchedAfterMount && !isError ? data?.owned : null);

  useEffect(() => {
    if (finishedRef.current) return;
    if (cancelled || !playDownloaded) {
      finishedRef.current = true;
      return removeToast(id);
    }
    const failureNotice = readyOwned ? null : downloadFailureNotice(status, track.trackName);
    if (failureNotice) {
      finishedRef.current = true;
      removeToast(id);
      showInfo(failureNotice);
      return;
    }
    if (!readyOwned && (isFetching || downloading)) return;
    finishedRef.current = true;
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
    readyOwned,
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
    (download: Download, mode: Request["mode"]) => {
      const { track } = download;
      const id = showInfo({
        message:
          mode === "queue"
            ? `${track.trackName} will be queued next when ready`
            : `${track.trackName} will play when ready`,
        duration: Infinity,
        action: { label: "Save only", onClick: () => removeToast(id) },
        onClose: () => setRequest((current) => (current?.id === id ? null : current)),
      });
      setRequest({ ...download, id, userId, mode });
    },
    [removeToast, showInfo, userId],
  );

  const offerPlayback = useCallback<OfferPlayback>(
    (download, message, queued) => {
      const id = showSuccess({
        message,
        duration: 8000,
        onClose: () => setOffers((current) => current.filter((offer) => offer.id !== id)),
      });
      setOffers((current) => [...current, { ...download, id, userId, queued }]);
    },
    [showSuccess, userId],
  );

  useLayoutEffect(() => {
    for (const { id, userId: owner, queued, ...download } of offers) {
      const { track } = download;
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
          requestPlayback(download, mode);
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
