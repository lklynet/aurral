import { GUEST } from "../utils/server.ts";
import PlayerShuffleButton from "./PlayerShuffleButton.tsx";
import { SmartPlaybackIcon } from "./SmartPlaybackIcon.tsx";
import { RepeatIcon, repeatLabels } from "./RepeatIcon.tsx";
import type { RepeatMode } from "../utils/audioQueue.ts";
import { favoriteActionLabel } from "./FavoriteButton";
import { useEffect, useEffectEvent, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { playbackSubtitle } from "../utils/audioQueue";
import { useAudioQueue } from "../contexts/audioQueueContext";
import { useMediaQuery } from "../hooks/useMediaQuery.ts";
import { tv } from "../utils/desktop.ts";
import { useModalDialog } from "../hooks/useModalDialog.ts";
import { usePlayerFavorite } from "../hooks/useTrackFavorites.ts";
import ArtworkImage from "./ArtworkImage";
import { groupMenuItems, LibraryItemMenu } from "./LibraryItemMenu";
import PlayerDevicesButton from "./PlayerDevicesButton";
import PlayerLyrics, { useTrackLyrics } from "./PlayerLyrics";
import PlayerOriginLink from "./PlayerOriginLink";
import { PlayerMiniProgress, PlayerSeek } from "./PlayerProgress";
import { UpNextQueue } from "./PlayerQueue";
import OrbitVisualizer from "./OrbitVisualizer.tsx";
import PlayerVisualizer, { type VisualizerMode, type VisualizerScene } from "./PlayerVisualizer";
import TooltipButton from "./TooltipButton";
import {
  Activity,
  AudioWaveform,
  Ban,
  Columns3,
  Drop,
  Heart,
  LayoutBottom,
  LayoutRight,
  Minimize,
  Music,
  Pause,
  Play,
  SkipBack,
  SkipForward,
  SlidersHorizontal,
  type IconComponent,
} from "./icons";
import "./FullscreenPlayer.css";

type PlayerTrack = NonNullable<ReturnType<typeof useAudioQueue>["currentTrack"]>;

const IDLE_MS = 3000;

type StageOption<T extends string> = { id: T; label: string; icon: IconComponent };

const LAYOUTS = [
  { id: "minimal", label: "Minimal", icon: LayoutBottom },
  { id: "tabbed", label: "Tabbed", icon: LayoutRight },
  { id: "split", label: "Split", icon: Columns3 },
] as const satisfies readonly StageOption<VisualizerScene>[];

function OrbitIcon({ className }: { className?: string }) {
  return <SmartPlaybackIcon className={className} />;
}

const NO_VISUALIZER = { id: "off", label: "No visualizer", icon: Ban } as const;

const VISUALIZERS = [
  { id: "chill", label: "Chill", icon: Drop },
  { id: "beat", label: "Beat", icon: Activity },
  { id: "milkdrop", label: "MilkDrop", icon: AudioWaveform },
  NO_VISUALIZER,
] as const satisfies readonly StageOption<VisualizerMode>[];

const ORBIT_VISUALIZERS = [
  { id: "halo", label: "Halo", icon: Activity },
  { id: "orbit", label: "Orbit", icon: OrbitIcon },
  NO_VISUALIZER,
] as const;

const TABS = [
  { id: "lyrics", label: "Lyrics" },
  { id: "queue", label: "Queue" },
] as const;

function choiceItems<T extends string>(
  choices: readonly StageOption<T>[],
  selected: T,
  choose: (id: T) => void,
) {
  return choices.map(({ id, label, icon }) => ({
    id,
    label,
    icon,
    radio: true,
    selected: selected === id,
    onSelect: () => choose(id),
  }));
}

function useStoredChoice<T extends string>(
  key: string,
  choices: readonly { id: T }[],
  fallback: T,
) {
  const [value, setValue] = useState(() => {
    try {
      const stored = localStorage.getItem(key);
      return choices.find((choice) => choice.id === stored)?.id ?? fallback;
    } catch {
      return fallback;
    }
  });
  const choose = (next: T) => {
    setValue(next);
    try {
      localStorage.setItem(key, next);
    } catch {
      return;
    }
  };
  return [value, choose] as const;
}

function useIdle() {
  const [idle, setIdle] = useState(false);
  useEffect(() => {
    let timer = 0;
    const sleep = () => {
      if (document.querySelector("[role='menu']")) wake();
      else setIdle(true);
    };
    const wake = () => {
      setIdle(false);
      window.clearTimeout(timer);
      timer = window.setTimeout(sleep, IDLE_MS);
    };
    timer = window.setTimeout(sleep, IDLE_MS);
    const events = ["pointermove", "pointerdown", "keydown", "wheel"] as const;
    for (const event of events) window.addEventListener(event, wake, { passive: true });
    return () => {
      window.clearTimeout(timer);
      for (const event of events) window.removeEventListener(event, wake);
    };
  }, []);
  return idle;
}

function useScreenWakeLock(enabled: boolean) {
  useEffect(() => {
    if (!enabled || !("wakeLock" in navigator)) return undefined;
    let lock: WakeLockSentinel | null = null;
    let done = false;
    const acquire = () => {
      if (document.visibilityState !== "visible" || (lock && !lock.released)) return;
      navigator.wakeLock.request("screen").then(
        (sentinel) => {
          if (done) void sentinel.release();
          else lock = sentinel;
        },
        () => {},
      );
    };
    acquire();
    document.addEventListener("visibilitychange", acquire);
    return () => {
      done = true;
      document.removeEventListener("visibilitychange", acquire);
      void lock?.release();
    };
  }, [enabled]);
}

function useDocumentFullscreen(onExit: () => void) {
  const exit = useEffectEvent(onExit);
  useEffect(() => {
    const owns = document.fullscreenEnabled && !document.fullscreenElement;
    if (owns) document.documentElement.requestFullscreen({ navigationUI: "hide" }).catch(() => {});
    let entered = Boolean(document.fullscreenElement);
    const sync = () => {
      if (document.fullscreenElement) entered = true;
      else if (entered) exit();
    };
    document.addEventListener("fullscreenchange", sync);
    return () => {
      document.removeEventListener("fullscreenchange", sync);
      if (owns && document.fullscreenElement) document.exitFullscreen().catch(() => {});
    };
  }, []);
}

function StageArt({ track, className }: { track: PlayerTrack; className: string }) {
  const [failed, setFailed] = useState<string | null>(null);
  return (
    <span className={`fullscreen-player__art ${className}`} aria-hidden="true">
      {track.artwork && track.artwork !== failed ? (
        <ArtworkImage
          src={track.artwork}
          sizes="40vw"
          alt=""
          loading="eager"
          onError={() => setFailed(track.artwork)}
        />
      ) : (
        <Music />
      )}
    </span>
  );
}

type StageProps = { track: PlayerTrack; onLeave: () => void };

function StageMeta({ track, onLeave }: StageProps) {
  const favorite = usePlayerFavorite(track);
  const subtitle = playbackSubtitle(track, track.artist, track.album);
  const favoriteLabel = favoriteActionLabel(favorite?.active);
  return (
    <div className="fullscreen-player__meta">
      <div className="fullscreen-player__title-row">
        <h2 className="fullscreen-player__title">
          <PlayerOriginLink className="global-player__link" onClick={onLeave}>
            {track.title}
          </PlayerOriginLink>
        </h2>
        {favorite ? (
          <TooltipButton
            label={favoriteLabel}
            tooltipPlacement="top"
            className={`btn btn-ghost btn-icon fullscreen-player__favorite fullscreen-player__chrome${favorite.active ? " is-active" : ""}`}
            onClick={() => void favorite.onToggle()}
            disabled={favorite.pending}
            aria-pressed={favorite.active}
          >
            <Heart aria-hidden="true" fill={favorite.active ? "currentColor" : "none"} />
          </TooltipButton>
        ) : null}
      </div>
      {subtitle ? <p className="fullscreen-player__subtitle">{subtitle}</p> : null}
    </div>
  );
}

function StageRepeatButton({
  repeatMode,
  onToggle,
}: {
  repeatMode: RepeatMode;
  onToggle: () => void;
}) {
  const active = repeatMode !== "off";
  return (
    <button
      type="button"
      className={`now-playing__control now-playing__control--toggle${active ? " is-active" : ""}`}
      onClick={onToggle}
      aria-pressed={active}
      aria-label={repeatLabels[repeatMode]}
    >
      <RepeatIcon mode={repeatMode} />
    </button>
  );
}

function StageControls({ compact = false }: { compact?: boolean }) {
  const {
    isPlaying,
    isStarting,
    isLoading,
    repeatMode,
    togglePlayPause,
    playNext,
    playPrevious,
    toggleRepeat,
  } = useAudioQueue();
  const playing = isPlaying || isStarting;
  const PlayPauseIcon = playing ? Pause : Play;
  return (
    <div
      className={`now-playing__controls fullscreen-player__controls${compact ? " fullscreen-player__controls--compact" : ""}`}
    >
      {compact ? null : <PlayerShuffleButton />}
      <button
        type="button"
        className="now-playing__control"
        onClick={playPrevious}
        aria-label="Previous track"
      >
        <SkipBack aria-hidden="true" />
      </button>
      <button
        type="button"
        className="now-playing__control now-playing__control--primary"
        onClick={togglePlayPause}
        aria-busy={isLoading || undefined}
        aria-label={playing ? "Pause" : "Play"}
      >
        <PlayPauseIcon aria-hidden="true" />
      </button>
      <button
        type="button"
        className="now-playing__control"
        onClick={playNext}
        aria-label="Next track"
      >
        <SkipForward aria-hidden="true" />
      </button>
      {compact ? null : <StageRepeatButton repeatMode={repeatMode} onToggle={toggleRepeat} />}
    </div>
  );
}

function CurrentLyric({ track }: { track: PlayerTrack }) {
  const { lines, synced, active } = useTrackLyrics(track);
  const line = synced ? lines[active] : undefined;
  if (!line) return null;
  const next = lines[active + 1]?.value;
  return (
    <div className="fullscreen-player__lyric">
      <div key={active} className="fullscreen-player__lyric-group">
        <p className="fullscreen-player__lyric-now">{line.value || "♪"}</p>
        {line.secondary.map((sub, index) => (
          <p key={index} className="fullscreen-player__lyric-sub">
            {sub}
          </p>
        ))}
      </div>
      {next ? <p className="fullscreen-player__lyric-next">{next}</p> : null}
    </div>
  );
}

type StageContent = StageProps & { orbit: ReactNode };

function MinimalStage({ track, onLeave, orbit }: StageContent) {
  return (
    <div className="fullscreen-player__minimal">
      {orbit ?? (!GUEST && <CurrentLyric key={track.entryId} track={track} />)}
      <div className="fullscreen-player__foot">
        <StageArt track={track} className="fullscreen-player__art--thumb" />
        <StageMeta track={track} onLeave={onLeave} />
        <div className="fullscreen-player__chrome">
          <StageControls compact />
        </div>
      </div>
      <PlayerMiniProgress />
    </div>
  );
}

function NowPlaying({ track, onLeave, orbit }: StageContent) {
  return (
    <div className="fullscreen-player__now">
      {orbit ?? <StageArt track={track} className="fullscreen-player__art--cover" />}
      <StageMeta track={track} onLeave={onLeave} />
      <div className="fullscreen-player__transport fullscreen-player__chrome">
        <PlayerSeek variant="sheet" />
        <StageControls />
      </div>
    </div>
  );
}

function TabbedStage(props: StageContent) {
  const [tab, setTab] = useState<(typeof TABS)[number]["id"]>(GUEST ? "queue" : "lyrics");
  return (
    <div className="fullscreen-player__tabbed">
      <NowPlaying {...props} />
      <div className="fullscreen-player__column">
        {!GUEST && (
          <div className="player-queue__tabs fullscreen-player__chrome" role="tablist">
            {TABS.map((entry) => (
              <button
                key={entry.id}
                type="button"
                role="tab"
                aria-selected={tab === entry.id}
                className={`player-queue__tab${tab === entry.id ? " is-active" : ""}`}
                onClick={() => setTab(entry.id)}
              >
                {entry.label}
              </button>
            ))}
          </div>
        )}
        {tab === "lyrics" ? (
          <PlayerLyrics key={props.track.entryId} track={props.track} variant="stage" />
        ) : (
          <UpNextQueue
            className="fullscreen-player__queue"
            showOrigin
            onOriginNavigate={props.onLeave}
          />
        )}
      </div>
    </div>
  );
}

function SplitStage(props: StageContent) {
  return (
    <div className="fullscreen-player__split">
      <div className="fullscreen-player__column fullscreen-player__chrome">
        <UpNextQueue
          className="fullscreen-player__queue"
          showOrigin
          onOriginNavigate={props.onLeave}
        />
      </div>
      <NowPlaying {...props} />
      <div className="fullscreen-player__column">
        <PlayerLyrics key={props.track.entryId} track={props.track} variant="stage" />
      </div>
    </div>
  );
}

export default function FullscreenPlayer({
  track,
  onClose,
}: {
  track: PlayerTrack;
  onClose: () => void;
}) {
  const { isPlaying, smartRepeat } = useAudioQueue();
  const [layout, setLayout] = useStoredChoice("fullscreen-player:layout", LAYOUTS, "minimal");
  const [visualizer, setVisualizer] = useStoredChoice(
    "fullscreen-player:visualizer",
    VISUALIZERS,
    "chill",
  );
  const [orbitMode, setOrbitMode] = useStoredChoice(
    "fullscreen-player:orbit",
    ORBIT_VISUALIZERS,
    visualizer === "off" ? "off" : "halo",
  );
  const wide = useMediaQuery("(min-width: 1024px)");
  const allowSplit = wide && !GUEST;
  const view = layout === "split" && !allowSplit ? "tabbed" : layout;
  const Stage = { minimal: MinimalStage, tabbed: TabbedStage, split: SplitStage }[view];
  const orbit =
    smartRepeat && orbitMode !== "off" ? (
      <OrbitVisualizer view={smartRepeat} showHalo={orbitMode === "halo"} />
    ) : null;
  const idle = useIdle();
  const rootRef = useRef<HTMLDivElement>(null);
  const { dialogRef } = useModalDialog({ open: true, onClose, initialFocusRef: rootRef });
  useScreenWakeLock(isPlaying);
  useDocumentFullscreen(onClose);

  const settings = groupMenuItems(
    choiceItems(
      LAYOUTS.filter((entry) => allowSplit || entry.id !== "split"),
      view,
      setLayout,
    ),
    smartRepeat
      ? choiceItems(ORBIT_VISUALIZERS, orbitMode, setOrbitMode)
      : choiceItems(VISUALIZERS, visualizer, setVisualizer),
  );

  return createPortal(
    <div
      ref={(element) => {
        rootRef.current = element;
        dialogRef.current = element;
      }}
      className={`fullscreen-player${idle ? " is-idle" : ""}`}
      data-layout={view}
      data-player-stage=""
      role="dialog"
      aria-modal="true"
      aria-label="Full screen player"
      tabIndex={-1}
    >
      {smartRepeat ? null : (
        <>
          <PlayerVisualizer mode={visualizer} scene={view} track={track} />
          <div className="fullscreen-player__grain" aria-hidden="true" />
        </>
      )}
      <div className="fullscreen-player__corner fullscreen-player__chrome">
        {tv ? null : <PlayerDevicesButton className="btn btn-ghost btn-icon" />}
        <LibraryItemMenu
          label="Full screen player"
          menuLabel="Full screen player settings"
          triggerLabel="Player settings"
          triggerIcon={<SlidersHorizontal aria-hidden="true" />}
          triggerClassName="btn btn-ghost btn-icon"
          contextMenu={false}
          tooltipPlacement="top"
          items={settings}
        />
        {tv ? null : (
          <TooltipButton
            label="Exit full screen"
            tooltipPlacement="top"
            className="btn btn-ghost btn-icon"
            onClick={onClose}
          >
            <Minimize aria-hidden="true" />
          </TooltipButton>
        )}
      </div>
      <Stage orbit={orbit} track={track} onLeave={onClose} />
    </div>,
    document.body,
  );
}
