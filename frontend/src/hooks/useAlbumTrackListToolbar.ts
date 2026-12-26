import { useCallback, useMemo } from "react";
import { useAudioQueue } from "../contexts/audioQueueContext";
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

  const disabled = queueTracks.length === 0;

  return {
    disabled,
    isListPlaying,
    firstTrack: isCurrentListTrack ? undefined : queueTracks.find((track) => track.src),
    isShuffleEnabled,
    handlePlayAll,
    handleShufflePlay,
    queueCollection,
  };
}
