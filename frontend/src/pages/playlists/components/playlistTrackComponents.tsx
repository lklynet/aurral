import { useRef, useMemo, useState, useCallback, type MouseEvent, type ReactNode } from "react";
import type { IconComponent } from "../../../components/icons";
import {
  ArrowDownToLine,
  ArrowUpToLine,
  Clock,
  Download,
  Heart,
  Info,
  ImagePlus,
  ListEnd,
  ListMusic,
  ListStart,
  Play,
  Pause,
  Search,
  RefreshCw,
  Plus,
  Trash2,
  Pencil,
  Share,
  X,
} from "../../../components/icons";
import { DownloadingIcon } from "../../../components/DotLoader";
import { SkeletonStatus, SkeletonTrackList } from "../../../components/Skeletons";
import { useActiveDownloads } from "../../../hooks/useActiveDownloads";
import TooltipButton from "../../../components/TooltipButton";
import { matchesPlaylistTrackQuery, sortPlaylistTracks } from "../../../utils/playlistTrackSort";
import { Link, useSearchParams } from "react-router";
import { useAudioQueue } from "../../../contexts/audioQueueContext";
import { useToast } from "../../../contexts/ToastContext";
import { normalizePlaylistQueueTrack } from "../../../utils/audioQueue";
import { trackCountLabel } from "../../../utils/playlistTrackChanges.ts";
import {
  TrackPlaylistMenu,
  TrackPlaylistSubmenu,
  type TrackPlaylistMenuHandle,
} from "../../../components/TrackPlaylistMenu";
import { LibraryItemMenu } from "../../../components/LibraryItemMenu";
import { TrackList } from "../../../components/TrackList";
import { useAlbumTrackListToolbar } from "../../../hooks/useAlbumTrackListToolbar";
import { useQueueTrackActions } from "../../../hooks/useQueueTrackActions";
import {
  canPlayTrack,
  getTrackAvailability,
  getTrackSearchAction,
  queueTrackOverrides,
  shouldShowAddToLibrary,
} from "../../../utils/trackAvailability.ts";
import type { LibraryMenuItem } from "../../../components/LibraryItemMenu";
import type { PlaybackSource } from "../../../hooks/useAlbumTrackListToolbar";
import type { PlaylistTrackRow } from "../playlistPageUtils.ts";
import type { StaticPlaylist } from "../../../utils/playlistStats.ts";

export type PlaylistPanelTrack = Pick<
  PlaylistTrackRow,
  "id" | "artistName" | "trackName" | "status" | "streamUrl"
> &
  Partial<Omit<PlaylistTrackRow, "libraryTrackId" | "libraryAlbumId" | "libraryArtistId">> & {
    libraryTrackId?: number | null;
    libraryAlbumId?: number | null;
    libraryArtistId?: number | null;
    isPreview?: boolean;
    resolvesLinks?: boolean;
  };

export type PlaylistTrackTarget =
  | { mode: "new"; name: string }
  | { mode: "existing"; playlistId: string };

type PlaylistPlaybackSource = PlaybackSource & { recordHistory?: boolean };

interface PlaylistTrackMenuProps<T extends PlaylistPanelTrack> {
  track: T | null;
  playlists: StaticPlaylist[];
  loading: boolean;
  saving: boolean;
  error: string;
  defaultNewPlaylistName: string;
  excludedPlaylistIds: string[];
  onLoadPlaylists?: () => void;
  onAddTrackToPlaylist: ((target: PlaylistTrackTarget) => void | Promise<void>) | null;
  onMoveTrackToPlaylist: ((target: PlaylistTrackTarget) => void | Promise<void>) | null;
}

type PlaylistTrackLink = { to: string | null; state?: unknown };

function formatTrackDuration(durationMs: number | null | undefined) {
  const seconds = Math.max(0, Math.floor(Number(durationMs || 0) / 1000));
  if (!seconds) return "—";
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
}

interface BulkPlaylistActionProps<T extends PlaylistPanelTrack> {
  icon: IconComponent;
  label: string;
  track: T | undefined;
  playlists: StaticPlaylist[];
  loading: boolean;
  saving: boolean;
  disabled: boolean;
  error: string;
  defaultNewPlaylistName: string;
  excludedPlaylistIds: string[];
  onSelect: (target: PlaylistTrackTarget) => void;
}

function BulkPlaylistAction<T extends PlaylistPanelTrack>({
  icon: Icon,
  label,
  track,
  playlists,
  loading,
  saving,
  disabled,
  error,
  defaultNewPlaylistName,
  excludedPlaylistIds,
  onSelect,
}: BulkPlaylistActionProps<T>) {
  const buttonRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<TrackPlaylistMenuHandle>(null);
  const handleOpen = useCallback((e: MouseEvent<HTMLButtonElement>) => {
    e.stopPropagation();
    menuRef.current?.open(buttonRef.current);
  }, []);
  return (
    <>
      <button
        ref={buttonRef}
        type="button"
        className="btn btn-secondary btn-sm"
        onClick={handleOpen}
        disabled={disabled}
      >
        <Icon className="artist-icon-sm" />
        <span>{label}</span>
      </button>
      <span className="flow-page__bulk-menu-anchor">
        <TrackPlaylistMenu
          ref={menuRef}
          track={track}
          playlists={playlists}
          loading={loading}
          saving={saving}
          error={error}
          defaultNewPlaylistName={defaultNewPlaylistName}
          excludedPlaylistIds={excludedPlaylistIds}
          triggerVariant="hidden"
          onSelect={onSelect}
        />
      </span>
    </>
  );
}

interface PlaylistTrackKebabMenuProps<T extends PlaylistPanelTrack> {
  track: T;
  canPlay?: boolean;
  isPlaying?: boolean;
  onPlay: ((track: T) => void) | null;
  onViewInfo: ((track: T) => void) | undefined;
  onEditArtwork: ((track: T) => void) | undefined;
  onAddToLibrary: ((track: T) => void) | undefined;
  isAddingToLibrary?: boolean;
  canReSearch: boolean;
  canManualReSearch: boolean;
  searchAction: "research" | "replacement" | "upgrade" | null;
  isReSearching: boolean;
  canDelete: boolean;
  isDeleting: boolean;
  onReSearch: ((track: T, forceReplacementSearch?: boolean) => void) | undefined;
  onManualReSearch: ((track: T) => void) | undefined;
  onDelete: ((track: T) => void) | undefined;
  onMoveToTop?: (() => void) | null;
  onMoveToBottom?: (() => void) | null;
  playlistMenuProps?: PlaylistTrackMenuProps<T> | null;
  queueItems?: LibraryMenuItem[];
  onShare?: (track: T) => void;
}

const KEBAB_MENU_DEFAULTS = {
  canPlay: false,
  isPlaying: false,
  isAddingToLibrary: false,
  onMoveToTop: null as (() => void) | null,
  onMoveToBottom: null as (() => void) | null,
  playlistMenuProps: null as PlaylistTrackMenuProps<PlaylistPanelTrack> | null,
  queueItems: [] as LibraryMenuItem[],
};

function getReSearchMenuLabel(
  searchAction: "research" | "replacement" | "upgrade" | null,
  trackStatus: string,
) {
  if (searchAction === "upgrade") return "Search for upgrade";
  return trackStatus === "saved" ? "Download" : "Re-search";
}

function canOfferManualFileSearch<T extends PlaylistPanelTrack>(
  track: T,
  onManualReSearch: ((track: T) => void) | undefined,
) {
  if (!onManualReSearch || !track.id || track.upgradeForJobId) return false;
  return ["failed", "saved", "cancelled"].includes(track.status);
}

