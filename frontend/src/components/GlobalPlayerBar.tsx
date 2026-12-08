import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type ChangeEvent,
  type PointerEvent,
  type ReactNode,
  type RefObject,
} from "react";
import { createPortal } from "react-dom";
import { Link, useLocation } from "react-router";
import { albumPath } from "../../../lib/albumPath.ts";
import { albumTrackArtist } from "../../../lib/artistCredit.ts";
import {
  ChevronDown,
  ChevronLeft,
  Download,
  Ellipsis,
  Headphones,
  Heart,
  Info,
  Library,
  List,
  Maximize,
  Mic,
  Users,
  Music,
  Pause,
  Play,
  Plus,
  Radio,
  Repeat,
  Repeat1,
  Share,
  Shuffle,
  SkipBack,
  SkipForward,
  Stop,
  Volume2,
  VolumeX,
} from "./icons";
import { useAudioConnect, useAudioQueue, useAudioVolume } from "../contexts/audioQueueContext";
import { useToast } from "../contexts/ToastContext.tsx";
import { useAuth } from "../contexts/AuthContext.tsx";
import { useLounge } from "../contexts/LoungeContext.tsx";
import { usePlayerFavorite } from "../hooks/usePlayerFavorite.ts";
import Tooltip from "./Tooltip";
import TooltipButton from "./TooltipButton";
import { LibraryItemMenu, type LibraryMenuItem } from "./LibraryItemMenu";
import { UpNextQueue, type PlayerRailState } from "./PlayerQueue";
import PlayerLyrics from "./PlayerLyrics";
import PlayerFriends, { FriendsDialog } from "./PlayerFriends";
import PlayerInfoDialog, { type PlayerInfoState } from "./PlayerInfoDialog";
import FullscreenPlayer from "./FullscreenPlayer";
import PlayerOriginLink from "./PlayerOriginLink";
import PlayerDevicesButton from "./PlayerDevicesButton";
import { PlayerMiniProgress, PlayerSeek } from "./PlayerProgress";
import { useModalDialog } from "../hooks/useModalDialog.ts";
import { PLAYER_SHORTCUTS, usePlayerShortcuts } from "../hooks/usePlayerShortcuts.ts";
import { useNowPlayingTitle } from "../hooks/useDocumentTitle";
import { useLibraryShareAction, useShareAction } from "../hooks/useShareAction.ts";
import { useCollectionTint } from "../hooks/useCollectionTint.ts";
import ArtworkImage from "./ArtworkImage";
import PreviewChip from "./PreviewChip";
import { DotLoader } from "./DotLoader";
import { useActiveDownloads } from "../hooks/useActiveDownloads";
import { useAddTrackToLibrary } from "../hooks/useAddTrackToLibrary";
import { trackDownloadActionLabel } from "../utils/trackDownloadLabel.ts";
import { useStartRadio } from "../hooks/useQueueTrackActions";
import { radioSeedFor } from "../utils/audioQueue";
import { TrackPlaylistSubmenu } from "./TrackPlaylistMenu";
import { useTrackSaveActions } from "../hooks/useTrackSaveActions.ts";
import { buildStaticPlaylistTrackPayload } from "../utils/staticPlaylists.ts";

const SHEET_EXIT_MS = 260;
const SHEET_DISMISS_DISTANCE = 120;
const SHEET_TAP_DISTANCE = 8;
const SEEK_SHORTCUT_SECONDS = 5;

function PreviewDownloadButton({
  payload,
  className,
  tooltipPlacement,
}: {
  payload: SavePayload;
  className: string;
  tooltipPlacement?: "top";
}) {
  const { savingKeys, addTrackToLibrary } = useAddTrackToLibrary();
  const { isTrackDownloading } = useActiveDownloads();
  if (!payload.artistName || !payload.trackName) return null;
  const key = payload.id;
  const sending = savingKeys.has(key);
  const busy = sending || isTrackDownloading(payload);
  const label = busy
    ? trackDownloadActionLabel(sending ? "submitting" : "downloading")
    : "Download full track";
  return (
    <TooltipButton
      className={className}
      tooltipPlacement={tooltipPlacement}
      onClick={() => void addTrackToLibrary(payload, key)}
      disabled={busy}
      label={label}
      aria-label={`${label}: ${payload.trackName}`}
    >
      {busy ? <DotLoader size="sm" label={null} /> : <Download aria-hidden="true" />}
    </TooltipButton>
  );
}
type SavePayload = ReturnType<typeof buildStaticPlaylistTrackPayload> & { id: string };

function PlayerPlaylistSubmenu({
  track,
  separator,
  onClose,
}: {
  track: SavePayload;
  separator: boolean;
  onClose: () => void;
}) {
  const save = useTrackSaveActions();
  const addToPlaylist = save.onAddTrackToPlaylist;
  if (!addToPlaylist) return null;
  return (
    <>
      {separator ? <div className="native-library-item-menu__separator" /> : null}
      <TrackPlaylistSubmenu
        label="Add to playlist"
        icon={Plus}
        track={track}
        playlists={save.playlists}
        loading={save.playlistsLoading}
        saving={save.playlistSavingKey === track.id}
        error={save.playlistMenuError}
        defaultNewPlaylistName={save.getDefaultPlaylistName(track)}
        onSelect={(target) => addToPlaylist(track, target)}
        onClose={onClose}
        toggleOnClick
      />
    </>
  );
}

type GlobalPlayerBarProps = {
  minimized: boolean;
  onMinimizedChange: (minimized: boolean) => void;
  rail: PlayerRailState;
};

function PlayerVolumeControl() {
  const { volume, muted, canSetVolume, setVolume, toggleMute } = useAudioVolume();
  const volumePercent = muted ? 0 : Math.round(volume * 100);
  const handleVolumeChange = (event: ChangeEvent<HTMLInputElement>) => {
    const nextVolume = Math.min(Math.max(Number(event.target.value) || 0, 0), 100);
    setVolume(nextVolume / 100);
  };
  let muteLabel = "Volume controlled on device";
  if (canSetVolume) muteLabel = volumePercent <= 0 ? "Unmute" : "Mute";
  const muteTitle = canSetVolume ? `${muteLabel} (${PLAYER_SHORTCUTS.mute.label})` : muteLabel;
  return (
    <>
      <TooltipButton
        tooltipPlacement="top"
        title={muteTitle}
        aria-label={muteLabel}
        aria-keyshortcuts={canSetVolume ? PLAYER_SHORTCUTS.mute.keys : undefined}
        disabled={!canSetVolume}
        onClick={toggleMute}
        className="btn btn-ghost btn-icon btn-xs global-player__volume-toggle"
      >
        {volumePercent <= 0 ? (
          <VolumeX className="artist-icon-sm" />
        ) : (
          <Volume2 className="artist-icon-sm" />
        )}
      </TooltipButton>
      <input
        type="range"
        min="0"
        max="100"
        step="1"
        value={volumePercent}
        disabled={!canSetVolume}
        onChange={handleVolumeChange}
        className="volume-slider global-player__volume"
        style={{ "--volume-percent": `${volumePercent}%` }}
        aria-label={canSetVolume ? "Volume" : "Volume controlled on device"}
      />
    </>
  );
}

const REPEAT_LABELS = {
  one: "Repeat one track",
  all: "Repeat all tracks",
  off: "Enable repeat",
} as const;

type QueueTrack = NonNullable<ReturnType<typeof useAudioQueue>["currentTrack"]>;
type PlayerFavoriteState = ReturnType<typeof usePlayerFavorite>;

function resolveArtistPath(libraryArtistId: string, artistMbid: string) {
  if (libraryArtistId) return `/library/artist/${encodeURIComponent(libraryArtistId)}`;
  return artistMbid ? `/artist/${artistMbid}` : "";
}

