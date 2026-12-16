import type { QueueTrack } from "../utils/audioQueue.ts";
import { Pause, Play, SoundWave, Stop } from "./icons";

type PlaybackState = {
  playing?: boolean;
  loading?: boolean;
  previewOnly?: boolean;
  sample?: boolean;
};

export type PlaybackControl = PlaybackState & { toggle: () => unknown };
export type TrackPlayback = PlaybackState & {
  resolvePreview?: () => QueueTrack;
  onPlay?: (() => void) | null;
};

export function playbackAction({ playing, previewOnly, sample }: PlaybackState) {
  if (playing && previewOnly && sample)
    return { Icon: Stop, label: "Stop preview", shortLabel: "Stop" };
  if (playing) return { Icon: Pause, label: "Pause" };
  return previewOnly ? { Icon: SoundWave, label: "Preview" } : { Icon: Play, label: "Play" };
}

export function trackPlayback({ onPlay, playing, loading, previewOnly, sample }: TrackPlayback) {
  return onPlay ? { toggle: onPlay, playing, loading, previewOnly, sample } : null;
}