function buildCoreTrackMenuItems<T extends PlaylistPanelTrack>(params: {
  track: T;
  canPlay: boolean;
  isPlaying: boolean;
  onPlay: ((track: T) => void) | null;
  onViewInfo: ((track: T) => void) | undefined;
  onEditArtwork: ((track: T) => void) | undefined;
  onAddToLibrary: ((track: T) => void) | undefined;
  canAddToLibrary: boolean;
  isAddingToLibrary: boolean;
  downloading: boolean;
  queueItems: LibraryMenuItem[];
  onShare?: (track: T) => void;
}): LibraryMenuItem[] {
  const { track } = params;
  const items: LibraryMenuItem[] = [];
  if (params.onShare) {
    const share = params.onShare;
    items.push({ id: "share", label: "Share track", icon: Share, onSelect: () => share(track) });
  }
  if (params.onPlay) {
    const play = params.onPlay;
    items.push({
      id: "play",
      label: params.isPlaying ? "Pause" : "Play",
      icon: params.isPlaying ? Pause : Play,
      disabled: !params.canPlay,
      onSelect: () => play(track),
    });
  }
  items.push(...params.queueItems);
  if (params.onViewInfo) {
    const viewInfo = params.onViewInfo;
    items.push({ id: "info", label: "View info", icon: Info, onSelect: () => viewInfo(track) });
  }
  if (params.onEditArtwork) {
    const editArtwork = params.onEditArtwork;
    items.push({
      id: "artwork",
      label: "Change artwork",
      icon: ImagePlus,
      onSelect: () => editArtwork(track),
    });
  }
  if (params.canAddToLibrary && params.onAddToLibrary) {
    const addToLibrary = params.onAddToLibrary;
    items.push({
      id: "add-library",
      label: params.downloading ? "Downloading…" : "Add to library",
      icon: params.downloading ? DownloadingIcon : Plus,
      disabled: params.isAddingToLibrary || params.downloading,
      onSelect: () => addToLibrary(track),
    });
  }
  return items;
}

function buildSearchAndOrderMenuItems<T extends PlaylistPanelTrack>(params: {
  track: T;
  canReSearch: boolean;
  canManualReSearch: boolean;
  searchAction: "research" | "replacement" | "upgrade" | null;
  isReSearching: boolean;
  canDelete: boolean;
  isDeleting: boolean;
  onReSearch: ((track: T, forceReplacementSearch?: boolean) => void) | undefined;
  onManualReSearch: ((track: T) => void) | undefined;
  onDelete: ((track: T) => void) | undefined;
  onMoveToTop: (() => void) | null;
  onMoveToBottom: (() => void) | null;
}): LibraryMenuItem[] {
  const { track } = params;
  const items: LibraryMenuItem[] = [];
  if (params.canReSearch) {
    items.push({
      id: "re-search",
      label: getReSearchMenuLabel(params.searchAction, track.status),
      icon: track.status === "saved" ? Download : Search,
      separatorBefore: true,
      disabled: params.isReSearching,
      onSelect: () => params.onReSearch?.(track),
    });
  }
  if (params.canManualReSearch) {
    items.push({
      id: "replacement-search",
      label: "Re-search",
      icon: Search,
      separatorBefore: true,
      submenuItems: [
        {
          id: "automatic",
          label: "Automatic",
          icon: RefreshCw,
          disabled: params.isReSearching,
          onSelect: () => params.onReSearch?.(track, true),
        },
        {
          id: "manual",
          label: "Manual",
          icon: Search,
          disabled: params.isReSearching,
          onSelect: () => params.onManualReSearch?.(track),
        },
      ],
    });
  }
  if (canOfferManualFileSearch(track, params.onManualReSearch) && params.onManualReSearch) {
    const manualReSearch = params.onManualReSearch;
    items.push({
      id: "manual-track-search",
      label: "Find a file manually",
      icon: Search,
      separatorBefore: !params.canReSearch,
      disabled: params.isReSearching,
      onSelect: () => manualReSearch(track),
    });
  }
  if (params.onMoveToTop) {
    items.push({
      id: "move-top",
      label: "Move to top",
      icon: ArrowUpToLine,
      separatorBefore: true,
      onSelect: params.onMoveToTop,
    });
  }
  if (params.onMoveToBottom) {
    items.push({
      id: "move-bottom",
      label: "Move to bottom",
      icon: ArrowDownToLine,
      separatorBefore: !params.onMoveToTop,
      onSelect: params.onMoveToBottom,
    });
  }
  if (params.canDelete) {
    items.push({
      id: "remove",
      label: "Remove from playlist",
      icon: Trash2,
      danger: true,
      disabled: params.isDeleting,
      onSelect: () => params.onDelete?.(track),
    });
  }
  return items;
}

function resolveAdditionalItemsAnchor(
  canAddToLibrary: boolean,
  canReSearch: boolean,
  canManualReSearch: boolean,
) {
  if (canAddToLibrary) return "add-library";
  if (canReSearch) return "re-search";
  if (canManualReSearch) return "replacement-search";
  return "remove";
}

function PlaylistTrackSubmenus<T extends PlaylistPanelTrack>({
  playlistMenuProps,
  openSubmenu,
  onToggleSubmenu,
  onClose,
}: {
  playlistMenuProps: PlaylistTrackMenuProps<T> | null;
  openSubmenu: string | null;
  onToggleSubmenu: (key: string) => void;
  onClose: () => void;
}) {
  if (!playlistMenuProps) return null;
  return (
    <>
      {playlistMenuProps.onAddTrackToPlaylist ? (
        <>
          <div className="native-library-item-menu__separator" />
          <TrackPlaylistSubmenu
            label="Add to playlist"
            icon={Plus}
            track={playlistMenuProps.track}
            playlists={playlistMenuProps.playlists}
            loading={playlistMenuProps.loading}
            saving={playlistMenuProps.saving}
            error={playlistMenuProps.error}
            defaultNewPlaylistName={playlistMenuProps.defaultNewPlaylistName}
            excludedPlaylistIds={playlistMenuProps.excludedPlaylistIds}
            onSelect={playlistMenuProps.onAddTrackToPlaylist}
            onClose={onClose}
            toggleOnClick
            isOpen={openSubmenu === "add"}
            onToggle={() => onToggleSubmenu("add")}
          />
        </>
      ) : null}
      {playlistMenuProps.onMoveTrackToPlaylist ? (
        <TrackPlaylistSubmenu
          label="Move to playlist"
          icon={ListMusic}
          track={playlistMenuProps.track}
          playlists={playlistMenuProps.playlists}
          loading={playlistMenuProps.loading}
          saving={playlistMenuProps.saving}
          error={playlistMenuProps.error}
          defaultNewPlaylistName={playlistMenuProps.defaultNewPlaylistName}
          excludedPlaylistIds={playlistMenuProps.excludedPlaylistIds}
          onSelect={playlistMenuProps.onMoveTrackToPlaylist}
          onClose={onClose}
          toggleOnClick
          isOpen={openSubmenu === "move"}
          onToggle={() => onToggleSubmenu("move")}
        />
      ) : null}
    </>
  );
}

function PlaylistTrackKebabMenu<T extends PlaylistPanelTrack>(
  rawProps: PlaylistTrackKebabMenuProps<T>,
) {
  const props = { ...KEBAB_MENU_DEFAULTS, ...rawProps };
  const [openSubmenu, setOpenSubmenu] = useState<string | null>(null);
  const trackLabel = props.track.trackName || "track";
  const canAddToLibrary = shouldShowAddToLibrary(props.track, props.onAddToLibrary);
  const { isTrackDownloading } = useActiveDownloads();
  const downloading = canAddToLibrary && isTrackDownloading(props.track);
  const actionItems = [
    ...buildCoreTrackMenuItems({ ...props, canAddToLibrary, downloading }),
    ...buildSearchAndOrderMenuItems(props),
  ];
  const additionalItemsAfter = resolveAdditionalItemsAnchor(
    canAddToLibrary,
    props.canReSearch,
    props.canManualReSearch,
  );
  return (
    <LibraryItemMenu
      label={trackLabel}
      items={actionItems}
      additionalItemsAfter={additionalItemsAfter}
      onMenuOpen={() => {
        setOpenSubmenu(null);
        props.playlistMenuProps?.onLoadPlaylists?.();
      }}
      renderAdditionalItems={({ closeMenu }) => (
        <PlaylistTrackSubmenus
          playlistMenuProps={rawProps.playlistMenuProps ?? null}
          openSubmenu={openSubmenu}
          onToggleSubmenu={(key) => setOpenSubmenu((current) => (current === key ? null : key))}
          onClose={closeMenu}
        />
      )}
    />
  );
}

