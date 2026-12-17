import { useCallback, useMemo } from "react";
import { ListEnd, ListStart } from "../components/icons";
import type { LibraryMenuItem } from "../components/LibraryItemMenu";
import { useAudioQueue } from "../contexts/audioQueueContext";
import { useLounge } from "../contexts/LoungeContext";
import { useToast } from "../contexts/ToastContext";
import { findPlaybackTrack, type QueueTrack } from "../utils/audioQueue.ts";

export interface PlaybackSource {
  type: string;
  id: string;
  label: string;
}

export function useAlbumTrackListToolbar({
  getQueueTracks,
  playbackSource,
}: {
  getQueueTracks: () => QueueTrack[];
  playbackSource: PlaybackSource | null;
}) {
  const {
    playQueue,
    queueNext,
    addToQueue,
    togglePlayPause,
    isShuffleEnabled,
    matchesSource,
    isPlaying,
    isLoading,
    currentTrack,
  } = useAudioQueue();
  const { showSuccess } = useToast();
  const { lounge, role } = useLounge();
  const isLoungeListener = role === "listener";
  const loungeLocked = isLoungeListener && !lounge?.guestQueueEnabled;

  const queueTracks = useMemo(() => getQueueTracks(), [getQueueTracks]);

  const isSourceActive = matchesSource(playbackSource);
  const isCurrentListTrack = useMemo(
    () => isSourceActive && Boolean(findPlaybackTrack(queueTracks, currentTrack)),
    [currentTrack, isSourceActive, queueTracks],
  );
  const isListPlaying = isCurrentListTrack && (isPlaying || isLoading);

  const handlePlayAll = useCallback(() => {
    if (queueTracks.length === 0) return;
    if (isCurrentListTrack) {
      togglePlayPause();
      return;
    }
    playQueue(queueTracks, {
      source: playbackSource,
    });
  }, [isCurrentListTrack, playbackSource, playQueue, queueTracks, togglePlayPause]);

  const handleShufflePlay = useCallback(() => {
    if (queueTracks.length === 0) return;
    playQueue(queueTracks, {
      source: playbackSource,
      shuffle: true,
    });
  }, [playbackSource, playQueue, queueTracks]);

  const queueCollection = useCallback(
    (position: "next" | "end") => {
      if (queueTracks.length === 0) return;
      const insert = position === "next" ? queueNext : addToQueue;
      if (insert(queueTracks, { source: playbackSource }) === "queued") {
        showSuccess(position === "next" ? "Playing next" : "Added to queue");
      }
    },
    [addToQueue, playbackSource, queueNext, queueTracks, showSuccess],
  );

  const handleQueueNext = useCallback(() => queueCollection("next"), [queueCollection]);
  const handleAddToQueue = useCallback(() => queueCollection("end"), [queueCollection]);

  const disabled = queueTracks.length === 0;
  const queueMenuItems = useMemo<LibraryMenuItem[]>(
    () =>
      isLoungeListener
        ? [
            {
              id: "queue-add",
              label: "Add to Lounge",
              icon: ListEnd,
              disabled: disabled || loungeLocked,
              onSelect: handleAddToQueue,
            },
          ]
        : [
            {
              id: "queue-next",
              label: "Play next",
              icon: ListStart,
              disabled,
              onSelect: handleQueueNext,
            },
            {
              id: "queue-add",
              label: "Add to queue",
              icon: ListEnd,
              disabled,
              onSelect: handleAddToQueue,
            },
          ],
    [disabled, handleAddToQueue, handleQueueNext, isLoungeListener, loungeLocked],
  );

  return {
    disabled,
    isListPlaying,
    firstTrack: isCurrentListTrack ? undefined : queueTracks.find((track) => track.src),
    isShuffleEnabled,
    handlePlayAll,
    handleShufflePlay,
    handleQueueNext,
    handleAddToQueue,
    queueMenuItems,
  };
}