function PlayerMetaLink({ label, path }: { label: string; path: string }) {
  if (!label) return null;
  if (path) {
    return (
      <Link to={path} className="global-player__link">
        {label}
      </Link>
    );
  }
  return <>{label}</>;
}

function PlayerArtwork({
  src,
  failedArtwork,
  className,
  thumbnail = true,
  onError,
}: {
  src: string | null | undefined;
  failedArtwork: string | null;
  className: string;
  thumbnail?: boolean;
  onError: (artwork: string) => void;
}) {
  return (
    <span className={className} aria-hidden="true">
      {src && src !== failedArtwork ? (
        <ArtworkImage
          src={src}
          thumbnail={thumbnail}
          sizes="3rem"
          alt=""
          loading="eager"
          onError={() => onError(src)}
        />
      ) : (
        <Music />
      )}
    </span>
  );
}

function MinimizeArtButton({
  onMinimize,
  children,
}: {
  onMinimize: () => void;
  children: ReactNode;
}) {
  return (
    <TooltipButton label="Minimize player" onClick={onMinimize} className="global-player__minimize">
      {children}
      <span className="player-art-hover" aria-hidden="true">
        <ChevronLeft />
      </span>
    </TooltipButton>
  );
}

function EmptyLoungeActions({
  showOpen = false,
  onOpenLounge,
}: {
  showOpen?: boolean;
  onOpenLounge?: () => void;
}) {
  const { lounge, role, busy, endLounge, leaveLounge } = useLounge();
  if (!lounge) return null;
  const isHost = role === "host";
  return (
    <>
      {showOpen && onOpenLounge ? (
        <button type="button" className="btn btn-secondary btn-xs" onClick={onOpenLounge}>
          Open Lounge
        </button>
      ) : null}
      <button
        type="button"
        className="btn btn-ghost-danger btn-xs"
        disabled={busy}
        onClick={() => void (isHost ? endLounge() : leaveLounge())}
      >
        {isHost ? "End" : "Leave"}
      </button>
    </>
  );
}

function formatEmptyBarTitle(
  lounge: ReturnType<typeof useLounge>["lounge"],
  role: ReturnType<typeof useLounge>["role"],
) {
  if (!lounge) return "Nothing playing";
  const name = role === "host" ? "Lounge" : `${lounge.hostName}'s Lounge`;
  const status =
    lounge.playback.currentTrack && lounge.playback.isPlaying ? "listening" : "in room";
  return `${name} · ${lounge.participants.length} ${status}`;
}

function EmptyPlayerBar({
  minimizedClass,
  onMinimize,
  onOpenLounge,
}: {
  minimizedClass: string;
  onMinimize: () => void;
  onOpenLounge: () => void;
}) {
  const { queueElsewhere } = useAudioQueue();
  const { otherDevices, controlledDevice } = useAudioConnect();
  const { lounge, role } = useLounge();
  const connectable = Boolean(otherDevices.length || controlledDevice || queueElsewhere || lounge);
  const remoteLabel = controlledDevice ? `Controlling ${controlledDevice.name}` : null;
  const barTitle = formatEmptyBarTitle(lounge, role);
  return (
    <div
      className={`global-player global-player--empty${connectable ? " global-player--connectable" : ""}${minimizedClass}`}
      role="region"
      aria-label="Global audio player"
    >
      {connectable ? (
        <div className="global-player__mini global-player__mini--empty">
          {lounge ? (
            <button
              type="button"
              className="global-player__mini-open"
              onClick={onOpenLounge}
              aria-label="Open Lounge"
            >
              <span className="global-player__art global-player__art--mini" aria-hidden="true">
                <Music />
              </span>
              <span className="global-player__mini-copy">
                <span className="global-player__title">{barTitle}</span>
              </span>
            </button>
          ) : (
            <div className="global-player__mini-open">
              <span className="global-player__art global-player__art--mini" aria-hidden="true">
                <Music />
              </span>
              <span className="global-player__mini-copy">
                <span className="global-player__title">{barTitle}</span>
                {remoteLabel ? (
                  <span className="global-player__subtitle global-player__subtitle--remote">
                    {remoteLabel}
                  </span>
                ) : null}
              </span>
            </div>
          )}
          {lounge ? (
            <EmptyLoungeActions />
          ) : (
            <PlayerDevicesButton className="global-player__mini-control" />
          )}
        </div>
      ) : null}
      <div className="global-player__inner">
        <div className="global-player__track">
          <MinimizeArtButton onMinimize={onMinimize}>
            <span className="global-player__art global-player__art--bar" aria-hidden="true">
              <Music />
            </span>
          </MinimizeArtButton>
          <div className="global-player__meta">
            <span className="global-player__title">{barTitle}</span>
          </div>
        </div>
        <div className="global-player__main">
          <div className="global-player__controls">
            <TooltipButton
              tooltipPlacement="top"
              disabled
              label="Previous track"
              className="btn btn-secondary btn-sm btn-icon global-player__control"
            >
              <SkipBack className="artist-icon-sm" />
            </TooltipButton>
            <TooltipButton
              tooltipPlacement="top"
              disabled
              label="Play"
              className="btn btn-accent btn-sm btn-icon global-player__control global-player__control--primary"
            >
              <Play className="artist-icon-sm" />
            </TooltipButton>
            <TooltipButton
              tooltipPlacement="top"
              disabled
              label="Next track"
              className="btn btn-secondary btn-sm btn-icon global-player__control"
            >
              <SkipForward className="artist-icon-sm" />
            </TooltipButton>
          </div>
        </div>
        <div className="global-player__side">
          <EmptyLoungeActions showOpen onOpenLounge={onOpenLounge} />
          <PlayerDevicesButton className="btn btn-ghost btn-icon btn-xs" showControllingLabel />
        </div>
      </div>
    </div>
  );
}

function buildTrackSavePayload(
  currentTrack: QueueTrack,
  artistLabel: string,
  albumLabel: string,
  artistMbid: string,
  albumMbid: string,
): SavePayload {
  const base =
    currentTrack.download ??
    buildStaticPlaylistTrackPayload({
      artistName: artistLabel,
      trackName: currentTrack.title || "",
      albumName: albumLabel,
      artistMbid,
      albumMbid,
      trackMbid: currentTrack.trackMbid || "",
      durationMs: currentTrack.durationMs,
      libraryTrackId: currentTrack.libraryTrackId,
      libraryAlbumId: currentTrack.libraryAlbumId,
    });
  return { ...base, id: String(currentTrack.id) };
}

function buildTrackMeta(currentTrack: QueueTrack) {
  const artistMbid = String(currentTrack.artistMbid || "").trim();
  const albumMbid = String(currentTrack.albumMbid || "").trim();
  const artistLabel = currentTrack.artist || "";
  const albumLabel = currentTrack.album || "";
  const libraryArtistId = String(currentTrack.libraryArtistId ?? "").trim();
  const artistPath = resolveArtistPath(libraryArtistId, artistMbid);
  const albumRef = albumMbid || String(currentTrack.libraryAlbumId ?? "").trim();
  const albumLink = albumRef ? albumPath(albumRef) : "";
  const savePayload = buildTrackSavePayload(
    currentTrack,
    artistLabel,
    albumLabel,
    artistMbid,
    albumMbid,
  );
  const playlistPayload = {
    ...savePayload,
    artistName: albumTrackArtist(savePayload.artistName, savePayload.artistMbid, artistLabel),
  };
  const inLibrary =
    currentTrack.libraryTrackId != null || Boolean(currentTrack.favoriteId?.startsWith("song:"));
  return {
    artistMbid,
    albumMbid,
    artistLabel,
    albumLabel,
    artistPath,
    albumLink,
    savePayload,
    playlistPayload,
    inLibrary,
  };
}

