import { useTasteMenuItem } from "../../../hooks/useTasteMenuItem";
import { playlistTasteKey } from "../../../../../lib/tasteProfile.ts";
import { CollectionSectionHeading } from "../../../components/CollectionSectionHeading";
import { useMemo, useState, useCallback, type ReactNode } from "react";
import type { IconComponent } from "../../../components/icons";
import {
  ArrowDownToLine,
  ArrowUpToLine,
  Clock,
  Columns3,
  Download,
  Info,
  ImagePlus,
  Search,
  RefreshCw,
  SlidersHorizontal,
  Trash2,
  X,
} from "../../../components/icons";
import { SkeletonStatus, SkeletonTrackList } from "../../../components/Skeletons";
import { useTrackDownload, type TrackDownloadAction } from "../../../hooks/useTrackDownload";
import TooltipButton from "../../../components/TooltipButton";
import { matchesPlaylistTrackQuery, sortPlaylistTracks } from "../../../utils/playlistTrackSort";
import ActivityLink from "../../../navigation/ActivityLink";
import { useSearchParams } from "react-router";
import { useAudioQueue } from "../../../contexts/audioQueueContext";
import { findPlaybackTrack, normalizePlaylistQueueTrack } from "../../../utils/audioQueue";
import {
  groupMenuItems,
  LibraryItemMenu,
  type LibraryMenuItem,
} from "../../../components/LibraryItemMenu";
import { TrackDownloadButton } from "../../../components/TrackDownloadStatus";
import { useAuth } from "../../../contexts/AuthContext";
import { useTouchControls } from "../../../hooks/useMediaQuery";
import { userToggle } from "../../../hooks/userToggle";
import { useDeviceDownload } from "../../../hooks/useDeviceDownload";
import { useShareMenuItem } from "../../../hooks/useShareAction";
import { playlistMenuItems, trackMenuItems } from "../../../components/TrackActions";
import { usePluginActions } from "../../../hooks/usePluginActions";
import { TrackList, type SelectionMenu } from "../../../components/TrackList";
import {
  MusicItemMenu,
  favoriteMenuItem,
  type MusicMenu,
  type MusicMenuActions,
} from "../../../components/MusicItemMenu";
import { useAlbumTrackListToolbar } from "../../../hooks/useAlbumTrackListToolbar";
import { useTrackPlayback } from "../../../hooks/useTrackPlayback";
import {
  useCollectionQueueItems,
  useQueueTrackActions,
  type CollectionRadio,
} from "../../../hooks/useQueueTrackActions";
import {
  canPlayTrack,
  flowLibraryFile,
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

type PlaylistPanelTrack = Pick<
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

const yearColumn = userToggle("playlist-year-column", false);
const addedColumn = userToggle("playlist-added-column", false);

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

interface PlaylistTrackKebabMenuProps<T extends PlaylistPanelTrack> {
  actions: MusicMenuActions;
  track: T;
  onViewInfo: ((track: T) => void) | undefined;
  onEditArtwork: ((track: T) => void) | undefined;
  download?: TrackDownloadAction;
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
    "track" | "download" | "artistLink" | "albumLink" | "onViewInfo"
  >,
  playlistMenuProps: PlaylistTrackMenuProps<T> | null,
  share: ReturnType<typeof useShareMenuItem>,
  tasteItem: ReturnType<typeof useTasteMenuItem>,
  trackDownloadMenuItem: ReturnType<typeof useDeviceDownload>["trackDownloadMenuItem"],
) {
  return [
    ...trackMenuItems({
      track: props.track,
      share,
      tasteItem,
      trackDownloadMenuItem,
      picker: playlistMenuProps,
      artistLink: props.artistLink,
      albumLink: props.albumLink,
      download: props.download,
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
  const playlistMenuProps = rawProps.playlistMenuProps ?? null;
  const pluginItems = usePluginActions();
  const share = useShareMenuItem();
  const tasteItem = useTasteMenuItem();
  const { trackDownloadMenuItem } = useDeviceDownload();
  const trackId = props.track.libraryTrackId;
  const manageItems = buildPlaylistTrackManageItems(props);
  const curateItems = buildPlaylistTrackCurateItems(
    props,
    playlistMenuProps,
    share,
    tasteItem,
    trackDownloadMenuItem,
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
      view={track.status === "blocked" ? "review" : "queue"}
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
  radio,
}: {
  tracks: T[];
  playbackSource: PlaylistPlaybackSource | null;
  radio?: CollectionRadio;
}) {
  const recordHistory = playbackSource?.recordHistory !== false;
  const counts = useMemo(() => playlistPlaybackCounts(tracks), [tracks]);
  const previewOnly = counts.full === 0 && counts.previews > 0;
  const getQueueTracks = useCallback(
    () =>
      playlistQueue(tracks).map((track) => normalizePlaylistQueueTrack(track, { recordHistory })),
    [recordHistory, tracks],
  );
  const tasteItem = useTasteMenuItem();
  const toolbar = useAlbumTrackListToolbar({ getQueueTracks, playbackSource });
  const collectionQueueItems = useCollectionQueueItems();
  const { playQueue, togglePlayPause, queue, currentTrack, matchesSource, isPlaying, isLoading } =
    useAudioQueue();
  const previewActive =
    matchesSource(playbackSource) &&
    currentTrack?.isPreview &&
    queue.every((track) => track.isPreview);
  const preview =
    counts.full && counts.previews
      ? {
          total: counts.full + counts.previews,
          count: counts.previews,
          playing: Boolean(previewActive && (isPlaying || isLoading)),
          toggle: () => {
            if (previewActive) return togglePlayPause();
            playQueue(
              playlistQueue(tracks, "previews").map((track) =>
                normalizePlaylistQueueTrack(track, { recordHistory }),
              ),
              { source: playbackSource },
            );
          },
        }
      : undefined;
  return {
    ...toolbar,
    tasteItem: tasteItem(playlistTasteKey(playbackSource)),
    counts,
    previewOnly,
    preview,
    handleShufflePlay: previewOnly ? undefined : toolbar.handleShufflePlay,
    queueMenuItems: previewOnly
      ? []
      : collectionQueueItems(toolbar.queueCollection, toolbar.disabled, radio),
  };
}

interface PlaylistTracksPanelProps<T extends PlaylistPanelTrack> {
  compactLimit?: number;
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
  onBulkDelete?: (tracks: T[]) => unknown;
  onBulkAddToPlaylist?: (tracks: T[], target: PlaylistTrackTarget) => unknown;
  onBulkAddToLibrary?: (tracks: T[]) => unknown;
  onBulkMoveToPlaylist?: (tracks: T[], target: PlaylistTrackTarget) => unknown;
  onBulkFavorite?: (tracks: T[], starred: boolean) => Promise<Set<string> | null>;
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

function buildTrackTrailing<T extends PlaylistPanelTrack>({
  download,
  showDownload,
  ...saved
}: Parameters<typeof buildTrackSavedDownloadButton<T>>[0] & {
  download?: TrackDownloadAction;
  showDownload: boolean;
}) {
  const savedDownload = buildTrackSavedDownloadButton(saved);
  if (savedDownload || !showDownload || !download || !isPlaylistPreview(saved.track))
    return savedDownload;
  return <TrackDownloadButton title={saved.track.trackName} download={download} />;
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

function buildTrackRowMenu<T extends PlaylistPanelTrack>(params: {
  download?: TrackDownloadAction;
  track: T;
  props: typeof PANEL_DEFAULTS & PlaylistTracksPanelProps<T>;
  canPlay: boolean;
  canReSearch: boolean;
  canManualReSearch: boolean;
  searchAction: "research" | "replacement" | "upgrade" | null;
  isReSearching: boolean;
  trackNumber: number | undefined;
  moveTrack: ((track: T, edge: "top" | "bottom") => unknown) | undefined;
  toQueueTrack: (track: T) => ReturnType<typeof normalizePlaylistQueueTrack>;
  getQueueItems: ReturnType<typeof useQueueTrackActions>;
}) {
  const { track, props, moveTrack, trackNumber } = params;
  const navFields = buildTrackNavigationFields(track, props);
  return (actions: MusicMenuActions) => (
    <PlaylistTrackKebabMenu
      actions={actions}
      track={track}
      onViewInfo={props.onViewTrackInfo}
      onEditArtwork={
        flowLibraryFile(track, props.playbackSource?.type === "flow" ? "flow" : "playlist")
          ? undefined
          : props.onEditTrackArtwork
      }
      download={params.download}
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
  getDownload: ReturnType<typeof useTrackDownload>;
  track: T;
  props: typeof PANEL_DEFAULTS & PlaylistTracksPanelProps<T>;
  trackNumbers: Map<string, number>;
  reasonsVary: boolean;
  showDownload: boolean;
  activeReplacementTrackIds: Set<string>;
  playback: ReturnType<typeof useTrackPlayback>["row"];
  sourceTrack: T | undefined;
  moveTrack: ((track: T, edge: "top" | "bottom") => unknown) | undefined;
  toQueueTrack: (track: T) => ReturnType<typeof normalizePlaylistQueueTrack>;
  getQueueItems: ReturnType<typeof useQueueTrackActions>;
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
  const reason = params.reasonsVary ? track.reason : null;
  const flowStatus = resolveFlowStatusElement(props.showTrackStatus, isReSearching, track);
  const trackNumber = params.trackNumbers.get(track.id);
  const download = shouldShowAddToLibrary(track, props.onAddTrackToLibrary)
    ? params.getDownload(track, () => props.onAddTrackToLibrary?.(track))
    : undefined;

  return {
    key: track.id,
    number: trackNumber,
    title: track.trackName,
    year: track.releaseYear,
    subtitle: resolveRowSubtitle(track.artistName, flowStatus, reason),
    reason,
    addedBy: track.addedBy,
    addedAt: track.addedAt,
    time: flowStatus ?? formatTrackDuration(track.durationMs),
    ...buildTrackNavigationFields(track, props),
    ...params.playback({
      active: track === params.sourceTrack,
      previewOnly: isPlaylistPreview(track),
      resolve: () => params.toQueueTrack(track),
      canPlay,
    }),
    missing: props.showPlaybackControls && !canPlay,
    status: resolveRowAvailabilityStatus({
      showTrackStatus: props.showTrackStatus,
      showPlaybackControls: props.showPlaybackControls,
      canPlay,
      isReSearching,
      track,
    }),
    trailing: buildTrackTrailing({
      track,
      download,
      showDownload: params.showDownload,
      showTrackStatus: props.showTrackStatus,
      canReSearch,
      isReSearching,
      onReSearchTrack: props.onReSearchTrack,
    }),
    libraryTrackId:
      props.getTrackFavoriteId || isPlaylistPreview(track) ? null : track.libraryTrackId,
    favoriteId: props.getTrackFavoriteId?.(track),
    downloadStatus: download?.status,
    renderMenu: buildTrackRowMenu({
      download,
      track,
      props,
      canPlay,
      canReSearch,
      canManualReSearch,
      searchAction,
      isReSearching,
      trackNumber,
      moveTrack: params.moveTrack,
      toQueueTrack: params.toQueueTrack,
      getQueueItems: params.getQueueItems,
    }),
  };
}

function PlaylistTracksToolbar({
  heading,
  label,
  tracksCount,
  visibleCount,
  exceptions,
  normalizedQuery,
  query,
  isSearchVisible,
  columnItems,
  onQueryChange,
  onToggleSearch,
}: {
  heading?: ReactNode;
  label: string;
  tracksCount: number;
  visibleCount: number;
  exceptions: ReturnType<typeof computeFlowExceptions>;
  normalizedQuery: string;
  query: string;
  isSearchVisible: boolean;
  columnItems: LibraryMenuItem[];
  onQueryChange: (value: string) => void;
  onToggleSearch: () => void;
}) {
  if (tracksCount === 0) return null;
  return (
    <div className="collection-tracks__toolbar">
      {!isSearchVisible && heading}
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
      {columnItems.length ? (
        <span className="collection-tracks__columns">
          <LibraryItemMenu
            label="Columns"
            triggerLabel="Columns"
            menuLabel="Columns"
            triggerClassName="native-library-icon-button"
            triggerIcon={<Columns3 aria-hidden="true" />}
            contextMenu={false}
            items={columnItems}
          />
        </span>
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
    </div>
  );
}

function buildPlaylistSelectionMenu<T extends PlaylistPanelTrack>(params: {
  retain: (keys: Set<string> | null) => void;
  tracks: T[];
  props: typeof PANEL_DEFAULTS & PlaylistTracksPanelProps<T>;
  getQueueItems: ReturnType<typeof useQueueTrackActions>;
  pluginItems: ReturnType<typeof usePluginActions>;
  toQueueTrack: (track: T) => ReturnType<typeof normalizePlaylistQueueTrack>;
}): MusicMenu {
  const { tracks, props, retain } = params;
  const { onBulkFavorite, getTrackFavoriteId, onBulkAddToLibrary } = props;
  const favorites = getTrackFavoriteId ? tracks.map(getTrackFavoriteId).filter(Boolean) : [];
  const starred = favorites.every((id) => props.favoriteTrackIds.has(id));
  const trackIds = tracks.flatMap((track) => track.libraryTrackId ?? []);
  const { onBulkAddToPlaylist: add, onBulkMoveToPlaylist: move, onBulkDelete: remove } = props;
  return {
    items: groupMenuItems(
      [
        onBulkFavorite &&
          favorites.length > 0 &&
          favoriteMenuItem({
            active: starred,
            pending: props.bulkActionLoading,
            onToggle: async () => {
              retain(await onBulkFavorite(tracks, !starred));
            },
          }),
        ...params.getQueueItems(playlistQueue(tracks).map(params.toQueueTrack), {
          source: props.playbackSource,
        }),
      ],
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
      [
        onBulkAddToLibrary && {
          id: "add-library",
          label: "Add to Library",
          icon: Download,
          disabled: props.bulkActionLoading,
          onSelect: () => onBulkAddToLibrary(tracks),
        },
      ],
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

function playlistTracksState({
  loading,
  error,
  tracksCount,
  visibleCount,
  emptyMessage,
  query,
}: {
  loading: boolean;
  error?: string;
  tracksCount: number;
  visibleCount: number;
  emptyMessage: string;
  query: string;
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
  return null;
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
    () =>
      sortPlaylistTracks(
        libraryOnly ? playlistQueue(tracks, "owned") : tracks,
        sortKey,
        sortDirection,
      ),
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

  return {
    sortedTracks,
    trackNumbers,
    normalizedQuery,
    visibleTracks,
    reasonsVary,
    showAddedBy: tracks.some((track) => track.addedBy !== undefined),
    exceptions,
    activeReplacementTrackIds,
  };
}

function useOptionalColumns(tracks: PlaylistPanelTrack[]) {
  const userId = useAuth().user?.id;
  const year = yearColumn.use();
  const added = addedColumn.use();
  const hasYear = tracks.some((track) => track.releaseYear);
  const hasAdded = tracks.some((track) => track.addedAt != null);
  const item = (id: string, label: string, toggle: typeof yearColumn, checked: boolean) => ({
    id,
    label,
    checked,
    keepOpen: true,
    onSelect: () => toggle.set(userId, !checked),
  });
  return {
    showYear: year && hasYear,
    showAddedAt: added && hasAdded,
    columnItems: groupMenuItems([
      hasYear && item("year", "Year", yearColumn, year),
      hasAdded && item("added", "Date added", addedColumn, added),
    ]),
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
  const { tracks, playbackSource } = props;
  const [searchParams] = useSearchParams();
  const { libraryOnly, heading } = usePlaylistTrackView(props.playlistCounts);
  const { showYear, showAddedAt, columnItems } = useOptionalColumns(tracks);
  const [chosenSortKey, setSortKey] = useState("index");
  const sortHidden =
    (chosenSortKey === "year" && !showYear) || (chosenSortKey === "added" && !showAddedAt);
  const sortKey = sortHidden ? "index" : chosenSortKey;
  const [sortDirection, setSortDirection] = useState<"asc" | "desc">("asc");
  const [searchOpen, setSearchOpen] = useState(false);
  const [query, setQuery] = useState("");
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
  const isSearchVisible = searchOpen || Boolean(query);
  const recordHistory = playbackSource?.recordHistory !== false;
  const inPlaylistOrder = [
    !libraryOnly,
    !view.normalizedQuery,
    sortKey === "index",
    sortDirection === "asc",
  ].every(Boolean);
  const moveTrack = inPlaylistOrder ? props.onMoveTrack : undefined;
  const toQueueTrack = (track: T) => normalizePlaylistQueueTrack(track, { recordHistory });
  const { current: activeTrack, row } = useTrackPlayback(playbackSource, () =>
    playlistQueue(view.visibleTracks).map(toQueueTrack),
  );
  const sourceTrack = useMemo(() => findPlaybackTrack(tracks, activeTrack), [tracks, activeTrack]);

  const handleSort = (nextSortKey: string) => {
    if (sortKey === nextSortKey) {
      setSortDirection((current) => (current === "asc" ? "desc" : "asc"));
      return;
    }
    setSortKey(nextSortKey);
    setSortDirection("asc");
  };

  const getDownload = useTrackDownload();
  const touch = useTouchControls();
  const rows = view.visibleTracks.map((track) =>
    buildPlaylistTrackRow({
      getDownload,
      track,
      props,
      trackNumbers: view.trackNumbers,
      reasonsVary: view.reasonsVary,
      showDownload: !touch && !props.compactLimit,
      activeReplacementTrackIds: view.activeReplacementTrackIds,
      playback: row,
      sourceTrack,
      moveTrack,
      toQueueTrack,
      getQueueItems,
    }),
  );

  const selectionMenu: SelectionMenu = (keys, retain) => {
    const ids = new Set(keys.map(String));
    return buildPlaylistSelectionMenu({
      retain,
      tracks: view.visibleTracks.filter((track) => ids.has(track.id)),
      props,
      getQueueItems,
      pluginItems,
      toQueueTrack,
    });
  };

  const toolbar = (
    <PlaylistTracksToolbar
      heading={heading}
      label={props.label}
      tracksCount={view.sortedTracks.length}
      visibleCount={view.visibleTracks.length}
      exceptions={view.exceptions}
      normalizedQuery={view.normalizedQuery}
      query={query}
      isSearchVisible={isSearchVisible}
      columnItems={columnItems}
      onQueryChange={setQuery}
      onToggleSearch={() => {
        setSearchOpen(!isSearchVisible);
        if (isSearchVisible) setQuery("");
      }}
    />
  );
  const state = playlistTracksState({
    loading: props.loading,
    error: props.error,
    tracksCount: tracks.length,
    visibleCount: rows.length,
    emptyMessage: props.emptyMessage,
    query,
  });
  return (
    <div className="collection-tracks">
      {state ? (
        <>
          {toolbar}
          {state}
        </>
      ) : (
        <TrackList
          toolbar={props.compactLimit ? undefined : toolbar}
          variant={props.compactLimit ? "compact" : "collection"}
          label={props.label}
          highlightKey={searchParams.get("track")}
          rows={props.compactLimit ? rows.slice(0, props.compactLimit) : rows}
          showYear={showYear}
          showReason={view.reasonsVary}
          showAddedBy={view.showAddedBy}
          showAddedAt={showAddedAt}
          wideTime={rows.some((row) => typeof row.time !== "string")}
          sort={{ key: sortKey, direction: sortDirection, onSort: handleSort }}
          onReorder={resolveReorderHandler(props.onReorder, inPlaylistOrder)}
          selectionMenu={selectionMenu}
        />
      )}
    </div>
  );
}
