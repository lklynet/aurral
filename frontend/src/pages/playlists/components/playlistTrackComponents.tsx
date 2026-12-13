import { CollectionSectionHeading } from "../../../components/CollectionSectionHeading";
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
  Search,
  RefreshCw,
  Plus,
  SlidersHorizontal,
  Trash2,
  Pencil,
  X,
} from "../../../components/icons";
import { SkeletonStatus, SkeletonTrackList } from "../../../components/Skeletons";
import { useActiveDownloads } from "../../../hooks/useActiveDownloads";
import TooltipButton from "../../../components/TooltipButton";
import { matchesPlaylistTrackQuery, sortPlaylistTracks } from "../../../utils/playlistTrackSort";
import ActivityLink from "../../../navigation/ActivityLink";
import { useSearchParams } from "react-router";
import { useAudioQueue } from "../../../contexts/audioQueueContext";
import { useToast } from "../../../contexts/ToastContext";
import { findPlaybackTrack, normalizePlaylistQueueTrack } from "../../../utils/audioQueue";
import { trackCountLabel } from "../../../utils/playlistTrackChanges.ts";
import {
  TrackPlaylistMenu,
  type TrackPlaylistMenuHandle,
} from "../../../components/TrackPlaylistMenu";
import { groupMenuItems, type LibraryMenuItem } from "../../../components/LibraryItemMenu";
import { useShareMenuItem } from "../../../hooks/useShareAction";
import { playlistMenuItems, trackMenuItems } from "../../../components/TrackActions";
import { usePluginActions } from "../../../hooks/usePluginActions";
import { TrackList } from "../../../components/TrackList";
import { favoriteActionLabel } from "../../../components/FavoriteButton";
import {
  MusicItemMenu,
  type MusicMenu,
  type MusicMenuActions,
} from "../../../components/MusicItemMenu";
import { useAlbumTrackListToolbar } from "../../../hooks/useAlbumTrackListToolbar";
import { useQueueTrackActions } from "../../../hooks/useQueueTrackActions";
import {
  canPlayTrack,
  playlistQueue,
  getTrackAvailability,
  getTrackSearchAction,
  isPlaylistPreview,
  playlistPlaybackCounts,
  shouldShowAddToLibrary,
} from "../../../utils/trackAvailability.ts";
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

export type PlaylistPlaybackSource = PlaybackSource & { recordHistory?: boolean };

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
  actions: MusicMenuActions;
  track: T;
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
  artistLink?: { to?: string | null; state?: unknown; onOpen?: (() => void) | null } | null;
  albumLink?: { to?: string | null; state?: unknown; onOpen?: (() => void) | null } | null;
  playlistMenuProps?: PlaylistTrackMenuProps<T> | null;
  queueItems?: LibraryMenuItem[];
}

