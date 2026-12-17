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
    preview,
    matchesSource,
  } = useAudioQueue();
  const { lounge } = useLounge();
  const canPreview = !!preview && !lounge;
  const running = isPlaying || isStarting;
  const current = preview?.active || !source || matchesSource(source) ? currentTrack : null;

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
    const sample = previewOnly && (!active || !!preview?.active);
    function toggle() {
      if (active) {
        if (sample) preview?.end();
        else togglePlayPause();
      } else if (sample) {
        preview?.start(resolve(), source);
      } else {
        playTrack(resolve(), { source, queue: getQueue?.() });
      }
    }
    return {
      active,
      playing: active && (running || sample),
      loading: active && isLoading,
      previewOnly,
      sample,
      resolvePreview: previewOnly ? resolve : undefined,
      onPlay: sample && !canPreview ? null : toggle,
    };
  }

  function playback(track: QueueTrack | null | undefined) {
    if (!track?.src) return { onPlay: null };
    const active = current?.id === track.id && current.isPreview === track.isPreview;
    return row({ active, previewOnly: track.isPreview, resolve: () => track });
  }

  return { current, row, playback };
}
