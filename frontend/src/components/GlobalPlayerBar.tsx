import { favoriteActionLabel } from "./FavoriteButton";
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
import { useLocation } from "react-router";
import { albumPath } from "../../../lib/albumPath.ts";
import { albumTrackArtist } from "../../../lib/artistCredit.ts";
import {
  CornerUpLeft,
  ChevronDown,
  LayoutRight,
  Download,
  AlertCircle,
  RotateCcw,
  MoreHorizontal,
  Headphones,
  Heart,
  Info,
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
import { usePlayerFavorite } from "../hooks/useTrackFavorites.ts";
import Tooltip from "./Tooltip";
import TooltipButton from "./TooltipButton";
import { groupMenuItems, LibraryItemMenu, type LibraryMenuItem } from "./LibraryItemMenu";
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
import { formatPlaybackTime } from "../utils/playbackTime";
import PlayerSubtitle from "./PlayerSubtitle";
import { useQuery } from "@tanstack/react-query";
import { parseResponse } from "hono/client";
import { libraryDownloadsClient } from "../utils/api/clients/libraryDownloads";
import { useTrackDownload, type TrackDownloadAction } from "../hooks/useTrackDownload";
import { TrackDownloadStatus } from "./TrackDownloadStatus";
import { useAddTrackToLibrary } from "../hooks/useAddTrackToLibrary";
import { useStartRadio } from "../hooks/useQueueTrackActions";
import { normalizeStreamQueueTrack, playbackSubtitle, radioSeedFor } from "../utils/audioQueue";
import { TrackPlaylistPickerContent } from "./TrackPlaylistMenu";
import { useTrackSaveActions } from "../hooks/useTrackSaveActions.ts";
import { buildStaticPlaylistTrackPayload } from "../utils/staticPlaylists.ts";

const SHEET_EXIT_MS = 260;
const SHEET_DISMISS_DISTANCE = 120;
const SHEET_TAP_DISTANCE = 8;
const SEEK_SHORTCUT_SECONDS = 5;

type DownloadAction = TrackDownloadAction & { trackName: string; ready?: boolean };

function playerDownloadLabel(action: DownloadAction) {
  if (action.ready) return action.label;
  return action.status === "failed" ? "Retry" : "Review";
}

function downloadIcon(action: DownloadAction) {
  if (action.ready) return Play;
  if (action.status === "failed") return RotateCcw;
  if (action.status === "blocked") return AlertCircle;
  return Download;
}

function PreviewDownloadButton({
  action,
  className,
  tooltipPlacement,
}: {
  action: DownloadAction | null;
  className: string;
  tooltipPlacement?: "top";
}) {
  if (!action) return null;
  if (action.disabled)
    return (
      <span className="global-player__download" role="status">
        <TrackDownloadStatus status={action.status} separator={false} />
      </span>
    );
  if (action.ready || action.status) {
    const label = playerDownloadLabel(action);
    return (
      <button
        type="button"
        className={`btn btn-sm global-player__download ${action.ready ? "btn-primary" : "btn-secondary"}`}
        aria-label={`${label}: ${action.trackName}`}
        onClick={action.onSelect}
      >
        {action.ready && <Play aria-hidden="true" />}
        {action.status === "failed" && <RotateCcw aria-hidden="true" />}
        {action.status === "blocked" && <AlertCircle aria-hidden="true" />}
        <span>{label}</span>
      </button>
    );
  }
  return (
    <TooltipButton
      className={className}
      tooltipPlacement={tooltipPlacement}
      onClick={action.onSelect}
      disabled={action.disabled}
      label={action.label}
      aria-label={`${action.label}: ${action.trackName}`}
    >
      <Download aria-hidden="true" />
    </TooltipButton>
  );
}
type SavePayload = ReturnType<typeof buildStaticPlaylistTrackPayload> & { id: string };

function PlayerPlaylistPicker({ track, onClose }: { track: SavePayload; onClose: () => void }) {
  const save = useTrackSaveActions();
  const addToPlaylist = save.onAddTrackToPlaylist;
  if (!addToPlaylist) return null;
  return (
    <TrackPlaylistPickerContent
      track={track}
      playlists={save.playlists}
      loading={save.playlistsLoading}
      saving={save.playlistSavingKey === track.id}
      error={save.playlistMenuError}
      defaultNewPlaylistName={save.getDefaultPlaylistName(track)}
      onSelect={async (target) => {
        await addToPlaylist(track, target);
        onClose();
      }}
    />
  );
}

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
  onOpenLounge,
  onRestore,
}: {
  onOpenLounge: () => void;
  onRestore?: () => void;
}) {
  const { controlledDevice } = useAudioConnect();
  const { lounge, role } = useLounge();
  const remoteLabel = controlledDevice ? `Controlling ${controlledDevice.name}` : null;
  const barTitle = formatEmptyBarTitle(lounge, role);
  const open = onRestore ?? (lounge ? onOpenLounge : undefined);
  const summary = (
    <>
      <span className="global-player__art global-player__art--mini" aria-hidden="true">
        <Music />
      </span>
      <span className="global-player__mini-copy">
        <span className="global-player__title">{barTitle}</span>
        {remoteLabel && !lounge ? (
          <span className="global-player__subtitle global-player__subtitle--remote">
            {remoteLabel}
          </span>
        ) : null}
      </span>
    </>
  );
  return (
    <div className="global-player" role="region" aria-label="Global audio player">
      <div className="global-player__mini">
        {open ? (
          <button
            type="button"
            className="global-player__mini-open"
            onClick={open}
            aria-label={onRestore ? "Expand player" : "Open Lounge"}
          >
            {summary}
          </button>
        ) : (
          <div className="global-player__mini-open">{summary}</div>
        )}
        {lounge ? (
          <EmptyLoungeActions />
        ) : (
          <PlayerDevicesButton className="global-player__mini-control" />
        )}
      </div>
      <div className="global-player__inner">
        <div className="global-player__track">
          <span className="global-player__art global-player__art--bar" aria-hidden="true">
            <Music />
          </span>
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

function ResumeTrackButton() {
  const { preview } = useAudioQueue();
  if (!preview?.interrupted) return null;
  const { track, position } = preview.interrupted;
  return (
    <button type="button" className="global-player__resume" onClick={preview.end}>
      <CornerUpLeft aria-hidden="true" />
      <span>
        Resume
        <small>
          <span>{track.title}</span> · {formatPlaybackTime(position)}
        </small>
      </span>
    </button>
  );
}

function MiniPlayerControls({ floating }: { floating: boolean }) {
  const { preview, isPlaying, isStarting, isLoading, togglePlayPause, playNext } = useAudioQueue();
  const canResume = preview?.interrupted;
  const playing = isPlaying || isStarting;
  const PlayPauseIcon = playing ? Pause : Play;
  if (floating && !canResume) return <DesktopTransport compact />;
  return (
    <>
      {!canResume && <PlayerDevicesButton className="global-player__mini-control" />}
      <button
        type="button"
        className="global-player__mini-control"
        onClick={togglePlayPause}
        aria-busy={isLoading}
        aria-label={playing ? "Pause" : "Play"}
      >
        <PlayPauseIcon aria-hidden="true" />
      </button>
      {canResume ? (
        <ResumeTrackButton />
      ) : (
        <button
          type="button"
          className="global-player__mini-control"
          onClick={playNext}
          aria-label="Next track"
        >
          <SkipForward aria-hidden="true" />
        </button>
      )}
    </>
  );
}

function showPreviewAction(action: DownloadAction | null) {
  return !!(action?.status || action?.ready);
}

function MiniPreviewAction({
  action,
  visible,
}: {
  action: DownloadAction | null;
  visible: boolean;
}) {
  if (!visible || !showPreviewAction(action)) return null;
  return <PreviewDownloadButton action={action} className="global-player__mini-control" />;
}

function MiniPlayerBar({
  downloadAction,
  currentTrack,
  artistLabel,
  albumLabel,
  playbackError,
  sheetOpen,
  artworkNode,
  onOpenSheet,
  onRestore,
}: {
  currentTrack: QueueTrack;
  artistLabel: string;
  albumLabel: string;
  playbackError: string | null;
  sheetOpen: boolean;
  artworkNode: ReactNode;
  onOpenSheet: () => void;
  onRestore?: () => void;
  downloadAction: DownloadAction | null;
}) {
  const { controlledDevice } = useAudioConnect();
  const remote = controlledDevice && !playbackError;
  const subtitle = remote
    ? playbackSubtitle(currentTrack, `Controlling ${controlledDevice.name}`)
    : playbackSubtitle(currentTrack, artistLabel, onRestore ? null : albumLabel);
  const action = onRestore ? "Expand player" : "Open now playing";
  return (
    <div className="global-player__mini">
      <PlayerMiniProgress />
      <button
        type="button"
        className="global-player__mini-open"
        onClick={onRestore ?? onOpenSheet}
        aria-haspopup={onRestore ? undefined : "dialog"}
        aria-expanded={onRestore ? undefined : sheetOpen}
        aria-label={`${action}: ${playbackSubtitle(currentTrack, currentTrack.title)}`}
      >
        {artworkNode}
        <span className="global-player__mini-copy">
          <span className="global-player__title">{currentTrack.title}</span>
          <span
            className={`global-player__subtitle${remote ? " global-player__subtitle--remote" : ""}`}
          >
            {playbackError || subtitle}
          </span>
        </span>
      </button>
      <MiniPreviewAction action={downloadAction} visible={!!currentTrack.isPreview && !sheetOpen} />
      <MiniPlayerControls floating={Boolean(onRestore)} />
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
  downloadAction,
  onCloseSheet,
}: {
  currentTrack: QueueTrack;
  artistLabel: string;
  albumLabel: string;
  artistPath: string;
  albumLink: string;
  playbackError: string | null;
  favorite: PlayerFavoriteState;
  downloadAction: DownloadAction | null;
  onCloseSheet: () => void;
}) {
  const favoriteLabel = favoriteActionLabel(favorite?.active);
  return (
    <div className="now-playing__meta">
      <div className="now-playing__title-row">
        <h2 className="now-playing__title">
          <PlayerOriginLink className="global-player__link" onClick={onCloseSheet}>
            {currentTrack.title}
          </PlayerOriginLink>
        </h2>
        {currentTrack.isPreview && (!favorite || showPreviewAction(downloadAction)) ? (
          <PreviewDownloadButton
            action={downloadAction}
            className="global-player__preview-download"
          />
        ) : null}
        {favorite ? (
          <button
            type="button"
            className={`now-playing__icon-button now-playing__favorite${favorite.active ? " is-active" : ""}`}
            onClick={() => void favorite.onToggle()}
            disabled={favorite.pending}
            aria-pressed={favorite.active}
            aria-label={favoriteLabel}
          >
            <Heart aria-hidden="true" fill={favorite.active ? "currentColor" : "none"} />
          </button>
        ) : null}
      </div>
      <PlayerSubtitle
        className="now-playing__subtitle"
        isPreview={currentTrack.isPreview}
        artistLabel={artistLabel}
        artistPath={artistPath}
        albumLabel={albumLabel}
        albumLink={albumLink}
      />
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
      <TooltipButton
        label="Lyrics"
        className={`now-playing__icon-button now-playing__lyrics-toggle${sheetView === "lyrics" ? " is-active" : ""}`}
        onClick={() => onToggleSheetView("lyrics")}
        aria-pressed={sheetView === "lyrics"}
      >
        <Mic aria-hidden="true" />
      </TooltipButton>
      <TooltipButton
        label="Friends"
        className={`now-playing__icon-button now-playing__friends-toggle${sheetView === "friends" ? " is-active" : ""}`}
        onClick={() => onToggleSheetView("friends")}
        aria-pressed={sheetView === "friends"}
      >
        <Users aria-hidden="true" />
      </TooltipButton>
      {canStartRadio ? (
        <TooltipButton
          label="Start radio"
          className="now-playing__icon-button"
          onClick={onStartRadio}
        >
          <Radio aria-hidden="true" />
        </TooltipButton>
      ) : null}
      <PlayerDevicesButton className="now-playing__icon-button" />
      <TooltipButton label="Up next" className="now-playing__icon-button" onClick={onScrollQueue}>
        <List aria-hidden="true" />
      </TooltipButton>
    </div>
  );
}

function MobilePlayerSheet({
  sheetPresence,
  sheetDialog,
  sheetCloseRef,
  dragOffset,
  tint,
  isDragging,
  label,
  closeLabel,
  headerCenter,
  headerActions,
  onCloseSheet,
  onPointerDown,
  onPointerMove,
  onPointerEnd,
  children,
}: {
  sheetPresence: string;
  sheetDialog: ReturnType<typeof useModalDialog>;
  sheetCloseRef: RefObject<HTMLButtonElement | null>;
  dragOffset: number;
  tint: string;
  isDragging: boolean;
  label: string;
  closeLabel: string;
  headerCenter?: ReactNode;
  headerActions?: ReactNode;
  onCloseSheet: () => void;
  onPointerDown: (event: PointerEvent<HTMLDivElement>) => void;
  onPointerMove: (event: PointerEvent<HTMLDivElement>) => void;
  onPointerEnd: (event: PointerEvent<HTMLDivElement>) => void;
  children: ReactNode;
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
        aria-label={label}
        tabIndex={-1}
        style={{ "--now-playing-drag": `${dragOffset}px`, "--now-playing-tint": tint }}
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
            label={closeLabel}
            className="now-playing__icon-button"
            onClick={onCloseSheet}
          >
            <ChevronDown aria-hidden="true" />
          </TooltipButton>
          {headerCenter}
          <span className="now-playing__header-actions">{headerActions}</span>
        </div>
        <div className="now-playing__body">{children}</div>
      </div>
    </div>,
    document.body,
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
  downloadAction,
  isPlaying,
  isStarting,
  isLoading,
  isShuffleEnabled,
  repeatMode,
  canStartRadio,
  playerMenuItems,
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
  downloadAction: DownloadAction | null;
  isPlaying: boolean;
  isStarting: boolean;
  isLoading: boolean;
  isShuffleEnabled: boolean;
  repeatMode: "off" | "one" | "all";
  canStartRadio: boolean;
  playerMenuItems: LibraryMenuItem[];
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
  const { preview } = useAudioQueue();
  return (
    <MobilePlayerSheet
      sheetPresence={sheetPresence}
      sheetDialog={sheetDialog}
      sheetCloseRef={sheetCloseRef}
      dragOffset={dragOffset}
      tint={artTint || "var(--aurral-surface)"}
      isDragging={isDragging}
      label="Now playing"
      closeLabel="Close now playing"
      headerCenter={<span className="now-playing__eyebrow">Now playing</span>}
      headerActions={
        <>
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
            triggerIcon={<MoreHorizontal aria-hidden="true" />}
            triggerLabel="More"
            triggerClassName="now-playing__icon-button"
            items={[
              ...playerMenuItems,
              {
                id: "stop",
                label: preview?.active ? "Stop preview" : "Stop and clear queue",
                icon: Stop,
                danger: true,
                separatorBefore: true,
                onSelect: onStop,
              },
            ]}
          />
        </>
      }
      onCloseSheet={onCloseSheet}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerEnd={onPointerEnd}
    >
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
        downloadAction={downloadAction}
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
    </MobilePlayerSheet>
  );
}

function EmptyPlayerShell({
  onRestore,
  sheet,
  hasLounge,
  onOpenLounge,
}: {
  onRestore?: () => void;
  sheet: ReturnType<typeof usePlayerSheetState>;
  hasLounge: boolean;
  onOpenLounge: () => void;
}) {
  return (
    <>
      <EmptyPlayerBar onOpenLounge={onOpenLounge} onRestore={onRestore} />
      {sheet.sheetPresence !== "closed" && hasLounge ? (
        <MobilePlayerSheet
          sheetPresence={sheet.sheetPresence}
          sheetDialog={sheet.sheetDialog}
          sheetCloseRef={sheet.sheetCloseRef}
          dragOffset={sheet.dragOffset}
          tint="var(--aurral-surface)"
          isDragging={sheet.isDragging}
          label="Lounge"
          closeLabel="Close Lounge"
          onCloseSheet={sheet.closeSheet}
          onPointerDown={sheet.handleSheetPointerDown}
          onPointerMove={sheet.handleSheetPointerMove}
          onPointerEnd={sheet.handleSheetPointerEnd}
        >
          <UpNextQueue className="now-playing__queue now-playing__queue--flush" />
        </MobilePlayerSheet>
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
}: {
  currentTrack: QueueTrack;
  artistLabel: string;
  albumLabel: string;
  artistPath: string;
  albumLink: string;
  playbackError: string | null;
  artworkNode: ReactNode;
}) {
  return (
    <div className="global-player__track">
      {artworkNode}
      <div className="global-player__meta">
        <div className="global-player__title-row">
          <span className="global-player__title">
            <PlayerOriginLink className="global-player__link">
              {currentTrack.title}
            </PlayerOriginLink>
          </span>
        </div>
        <PlayerSubtitle
          className="global-player__subtitle"
          isPreview={currentTrack.isPreview}
          artistLabel={artistLabel}
          artistPath={artistPath}
          albumLabel={albumLabel}
          albumLink={albumLink}
        />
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
  downloadAction,
  favorite,
}: {
  isPreview: boolean;
  downloadAction: DownloadAction | null;
  favorite: PlayerFavoriteState;
}) {
  if (isPreview && (!favorite || showPreviewAction(downloadAction))) {
    return (
      <PreviewDownloadButton
        action={downloadAction}
        className="btn btn-secondary btn-sm btn-icon global-player__control"
        tooltipPlacement="top"
      />
    );
  }
  const active = Boolean(favorite?.active);
  let label = "Only Library tracks can be favorites";
  if (favorite) {
    label = favoriteActionLabel(active);
  }
  return (
    <TooltipButton
      tooltipPlacement="top"
      label={label}
      aria-pressed={active}
      onClick={favorite ? () => void favorite.onToggle() : undefined}
      disabled={!favorite || favorite.pending}
      className={`btn btn-secondary btn-sm btn-icon global-player__control global-player__favorite${active ? " is-active" : ""}`}
    >
      <Heart className="artist-icon-sm" fill={active ? "currentColor" : "none"} />
    </TooltipButton>
  );
}

function DesktopTransport({ compact = false }: { compact?: boolean }) {
  const { isPlaying, isStarting, isLoading, playPrevious, togglePlayPause, playNext } =
    useAudioQueue();
  const playing = isPlaying || isStarting;
  const playPauseLabel = playing ? "Pause" : "Play";
  return (
    <>
      <TooltipButton
        tooltipPlacement="top"
        title={`Previous track (${PLAYER_SHORTCUTS.previous.label})`}
        aria-label="Previous track"
        aria-keyshortcuts={PLAYER_SHORTCUTS.previous.keys}
        onClick={playPrevious}
        className="btn btn-secondary btn-sm btn-icon global-player__control"
      >
        <SkipBack className="artist-icon-sm" />
      </TooltipButton>
      <TooltipButton
        tooltipPlacement="top"
        title={`${playPauseLabel} (${PLAYER_SHORTCUTS.playPause.label})`}
        aria-label={playPauseLabel}
        aria-keyshortcuts={PLAYER_SHORTCUTS.playPause.keys}
        onClick={togglePlayPause}
        className={
          compact
            ? "btn btn-ghost btn-sm btn-icon global-player__control global-player__control--compact"
            : "btn btn-accent btn-sm btn-icon global-player__control global-player__control--primary"
        }
        aria-busy={isLoading || undefined}
      >
        {playing ? <Pause className="artist-icon-sm" /> : <Play className="artist-icon-sm" />}
      </TooltipButton>
      <TooltipButton
        tooltipPlacement="top"
        title={`Next track (${PLAYER_SHORTCUTS.next.label})`}
        aria-label="Next track"
        aria-keyshortcuts={PLAYER_SHORTCUTS.next.keys}
        onClick={playNext}
        className="btn btn-secondary btn-sm btn-icon global-player__control"
      >
        <SkipForward className="artist-icon-sm" />
      </TooltipButton>
    </>
  );
}

function DesktopPlayerControls({
  isPreview,
  isShuffleEnabled,
  repeatMode,
  favorite,
  downloadAction,
  onStop,
  onToggleShuffle,
  onToggleRepeat,
}: {
  isPreview: boolean;
  isShuffleEnabled: boolean;
  repeatMode: "off" | "one" | "all";
  favorite: PlayerFavoriteState;
  downloadAction: DownloadAction | null;
  onStop: () => void;
  onToggleShuffle: () => void;
  onToggleRepeat: () => void;
}) {
  const { preview } = useAudioQueue();
  return (
    <div className="global-player__controls">
      <TooltipButton
        tooltipPlacement="top"
        label={preview?.active ? "Stop preview" : "Stop and clear queue"}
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
      <DesktopTransport />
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
      <span className="global-player__save-slot">
        <DesktopPlayerSaveOrFavorite
          isPreview={isPreview}
          downloadAction={downloadAction}
          favorite={favorite}
        />
      </span>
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
  isShuffleEnabled,
  repeatMode,
  favorite,
  downloadAction,
  playerMenuItems,
  artworkNode,
  onStop,
  onToggleShuffle,
  onToggleRepeat,
  onOpenStage,
}: {
  currentTrack: QueueTrack;
  artistLabel: string;
  albumLabel: string;
  artistPath: string;
  albumLink: string;
  playbackError: string | null;
  isShuffleEnabled: boolean;
  repeatMode: "off" | "one" | "all";
  favorite: PlayerFavoriteState;
  downloadAction: DownloadAction | null;
  playerMenuItems: LibraryMenuItem[];
  artworkNode: ReactNode;
  onStop: () => void;
  onToggleShuffle: () => void;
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
      />

      <div className="global-player__main">
        <DesktopPlayerControls
          isPreview={Boolean(currentTrack.isPreview)}
          isShuffleEnabled={isShuffleEnabled}
          repeatMode={repeatMode}
          favorite={favorite}
          downloadAction={downloadAction}
          onStop={onStop}
          onToggleShuffle={onToggleShuffle}
          onToggleRepeat={onToggleRepeat}
        />

        <PlayerSeek variant="bar" />
      </div>

      <div className="global-player__side">
        <ResumeTrackButton />
        <PlayerDevicesButton className="btn btn-ghost btn-icon btn-xs" showControllingLabel />
        <LibraryItemMenu
          label={currentTrack.title || "Track"}
          contextMenu={false}
          tooltipPlacement="top"
          triggerIcon={<MoreHorizontal aria-hidden="true" />}
          triggerLabel="More"
          triggerClassName="btn btn-ghost btn-icon btn-xs"
          items={playerMenuItems}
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
  downloadAction,
  canAddToPlaylist,
  onStartRadio,
  onShareTrack,
  onViewInfo,
  loungeActive,
  onLoungeAction,
}: {
  currentTrack: QueueTrack;
  meta: ReturnType<typeof buildTrackMeta>;
  downloadAction: DownloadAction | null;
  canAddToPlaylist: boolean;
  onStartRadio: () => void;
  onShareTrack: () => void;
  onViewInfo: () => void;
  loungeActive: boolean;
  onLoungeAction: () => void;
}): LibraryMenuItem[] {
  const canStartRadio = !currentTrack.isPreview;
  const canShareTrack = Boolean(currentTrack.title && meta.artistLabel);
  return groupMenuItems(
    [
      canStartRadio
        ? { id: "radio", label: "Start radio", icon: Radio, onSelect: onStartRadio }
        : null,
      {
        id: "lounge",
        label: loungeActive ? "Open Lounge" : "Start a Lounge",
        icon: Headphones,
        onSelect: onLoungeAction,
      },
    ],
    [
      canAddToPlaylist
        ? {
            id: "add-to-playlist",
            label: "Add to playlist",
            icon: Plus,
            submenuContent: ({ closeMenu }) => (
              <PlayerPlaylistPicker track={meta.playlistPayload} onClose={closeMenu} />
            ),
          }
        : null,
      downloadAction
        ? { id: "add-to-library", icon: downloadIcon(downloadAction), ...downloadAction }
        : null,
      canShareTrack ? { id: "share", label: "Share", icon: Share, onSelect: onShareTrack } : null,
      !currentTrack.isPreview
        ? {
            id: "info",
            label: "View info",
            icon: Info,
            onSelect: onViewInfo,
          }
        : null,
    ],
  );
}

function resolveNowPlayingTitle(
  isActive: boolean,
  currentTrack: QueueTrack | null,
  isPlaying: boolean,
  isStarting: boolean,
) {
  if (!isActive || !currentTrack || (!isPlaying && !isStarting)) return "";
  return playbackSubtitle(currentTrack, currentTrack.title, currentTrack.artist);
}

function activePlayerTrack({ currentTrack, isActive }: ReturnType<typeof useAudioQueue>) {
  if (!isActive || !currentTrack) return { currentTrack: null, meta: null };
  return { currentTrack, meta: buildTrackMeta(currentTrack) };
}

function usePreviewOwnership(track?: SavePayload) {
  const lookup =
    track?.artistName && track.trackName
      ? {
          artistName: track.artistName,
          trackName: track.trackName,
          albumName: track.albumName || undefined,
          albumMbid: track.albumMbid || undefined,
          artistMbid: track.artistMbid || undefined,
          trackMbid: track.trackMbid || undefined,
          durationMs: track.durationMs ? String(Math.round(track.durationMs)) : undefined,
        }
      : null;
  const { data } = useQuery({
    queryKey: ["library", "preview-track", lookup],
    enabled: !!lookup,
    queryFn: ({ signal }) =>
      lookup &&
      parseResponse(
        libraryDownloadsClient.downloads.track.$get({ query: lookup }, { init: { signal } }),
      ),
  });
  return data?.owned;
}

function usePlayerDownload(
  audio: ReturnType<typeof useAudioQueue>,
  meta: ReturnType<typeof buildTrackMeta> | null,
  closeSheet: () => void,
): DownloadAction | null {
  const { hasPermission } = useAuth();
  const addTrackToLibrary = useAddTrackToLibrary();
  const getDownload = useTrackDownload();
  const track = meta?.savePayload;
  const owned = usePreviewOwnership(audio.currentTrack?.isPreview ? track : undefined);
  if (!track?.artistName || !track.trackName) return null;
  if (owned)
    return {
      ready: true,
      label: "Play full song",
      trackName: track.trackName,
      disabled: false,
      onSelect: () => {
        const full = normalizeStreamQueueTrack(owned);
        if (audio.preview?.active) audio.playTrack(full);
        else
          audio.playTrack(full, {
            queue: audio.queue.map((entry) =>
              entry.entryId === audio.currentTrack?.entryId ? full : entry,
            ),
            source: audio.source,
          });
      },
    };
  if (!hasPermission("addAlbum") || meta?.inLibrary) return null;
  const download = getDownload(track, () => void addTrackToLibrary(track));
  return {
    ...download,
    trackName: track.trackName,
    onSelect: () => {
      if (download.status === "blocked") closeSheet();
      download.onSelect();
    },
  };
}

function GlobalPlayerBar({
  rail,
  mode,
  onRestore,
}: {
  rail: PlayerRailState;
  mode: "mobile" | "floating" | "docked";
  onRestore: () => void;
}) {
  const restore = mode === "floating" ? onRestore : undefined;
  const [failedArtwork, setFailedArtwork] = useState<string | null>(null);
  const audio = useAudioQueue();
  const { playbackError, isActive, isPlaying, isLoading, isStarting, duration } = audio;
  const sharePlain = useShareAction();
  const shareLibrary = useLibraryShareAction();
  const startRadio = useStartRadio();
  const { addToast } = useToast();
  const { currentTrack, meta } = activePlayerTrack(audio);
  const favorite = usePlayerFavorite(currentTrack);
  const { hasPermission } = useAuth();
  const { lounge, startLounge } = useLounge();
  const location = useLocation();
  const [trackInfo, setTrackInfo] = useState<PlayerInfoState>(null);
  const [stageOpen, setStageOpen] = useState(false);
  const sheet = usePlayerSheetState(isActive || Boolean(lounge), location.pathname);
  const artTint = useCollectionTint(currentTrack?.artwork);
  const downloadAction = usePlayerDownload(audio, meta, sheet.closeSheet);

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

  usePlayerShortcuts(isActive, {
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
    if (audio.preview?.active) return audio.preview.end();
    const undo = audio.clearQueue();
    addToast(
      { message: "Queue cleared", action: { label: "Undo", onClick: undo }, duration: 8000 },
      "success",
    );
  };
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

  if (!currentTrack) {
    return (
      <EmptyPlayerShell
        onRestore={restore}
        sheet={sheet}
        hasLounge={Boolean(lounge)}
        onOpenLounge={openLoungeQueue}
      />
    );
  }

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
  const playerMenuItems = buildPlayerMenuItems({
    currentTrack,
    meta,
    downloadAction,
    canAddToPlaylist: hasPermission("accessPlaylists"),
    onStartRadio: startTrackRadio,
    onShareTrack: shareTrack,
    onViewInfo: () => setTrackInfo({ entry: currentTrack }),
    loungeActive: Boolean(lounge),
    onLoungeAction: handleLoungeMenuAction,
  });

  return (
    <div className="global-player" role="region" aria-label="Global audio player">
      {mode === "docked" ? (
        <DesktopPlayerBar
          currentTrack={currentTrack}
          artistLabel={meta.artistLabel}
          albumLabel={meta.albumLabel}
          artistPath={meta.artistPath}
          albumLink={meta.albumLink}
          playbackError={playbackError}
          isShuffleEnabled={audio.isShuffleEnabled}
          repeatMode={audio.repeatMode}
          favorite={favorite}
          downloadAction={downloadAction}
          playerMenuItems={playerMenuItems}
          artworkNode={
            <TooltipButton
              className="global-player__now"
              label="Open Now Playing"
              onClick={() => rail.show("now")}
            >
              <PlayerArtwork
                src={currentTrack.artwork}
                failedArtwork={failedArtwork}
                className="global-player__art global-player__art--bar"
                onError={setFailedArtwork}
              />
              <span className="player-art-hover" aria-hidden="true">
                <LayoutRight />
              </span>
            </TooltipButton>
          }
          onStop={stop}
          onToggleShuffle={audio.toggleShuffle}
          onToggleRepeat={audio.toggleRepeat}
          onOpenStage={openStage}
        />
      ) : (
        <MiniPlayerBar
          downloadAction={downloadAction}
          onRestore={restore}
          currentTrack={currentTrack}
          artistLabel={meta.artistLabel}
          albumLabel={meta.albumLabel}
          playbackError={playbackError}
          sheetOpen={sheet.sheetOpen}
          artworkNode={
            <PlayerArtwork
              src={currentTrack.artwork}
              failedArtwork={failedArtwork}
              className="global-player__art global-player__art--mini"
              onError={setFailedArtwork}
            />
          }
          onOpenSheet={() => sheet.setSheetOpen(true)}
        />
      )}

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
          downloadAction={downloadAction}
          isPlaying={isPlaying}
          isStarting={isStarting}
          isLoading={isLoading}
          isShuffleEnabled={audio.isShuffleEnabled}
          repeatMode={audio.repeatMode}
          canStartRadio={!currentTrack.isPreview}
          playerMenuItems={playerMenuItems}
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
    </div>
  );
}

export default GlobalPlayerBar;