const KEBAB_MENU_DEFAULTS = {
  isAddingToLibrary: false,
  onMoveToTop: null as (() => void) | null,
  onMoveToBottom: null as (() => void) | null,
  artistLink: null as { to?: string | null; state?: unknown; onOpen?: (() => void) | null } | null,
  albumLink: null as { to?: string | null; state?: unknown; onOpen?: (() => void) | null } | null,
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

function buildPlaylistTrackManageItems<T extends PlaylistPanelTrack>(params: {
  track: T;
  onEditArtwork: ((track: T) => void) | undefined;
  canReSearch: boolean;
  canManualReSearch: boolean;
  searchAction: "research" | "replacement" | "upgrade" | null;
  isReSearching: boolean;
  onReSearch: ((track: T, forceReplacementSearch?: boolean) => void) | undefined;
  onManualReSearch: ((track: T) => void) | undefined;
  onMoveToTop: (() => void) | null;
  onMoveToBottom: (() => void) | null;
}): LibraryMenuItem[] {
  const { track } = params;
  const repairItems: (LibraryMenuItem | null)[] = [
    params.onEditArtwork
      ? {
          id: "artwork",
          label: "Change artwork",
          icon: ImagePlus,
          onSelect: () => params.onEditArtwork?.(track),
        }
      : null,
    params.canReSearch
      ? {
          id: "re-search",
          label: getReSearchMenuLabel(params.searchAction, track.status),
          icon: track.status === "saved" ? Download : RefreshCw,
          disabled: params.isReSearching,
          onSelect: () => params.onReSearch?.(track),
        }
      : null,
    params.canManualReSearch
      ? {
          id: "replacement-search",
          label: "Re-search",
          icon: RefreshCw,
          disabled: params.isReSearching,
          onSelect: () => params.onReSearch?.(track, true),
        }
      : null,
    (params.canManualReSearch || canOfferManualFileSearch(track, params.onManualReSearch)) &&
    params.onManualReSearch
      ? {
          id: "manual-track-search",
          label: "Find a file manually",
          icon: Search,
          disabled: params.isReSearching,
          onSelect: () => params.onManualReSearch?.(track),
        }
      : null,
  ];
  const orderItems: (LibraryMenuItem | null)[] = [
    params.onMoveToTop
      ? {
          id: "move-top",
          label: "Move to top",
          icon: ArrowUpToLine,
          onSelect: params.onMoveToTop,
        }
      : null,
    params.onMoveToBottom
      ? {
          id: "move-bottom",
          label: "Move to bottom",
          icon: ArrowDownToLine,
          onSelect: params.onMoveToBottom,
        }
      : null,
  ];
  return groupMenuItems(repairItems, orderItems);
}

function buildPlaylistTrackCurateItems<T extends PlaylistPanelTrack>(
  props: Pick<
    PlaylistTrackKebabMenuProps<T>,
    "track" | "onAddToLibrary" | "isAddingToLibrary" | "artistLink" | "albumLink" | "onViewInfo"
  >,
  playlistMenuProps: PlaylistTrackMenuProps<T> | null,
  canAddToLibrary: boolean,
  downloading: boolean,
  share: ReturnType<typeof useShareMenuItem>,
) {
  return [
    ...trackMenuItems({
      track: props.track,
      share,
      picker: playlistMenuProps,
      artistLink: props.artistLink,
      albumLink: props.albumLink,
      onAdd:
        canAddToLibrary && props.onAddToLibrary ? () => props.onAddToLibrary?.(props.track) : null,
      downloading,
      submitting: props.isAddingToLibrary,
    }),
    props.onViewInfo
      ? {
          id: "info",
          label: "View info",
          icon: Info,
          onSelect: () => props.onViewInfo?.(props.track),
        }
      : null,
  ];
}

function PlaylistTrackKebabMenu<T extends PlaylistPanelTrack>(
  rawProps: PlaylistTrackKebabMenuProps<T>,
) {
  const props = { ...KEBAB_MENU_DEFAULTS, ...rawProps };
  const trackLabel = props.track.trackName || "track";
  const canAddToLibrary = shouldShowAddToLibrary(props.track, props.onAddToLibrary);
  const { isTrackDownloading } = useActiveDownloads();
  const downloading = canAddToLibrary && isTrackDownloading(props.track);
  const playlistMenuProps = rawProps.playlistMenuProps ?? null;
  const pluginItems = usePluginActions();
  const share = useShareMenuItem();
  const trackId = props.track.libraryTrackId;
  const manageItems = buildPlaylistTrackManageItems(props);
  const curateItems = buildPlaylistTrackCurateItems(
    props,
    playlistMenuProps,
    canAddToLibrary,
    downloading,
    share,
  );
  const items = groupMenuItems(props.queueItems, curateItems, [
    manageItems.length > 0
      ? {
          id: "manage",
          label: "Manage",
          icon: SlidersHorizontal,
          submenuItems: manageItems,
        }
      : null,
    ...(trackId ? pluginItems("track", { trackIds: [trackId] }) : []),
    props.canDelete
      ? {
          id: "remove",
          label: "Remove from playlist",
          icon: Trash2,
          danger: true,
          disabled: props.isDeleting,
          onSelect: () => props.onDelete?.(props.track),
        }
      : null,
  ]);

  return (
    <MusicItemMenu
      label={trackLabel}
      {...props.actions}
      items={items}
      onMenuOpen={() => {
        playlistMenuProps?.onLoadPlaylists?.();
      }}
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
    <ActivityLink
      view={track.status === "blocked" ? "review" : "overview"}
      className={`flow-track-status is-${tone}`}
      aria-label={`${text}, view activity`}
    >
      {content}
    </ActivityLink>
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
  const counts = useMemo(() => playlistPlaybackCounts(tracks), [tracks]);
  const previewOnly = counts.full === 0 && counts.previews > 0;
  const getQueueTracks = useCallback(
    () =>
      playlistQueue(tracks, previewOnly).map((track) =>
        normalizePlaylistQueueTrack(track, { recordHistory }),
      ),
    [previewOnly, recordHistory, tracks],
  );
  const toolbar = useAlbumTrackListToolbar({ getQueueTracks, playbackSource });
  const { playQueue, togglePlayPause, currentTrack, matchesSource, isPlaying, isLoading } =
    useAudioQueue();
  const previewActive = matchesSource(playbackSource) && currentTrack?.isPreview;
  const preview =
    counts.full && counts.previews
      ? {
          full: counts.full,
          count: counts.previews,
          playing: Boolean(previewActive && (isPlaying || isLoading)),
          toggle: () => {
            if (previewActive) return togglePlayPause();
            playQueue(
              playlistQueue(tracks, true).map((track) => normalizePlaylistQueueTrack(track)),
              { source: playbackSource },
            );
          },
        }
      : undefined;
  return {
    ...toolbar,
    counts,
    previewOnly,
    preview,
    queueMenuItems: previewOnly ? [] : toolbar.queueMenuItems,
  };
}

export interface PlaylistTracksPanelProps<T extends PlaylistPanelTrack> {
  playlistCounts?: ReturnType<typeof playlistPlaybackCounts>;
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
  onEditTrackArtwork?: (track: T) => void;
  libraryTrackSavingKeys?: ReadonlySet<string>;
  getTrackFavoriteId?: (track: T) => string;
  favoriteTrackIds?: Set<string>;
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
  favoriteTrackIds: EMPTY_FAVORITES,
  playbackSource: null as PlaylistPlaybackSource | null,
  showPlaybackControls: true,
  showTrackStatus: false,
  showReasons: false,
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
  return {
    active: params.isCurrent,
    playing: params.isCurrent && params.isRunning,
    loading: params.isCurrent && params.isLoading,
    previewOnly: isPlaylistPreview(track),
    missing: params.showPlaybackControls && !params.canPlay,
    status: resolveRowAvailabilityStatus({
      showTrackStatus: params.showTrackStatus,
      showPlaybackControls: params.showPlaybackControls,
      canPlay: params.canPlay,
      isReSearching: params.isReSearching,
      track,
    }),
    onPlay: params.canPlay ? () => params.onPlayTrack(track) : null,
  };
}

function buildTrackRowMenu<T extends PlaylistPanelTrack>(params: {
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
  const navFields = buildTrackNavigationFields(track, props);
  return (actions: MusicMenuActions) => (
    <PlaylistTrackKebabMenu
      actions={actions}
      track={track}
      onViewInfo={props.onViewTrackInfo}
      onEditArtwork={props.onEditTrackArtwork}
      onAddToLibrary={props.onAddTrackToLibrary}
      isAddingToLibrary={props.libraryTrackSavingKeys?.has(String(track.id))}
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
      artistLink={navFields.artist}
      albumLink={navFields.album}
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
        params.canPlay && !isPlaylistPreview(track)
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
  if (!isReSearching && canPlayTrack(track)) return null;
  return <FlowTrackStatus track={track} searching={isReSearching} />;
}

function buildPlaylistTrackRow<T extends PlaylistPanelTrack>(params: {
  track: T;
  props: typeof PANEL_DEFAULTS & PlaylistTracksPanelProps<T>;
  trackNumbers: Map<string, number>;
  reasonsVary: boolean;
  activeReplacementTrackIds: Set<string>;
  sourceTrack: T | undefined;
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
  const searchAction = getTrackSearchAction(
    track,
    props.playbackSource?.type === "flow" ? "flow" : "playlist",
  );
  const hasReSearchHandler = typeof props.onReSearchTrack === "function";
  const canReSearch = [hasReSearchHandler, Boolean(track.id), searchAction !== null].every(Boolean);
  const canManualReSearch = [
    hasReSearchHandler,
    track.status === "done",
    track.qualityOwned === true,
    !params.activeReplacementTrackIds.has(String(track.id)),
  ].every(Boolean);
  const isReSearching = props.reSearchingTrackIds[track.id] === true;
  const isCurrent = track === params.sourceTrack;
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
    trailing: buildTrackSavedDownloadButton({
      track,
      showTrackStatus: props.showTrackStatus,
      canReSearch,
      isReSearching,
      onReSearchTrack: props.onReSearchTrack,
    }),
    libraryTrackId:
      props.getTrackFavoriteId || isPlaylistPreview(track) ? null : track.libraryTrackId,
    favoriteId: props.getTrackFavoriteId?.(track),
    selected: params.selectedIds.has(track.id),
    onToggleSelected: () => params.onToggleTrackSelected(track.id),
    renderMenu: buildTrackRowMenu({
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
  return favoriteActionLabel(allSelectedFavorited);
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
          <span>Add to Library</span>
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
  heading,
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
  heading?: ReactNode;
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
      {!editMode && !isSearchVisible && heading}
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

function buildPlaylistSelectionMenu<T extends PlaylistPanelTrack>(params: {
  tracks: T[];
  props: typeof PANEL_DEFAULTS & PlaylistTracksPanelProps<T>;
  getQueueItems: ReturnType<typeof useQueueTrackActions>;
  pluginItems: ReturnType<typeof usePluginActions>;
  toQueueTrack: (track: T) => ReturnType<typeof normalizePlaylistQueueTrack>;
}): MusicMenu {
  const { tracks, props } = params;
  const trackIds = tracks.flatMap((track) => track.libraryTrackId ?? []);
  const { onBulkAddToPlaylist: add, onBulkMoveToPlaylist: move, onBulkDelete: remove } = props;
  return {
    items: groupMenuItems(
      params.getQueueItems(playlistQueue(tracks).map(params.toQueueTrack), {
        source: props.playbackSource,
      }),
      playlistMenuItems({
        playlists: props.playlists,
        loading: props.playlistsLoading,
        saving: props.bulkActionLoading,
        error: props.playlistMenuError,
        defaultNewPlaylistName: props.getDefaultPlaylistName?.(tracks[0]) || "Playlist",
        excludedPlaylistIds: props.excludedPlaylistIds,
        onAddTrackToPlaylist: add
          ? async (target) => {
              await add(tracks, target);
            }
          : null,
        onMoveTrackToPlaylist: move
          ? async (target) => {
              await move(tracks, target);
            }
          : null,
      }),
      params.pluginItems("track", { trackIds }),
      [
        remove && {
          id: "remove",
          label: "Remove from playlist",
          icon: Trash2,
          danger: true,
          disabled: props.bulkActionLoading,
          onSelect: () => remove(tracks),
        },
      ],
    ),
    onMenuOpen: props.onLoadPlaylists,
  };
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
  selectionMenu,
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
  selectionMenu: (keys: (string | number)[]) => MusicMenu;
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
      selectionMenu={selectionMenu}
    />
  );
}

function usePlaylistTrackFiltering<T extends PlaylistPanelTrack>(params: {
  libraryOnly: boolean;
  tracks: T[];
  sortKey: string;
  sortDirection: "asc" | "desc";
  query: string;
  showReasons: boolean;
  showTrackStatus: boolean;
}) {
  const { tracks, sortKey, sortDirection, query, showReasons, showTrackStatus, libraryOnly } =
    params;
  const sortedTracks = useMemo(
    () => sortPlaylistTracks(libraryOnly ? playlistQueue(tracks) : tracks, sortKey, sortDirection),
    [tracks, sortKey, sortDirection, libraryOnly],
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
  const selectedPlayable = useMemo(() => playlistQueue(selectedTracks), [selectedTracks]);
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

function usePlaylistTrackView(counts?: ReturnType<typeof playlistPlaybackCounts>) {
  const [owned, setOwned] = useState(false);
  if (!counts) return { libraryOnly: false, heading: null };
  const mixed = counts.full > 0 && counts.previews + counts.unavailable > 0;
  const libraryOnly = mixed && owned;
  const heading = (
    <CollectionSectionHeading
      catalog={mixed ? "All tracks" : "Tracks"}
      library={mixed ? "In Library" : undefined}
      owned={libraryOnly}
      onChange={setOwned}
    />
  );
  return { libraryOnly, heading };
}

export function PlaylistTracksPanel<T extends PlaylistPanelTrack>(
  rawProps: PlaylistTracksPanelProps<T>,
) {
  const props = { ...PANEL_DEFAULTS, ...rawProps };
  const { tracks, playbackSource, showPlaybackControls, bulkActionLoading } = props;
  const [searchParams] = useSearchParams();
  const { libraryOnly, heading } = usePlaylistTrackView(props.playlistCounts);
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
  const pluginItems = usePluginActions();

  const view = usePlaylistTrackFiltering({
    libraryOnly,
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
  const inPlaylistOrder = [
    !libraryOnly,
    !view.normalizedQuery,
    sortKey === "index",
    sortDirection === "asc",
  ].every(Boolean);
  const canReorder = editMode && inPlaylistOrder;
  const moveTrack = inPlaylistOrder ? props.onMoveTrack : undefined;
  const activeTrack = matchesSource(playbackSource) ? currentTrack : null;
  const sourceTrack = useMemo(() => findPlaybackTrack(tracks, activeTrack), [tracks, activeTrack]);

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

  const toQueueTrack = (track: T) => normalizePlaylistQueueTrack(track, { recordHistory });

  const handlePlayTrack = (track: T) => {
    if (!track.streamUrl) return;
    if (track === sourceTrack) {
      togglePlayPause();
      return;
    }
    playTrack(toQueueTrack(track), {
      source: playbackSource,
      queue: playlistQueue(view.visibleTracks, isPlaylistPreview(track)).map(toQueueTrack),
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
      sourceTrack,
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
  const selectionMenu = (keys: (string | number)[]) => {
    const ids = new Set(keys.map(String));
    return buildPlaylistSelectionMenu({
      tracks: view.visibleTracks.filter((track) => ids.has(track.id)),
      props,
      getQueueItems,
      pluginItems,
      toQueueTrack,
    });
  };

  return (
    <div className="collection-tracks">
      <PlaylistTracksToolbar
        heading={heading}
        label={props.label}
        tracksCount={view.sortedTracks.length}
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
        selectionMenu={selectionMenu}
      />
    </div>
  );
}
