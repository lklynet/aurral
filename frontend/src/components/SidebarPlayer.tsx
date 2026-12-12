import { useState, type SyntheticEvent } from "react";
import { playbackSubtitle } from "../utils/audioQueue";
import { useAudioConnect, useAudioQueue } from "../contexts/audioQueueContext";
import ArtworkImage from "./ArtworkImage";
import PlayerDevicesButton from "./PlayerDevicesButton";
import { PlayerMiniProgress } from "./PlayerProgress";
import { ChevronRight, Music, Pause, Play } from "./icons";

type SidebarPlayerProps = {
  iconsOnly: boolean;
  onRestore: () => void;
  onTooltip?: (event: SyntheticEvent<HTMLElement>) => void;
};

function SidebarPlayerArt({
  artwork,
  failedArtwork,
  onError,
}: {
  artwork: string | null | undefined;
  failedArtwork: string | null;
  onError: (artwork: string) => void;
}) {
  return (
    <span className="sidebar-player__art" aria-hidden="true">
      {artwork && artwork !== failedArtwork ? (
        <ArtworkImage
          src={artwork}
          thumbnail
          sizes="2rem"
          alt=""
          onError={() => onError(artwork)}
        />
      ) : (
        <Music />
      )}
      <span className="player-art-hover">
        <ChevronRight />
      </span>
    </span>
  );
}

function SidebarPlayerControls({
  hasTrack,
  playing,
  isLoading,
  togglePlayPause,
}: {
  hasTrack: boolean;
  playing: boolean;
  isLoading: boolean;
  togglePlayPause: () => void;
}) {
  const PlayPauseIcon = playing ? Pause : Play;
  return (
    <>
      <PlayerDevicesButton className="sidebar-player__toggle" />
      {hasTrack ? (
        <button
          type="button"
          className="sidebar-player__toggle"
          onClick={togglePlayPause}
          aria-busy={isLoading || undefined}
          aria-label={playing ? "Pause" : "Play"}
        >
          <PlayPauseIcon aria-hidden="true" />
        </button>
      ) : null}
    </>
  );
}

function SidebarPlayerLabel({
  iconsOnly,
  title,
  artist,
}: {
  iconsOnly: boolean;
  title: string;
  artist?: string | null;
}) {
  if (iconsOnly) return <span className="sidebar-tooltip">Show player</span>;
  return (
    <span className="sidebar-player__copy">
      <span className="sidebar-player__title">{title}</span>
      {artist ? <span className="sidebar-player__subtitle">{artist}</span> : null}
    </span>
  );
}

function sidebarPlayerCopy(
  currentTrack: ReturnType<typeof useAudioQueue>["currentTrack"],
  controlledName: string | null,
) {
  const title = currentTrack?.title || "Nothing playing";
  const remote = controlledName ? `Controlling ${controlledName}` : null;
  const subtitle = playbackSubtitle(currentTrack, remote ?? currentTrack?.artist);
  const openLabel =
    currentTrack || remote
      ? `Show player: ${playbackSubtitle(currentTrack, remote ?? title)}`
      : "Show player";
  return { title, subtitle, openLabel };
}

function canShowSidebarControls(
  iconsOnly: boolean,
  hasTrack: boolean,
  otherCount: number,
  hasControlled: boolean,
  hasQueueElsewhere: boolean,
) {
  return !iconsOnly && (hasTrack || otherCount > 0 || hasControlled || hasQueueElsewhere);
}

function SidebarPlayer({ iconsOnly, onRestore, onTooltip }: SidebarPlayerProps) {
  const { currentTrack, isPlaying, isStarting, isLoading, togglePlayPause, queueElsewhere } =
    useAudioQueue();
  const { otherDevices, controlledDevice } = useAudioConnect();
  const [failedArtwork, setFailedArtwork] = useState<string | null>(null);
  const { title, subtitle, openLabel } = sidebarPlayerCopy(
    currentTrack,
    controlledDevice?.name ?? null,
  );
  const showControls = canShowSidebarControls(
    iconsOnly,
    Boolean(currentTrack),
    otherDevices.length,
    Boolean(controlledDevice),
    Boolean(queueElsewhere),
  );

  return (
    <div className={`sidebar-player${iconsOnly ? " sidebar-player--icons" : ""}`}>
      <button
        type="button"
        className={`sidebar-link sidebar-link--${iconsOnly ? "icons" : "full"} sidebar-player__open`}
        onClick={onRestore}
        onMouseEnter={onTooltip}
        onFocus={onTooltip}
        aria-label={openLabel}
      >
        <SidebarPlayerArt
          artwork={currentTrack?.artwork}
          failedArtwork={failedArtwork}
          onError={setFailedArtwork}
        />
        <SidebarPlayerLabel iconsOnly={iconsOnly} title={title} artist={subtitle} />
      </button>
      {showControls ? (
        <SidebarPlayerControls
          hasTrack={Boolean(currentTrack)}
          playing={isPlaying || isStarting}
          isLoading={isLoading}
          togglePlayPause={togglePlayPause}
        />
      ) : null}
      {currentTrack ? <PlayerMiniProgress /> : null}
    </div>
  );
}

export default SidebarPlayer;