const FLOW_EXCEPTIONS = [
  { status: "downloading", label: "downloading", tone: "subtle" },
  { status: "pending", label: "queued", tone: "subtle" },
  { status: "blocked", label: "need review", tone: "review" },
] as const;

function resolveFlowTrackStatusVisual(status: string, searching: boolean) {
  let Icon: IconComponent | null = null;
  if (searching || status === "downloading") Icon = Download;
  else if (status === "pending") Icon = Clock;
  let tone: "review" | "warning" | "subtle" = "subtle";
  if (status === "blocked") tone = "review";
  else if (status === "failed" && !searching) tone = "warning";
  return { Icon, tone };
}

function FlowTrackStatus({ track, searching }: { track: PlaylistPanelTrack; searching: boolean }) {
  const { status, label } = getTrackAvailability(track);
  const { Icon, tone } = resolveFlowTrackStatusVisual(status, searching);
  const text = searching ? "Searching" : label;
  const content = (
    <>
      {Icon ? <Icon aria-hidden="true" /> : null}
      {text}
    </>
  );
  if (track.status === "saved") {
    return <span className={`flow-track-status is-${tone}`}>{content}</span>;
  }
  return (
    <Link
      to="/activity/queue"
      className={`flow-track-status is-${tone}`}
      aria-label={`${text}, view activity`}
    >
      {content}
    </Link>
  );
}

export function usePlaylistTrackPlayback<T extends PlaylistPanelTrack>({
  tracks,
  playbackSource,
}: {
  tracks: T[];
  playbackSource: PlaylistPlaybackSource | null;
}) {
  const recordHistory = playbackSource?.recordHistory !== false;
  const getQueueTracks = useCallback(
    () =>
      tracks
        .filter(canPlayTrack)
        .map((track) =>
          normalizePlaylistQueueTrack(track, queueTrackOverrides(track, recordHistory)),
        ),
    [recordHistory, tracks],
  );
  return useAlbumTrackListToolbar({ getQueueTracks, playbackSource });
}

export interface PlaylistTracksPanelProps<T extends PlaylistPanelTrack> {
  label?: string;
  tracks: T[];
  loading: boolean;
  error?: string;
  emptyMessage?: string;
  deletingTrackId?: string | null;
  reSearchingTrackIds?: Record<string, boolean>;
  playlists?: StaticPlaylist[];
  playlistsLoading?: boolean;
  playlistSavingKey?: string;
  playlistMenuError?: string;
  excludedPlaylistIds?: string[];
  getDefaultPlaylistName?: (track: T | undefined) => string;
  onLoadPlaylists?: () => void;
  onDeleteTrack?: (track: T) => unknown;
  onAddTrackToPlaylist?: (track: T, target: PlaylistTrackTarget) => void | Promise<void>;
  onMoveTrackToPlaylist?: (track: T, target: PlaylistTrackTarget) => void | Promise<void>;
  onAddTrackToLibrary?: (track: T) => unknown;
  onViewTrackInfo?: (track: T) => void;
  onShareTrack?: (track: T) => void;
  onEditTrackArtwork?: (track: T) => void;
  libraryTrackSavingKey?: string;
  getTrackFavoriteId?: (track: T) => string;
  favoriteTrackIds?: Set<string>;
  favoriteTrackSavingKey?: string;
  onToggleFavorite?: (track: T) => unknown;
  onNavigateArtist?: (track: T) => void;
  onNavigateAlbum?: (track: T) => void;
  getArtistLink?: (track: T) => PlaylistTrackLink | null;
  getAlbumLink?: (track: T) => PlaylistTrackLink | null;
  onReSearchTrack?: (track: T, forceReplacementSearch?: boolean) => unknown;
  onManualReSearchTrack?: (track: T) => void;
  playbackSource?: PlaylistPlaybackSource | null;
  showPlaybackControls?: boolean;
  showTrackStatus?: boolean;
  showReasons?: boolean;
  showTrackAvailability?: boolean;
  allowBulkEdit?: boolean;
  onBulkDelete?: (tracks: T[]) => unknown;
  onBulkAddToPlaylist?: (tracks: T[], target: PlaylistTrackTarget) => unknown;
  bulkAddLabel?: string;
  onBulkAddToLibrary?: (tracks: T[]) => unknown;
  onBulkMoveToPlaylist?: (tracks: T[], target: PlaylistTrackTarget) => unknown;
  onBulkFavorite?: (tracks: T[], starred: boolean) => Promise<Set<string> | null | void>;
  onReorder?: (jobIds: string[]) => unknown;
  onMoveTrack?: (track: T, edge: "top" | "bottom") => unknown;
  bulkActionLoading?: boolean;
}

const EMPTY_SEARCHING_IDS: Record<string, boolean> = {};
const EMPTY_STATIC_PLAYLISTS: StaticPlaylist[] = [];
const EMPTY_STRING_LIST: string[] = [];
const EMPTY_FAVORITES = new Set<string>();

const PANEL_DEFAULTS = {
  label: "Tracks",
  emptyMessage: "No tracks yet.",
  deletingTrackId: null as string | null,
  reSearchingTrackIds: EMPTY_SEARCHING_IDS,
  playlists: EMPTY_STATIC_PLAYLISTS,
  playlistsLoading: false,
  playlistSavingKey: "",
  playlistMenuError: "",
  excludedPlaylistIds: EMPTY_STRING_LIST,
  libraryTrackSavingKey: "",
  favoriteTrackIds: EMPTY_FAVORITES,
  favoriteTrackSavingKey: "",
  playbackSource: null as PlaylistPlaybackSource | null,
  showPlaybackControls: true,
  showTrackStatus: false,
  showReasons: false,
  showTrackAvailability: false,
  allowBulkEdit: false,
  bulkAddLabel: "Copy",
  bulkActionLoading: false,
};

function computeFlowExceptions(showTrackStatus: boolean, tracks: PlaylistPanelTrack[]) {
  if (!showTrackStatus) return [];
  const counts = new Map<string, number>();
  for (const track of tracks) {
    if (track.status === "saved") continue;
    const { status } = getTrackAvailability(track);
    counts.set(status, (counts.get(status) ?? 0) + 1);
  }
  return FLOW_EXCEPTIONS.flatMap((entry) => {
    const count = counts.get(entry.status) ?? 0;
    return count > 0 ? [{ ...entry, count }] : [];
  });
}

function resolveRowSubtitle(
  artistName: string,
  flowStatus: ReactNode,
  reason: string | null | undefined,
) {
  if (flowStatus) {
    return (
      <>
        {artistName}
        <span className="native-library-track__subtitle-status"> · {flowStatus}</span>
        {reason ? <span className="native-library-track__subtitle-reason"> · {reason}</span> : null}
      </>
    );
  }
  return reason ? `${artistName} · ${reason}` : artistName;
}

function resolveRowAvailabilityStatus(params: {
  showTrackStatus: boolean;
  showPlaybackControls: boolean;
  canPlay: boolean;
  isReSearching: boolean;
  track: PlaylistPanelTrack;
}) {
  if (params.showTrackStatus || !params.showPlaybackControls || params.canPlay) return null;
  if (!params.isReSearching && params.track.status === "saved") return null;
  let kind: "active" | "queued" | "missing" = "missing";
  if (params.isReSearching || params.track.status === "downloading") kind = "active";
  else if (params.track.status === "pending") kind = "queued";
  return {
    label: params.isReSearching ? "Searching" : getTrackAvailability(params.track).label,
    kind,
  };
}

