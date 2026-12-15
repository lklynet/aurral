import { useAudioQueue } from "../contexts/audioQueueContext.ts";
import { shuffleMode } from "../utils/audioQueue.ts";
import { Shuffle } from "./icons.tsx";
import { SmartPlaybackIcon } from "./SmartPlaybackIcon.tsx";
import TooltipButton from "./TooltipButton.tsx";

const labels = {
  off: "Enable shuffle",
  on: "Disable shuffle",
  smart: "Disable Smart Shuffle",
};

export default function PlayerShuffleButton({ desktop = false }: { desktop?: boolean }) {
  const audio = useAudioQueue();
  const mode = shuffleMode(audio);
  const className = desktop
    ? "btn btn-secondary btn-sm btn-icon global-player__control global-player__shuffle"
    : "now-playing__control now-playing__control--toggle";
  const iconClass = desktop ? "artist-icon-sm" : undefined;
  return (
    <TooltipButton
      tooltipPlacement="top"
      label={labels[mode]}
      onClick={audio.toggleShuffle}
      aria-pressed={mode !== "off"}
      className={className + (mode !== "off" ? " is-active" : "")}
    >
      {mode === "smart" ? (
        <SmartPlaybackIcon mode="shuffle" className={iconClass} ready />
      ) : (
        <Shuffle className={iconClass} aria-hidden="true" />
      )}
    </TooltipButton>
  );
}
