import type { QueueTrack } from "../utils/audioQueue.ts";
import { Pause, Play, SoundWave } from "./icons";

type PlaybackState = {
  playing?: boolean;
  loading?: boolean;
  previewOnly?: boolean;
};

export type PlaybackControl = PlaybackState & { toggle: () => unknown };
export type TrackPlayback = PlaybackState & {
  resolvePreview?: () => QueueTrack;
  onPlay?: (() => void) | null;
};

export function playbackAction({ playing, previewOnly }: PlaybackState) {
  if (playing) return { Icon: Pause, label: "Pause" };
  return previewOnly ? { Icon: SoundWave, label: "Preview" } : { Icon: Play, label: "Play" };
}

export function trackPlayback({ onPlay, playing, loading, previewOnly }: TrackPlayback) {
  return onPlay ? { toggle: onPlay, playing, loading, previewOnly } : null;
}