function buildTrackPlaylistMenuProps<T extends PlaylistPanelTrack>(params: {
  track: T;
  playlists: StaticPlaylist[];
  playlistsLoading: boolean;
  playlistSavingKey: string;
  playlistMenuError: string;
  excludedPlaylistIds: string[];
  getDefaultPlaylistName?: (track: T | undefined) => string;
  onLoadPlaylists?: () => void;
  onAddTrackToPlaylist?: (track: T, target: PlaylistTrackTarget) => void | Promise<void>;
  onMoveTrackToPlaylist?: (track: T, target: PlaylistTrackTarget) => void | Promise<void>;
}): PlaylistTrackMenuProps<T> | null {
  const { track, onAddTrackToPlaylist, onMoveTrackToPlaylist } = params;
  if (!track.artistName || !track.trackName || (!onAddTrackToPlaylist && !onMoveTrackToPlaylist)) {
    return null;
  }
  return {
    track,
    playlists: params.playlists,
    loading: params.playlistsLoading,
    saving: params.playlistSavingKey === String(track.id || ""),
    error: params.playlistMenuError,
    defaultNewPlaylistName: params.getDefaultPlaylistName?.(track) || "Playlist",
    excludedPlaylistIds: params.excludedPlaylistIds,
    onLoadPlaylists: params.onLoadPlaylists,
    onAddTrackToPlaylist: onAddTrackToPlaylist
      ? (target) => onAddTrackToPlaylist(track, target)
      : null,
    onMoveTrackToPlaylist: onMoveTrackToPlaylist
      ? (target) => onMoveTrackToPlaylist(track, target)
      : null,
  };
}

function buildTrackAvailabilityBadge(track: PlaylistPanelTrack, showTrackAvailability: boolean) {
  if (!showTrackAvailability) return null;
  const availability = getTrackAvailability(track);
  return (
    <TooltipButton className="flow-page__track-availability-indicator" label={availability.label}>
      <span
        className={`flow-page__track-status-dot flow-page__track-status-dot--${availability.status}`}
        aria-hidden="true"
      />
    </TooltipButton>
  );
}

function buildTrackSavedDownloadButton<T extends PlaylistPanelTrack>(params: {
  track: T;
  showTrackStatus: boolean;
  canReSearch: boolean;
  isReSearching: boolean;
  onReSearchTrack?: (track: T, forceReplacementSearch?: boolean) => unknown;
}) {
  if (
    !params.showTrackStatus ||
    params.track.status !== "saved" ||
    !params.canReSearch ||
    params.isReSearching ||
    !params.onReSearchTrack
  ) {
    return null;
  }
  const reSearch = params.onReSearchTrack;
  return (
    <TooltipButton
      className="native-library-track__download native-library-track__hover-action"
      onClick={() => reSearch(params.track)}
      label="Download"
      aria-label={`Download ${params.track.trackName}`}
    >
      <Download aria-hidden="true" />
    </TooltipButton>
  );
}

function resolveTrackNavigationCallbacks<T extends PlaylistPanelTrack>(
  track: T,
  onNavigateArtist?: (track: T) => void,
  onNavigateAlbum?: (track: T) => void,
) {
  const canArtist = Boolean(onNavigateArtist && (track.artistMbid || track.resolvesLinks));
  const canAlbum = Boolean(
    onNavigateAlbum && (track.albumMbid || (track.resolvesLinks && track.albumName)),
  );
  return {
    openArtist: canArtist && onNavigateArtist ? () => onNavigateArtist(track) : null,
    openAlbum: canAlbum && onNavigateAlbum ? () => onNavigateAlbum(track) : null,
  };
}

function buildTrackNavigationFields<T extends PlaylistPanelTrack>(
  track: T,
  props: typeof PANEL_DEFAULTS & PlaylistTracksPanelProps<T>,
) {
  const artistLink = props.getArtistLink?.(track) || null;
  const albumLink = props.getAlbumLink?.(track) || null;
  const { openArtist, openAlbum } = resolveTrackNavigationCallbacks(
    track,
    props.onNavigateArtist,
    props.onNavigateAlbum,
  );
  return {
    artist: { label: track.artistName, ...artistLink, onOpen: openArtist },
    album: { label: track.albumName || "", ...albumLink, onOpen: openAlbum },
    cover: {
      src: track.artworkUrl || "",
      label: track.albumName || track.trackName,
      ...albumLink,
      onOpen: openAlbum,
    },
  };
}

function buildTrackPlaybackFields<T extends PlaylistPanelTrack>(params: {
  track: T;
  showPlaybackControls: boolean;
  showTrackStatus: boolean;
  canPlay: boolean;
  isCurrent: boolean;
  isRunning: boolean;
  isLoading: boolean;
  isReSearching: boolean;
  onPlayTrack: (track: T) => void;
}) {
  const { track } = params;
  const isSavedNonStatus = !params.showTrackStatus && track.status === "saved";
  const allowPlayClick = params.showPlaybackControls && (params.canPlay || !params.showTrackStatus);
  return {
    active: params.isCurrent,
    playing: params.isCurrent && params.isRunning,
    loading: params.isCurrent && params.isLoading,
    previewOnly: track.isPreview === true && Boolean(track.streamUrl),
    missing: params.showPlaybackControls && (!params.canPlay || isSavedNonStatus),
    status: resolveRowAvailabilityStatus({
      showTrackStatus: params.showTrackStatus,
      showPlaybackControls: params.showPlaybackControls,
      canPlay: params.canPlay,
      isReSearching: params.isReSearching,
      track,
    }),
    onPlay: allowPlayClick ? () => params.onPlayTrack(track) : null,
    playDisabled: !params.canPlay,
  };
}

function buildTrackFavoriteField<T extends PlaylistPanelTrack>(
  track: T,
  props: typeof PANEL_DEFAULTS & PlaylistTracksPanelProps<T>,
) {
  const trackFavoriteId = props.getTrackFavoriteId?.(track) || "";
  if (!trackFavoriteId || !props.onToggleFavorite) return null;
  const toggle = props.onToggleFavorite;
  return {
    active: props.favoriteTrackIds.has(trackFavoriteId),
    pending: props.favoriteTrackSavingKey === trackFavoriteId,
    onToggle: () => toggle(track),
  };
}