function MiniPlayerBar({
  currentTrack,
  artistLabel,
  albumLabel,
  playbackError,
  sheetOpen,
  isPlaying,
  isStarting,
  isLoading,
  artworkNode,
  onOpenSheet,
  onTogglePlayPause,
  onPlayNext,
}: {
  currentTrack: QueueTrack;
  artistLabel: string;
  albumLabel: string;
  playbackError: string | null;
  sheetOpen: boolean;
  isPlaying: boolean;
  isStarting: boolean;
  isLoading: boolean;
  artworkNode: ReactNode;
  onOpenSheet: () => void;
  onTogglePlayPause: () => void;
  onPlayNext: () => void;
}) {
  const { controlledDevice } = useAudioConnect();
  const playing = isPlaying || isStarting;
  const PlayPauseIcon = playing ? Pause : Play;
  let subtitle = [currentTrack.isPreview ? "Preview" : "", artistLabel, albumLabel]
    .filter(Boolean)
    .join(" · ");
  if (playbackError) subtitle = playbackError;
  else if (controlledDevice) subtitle = `Controlling ${controlledDevice.name}`;
  return (
    <div className="global-player__mini">
      <PlayerMiniProgress />
      <button
        type="button"
        className="global-player__mini-open"
        onClick={onOpenSheet}
        aria-haspopup="dialog"
        aria-expanded={sheetOpen}
        aria-label={`Open now playing: ${currentTrack.title}`}
      >
        {artworkNode}
        <span className="global-player__mini-copy">
          <span className="global-player__title">{currentTrack.title}</span>
          <span
            className={`global-player__subtitle${!playbackError && controlledDevice ? " global-player__subtitle--remote" : ""}`}
          >
            {subtitle}
          </span>
        </span>
      </button>
      <PlayerDevicesButton className="global-player__mini-control" />
      <button
        type="button"
        className="global-player__mini-control"
        onClick={onTogglePlayPause}
        aria-busy={isLoading || undefined}
        aria-label={playing ? "Pause" : "Play"}
      >
        <PlayPauseIcon aria-hidden="true" />
      </button>
      <button
        type="button"
        className="global-player__mini-control"
        onClick={onPlayNext}
        aria-label="Next track"
      >
        <SkipForward aria-hidden="true" />
      </button>
    </div>
  );
}

function NowPlayingSheetBodyStage({
  sheetView,
  currentTrack,
  artworkNode,
  onShowLyrics,
  onManageFriends,
  onJoinedLounge,
}: {
  sheetView: "art" | "lyrics" | "friends";
  currentTrack: QueueTrack;
  artworkNode: ReactNode;
  onShowLyrics: () => void;
  onManageFriends: () => void;
  onJoinedLounge: () => void;
}) {
  if (sheetView === "lyrics") {
    return <PlayerLyrics key={currentTrack.entryId} track={currentTrack} variant="sheet" />;
  }
  if (sheetView === "friends") {
    return (
      <PlayerFriends variant="sheet" onManage={onManageFriends} onJoinedLounge={onJoinedLounge} />
    );
  }
  return (
    <button
      type="button"
      className="now-playing__art-button"
      aria-label="Show lyrics"
      onClick={onShowLyrics}
    >
      {artworkNode}
    </button>
  );
}

function NowPlayingRemoteNotice() {
  const { controlledDevice } = useAudioConnect();
  if (!controlledDevice) return null;
  return <p className="now-playing__remote">Controlling {controlledDevice.name}</p>;
}

function NowPlayingSheetMeta({
  currentTrack,
  artistLabel,
  albumLabel,
  artistPath,
  albumLink,
  playbackError,
  favorite,
  savePayload,
  onCloseSheet,
}: {
  currentTrack: QueueTrack;
  artistLabel: string;
  albumLabel: string;
  artistPath: string;
  albumLink: string;
  playbackError: string | null;
  favorite: PlayerFavoriteState;
  savePayload: SavePayload;
  onCloseSheet: () => void;
}) {
  const favoriteLabel = favorite?.active ? "Remove from favorites" : "Add to favorites";
  return (
    <div className="now-playing__meta">
      <div className="now-playing__title-row">
        <h2 className="now-playing__title">
          <PlayerOriginLink className="global-player__link" onClick={onCloseSheet}>
            {currentTrack.title}
          </PlayerOriginLink>
        </h2>
        {favorite ? (
          <button
            type="button"
            className={`now-playing__icon-button now-playing__favorite${favorite.active ? " is-active" : ""}`}
            onClick={() => void favorite.toggle()}
            disabled={favorite.pending}
            aria-pressed={favorite.active}
            aria-label={favoriteLabel}
          >
            <Heart aria-hidden="true" fill={favorite.active ? "currentColor" : "none"} />
          </button>
        ) : null}
      </div>
      {currentTrack.isPreview ? (
        <div className="global-player__title-row">
          <PreviewChip />
          <PreviewDownloadButton
            payload={savePayload}
            className="global-player__preview-download"
          />
        </div>
      ) : null}
      {artistLabel || albumLabel ? (
        <p className="now-playing__subtitle">
          <PlayerMetaLink label={artistLabel} path={artistPath} />
          {artistLabel && albumLabel ? " · " : null}
          <PlayerMetaLink label={albumLabel} path={albumLink} />
        </p>
      ) : null}
      <NowPlayingRemoteNotice />
      {playbackError ? (
        <p className="now-playing__error" role="alert">
          {playbackError}
        </p>
      ) : null}
    </div>
  );
}

function NowPlayingSheetControls({
  isPlaying,
  isStarting,
  isLoading,
  isShuffleEnabled,
  repeatMode,
  onToggleShuffle,
  onPlayPrevious,
  onTogglePlayPause,
  onPlayNext,
  onToggleRepeat,
}: {
  isPlaying: boolean;
  isStarting: boolean;
  isLoading: boolean;
  isShuffleEnabled: boolean;
  repeatMode: "off" | "one" | "all";
  onToggleShuffle: () => void;
  onPlayPrevious: () => void;
  onTogglePlayPause: () => void;
  onPlayNext: () => void;
  onToggleRepeat: () => void;
}) {
  const playing = isPlaying || isStarting;
  const PlayPauseIcon = playing ? Pause : Play;
  return (
    <div className="now-playing__controls">
      <button
        type="button"
        className={`now-playing__control now-playing__control--toggle${isShuffleEnabled ? " is-active" : ""}`}
        onClick={onToggleShuffle}
        aria-pressed={isShuffleEnabled}
        aria-label={isShuffleEnabled ? "Disable shuffle" : "Enable shuffle"}
      >
        <Shuffle aria-hidden="true" />
      </button>
      <button
        type="button"
        className="now-playing__control"
        onClick={onPlayPrevious}
        aria-label="Previous track"
      >
        <SkipBack aria-hidden="true" />
      </button>
      <button
        type="button"
        className="now-playing__control now-playing__control--primary"
        onClick={onTogglePlayPause}
        aria-busy={isLoading || undefined}
        aria-label={playing ? "Pause" : "Play"}
      >
        <PlayPauseIcon aria-hidden="true" />
      </button>
      <button
        type="button"
        className="now-playing__control"
        onClick={onPlayNext}
        aria-label="Next track"
      >
        <SkipForward aria-hidden="true" />
      </button>
      <button
        type="button"
        className={`now-playing__control now-playing__control--toggle${repeatMode !== "off" ? " is-active" : ""}`}
        onClick={onToggleRepeat}
        aria-pressed={repeatMode !== "off"}
        aria-label={REPEAT_LABELS[repeatMode]}
      >
        {repeatMode === "one" ? <Repeat1 aria-hidden="true" /> : <Repeat aria-hidden="true" />}
      </button>
    </div>
  );
}

