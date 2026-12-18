import { useAudioQueue } from "../contexts/audioQueueContext";
import { useLounge } from "../contexts/LoungeContext";
import type { QueueSource, QueueTrack, QueueTrackInput } from "../utils/audioQueue";

export function useTrackPlayback(source?: QueueSource | null, getQueue?: () => QueueTrackInput[]) {
  const {
    currentTrack,
    isPlaying,
    isStarting,
    isLoading,
    playTrack,
    togglePlayPause,
    matchesSource,
  } = useAudioQueue();
  const { lounge } = useLounge();
  const canPreview = !lounge;
  const running = isPlaying || isStarting;
  const current = !source || matchesSource(source) ? currentTrack : null;

  function row({
    active,
    previewOnly,
    resolve,
    canPlay = true,
  }: {
    active: boolean;
    previewOnly: boolean;
    resolve: () => QueueTrack;
    canPlay?: boolean;
  }) {
    if (!canPlay) return { previewOnly, onPlay: null };
    function toggle() {
      if (active) togglePlayPause();
      else playTrack(resolve(), { source, queue: getQueue?.() });
    }
    return {
      active,
      playing: active && running,
      loading: active && isLoading,
      previewOnly,
      resolvePreview: previewOnly ? resolve : undefined,
      onPlay: previewOnly && !canPreview ? null : toggle,
    };
  }

  function playback(track: QueueTrack | null | undefined) {
    if (!track?.src) return { onPlay: null };
    const active = current?.id === track.id && current.isPreview === track.isPreview;
    return row({ active, previewOnly: track.isPreview, resolve: () => track });
  }

  return { current, row, playback };
}