function buildTrackRowMenuElement<T extends PlaylistPanelTrack>(params: {
  track: T;
  props: typeof PANEL_DEFAULTS & PlaylistTracksPanelProps<T>;
  canPlay: boolean;
  isCurrent: boolean;
  isRunning: boolean;
  canReSearch: boolean;
  canManualReSearch: boolean;
  searchAction: "research" | "replacement" | "upgrade" | null;
  isReSearching: boolean;
  trackNumber: number | undefined;
  moveTrack: ((track: T, edge: "top" | "bottom") => unknown) | undefined;
  toQueueTrack: (track: T) => ReturnType<typeof normalizePlaylistQueueTrack>;
  getQueueItems: ReturnType<typeof useQueueTrackActions>;
  onPlayTrack: (track: T) => void;
}) {
  const { track, props, moveTrack, trackNumber } = params;
  return (
    <PlaylistTrackKebabMenu
      track={track}
      canPlay={params.canPlay}
      isPlaying={params.isCurrent && params.isRunning}
      onPlay={props.showPlaybackControls ? params.onPlayTrack : null}
      onViewInfo={props.onViewTrackInfo}
      onShare={props.onShareTrack}
      onEditArtwork={props.onEditTrackArtwork}
      onAddToLibrary={props.onAddTrackToLibrary}
      isAddingToLibrary={props.libraryTrackSavingKey === String(track.id)}
      canReSearch={params.canReSearch}
      canManualReSearch={params.canManualReSearch}
      searchAction={params.searchAction}
      isReSearching={params.isReSearching}
      canDelete={typeof props.onDeleteTrack === "function" && Boolean(track.id)}
      isDeleting={props.deletingTrackId === track.id}
      onReSearch={props.onReSearchTrack}
      onManualReSearch={props.onManualReSearchTrack}
      onDelete={props.onDeleteTrack}
      onMoveToTop={moveTrack && trackNumber !== 1 ? () => moveTrack(track, "top") : null}
      onMoveToBottom={
        moveTrack && trackNumber !== props.tracks.length ? () => moveTrack(track, "bottom") : null
      }
      playlistMenuProps={buildTrackPlaylistMenuProps({
        track,
        playlists: props.playlists,
        playlistsLoading: props.playlistsLoading,
        playlistSavingKey: props.playlistSavingKey,
        playlistMenuError: props.playlistMenuError,
        excludedPlaylistIds: props.excludedPlaylistIds,
        getDefaultPlaylistName: props.getDefaultPlaylistName,
        onLoadPlaylists: props.onLoadPlaylists,
        onAddTrackToPlaylist: props.onAddTrackToPlaylist,
        onMoveTrackToPlaylist: props.onMoveTrackToPlaylist,
      })}
      queueItems={
        params.canPlay
          ? params.getQueueItems(params.toQueueTrack(track), { source: props.playbackSource })
          : []
      }
    />
  );
}

function resolveFlowStatusElement(
  showTrackStatus: boolean,
  isReSearching: boolean,
  track: PlaylistPanelTrack,
) {
  if (!showTrackStatus) return null;
  if (!isReSearching && track.status === "done" && track.streamUrl) return null;
  return <FlowTrackStatus track={track} searching={isReSearching} />;
}

function buildPlaylistTrackRow<T extends PlaylistPanelTrack>(params: {
  track: T;
  props: typeof PANEL_DEFAULTS & PlaylistTracksPanelProps<T>;
  trackNumbers: Map<string, number>;
  reasonsVary: boolean;
  activeReplacementTrackIds: Set<string>;
  currentTrackId: string | number | null;
  isRunning: boolean;
  isLoading: boolean;
  selectedIds: Set<string>;
  moveTrack: ((track: T, edge: "top" | "bottom") => unknown) | undefined;
  toQueueTrack: (track: T) => ReturnType<typeof normalizePlaylistQueueTrack>;
  getQueueItems: ReturnType<typeof useQueueTrackActions>;
  onPlayTrack: (track: T) => void;
  onToggleTrackSelected: (trackId: string) => void;
}) {
  const { track, props } = params;
  const canPlay = props.showPlaybackControls && canPlayTrack(track);
  const searchAction = getTrackSearchAction(track, props.showTrackAvailability);
  const hasReSearchHandler = typeof props.onReSearchTrack === "function";
  const canReSearch = [hasReSearchHandler, Boolean(track.id), searchAction !== null].every(Boolean);
  const canManualReSearch = [
    hasReSearchHandler,
    track.status === "done",
    track.qualityOwned === true,
    !params.activeReplacementTrackIds.has(String(track.id)),
  ].every(Boolean);
  const isReSearching = props.reSearchingTrackIds[track.id] === true;
  const isCurrent = track.id === params.currentTrackId;
  const reason = params.reasonsVary ? track.reason : null;
  const flowStatus = resolveFlowStatusElement(props.showTrackStatus, isReSearching, track);
  const trackNumber = params.trackNumbers.get(track.id);

  return {
    key: track.id,
    number: trackNumber,
    title: track.trackName,
    year: track.releaseYear,
    subtitle: resolveRowSubtitle(track.artistName, flowStatus, reason),
    reason,
    addedBy: track.addedBy,
    time: flowStatus ?? formatTrackDuration(track.durationMs),
    ...buildTrackNavigationFields(track, props),
    ...buildTrackPlaybackFields({
      track,
      showPlaybackControls: props.showPlaybackControls,
      showTrackStatus: props.showTrackStatus,
      canPlay,
      isCurrent,
      isRunning: params.isRunning,
      isLoading: params.isLoading,
      isReSearching,
      onPlayTrack: params.onPlayTrack,
    }),
    badge: buildTrackAvailabilityBadge(track, props.showTrackAvailability),
    trailing: buildTrackSavedDownloadButton({
      track,
      showTrackStatus: props.showTrackStatus,
      canReSearch,
      isReSearching,
      onReSearchTrack: props.onReSearchTrack,
    }),
    favorite: buildTrackFavoriteField(track, props),
    selected: params.selectedIds.has(track.id),
    onToggleSelected: () => params.onToggleTrackSelected(track.id),
    menuElement: buildTrackRowMenuElement({
      track,
      props,
      canPlay,
      isCurrent,
      isRunning: params.isRunning,
      canReSearch,
      canManualReSearch,
      searchAction,
      isReSearching,
      trackNumber,
      moveTrack: params.moveTrack,
      toQueueTrack: params.toQueueTrack,
      getQueueItems: params.getQueueItems,
      onPlayTrack: params.onPlayTrack,
    }),
  };
}

function getBulkFavoriteLabel(
  selectedCount: number,
  selectedFavoriteCount: number,
  allSelectedFavorited: boolean,
) {
  if (selectedCount > 0 && selectedFavoriteCount === 0) {
    return "Only Library tracks can be favorites";
  }
  return allSelectedFavorited ? "Remove from favorites" : "Add to favorites";
}

function BulkFavoriteButton<T extends PlaylistPanelTrack>({
  selectedCount,
  selectedTracks,
  selectedFavoriteCount,
  allSelectedFavorited,
  bulkActionLoading,
  onBulkFavorite,
  onSetSelectedIds,
  onExitEditMode,
}: {
  selectedCount: number;
  selectedTracks: T[];
  selectedFavoriteCount: number;
  allSelectedFavorited: boolean;
  bulkActionLoading: boolean;
  onBulkFavorite: (tracks: T[], starred: boolean) => Promise<Set<string> | null | void>;
  onSetSelectedIds: (ids: Set<string>) => void;
  onExitEditMode: () => void;
}) {
  return (
    <TooltipButton
      onClick={async () => {
        const remaining = await onBulkFavorite(selectedTracks, !allSelectedFavorited);
        if (remaining instanceof Set && remaining.size > 0) {
          onSetSelectedIds(remaining);
        } else {
          onExitEditMode();
        }
      }}
      className="btn btn-secondary btn-icon btn-sm"
      disabled={bulkActionLoading || selectedFavoriteCount === 0}
      label={getBulkFavoriteLabel(selectedCount, selectedFavoriteCount, allSelectedFavorited)}
      aria-label={
        allSelectedFavorited ? "Remove selected from favorites" : "Add selected to favorites"
      }
      aria-pressed={allSelectedFavorited}
    >
      <Heart className="artist-icon-sm" fill={allSelectedFavorited ? "currentColor" : "none"} />
    </TooltipButton>
  );
}