function NowPlayingSheetActions({
  sheetView,
  canStartRadio,
  onToggleSheetView,
  onStartRadio,
  onScrollQueue,
}: {
  sheetView: "art" | "lyrics" | "friends";
  canStartRadio: boolean;
  onToggleSheetView: (next: "lyrics" | "friends") => void;
  onStartRadio: () => void;
  onScrollQueue: () => void;
}) {
  return (
    <div className="now-playing__actions">
      <button
        type="button"
        className={`now-playing__icon-button now-playing__lyrics-toggle${sheetView === "lyrics" ? " is-active" : ""}`}
        onClick={() => onToggleSheetView("lyrics")}
        aria-pressed={sheetView === "lyrics"}
        aria-label="Lyrics"
      >
        <Mic aria-hidden="true" />
      </button>
      <button
        type="button"
        className={`now-playing__icon-button now-playing__friends-toggle${sheetView === "friends" ? " is-active" : ""}`}
        onClick={() => onToggleSheetView("friends")}
        aria-pressed={sheetView === "friends"}
        aria-label="Friends"
      >
        <Users aria-hidden="true" />
      </button>
      {canStartRadio ? (
        <button
          type="button"
          className="now-playing__icon-button"
          onClick={onStartRadio}
          aria-label="Start radio"
        >
          <Radio aria-hidden="true" />
        </button>
      ) : null}
      <PlayerDevicesButton className="now-playing__icon-button" />
      <TooltipButton label="Up next" className="now-playing__icon-button" onClick={onScrollQueue}>
        <List aria-hidden="true" />
      </TooltipButton>
    </div>
  );
}

function NowPlayingSheet({
  sheetPresence,
  sheetDialog,
  sheetCloseRef,
  sheetQueueRef,
  dragOffset,
  artTint,
  isDragging,
  sheetView,
  currentTrack,
  artistLabel,
  albumLabel,
  artistPath,
  albumLink,
  playbackError,
  favorite,
  savePayload,
  isPlaying,
  isStarting,
  isLoading,
  isShuffleEnabled,
  repeatMode,
  canStartRadio,
  playerMenuItems,
  playlistItemAfter,
  renderPlaylistItem,
  artworkNode,
  onCloseSheet,
  onOpenStage,
  onStop,
  onPointerDown,
  onPointerMove,
  onPointerEnd,
  onShowLyricsFromArt,
  onToggleSheetView,
  onManageFriends,
  onJoinedLounge,
  onToggleShuffle,
  onPlayPrevious,
  onTogglePlayPause,
  onPlayNext,
  onToggleRepeat,
  onStartRadio,
}: {
  sheetPresence: string;
  sheetDialog: ReturnType<typeof useModalDialog>;
  sheetCloseRef: RefObject<HTMLButtonElement | null>;
  sheetQueueRef: RefObject<HTMLDivElement | null>;
  dragOffset: number;
  artTint: string | null;
  isDragging: boolean;
  sheetView: "art" | "lyrics" | "friends";
  currentTrack: QueueTrack;
  artistLabel: string;
  albumLabel: string;
  artistPath: string;
  albumLink: string;
  playbackError: string | null;
  favorite: PlayerFavoriteState;
  savePayload: SavePayload;
  isPlaying: boolean;
  isStarting: boolean;
  isLoading: boolean;
  isShuffleEnabled: boolean;
  repeatMode: "off" | "one" | "all";
  canStartRadio: boolean;
  playerMenuItems: LibraryMenuItem[];
  playlistItemAfter?: string;
  renderPlaylistItem: (props: { closeMenu: () => void }) => ReactNode;
  artworkNode: ReactNode;
  onCloseSheet: () => void;
  onOpenStage: () => void;
  onStop: () => void;
  onPointerDown: (event: PointerEvent<HTMLDivElement>) => void;
  onPointerMove: (event: PointerEvent<HTMLDivElement>) => void;
  onPointerEnd: (event: PointerEvent<HTMLDivElement>) => void;
  onShowLyricsFromArt: () => void;
  onToggleSheetView: (next: "lyrics" | "friends") => void;
  onManageFriends: () => void;
  onJoinedLounge: () => void;
  onToggleShuffle: () => void;
  onPlayPrevious: () => void;
  onTogglePlayPause: () => void;
  onPlayNext: () => void;
  onToggleRepeat: () => void;
  onStartRadio: () => void;
}) {
  const { controlledDevice } = useAudioConnect();
  const { canSetVolume } = useAudioVolume();
  return createPortal(
    <div
      className={`now-playing-backdrop is-${sheetPresence}`}
      onClick={sheetDialog.handleBackdropClick}
    >
      <div
        ref={sheetDialog.dialogRef}
        className="now-playing"
        role="dialog"
        aria-modal="true"
        aria-label="Now playing"
        tabIndex={-1}
        style={{
          "--now-playing-drag": `${dragOffset}px`,
          "--now-playing-tint": artTint || "var(--aurral-surface)",
        }}
        data-dragging={isDragging || undefined}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerEnd}
        onPointerCancel={onPointerEnd}
      >
        <div className="now-playing__header">
          <span className="now-playing__grabber" aria-hidden="true" />
          <button
            ref={sheetCloseRef}
            type="button"
            className="now-playing__icon-button"
            onClick={onCloseSheet}
            aria-label="Close now playing"
          >
            <ChevronDown aria-hidden="true" />
          </button>
          <span className="now-playing__eyebrow">Now playing</span>
          <span className="now-playing__header-actions">
            <button
              type="button"
              className="now-playing__icon-button"
              onClick={onOpenStage}
              aria-label="Full screen"
            >
              <Maximize aria-hidden="true" />
            </button>
            <LibraryItemMenu
              label={currentTrack.title || "Track"}
              contextMenu={false}
              triggerIcon={<Ellipsis aria-hidden="true" />}
              triggerLabel="More"
              triggerClassName="now-playing__icon-button"
              items={[
                ...playerMenuItems,
                {
                  id: "stop",
                  label: "Stop and clear queue",
                  icon: Stop,
                  danger: true,
                  separatorBefore: true,
                  onSelect: onStop,
                },
              ]}
              additionalItemsAfter={playlistItemAfter}
              renderAdditionalItems={renderPlaylistItem}
            />
          </span>
        </div>

        <div className="now-playing__body">
          <NowPlayingSheetBodyStage
            sheetView={sheetView}
            currentTrack={currentTrack}
            artworkNode={artworkNode}
            onShowLyrics={onShowLyricsFromArt}
            onManageFriends={onManageFriends}
            onJoinedLounge={onJoinedLounge}
          />

          <NowPlayingSheetMeta
            currentTrack={currentTrack}
            artistLabel={artistLabel}
            albumLabel={albumLabel}
            artistPath={artistPath}
            albumLink={albumLink}
            playbackError={playbackError}
            favorite={favorite}
            savePayload={savePayload}
            onCloseSheet={onCloseSheet}
          />

          <PlayerSeek variant="sheet" />

          <NowPlayingSheetControls
            isPlaying={isPlaying}
            isStarting={isStarting}
            isLoading={isLoading}
            isShuffleEnabled={isShuffleEnabled}
            repeatMode={repeatMode}
            onToggleShuffle={onToggleShuffle}
            onPlayPrevious={onPlayPrevious}
            onTogglePlayPause={onTogglePlayPause}
            onPlayNext={onPlayNext}
            onToggleRepeat={onToggleRepeat}
          />

          {controlledDevice && canSetVolume ? (
            <div className="now-playing__volume">
              <PlayerVolumeControl />
            </div>
          ) : null}

          <NowPlayingSheetActions
            sheetView={sheetView}
            canStartRadio={canStartRadio}
            onToggleSheetView={onToggleSheetView}
            onStartRadio={onStartRadio}
            onScrollQueue={() =>
              sheetQueueRef.current?.scrollIntoView({ behavior: "smooth", block: "start" })
            }
          />

          <div ref={sheetQueueRef}>
            <UpNextQueue className="now-playing__queue" />
          </div>
        </div>
      </div>
    </div>,
    document.body,
  );
}

