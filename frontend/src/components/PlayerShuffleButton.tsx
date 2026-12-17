import { useAudioQueue } from "../contexts/audioQueueContext.ts";
import { Shuffle } from "./icons.tsx";
import TooltipButton from "./TooltipButton.tsx";

export default function PlayerShuffleButton({ desktop = false }: { desktop?: boolean }) {
  const { isShuffleEnabled, toggleShuffle } = useAudioQueue();
  const className = desktop
    ? "btn btn-secondary btn-sm btn-icon global-player__control global-player__shuffle"
    : "now-playing__control now-playing__control--toggle";
  const iconClass = desktop ? "artist-icon-sm" : undefined;
  return (
    <TooltipButton
      tooltipPlacement="top"
      label={isShuffleEnabled ? "Disable shuffle" : "Enable shuffle"}
      onClick={toggleShuffle}
      aria-pressed={isShuffleEnabled}
      className={className + (isShuffleEnabled ? " is-active" : "")}
    >
      <Shuffle className={iconClass} aria-hidden="true" />
    </TooltipButton>
  );
}