function BulkEditControls<T extends PlaylistPanelTrack>({
  selectedCount,
  selectedTracks,
  selectedPlayableCount,
  selectedFavoriteCount,
  allSelectedFavorited,
  showPlaybackControls,
  bulkActionLoading,
  bulkMenuProps,
  bulkAddLabel,
  getTrackFavoriteId,
  onBulkQueue,
  onBulkFavorite,
  onBulkDelete,
  onBulkAddToPlaylist,
  onBulkAddToLibrary,
  onBulkMoveToPlaylist,
  onSetSelectedIds,
  onExitEditMode,
}: {
  selectedCount: number;
  selectedTracks: T[];
  selectedPlayableCount: number;
  selectedFavoriteCount: number;
  allSelectedFavorited: boolean;
  showPlaybackControls: boolean;
  bulkActionLoading: boolean;
  bulkMenuProps: Omit<BulkPlaylistActionProps<T>, "icon" | "label" | "onSelect">;
  bulkAddLabel: string;
  getTrackFavoriteId?: (track: T) => string;
  onBulkQueue: (position: "next" | "end") => void;
  onBulkFavorite?: (tracks: T[], starred: boolean) => Promise<Set<string> | null | void>;
  onBulkDelete?: (tracks: T[]) => unknown;
  onBulkAddToPlaylist?: (tracks: T[], target: PlaylistTrackTarget) => unknown;
  onBulkAddToLibrary?: (tracks: T[]) => unknown;
  onBulkMoveToPlaylist?: (tracks: T[], target: PlaylistTrackTarget) => unknown;
  onSetSelectedIds: (ids: Set<string>) => void;
  onExitEditMode: () => void;
}) {
  const queueDisabled = bulkActionLoading || selectedPlayableCount === 0;
  const selectionEmpty = bulkActionLoading || !selectedCount;
  return (
    <>
      <span className="flow-page__bulk-count" role="status">
        {selectedCount} selected
      </span>
      {showPlaybackControls ? (
        <>
          <TooltipButton
            onClick={() => onBulkQueue("next")}
            className="btn btn-secondary btn-icon btn-sm"
            disabled={queueDisabled}
            label="Play next"
            aria-label="Play selected next"
          >
            <ListStart className="artist-icon-sm" />
          </TooltipButton>
          <TooltipButton
            onClick={() => onBulkQueue("end")}
            className="btn btn-secondary btn-icon btn-sm"
            disabled={queueDisabled}
            label="Add to queue"
            aria-label="Add selected to queue"
          >
            <ListEnd className="artist-icon-sm" />
          </TooltipButton>
        </>
      ) : null}
      {onBulkFavorite && getTrackFavoriteId ? (
        <BulkFavoriteButton
          selectedCount={selectedCount}
          selectedTracks={selectedTracks}
          selectedFavoriteCount={selectedFavoriteCount}
          allSelectedFavorited={allSelectedFavorited}
          bulkActionLoading={bulkActionLoading}
          onBulkFavorite={onBulkFavorite}
          onSetSelectedIds={onSetSelectedIds}
          onExitEditMode={onExitEditMode}
        />
      ) : null}
      {onBulkDelete ? (
        <TooltipButton
          onClick={() => onBulkDelete(selectedTracks)}
          className="btn btn-ghost-danger btn-icon btn-sm"
          disabled={selectionEmpty}
          label="Remove selected"
          aria-label="Remove selected"
        >
          <Trash2 className="artist-icon-sm" />
        </TooltipButton>
      ) : null}
      {onBulkAddToPlaylist ? (
        <BulkPlaylistAction
          {...bulkMenuProps}
          icon={Plus}
          label={bulkAddLabel}
          onSelect={(target) => {
            onBulkAddToPlaylist(selectedTracks, target);
            onExitEditMode();
          }}
        />
      ) : null}
      {onBulkAddToLibrary ? (
        <button
          type="button"
          className="btn btn-secondary btn-sm"
          disabled={selectionEmpty}
          onClick={async () => {
            await onBulkAddToLibrary(selectedTracks);
            onExitEditMode();
          }}
        >
          <Download className="artist-icon-sm" />
          <span>Add to library</span>
        </button>
      ) : null}
      {onBulkMoveToPlaylist ? (
        <BulkPlaylistAction
          {...bulkMenuProps}
          icon={ListMusic}
          label="Move"
          onSelect={(target) => {
            onBulkMoveToPlaylist(selectedTracks, target);
            onExitEditMode();
          }}
        />
      ) : null}
      <button
        type="button"
        onClick={onExitEditMode}
        className="btn btn-secondary btn-sm"
        disabled={bulkActionLoading}
      >
        Done
      </button>
    </>
  );
}

function ToolbarSelectionControls<T extends PlaylistPanelTrack>({
  canSelectTracks,
  editMode,
  onEnterEditMode,
  bulkProps,
}: {
  canSelectTracks: boolean;
  editMode: boolean;
  onEnterEditMode: () => void;
  bulkProps: Parameters<typeof BulkEditControls<T>>[0];
}) {
  if (!canSelectTracks) return null;
  if (editMode) return <BulkEditControls {...bulkProps} />;
  return (
    <TooltipButton
      onClick={onEnterEditMode}
      className="native-library-icon-button"
      label="Select tracks"
      aria-label="Select tracks"
    >
      <Pencil aria-hidden="true" />
    </TooltipButton>
  );
}

function PlaylistTracksToolbar<T extends PlaylistPanelTrack>({
  label,
  tracksCount,
  visibleCount,
  exceptions,
  normalizedQuery,
  query,
  isSearchVisible,
  canSelectTracks,
  editMode,
  selectedCount,
  selectedTracks,
  selectedPlayableCount,
  selectedFavoriteCount,
  allSelectedFavorited,
  showPlaybackControls,
  bulkActionLoading,
  bulkMenuProps,
  bulkAddLabel,
  getTrackFavoriteId,
  onQueryChange,
  onToggleSearch,
  onEnterEditMode,
  onExitEditMode,
  onSetSelectedIds,
  onBulkQueue,
  onBulkFavorite,
  onBulkDelete,
  onBulkAddToPlaylist,
  onBulkAddToLibrary,
  onBulkMoveToPlaylist,
}: {
  label: string;
  tracksCount: number;
  visibleCount: number;
  exceptions: ReturnType<typeof computeFlowExceptions>;
  normalizedQuery: string;
  query: string;
  isSearchVisible: boolean;
  canSelectTracks: boolean;
  editMode: boolean;
  selectedCount: number;
  selectedTracks: T[];
  selectedPlayableCount: number;
  selectedFavoriteCount: number;
  allSelectedFavorited: boolean;
  showPlaybackControls: boolean;
  bulkActionLoading: boolean;
  bulkMenuProps: Omit<BulkPlaylistActionProps<T>, "icon" | "label" | "onSelect">;
  bulkAddLabel: string;
  getTrackFavoriteId?: (track: T) => string;
  onQueryChange: (value: string) => void;
  onToggleSearch: () => void;
  onEnterEditMode: () => void;
  onExitEditMode: () => void;
  onSetSelectedIds: (ids: Set<string>) => void;
  onBulkQueue: (position: "next" | "end") => void;
  onBulkFavorite?: (tracks: T[], starred: boolean) => Promise<Set<string> | null | void>;
  onBulkDelete?: (tracks: T[]) => unknown;
  onBulkAddToPlaylist?: (tracks: T[], target: PlaylistTrackTarget) => unknown;
  onBulkAddToLibrary?: (tracks: T[]) => unknown;
  onBulkMoveToPlaylist?: (tracks: T[], target: PlaylistTrackTarget) => unknown;
}) {
  if (tracksCount === 0) return null;
  return (
    <div className="collection-tracks__toolbar">
      {exceptions.length > 0 && !normalizedQuery ? (
        <span className="collection-tracks__exceptions" role="status">
          {exceptions.map(({ status, label: statusLabel, tone, count }) => (
            <span key={status} className={`flow-track-status is-${tone}`}>
              {status === "downloading" ? <Download aria-hidden="true" /> : null}
              {status === "pending" ? <Clock aria-hidden="true" /> : null}
              {count} {statusLabel}
            </span>
          ))}
        </span>
      ) : null}
      {normalizedQuery ? (
        <span className="collection-tracks__count" role="status">
          {visibleCount} of {tracksCount}
        </span>
      ) : null}
      {isSearchVisible ? (
        <label className="native-library-search">
          <Search aria-hidden="true" />
          <input
            type="search"
            autoCapitalize="none"
            autoCorrect="off"
            spellCheck={false}
            value={query}
            onChange={(event) => onQueryChange(event.target.value)}
            placeholder="Search tracks"
            aria-label={`Search ${label}`}
            autoFocus
          />
          {query ? (
            <TooltipButton onClick={() => onQueryChange("")} label="Clear search" className="btn">
              <X aria-hidden="true" />
            </TooltipButton>
          ) : null}
        </label>
      ) : null}
      <TooltipButton
        className={`native-library-icon-button${isSearchVisible ? " is-active" : ""}`}
        onClick={onToggleSearch}
        label={isSearchVisible ? "Close search" : "Search"}
        aria-label={isSearchVisible ? "Close search" : "Search tracks"}
        aria-pressed={isSearchVisible}
      >
        <Search aria-hidden="true" />
      </TooltipButton>
      <ToolbarSelectionControls
        canSelectTracks={canSelectTracks}
        editMode={editMode}
        onEnterEditMode={onEnterEditMode}
        bulkProps={{
          selectedCount,
          selectedTracks,
          selectedPlayableCount,
          selectedFavoriteCount,
          allSelectedFavorited,
          showPlaybackControls,
          bulkActionLoading,
          bulkMenuProps,
          bulkAddLabel,
          getTrackFavoriteId,
          onBulkQueue,
          onBulkFavorite,
          onBulkDelete,
          onBulkAddToPlaylist,
          onBulkAddToLibrary,
          onBulkMoveToPlaylist,
          onSetSelectedIds,
          onExitEditMode,
        }}
      />
    </div>
  );
}