function EmptyLoungeSheet({
  sheetPresence,
  sheetDialog,
  sheetCloseRef,
  dragOffset,
  isDragging,
  onCloseSheet,
  onPointerDown,
  onPointerMove,
  onPointerEnd,
}: {
  sheetPresence: string;
  sheetDialog: ReturnType<typeof useModalDialog>;
  sheetCloseRef: RefObject<HTMLButtonElement | null>;
  dragOffset: number;
  isDragging: boolean;
  onCloseSheet: () => void;
  onPointerDown: (event: PointerEvent<HTMLDivElement>) => void;
  onPointerMove: (event: PointerEvent<HTMLDivElement>) => void;
  onPointerEnd: (event: PointerEvent<HTMLDivElement>) => void;
}) {
  return createPortal(
    <div
      className={`now-playing-backdrop is-${sheetPresence}`}
      onClick={sheetDialog.handleBackdropClick}
    >
      <div
        ref={sheetDialog.dialogRef}
        className="now-playing"
        role="dialog"
        aria-modal="true"
        aria-label="Lounge"
        tabIndex={-1}
        style={{
          "--now-playing-drag": `${dragOffset}px`,
          "--now-playing-tint": "var(--aurral-surface)",
        }}
        data-dragging={isDragging || undefined}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerEnd}
        onPointerCancel={onPointerEnd}
      >
        <div className="now-playing__header">
          <span className="now-playing__grabber" aria-hidden="true" />
          <TooltipButton
            ref={sheetCloseRef}
            label="Close Lounge"
            className="now-playing__icon-button"
            onClick={onCloseSheet}
          >
            <ChevronDown aria-hidden="true" />
          </TooltipButton>
          <span className="now-playing__header-actions" />
        </div>
        <div className="now-playing__body">
          <UpNextQueue className="now-playing__queue now-playing__queue--flush" />
        </div>
      </div>
    </div>,
    document.body,
  );
}

function EmptyPlayerShell({
  minimizedClass,
  sheet,
  hasLounge,
  onMinimize,
  onOpenLounge,
}: {
  minimizedClass: string;
  sheet: ReturnType<typeof usePlayerSheetState>;
  hasLounge: boolean;
  onMinimize: () => void;
  onOpenLounge: () => void;
}) {
  return (
    <>
      <EmptyPlayerBar
        minimizedClass={minimizedClass}
        onMinimize={onMinimize}
        onOpenLounge={onOpenLounge}
      />
      {sheet.sheetPresence !== "closed" && hasLounge ? (
        <EmptyLoungeSheet
          sheetPresence={sheet.sheetPresence}
          sheetDialog={sheet.sheetDialog}
          sheetCloseRef={sheet.sheetCloseRef}
          dragOffset={sheet.dragOffset}
          isDragging={sheet.isDragging}
          onCloseSheet={sheet.closeSheet}
          onPointerDown={sheet.handleSheetPointerDown}
          onPointerMove={sheet.handleSheetPointerMove}
          onPointerEnd={sheet.handleSheetPointerEnd}
        />
      ) : null}
    </>
  );
}

function DesktopPlayerTrackInfo({
  currentTrack,
  artistLabel,
  albumLabel,
  artistPath,
  albumLink,
  playbackError,
  artworkNode,
  onMinimize,
}: {
  currentTrack: QueueTrack;
  artistLabel: string;
  albumLabel: string;
  artistPath: string;
  albumLink: string;
  playbackError: string | null;
  artworkNode: ReactNode;
  onMinimize: () => void;
}) {
  return (
    <div className="global-player__track">
      <MinimizeArtButton onMinimize={onMinimize}>{artworkNode}</MinimizeArtButton>
      <div className="global-player__meta">
        <div className="global-player__title-row">
          <span className="global-player__title">
            <PlayerOriginLink className="global-player__link">
              {currentTrack.title}
            </PlayerOriginLink>
          </span>
          {currentTrack.isPreview ? <PreviewChip /> : null}
        </div>
        {artistLabel || albumLabel ? (
          <span className="global-player__subtitle">
            <PlayerMetaLink label={artistLabel} path={artistPath} />
            {artistLabel && albumLabel ? " · " : null}
            <PlayerMetaLink label={albumLabel} path={albumLink} />
          </span>
        ) : null}
        {playbackError ? (
          <Tooltip content={playbackError} placement="top">
            <span className="global-player__error" role="alert">
              {playbackError}
            </span>
          </Tooltip>
        ) : null}
      </div>
    </div>
  );
}

function DesktopPlayerSaveOrFavorite({
  isPreview,
  savePayload,
  favorite,
}: {
  isPreview: boolean;
  savePayload: SavePayload;
  favorite: PlayerFavoriteState;
}) {
  if (isPreview) {
    return (
      <PreviewDownloadButton
        payload={savePayload}
        className="btn btn-secondary btn-sm btn-icon global-player__control"
        tooltipPlacement="top"
      />
    );
  }
  const active = Boolean(favorite?.active);
  let label = "Only Library tracks can be favorites";
  if (favorite) {
    label = active ? "Remove from favorites" : "Add to favorites";
  }
  return (
    <TooltipButton
      tooltipPlacement="top"
      label={label}
      aria-pressed={active}
      onClick={favorite ? () => void favorite.toggle() : undefined}
      disabled={!favorite || favorite.pending}
      className={`btn btn-secondary btn-sm btn-icon global-player__control global-player__favorite${active ? " is-active" : ""}`}
    >
      <Heart className="artist-icon-sm" fill={active ? "currentColor" : "none"} />
    </TooltipButton>
  );
}

