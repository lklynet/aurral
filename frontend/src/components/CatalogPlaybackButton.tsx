import { DotLoader } from "./DotLoader";
import { playbackAction, type PlaybackControl } from "./playbackAction";
import TooltipButton from "./TooltipButton";

export function CatalogPlaybackButton({
  name,
  playback,
  className,
  showLabel = false,
}: {
  name: string;
  playback?: PlaybackControl | null;
  className: string;
  showLabel?: boolean;
}) {
  if (!playback) return null;
  const { playing, loading, toggle } = playback;
  const { Icon, label, shortLabel } = playbackAction(playback);
  return (
    <TooltipButton
      className={className}
      label={`${label} ${name}`}
      aria-pressed={playing}
      aria-busy={loading || undefined}
      disabled={loading}
      onClick={toggle}
    >
      {loading ? <DotLoader size="sm" label={null} /> : <Icon aria-hidden="true" />}
      {showLabel && (shortLabel ?? label)}
    </TooltipButton>
  );
}