function PlaylistTracksBody<T extends PlaylistPanelTrack>({
  loading,
  error,
  tracksCount,
  visibleCount,
  emptyMessage,
  query,
  label,
  highlightKey,
  rows,
  showYear,
  showReason,
  showAddedBy,
  sortKey,
  sortDirection,
  onSort,
  onReorder,
  editMode,
  allVisibleSelected,
  bulkActionLoading,
  onToggleAll,
}: {
  loading: boolean;
  error?: string;
  tracksCount: number;
  visibleCount: number;
  emptyMessage: string;
  query: string;
  label: string;
  highlightKey: string | null;
  rows: ReturnType<typeof buildPlaylistTrackRow<T>>[];
  showYear: boolean;
  showReason: boolean;
  showAddedBy: boolean;
  sortKey: string;
  sortDirection: "asc" | "desc";
  onSort: (key: string) => void;
  onReorder: ((keys: (string | number)[]) => unknown) | null;
  editMode: boolean;
  allVisibleSelected: boolean;
  bulkActionLoading: boolean;
  onToggleAll: () => void;
}) {
  if (loading) {
    return (
      <SkeletonStatus label="Loading tracks">
        <SkeletonTrackList count={8} />
      </SkeletonStatus>
    );
  }
  if (error) {
    return (
      <div className="native-library-state" role="alert">
        <strong>Tracks unavailable</strong>
        <span>{error}</span>
      </div>
    );
  }
  if (tracksCount === 0) {
    return (
      <div className="native-library-state">
        <span>{emptyMessage}</span>
      </div>
    );
  }
  if (visibleCount === 0) {
    return (
      <div className="native-library-state" role="status">
        <span>No tracks match “{query.trim()}”</span>
      </div>
    );
  }
  return (
    <TrackList
      label={label}
      highlightKey={highlightKey}
      rows={rows}
      showYear={showYear}
      showReason={showReason}
      showAddedBy={showAddedBy}
      wideTime={rows.some((row) => typeof row.time !== "string")}
      sort={{ key: sortKey, direction: sortDirection, onSort }}
      onReorder={onReorder}
      selection={
        editMode
          ? { allSelected: allVisibleSelected, disabled: bulkActionLoading, onToggleAll }
          : null
      }
    />
  );
}

function usePlaylistTrackFiltering<T extends PlaylistPanelTrack>(params: {
  tracks: T[];
  sortKey: string;
  sortDirection: "asc" | "desc";
  query: string;
  showReasons: boolean;
  showTrackStatus: boolean;
}) {
  const { tracks, sortKey, sortDirection, query, showReasons, showTrackStatus } = params;
  const sortedTracks = useMemo(
    () => sortPlaylistTracks(tracks, sortKey, sortDirection),
    [tracks, sortKey, sortDirection],
  );
  const trackNumbers = useMemo(
    () => new Map(tracks.map((track, index) => [track.id, index + 1])),
    [tracks],
  );
  const normalizedQuery = query.trim().toLocaleLowerCase();
  const visibleTracks = useMemo(
    () =>
      normalizedQuery
        ? sortedTracks.filter((track) => matchesPlaylistTrackQuery(track, normalizedQuery))
        : sortedTracks,
    [sortedTracks, normalizedQuery],
  );
  const showYear = useMemo(() => tracks.some((track) => track.releaseYear), [tracks]);
  const reasonsVary = useMemo(
    () => showReasons && new Set(tracks.map((track) => track.reason).filter(Boolean)).size > 1,
    [showReasons, tracks],
  );
  const exceptions = useMemo(
    () => computeFlowExceptions(showTrackStatus, tracks),
    [showTrackStatus, tracks],
  );
  const activeReplacementTrackIds = useMemo(
    () =>
      new Set(
        tracks
          .filter(
            (track) =>
              ["pending", "downloading", "blocked"].includes(track.status) && track.upgradeForJobId,
          )
          .map((track) => String(track.upgradeForJobId)),
      ),
    [tracks],
  );
  const playableTracks = useMemo(() => visibleTracks.filter(canPlayTrack), [visibleTracks]);
  const hasPlayableTracks = useMemo(() => tracks.some(canPlayTrack), [tracks]);

  return {
    sortedTracks,
    trackNumbers,
    normalizedQuery,
    visibleTracks,
    showYear,
    reasonsVary,
    showAddedBy: tracks.some((track) => track.addedBy !== undefined),
    exceptions,
    activeReplacementTrackIds,
    playableTracks,
    hasPlayableTracks,
  };
}

function usePlaylistSelectionState<T extends PlaylistPanelTrack>(params: {
  sortedTracks: T[];
  visibleTracks: T[];
  selectedIds: Set<string>;
  getTrackFavoriteId?: (track: T) => string;
  favoriteTrackIds: Set<string>;
}) {
  const selectedTracks = useMemo(
    () => params.sortedTracks.filter((track) => params.selectedIds.has(track.id)),
    [params.sortedTracks, params.selectedIds],
  );
  const selectedPlayable = useMemo(() => selectedTracks.filter(canPlayTrack), [selectedTracks]);
  const selectedFavoriteIds = useMemo(() => {
    const getId = params.getTrackFavoriteId;
    if (!getId) return [];
    return Array.from(new Set(selectedTracks.map((track) => getId(track)).filter(Boolean)));
  }, [params.getTrackFavoriteId, selectedTracks]);
  const allSelectedFavorited =
    selectedFavoriteIds.length > 0 &&
    selectedFavoriteIds.every((id) => params.favoriteTrackIds.has(id));
  const allVisibleSelected =
    params.visibleTracks.length > 0 &&
    params.visibleTracks.every((track) => params.selectedIds.has(track.id));
  return {
    selectedTracks,
    selectedPlayable,
    selectedFavoriteIds,
    allSelectedFavorited,
    allVisibleSelected,
  };
}

function resolveBulkMenuProps<T extends PlaylistPanelTrack>(
  props: typeof PANEL_DEFAULTS & PlaylistTracksPanelProps<T>,
  firstSelectedTrack: T | undefined,
  selectedCount: number,
) {
  return {
    track: firstSelectedTrack,
    playlists: props.playlists,
    loading: props.playlistsLoading,
    saving: props.bulkActionLoading,
    disabled: !selectedCount || props.bulkActionLoading,
    error: props.playlistMenuError,
    defaultNewPlaylistName: props.getDefaultPlaylistName?.(firstSelectedTrack) || "Playlist",
    excludedPlaylistIds: props.excludedPlaylistIds,
  };
}