function DesktopPlayerControls({
  isPreview,
  isPlaying,
  isStarting,
  isLoading,
  isShuffleEnabled,
  repeatMode,
  favorite,
  savePayload,
  onStop,
  onToggleShuffle,
  onPlayPrevious,
  onTogglePlayPause,
  onPlayNext,
  onToggleRepeat,
}: {
  isPreview: boolean;
  isPlaying: boolean;
  isStarting: boolean;
  isLoading: boolean;
  isShuffleEnabled: boolean;
  repeatMode: "off" | "one" | "all";
  favorite: PlayerFavoriteState;
  savePayload: SavePayload;
  onStop: () => void;
  onToggleShuffle: () => void;
  onPlayPrevious: () => void;
  onTogglePlayPause: () => void;
  onPlayNext: () => void;
  onToggleRepeat: () => void;
}) {
  const playPauseLabel = isPlaying || isStarting ? "Pause" : "Play";
  return (
    <div className="global-player__controls">
      <TooltipButton
        tooltipPlacement="top"
        label="Stop and clear queue"
        onClick={onStop}
        className="btn btn-secondary btn-sm btn-icon global-player__control global-player__stop"
      >
        <Stop className="artist-icon-sm" />
      </TooltipButton>
      <TooltipButton
        tooltipPlacement="top"
        label={isShuffleEnabled ? "Disable shuffle" : "Enable shuffle"}
        onClick={onToggleShuffle}
        className={`btn btn-secondary btn-sm btn-icon global-player__control global-player__shuffle${isShuffleEnabled ? " is-active" : ""}`}
      >
        <Shuffle className="artist-icon-sm" />
      </TooltipButton>
      <TooltipButton
        tooltipPlacement="top"
        title={`Previous track (${PLAYER_SHORTCUTS.previous.label})`}
        aria-label="Previous track"
        aria-keyshortcuts={PLAYER_SHORTCUTS.previous.keys}
        onClick={onPlayPrevious}
        className="btn btn-secondary btn-sm btn-icon global-player__control"
      >
        <SkipBack className="artist-icon-sm" />
      </TooltipButton>
      <TooltipButton
        tooltipPlacement="top"
        title={`${playPauseLabel} (${PLAYER_SHORTCUTS.playPause.label})`}
        aria-label={playPauseLabel}
        aria-keyshortcuts={PLAYER_SHORTCUTS.playPause.keys}
        onClick={onTogglePlayPause}
        className="btn btn-accent btn-sm btn-icon global-player__control global-player__control--primary"
        aria-busy={isLoading || undefined}
      >
        {isPlaying ? <Pause className="artist-icon-sm" /> : <Play className="artist-icon-sm" />}
      </TooltipButton>
      <TooltipButton
        tooltipPlacement="top"
        title={`Next track (${PLAYER_SHORTCUTS.next.label})`}
        aria-label="Next track"
        aria-keyshortcuts={PLAYER_SHORTCUTS.next.keys}
        onClick={onPlayNext}
        className="btn btn-secondary btn-sm btn-icon global-player__control"
      >
        <SkipForward className="artist-icon-sm" />
      </TooltipButton>
      <TooltipButton
        tooltipPlacement="top"
        label={REPEAT_LABELS[repeatMode]}
        onClick={onToggleRepeat}
        className={`btn btn-secondary btn-sm btn-icon global-player__control global-player__repeat${repeatMode !== "off" ? " is-active" : ""}`}
      >
        {repeatMode === "one" ? (
          <Repeat1 className="artist-icon-sm" />
        ) : (
          <Repeat className="artist-icon-sm" />
        )}
      </TooltipButton>
      <DesktopPlayerSaveOrFavorite
        isPreview={isPreview}
        savePayload={savePayload}
        favorite={favorite}
      />
    </div>
  );
}

function DesktopPlayerBar({
  currentTrack,
  artistLabel,
  albumLabel,
  artistPath,
  albumLink,
  playbackError,
  isPlaying,
  isStarting,
  isLoading,
  isShuffleEnabled,
  repeatMode,
  favorite,
  savePayload,
  playerMenuItems,
  playlistItemAfter,
  renderPlaylistItem,
  artworkNode,
  onMinimize,
  onStop,
  onToggleShuffle,
  onPlayPrevious,
  onTogglePlayPause,
  onPlayNext,
  onToggleRepeat,
  onOpenStage,
}: {
  currentTrack: QueueTrack;
  artistLabel: string;
  albumLabel: string;
  artistPath: string;
  albumLink: string;
  playbackError: string | null;
  isPlaying: boolean;
  isStarting: boolean;
  isLoading: boolean;
  isShuffleEnabled: boolean;
  repeatMode: "off" | "one" | "all";
  favorite: PlayerFavoriteState;
  savePayload: SavePayload;
  playerMenuItems: LibraryMenuItem[];
  playlistItemAfter?: string;
  renderPlaylistItem: (props: { closeMenu: () => void }) => ReactNode;
  artworkNode: ReactNode;
  onMinimize: () => void;
  onStop: () => void;
  onToggleShuffle: () => void;
  onPlayPrevious: () => void;
  onTogglePlayPause: () => void;
  onPlayNext: () => void;
  onToggleRepeat: () => void;
  onOpenStage: () => void;
}) {
  return (
    <div className="global-player__inner">
      <DesktopPlayerTrackInfo
        currentTrack={currentTrack}
        artistLabel={artistLabel}
        albumLabel={albumLabel}
        artistPath={artistPath}
        albumLink={albumLink}
        playbackError={playbackError}
        artworkNode={artworkNode}
        onMinimize={onMinimize}
      />

      <div className="global-player__main">
        <DesktopPlayerControls
          isPreview={Boolean(currentTrack.isPreview)}
          isPlaying={isPlaying}
          isStarting={isStarting}
          isLoading={isLoading}
          isShuffleEnabled={isShuffleEnabled}
          repeatMode={repeatMode}
          favorite={favorite}
          savePayload={savePayload}
          onStop={onStop}
          onToggleShuffle={onToggleShuffle}
          onPlayPrevious={onPlayPrevious}
          onTogglePlayPause={onTogglePlayPause}
          onPlayNext={onPlayNext}
          onToggleRepeat={onToggleRepeat}
        />

        <PlayerSeek variant="bar" />
      </div>

      <div className="global-player__side">
        <PlayerDevicesButton className="btn btn-ghost btn-icon btn-xs" showControllingLabel />
        <LibraryItemMenu
          label={currentTrack.title || "Track"}
          contextMenu={false}
          tooltipPlacement="top"
          triggerIcon={<Ellipsis aria-hidden="true" />}
          triggerLabel="More"
          triggerClassName="btn btn-ghost btn-icon btn-xs"
          items={playerMenuItems}
          additionalItemsAfter={playlistItemAfter}
          renderAdditionalItems={renderPlaylistItem}
        />
        <PlayerVolumeControl />
        <TooltipButton
          tooltipPlacement="top"
          title={`Full screen (${PLAYER_SHORTCUTS.fullscreen.label})`}
          aria-label="Full screen"
          aria-keyshortcuts={PLAYER_SHORTCUTS.fullscreen.keys}
          onClick={onOpenStage}
          className="btn btn-ghost btn-icon btn-xs"
        >
          <Maximize className="artist-icon-sm" />
        </TooltipButton>
      </div>
    </div>
  );
}

