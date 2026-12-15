import { SmartPlaybackIcon } from "./SmartPlaybackIcon.tsx";
import { useAudioQueue } from "../contexts/audioQueueContext.ts";
import type { RepeatMode } from "../utils/audioQueue.ts";
import { Repeat, Repeat1 } from "./icons.tsx";

export const repeatLabels = {
  off: "Enable repeat",
  all: "Repeat all tracks",
  one: "Repeat one track",
  smart: "Smart repeat",
} satisfies Record<RepeatMode, string>;

const icons = { off: Repeat, all: Repeat, one: Repeat1 };

function SmartRepeatIcon({ className }: { className?: string }) {
  const { smartRepeatReady } = useAudioQueue();
  return <SmartPlaybackIcon mode="repeat" className={className} ready={smartRepeatReady} />;
}

export function RepeatIcon({ mode, className }: { mode: RepeatMode; className?: string }) {
  if (mode === "smart") return <SmartRepeatIcon className={className} />;
  const Icon = icons[mode];
  return <Icon className={className} aria-hidden="true" />;
}