function resolveReorderHandler(
  onReorderProp: ((jobIds: string[]) => unknown) | undefined,
  canReorder: boolean,
) {
  if (!onReorderProp || !canReorder) return null;
  return (keys: (string | number)[]) => onReorderProp(keys.map(String));
}

export function PlaylistTracksPanel<T extends PlaylistPanelTrack>(
  rawProps: PlaylistTracksPanelProps<T>,
) {
  const props = { ...PANEL_DEFAULTS, ...rawProps };
  const { tracks, playbackSource, showPlaybackControls, bulkActionLoading } = props;
  const [searchParams] = useSearchParams();
  const [sortKey, setSortKey] = useState("index");
  const [sortDirection, setSortDirection] = useState<"asc" | "desc">("asc");
  const [editMode, setEditMode] = useState(false);
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [searchOpen, setSearchOpen] = useState(false);
  const [query, setQuery] = useState("");
  const trackSetKey = useMemo(
    () =>
      tracks
        .map((track) => track.id)
        .sort()
        .join("\n"),
    [tracks],
  );

  const [prevTrackSetKey, setPrevTrackSetKey] = useState(trackSetKey);
  if (prevTrackSetKey !== trackSetKey) {
    setPrevTrackSetKey(trackSetKey);
    setEditMode(false);
    setSelectedIds(new Set());
  }

  const {
    playTrack,
    queueNext,
    addToQueue,
    togglePlayPause,
    matchesSource,
    isPlaying,
    isLoading,
    isStarting,
    currentTrack,
  } = useAudioQueue();
  const { showSuccess } = useToast();
  const isRunning = isPlaying || isStarting;
  const getQueueItems = useQueueTrackActions();

  const view = usePlaylistTrackFiltering({
    tracks,
    sortKey,
    sortDirection,
    query,
    showReasons: props.showReasons,
    showTrackStatus: props.showTrackStatus,
  });
  const selection = usePlaylistSelectionState({
    sortedTracks: view.sortedTracks,
    visibleTracks: view.visibleTracks,
    selectedIds,
    getTrackFavoriteId: props.getTrackFavoriteId,
    favoriteTrackIds: props.favoriteTrackIds,
  });
  const isSearchVisible = searchOpen || Boolean(query);
  const recordHistory = playbackSource?.recordHistory !== false;
  const canSelectTracks = [
    editMode,
    props.allowBulkEdit,
    showPlaybackControls && view.hasPlayableTracks,
  ].some(Boolean);
  const inPlaylistOrder = sortKey === "index" && sortDirection === "asc";
  const canReorder = [editMode, inPlaylistOrder, !view.normalizedQuery].every(Boolean);
  const moveTrack = inPlaylistOrder ? props.onMoveTrack : undefined;
  const currentTrackId = matchesSource(playbackSource) ? (currentTrack?.id ?? null) : null;

  const handleSort = (nextSortKey: string) => {
    if (sortKey === nextSortKey) {
      setSortDirection((current) => (current === "asc" ? "desc" : "asc"));
      return;
    }
    setSortKey(nextSortKey);
    setSortDirection("asc");
  };

  const handleExitEditMode = () => {
    setEditMode(false);
    setSelectedIds(new Set());
  };

  const toQueueTrack = (track: T) =>
    normalizePlaylistQueueTrack(track, queueTrackOverrides(track, recordHistory));

  const handlePlayTrack = (track: T) => {
    if (!track.streamUrl) return;
    if (currentTrackId === track.id) {
      togglePlayPause();
      return;
    }
    playTrack(toQueueTrack(track), {
      source: playbackSource,
      queue: view.playableTracks.map(toQueueTrack),
    });
  };

  const handleBulkQueue = (position: "next" | "end") => {
    if (selection.selectedPlayable.length === 0) return;
    const insert = position === "next" ? queueNext : addToQueue;
    const queued = selection.selectedPlayable.map(toQueueTrack);
    if (insert(queued, { source: playbackSource }) === "queued") {
      showSuccess(
        position === "next"
          ? `${trackCountLabel(queued.length)} playing next`
          : `Added ${trackCountLabel(queued.length)} to queue`,
      );
    }
    handleExitEditMode();
  };

  const handleToggleTrackSelected = (trackId: string) => {
    if (bulkActionLoading) return;
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(trackId)) next.delete(trackId);
      else next.add(trackId);
      return next;
    });
  };

  const handleToggleAllSelected = () => {
    if (bulkActionLoading) return;
    setSelectedIds((current) => {
      const next = new Set(current);
      for (const track of view.visibleTracks) {
        if (selection.allVisibleSelected) next.delete(track.id);
        else next.add(track.id);
      }
      return next;
    });
  };

  const bulkMenuProps = resolveBulkMenuProps(props, selection.selectedTracks[0], selectedIds.size);

  const rows = view.visibleTracks.map((track) =>
    buildPlaylistTrackRow({
      track,
      props,
      trackNumbers: view.trackNumbers,
      reasonsVary: view.reasonsVary,
      activeReplacementTrackIds: view.activeReplacementTrackIds,
      currentTrackId,
      isRunning,
      isLoading,
      selectedIds,
      moveTrack,
      toQueueTrack,
      getQueueItems,
      onPlayTrack: handlePlayTrack,
      onToggleTrackSelected: handleToggleTrackSelected,
    }),
  );

  const reorderHandler = resolveReorderHandler(props.onReorder, canReorder);

  return (
    <div className="collection-tracks">
      <PlaylistTracksToolbar
        label={props.label}
        tracksCount={tracks.length}
        visibleCount={view.visibleTracks.length}
        exceptions={view.exceptions}
        normalizedQuery={view.normalizedQuery}
        query={query}
        isSearchVisible={isSearchVisible}
        canSelectTracks={canSelectTracks}
        editMode={editMode}
        selectedCount={selectedIds.size}
        selectedTracks={selection.selectedTracks}
        selectedPlayableCount={selection.selectedPlayable.length}
        selectedFavoriteCount={selection.selectedFavoriteIds.length}
        allSelectedFavorited={selection.allSelectedFavorited}
        showPlaybackControls={showPlaybackControls}
        bulkActionLoading={bulkActionLoading}
        bulkMenuProps={bulkMenuProps}
        bulkAddLabel={props.bulkAddLabel}
        getTrackFavoriteId={props.getTrackFavoriteId}
        onQueryChange={setQuery}
        onToggleSearch={() => {
          setSearchOpen(!isSearchVisible);
          if (isSearchVisible) setQuery("");
        }}
        onEnterEditMode={() => setEditMode(true)}
        onExitEditMode={handleExitEditMode}
        onSetSelectedIds={setSelectedIds}
        onBulkQueue={handleBulkQueue}
        onBulkFavorite={props.onBulkFavorite}
        onBulkDelete={props.onBulkDelete}
        onBulkAddToPlaylist={props.onBulkAddToPlaylist}
        onBulkAddToLibrary={props.onBulkAddToLibrary}
        onBulkMoveToPlaylist={props.onBulkMoveToPlaylist}
      />
      <PlaylistTracksBody
        loading={props.loading}
        error={props.error}
        tracksCount={tracks.length}
        visibleCount={view.visibleTracks.length}
        emptyMessage={props.emptyMessage}
        query={query}
        label={props.label}
        highlightKey={searchParams.get("track")}
        rows={rows}
        showYear={view.showYear}
        showReason={view.reasonsVary}
        showAddedBy={view.showAddedBy}
        sortKey={sortKey}
        sortDirection={sortDirection}
        onSort={handleSort}
        onReorder={reorderHandler}
        editMode={editMode}
        allVisibleSelected={selection.allVisibleSelected}
        bulkActionLoading={bulkActionLoading}
        onToggleAll={handleToggleAllSelected}
      />
    </div>
  );
}