function usePlayerSheetState(isActive: boolean, pathname: string) {
  const [sheetOpen, setSheetOpen] = useState(false);
  const [sheetView, setSheetView] = useState<"art" | "lyrics" | "friends">("art");
  const [sheetFriendsDialog, setSheetFriendsDialog] = useState(false);
  const [sheetPresence, setSheetPresence] = useState("closed");
  const [dragOffset, setDragOffset] = useState(0);
  const [isDragging, setIsDragging] = useState(false);
  const dragRef = useRef<{ pointerId: number; startY: number; fromArt: boolean } | null>(null);
  const draggedRef = useRef(false);
  const sheetCloseRef = useRef<HTMLButtonElement>(null);
  const sheetQueueRef = useRef<HTMLDivElement>(null);
  const closeSheet = useCallback(() => setSheetOpen(false), []);
  const sheetDialog = useModalDialog({
    open: sheetPresence !== "closed",
    onClose: closeSheet,
    initialFocusRef: sheetCloseRef,
  });

  const [prevPathname, setPrevPathname] = useState(pathname);
  const [prevActive, setPrevActive] = useState(isActive);
  if (prevPathname !== pathname) {
    setPrevPathname(pathname);
    setSheetOpen(false);
  }
  if (prevActive !== isActive) {
    setPrevActive(isActive);
    if (!isActive) setSheetOpen(false);
  }

  const [prevSheetOpen, setPrevSheetOpen] = useState(sheetOpen);
  if (prevSheetOpen !== sheetOpen) {
    setPrevSheetOpen(sheetOpen);
    setDragOffset(0);
    if (sheetOpen) {
      setSheetPresence("opening");
    } else if (sheetPresence !== "closed") {
      setSheetPresence("closing");
    }
  }

  useEffect(() => {
    const desktop = window.matchMedia("(min-width: 768px)");
    const closeOnDesktop = () => {
      if (desktop.matches) setSheetOpen(false);
    };
    desktop.addEventListener("change", closeOnDesktop);
    return () => desktop.removeEventListener("change", closeOnDesktop);
  }, []);

  useEffect(() => {
    if (sheetPresence === "opening") {
      const frameId = window.requestAnimationFrame(() => setSheetPresence("open"));
      return () => window.cancelAnimationFrame(frameId);
    }
    if (sheetPresence === "closing") {
      const timeoutId = window.setTimeout(() => setSheetPresence("closed"), SHEET_EXIT_MS);
      return () => window.clearTimeout(timeoutId);
    }
    return undefined;
  }, [sheetPresence]);

  const handleSheetPointerDown = (event: PointerEvent<HTMLDivElement>) => {
    if (event.pointerType === "mouse" && event.button !== 0) return;
    const target = event.target instanceof Element ? event.target : null;
    if (target?.closest("button:not(.now-playing__art-button), a, input")) return;
    if (!target?.closest(".now-playing__header, .now-playing__art")) return;
    dragRef.current = {
      pointerId: event.pointerId,
      startY: event.clientY,
      fromArt: Boolean(target.closest(".now-playing__art-button")),
    };
    draggedRef.current = false;
    setIsDragging(true);
    event.currentTarget.setPointerCapture(event.pointerId);
  };

  const handleSheetPointerMove = (event: PointerEvent<HTMLDivElement>) => {
    if (dragRef.current?.pointerId !== event.pointerId) return;
    setDragOffset(Math.max(0, event.clientY - dragRef.current.startY));
  };

  const handleSheetPointerEnd = (event: PointerEvent<HTMLDivElement>) => {
    if (dragRef.current?.pointerId !== event.pointerId) return;
    const distance = event.clientY - dragRef.current.startY;
    const { fromArt } = dragRef.current;
    dragRef.current = null;
    draggedRef.current = Math.abs(distance) > SHEET_TAP_DISTANCE;
    if (event.type === "pointerup" && fromArt && !draggedRef.current) setSheetView("lyrics");
    setIsDragging(false);
    if (event.type === "pointerup" && distance > SHEET_DISMISS_DISTANCE) {
      setSheetOpen(false);
      return;
    }
    setDragOffset(0);
  };

  const showLyricsFromArt = () => {
    if (!draggedRef.current) setSheetView("lyrics");
    draggedRef.current = false;
  };

  return {
    sheetOpen,
    setSheetOpen,
    closeSheet,
    sheetView,
    setSheetView,
    sheetFriendsDialog,
    setSheetFriendsDialog,
    sheetPresence,
    dragOffset,
    isDragging,
    showLyricsFromArt,
    sheetCloseRef,
    sheetQueueRef,
    sheetDialog,
    handleSheetPointerDown,
    handleSheetPointerMove,
    handleSheetPointerEnd,
  };
}

function buildPlayerMenuItems({
  currentTrack,
  meta,
  canAddToLibrary,
  savingKeys,
  onStartRadio,
  onShareTrack,
  onAddToLibrary,
  onViewInfo,
  loungeActive,
  onLoungeAction,
}: {
  currentTrack: QueueTrack;
  meta: ReturnType<typeof buildTrackMeta>;
  canAddToLibrary: boolean;
  savingKeys: ReadonlySet<string>;
  onStartRadio: () => void;
  onShareTrack: () => void;
  onAddToLibrary: () => void;
  onViewInfo: () => void;
  loungeActive: boolean;
  onLoungeAction: () => void;
}) {
  const canStartRadio = !currentTrack.isPreview;
  const canShareTrack = Boolean(currentTrack.title && meta.artistLabel);
  const trackMenuItems: LibraryMenuItem[] = [
    ...(canStartRadio
      ? [{ id: "radio", label: "Start radio", icon: Radio, onSelect: onStartRadio }]
      : []),
    {
      id: "lounge",
      label: loungeActive ? "Open Lounge" : "Start a Lounge",
      icon: Headphones,
      onSelect: onLoungeAction,
    },
    ...(canShareTrack
      ? [{ id: "share", label: "Share track", icon: Share, onSelect: onShareTrack }]
      : []),
    ...(canAddToLibrary
      ? [
          {
            id: "add-to-library",
            label: "Add to library",
            icon: Library,
            separatorBefore: true,
            disabled: savingKeys.has(meta.savePayload.id),
            onSelect: onAddToLibrary,
          },
        ]
      : []),
  ];
  const viewInfoItem: LibraryMenuItem = {
    id: "info",
    label: "View info",
    icon: Info,
    separatorBefore: trackMenuItems.length > 0,
    onSelect: onViewInfo,
  };
  return {
    trackMenuItems,
    playlistItemAfter: trackMenuItems.at(-1)?.id,
    playerMenuItems: currentTrack.isPreview ? trackMenuItems : [...trackMenuItems, viewInfoItem],
  };
}

function resolveNowPlayingTitle(
  isActive: boolean,
  currentTrack: QueueTrack | null,
  isPlaying: boolean,
  isStarting: boolean,
) {
  if (!isActive || !currentTrack || (!isPlaying && !isStarting)) return "";
  return [currentTrack.title, currentTrack.artist].filter(Boolean).join(" · ");
}

function canAddTrackToLibrary(meta: ReturnType<typeof buildTrackMeta>, hasAddPermission: boolean) {
  return (
    !meta.inLibrary &&
    hasAddPermission &&
    Boolean(meta.savePayload.artistName && meta.savePayload.trackName)
  );
}

function GlobalPlayerBar({ minimized, onMinimizedChange, rail }: GlobalPlayerBarProps) {
  const [failedArtwork, setFailedArtwork] = useState<string | null>(null);
  const audio = useAudioQueue();
  const { currentTrack, playbackError, isActive, isPlaying, isLoading, isStarting, duration } =
    audio;
  const sharePlain = useShareAction();
  const shareLibrary = useLibraryShareAction();
  const startRadio = useStartRadio();
  const { addToast } = useToast();
  const favorite = usePlayerFavorite(isActive ? currentTrack : null);
  const { hasPermission } = useAuth();
  const { lounge, startLounge } = useLounge();
  const { savingKeys, addTrackToLibrary } = useAddTrackToLibrary();
  const location = useLocation();
  const [trackInfo, setTrackInfo] = useState<PlayerInfoState>(null);
  const [stageOpen, setStageOpen] = useState(false);
  const sheet = usePlayerSheetState(isActive || Boolean(lounge), location.pathname);
  const artTint = useCollectionTint(currentTrack?.artwork);

  const [prevActive, setPrevActive] = useState(isActive);
  if (prevActive !== isActive) {
    setPrevActive(isActive);
    if (!isActive) setStageOpen(false);
  }

  const openStage = () => {
    sheet.setSheetOpen(false);
    setStageOpen(true);
  };
  const closeStage = useCallback(() => setStageOpen(false), []);

  const seekBy = (offset: number) => {
    if (!duration) return;
    audio.seek(Math.min(Math.max(audio.getPosition() + offset, 0), duration));
  };

  usePlayerShortcuts(isActive && Boolean(currentTrack), {
    playPause: audio.togglePlayPause,
    previous: audio.playPrevious,
    next: audio.playNext,
    seekBack: () => seekBy(-SEEK_SHORTCUT_SECONDS),
    seekForward: () => seekBy(SEEK_SHORTCUT_SECONDS),
    mute: audio.toggleMute,
    lyrics: () => {
      if (stageOpen || !window.matchMedia("(min-width: 768px)").matches) return;
      if (rail.open && rail.view === "lyrics") rail.setOpen(false);
      else rail.show("lyrics");
    },
    fullscreen: () => (stageOpen ? closeStage() : openStage()),
  });

  useNowPlayingTitle(resolveNowPlayingTitle(isActive, currentTrack, isPlaying, isStarting));

  const stop = () => {
    const undo = audio.clearQueue();
    addToast(
      { message: "Queue cleared", action: { label: "Undo", onClick: undo }, duration: 8000 },
      "success",
    );
  };
  const minimizedClass = minimized ? " global-player--minimized" : "";
  const openLoungeQueue = () => {
    if (window.matchMedia("(min-width: 768px)").matches) {
      rail.show("queue");
      return;
    }
    sheet.setSheetView("art");
    sheet.setSheetOpen(true);
    window.setTimeout(
      () => sheet.sheetQueueRef.current?.scrollIntoView({ behavior: "smooth", block: "start" }),
      80,
    );
  };

  if (!isActive || !currentTrack) {
    return (
      <EmptyPlayerShell
        minimizedClass={minimizedClass}
        sheet={sheet}
        hasLounge={Boolean(lounge)}
        onMinimize={() => onMinimizedChange(true)}
        onOpenLounge={openLoungeQueue}
      />
    );
  }

  const meta = buildTrackMeta(currentTrack);
  const canAddToLibrary = canAddTrackToLibrary(meta, hasPermission("addAlbum"));
  const startTrackRadio = () =>
    startRadio(radioSeedFor([currentTrack]), {
      label: currentTrack.title || "Track",
      first: currentTrack,
    });
  const shareTrack = () => {
    const title = currentTrack.title || "";
    const shareFn = currentTrack.libraryTrackId ? shareLibrary : sharePlain;
    shareFn(
      {
        kind: "track",
        trackMbid: currentTrack.trackMbid,
        libraryTrackId: currentTrack.libraryTrackId,
        libraryAlbumId: currentTrack.libraryAlbumId,
        albumMbid: meta.albumMbid,
        artistMbid: meta.artistMbid,
        title,
        artistName: meta.artistLabel,
        albumTitle: meta.albumLabel,
      },
      title,
    );
  };
  const handleLoungeMenuAction = () => {
    if (lounge) {
      openLoungeQueue();
      return;
    }
    void startLounge().then((created) => {
      if (created) openLoungeQueue();
    });
  };
  const { trackMenuItems, playlistItemAfter, playerMenuItems } = buildPlayerMenuItems({
    currentTrack,
    meta,
    canAddToLibrary,
    savingKeys,
    onStartRadio: startTrackRadio,
    onShareTrack: shareTrack,
    onAddToLibrary: () => addTrackToLibrary(meta.savePayload, meta.savePayload.id),
    onViewInfo: () => setTrackInfo({ entry: currentTrack }),
    loungeActive: Boolean(lounge),
    onLoungeAction: handleLoungeMenuAction,
  });
  const renderPlaylistItem = ({ closeMenu }: { closeMenu: () => void }) => (
    <PlayerPlaylistSubmenu
      track={meta.playlistPayload}
      separator={!canAddToLibrary && trackMenuItems.length > 0}
      onClose={closeMenu}
    />
  );

  return (
    <div
      className={`global-player${minimizedClass}`}
      role="region"
      aria-label="Global audio player"
    >
      <MiniPlayerBar
        currentTrack={currentTrack}
        artistLabel={meta.artistLabel}
        albumLabel={meta.albumLabel}
        playbackError={playbackError}
        sheetOpen={sheet.sheetOpen}
        isPlaying={isPlaying}
        isStarting={isStarting}
        isLoading={isLoading}
        artworkNode={
          <PlayerArtwork
            src={currentTrack.artwork}
            failedArtwork={failedArtwork}
            className="global-player__art global-player__art--mini"
            onError={setFailedArtwork}
          />
        }
        onOpenSheet={() => sheet.setSheetOpen(true)}
        onTogglePlayPause={audio.togglePlayPause}
        onPlayNext={audio.playNext}
      />

      {sheet.sheetPresence !== "closed" ? (
        <NowPlayingSheet
          sheetPresence={sheet.sheetPresence}
          sheetDialog={sheet.sheetDialog}
          sheetCloseRef={sheet.sheetCloseRef}
          sheetQueueRef={sheet.sheetQueueRef}
          dragOffset={sheet.dragOffset}
          artTint={artTint}
          isDragging={sheet.isDragging}
          sheetView={sheet.sheetView}
          currentTrack={currentTrack}
          artistLabel={meta.artistLabel}
          albumLabel={meta.albumLabel}
          artistPath={meta.artistPath}
          albumLink={meta.albumLink}
          playbackError={playbackError}
          favorite={favorite}
          savePayload={meta.savePayload}
          isPlaying={isPlaying}
          isStarting={isStarting}
          isLoading={isLoading}
          isShuffleEnabled={audio.isShuffleEnabled}
          repeatMode={audio.repeatMode}
          canStartRadio={!currentTrack.isPreview}
          playerMenuItems={playerMenuItems}
          playlistItemAfter={playlistItemAfter}
          renderPlaylistItem={renderPlaylistItem}
          artworkNode={
            <PlayerArtwork
              src={currentTrack.artwork}
              failedArtwork={failedArtwork}
              className="global-player__art now-playing__art"
              thumbnail={false}
              onError={setFailedArtwork}
            />
          }
          onCloseSheet={sheet.closeSheet}
          onOpenStage={openStage}
          onStop={stop}
          onPointerDown={sheet.handleSheetPointerDown}
          onPointerMove={sheet.handleSheetPointerMove}
          onPointerEnd={sheet.handleSheetPointerEnd}
          onShowLyricsFromArt={sheet.showLyricsFromArt}
          onToggleSheetView={(next) =>
            sheet.setSheetView((current) => (current === next ? "art" : next))
          }
          onManageFriends={() => sheet.setSheetFriendsDialog(true)}
          onJoinedLounge={openLoungeQueue}
          onToggleShuffle={audio.toggleShuffle}
          onPlayPrevious={audio.playPrevious}
          onTogglePlayPause={audio.togglePlayPause}
          onPlayNext={audio.playNext}
          onToggleRepeat={audio.toggleRepeat}
          onStartRadio={startTrackRadio}
        />
      ) : null}

      <FriendsDialog
        open={sheet.sheetFriendsDialog}
        onClose={() => sheet.setSheetFriendsDialog(false)}
      />

      <PlayerInfoDialog info={trackInfo} onClose={() => setTrackInfo(null)} />

      {stageOpen ? <FullscreenPlayer track={currentTrack} onClose={closeStage} /> : null}

      <DesktopPlayerBar
        currentTrack={currentTrack}
        artistLabel={meta.artistLabel}
        albumLabel={meta.albumLabel}
        artistPath={meta.artistPath}
        albumLink={meta.albumLink}
        playbackError={playbackError}
        isPlaying={isPlaying}
        isStarting={isStarting}
        isLoading={isLoading}
        isShuffleEnabled={audio.isShuffleEnabled}
        repeatMode={audio.repeatMode}
        favorite={favorite}
        savePayload={meta.savePayload}
        playerMenuItems={playerMenuItems}
        playlistItemAfter={playlistItemAfter}
        renderPlaylistItem={renderPlaylistItem}
        artworkNode={
          <PlayerArtwork
            src={currentTrack.artwork}
            failedArtwork={failedArtwork}
            className="global-player__art global-player__art--bar"
            onError={setFailedArtwork}
          />
        }
        onMinimize={() => onMinimizedChange(true)}
        onStop={stop}
        onToggleShuffle={audio.toggleShuffle}
        onPlayPrevious={audio.playPrevious}
        onTogglePlayPause={audio.togglePlayPause}
        onPlayNext={audio.playNext}
        onToggleRepeat={audio.toggleRepeat}
        onOpenStage={openStage}
      />
    </div>
  );
}

export default GlobalPlayerBar;
