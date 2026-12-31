import { GUEST } from "../../utils/server.ts";
import { usePlaylistArtwork } from "../../hooks/usePlaylistArtwork.ts";
import { lazy, Suspense, useEffect, useMemo, useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Link, useLocation, useNavigate, useParams } from "react-router";
import {
  Check,
  Clock,
  Download,
  LogOut,
  Pencil,
  RefreshCw,
  Share,
  SlidersHorizontal,
  Sparkles,
  Trash2,
  Unlink,
  Users,
} from "../../components/icons";
import { useShareAction } from "../../hooks/useShareAction.ts";
import { PlaylistHeader } from "./components/PlaylistHeader";
import { CatalogFavoriteButton } from "../../components/CatalogFavoriteButton";
import { playlistPlaybackSource } from "../../utils/audioQueue";
import { browsePlaylistSource } from "../../../../lib/browsePlaylists.ts";
import { withSyncedPreviews } from "../../utils/trackAvailability";
import {
  SkeletonCollectionHeader,
  SkeletonCollectionTracks,
  SkeletonStatus,
} from "../../components/Skeletons";
import { CollectionPage } from "../../components/CollectionHeader";
import { groupMenuItems, type LibraryMenuItem } from "../../components/LibraryItemMenu";
import { usePlaylistPluginActions } from "../../hooks/usePluginActions.ts";
import { useAuth } from "../../contexts/AuthContext";
import { useToast } from "../../contexts/ToastContext";
import { useDocumentTitle } from "../../hooks/useDocumentTitle";
import type { PlaylistEdits } from "./PlaylistEditModal.tsx";
import { pluginImportListsQueryOptions } from "../../utils/playlistQueryOptions.ts";
import { parseResponse, type InferRequestType } from "hono/client";
import { buildM3u } from "../../../../lib/m3u.ts";
import { staticPlaylistsClient } from "../../utils/api/clients/staticPlaylists.ts";
import { getApiErrorMessage } from "../../utils/api/errors.ts";
import { PlaylistArtworkThumb } from "../../components/PlaylistArtworkThumb.tsx";
import { getStaticPlaylistTrackCount } from "../../utils/playlistStats";
import { PlaylistTracks } from "./PlaylistTracks.tsx";
import { PlaylistRecommendedSection } from "./PlaylistRecommendedSection.tsx";
import PluginContextualSections from "../../components/PluginContextualSections.tsx";

const ConfirmModal = lazy(() =>
  import("../../components/ConfirmModal.tsx").then((m) => ({ default: m.ConfirmModal })),
);
const SmartPlaylistEditor = lazy(() => import("./smart/SmartPlaylistEditor"));
const PlaylistEditModal = lazy(() =>
  import("./PlaylistEditModal.tsx").then((m) => ({ default: m.PlaylistEditModal })),
);
const PlaylistMembersModal = lazy(() =>
  import("./PlaylistMembersModal.tsx").then((m) => ({ default: m.PlaylistMembersModal })),
);
import { joinMeta } from "./components/PlaylistTrackCount.tsx";
import { usePlaylistTrackPlayback } from "./components/playlistTrackComponents.tsx";
import {
  SYNC_INTERVAL_OPTIONS,
  getImportedProviderLabel,
  choiceMenuItem,
  optionMenuItem,
  usePlaylistTracks,
} from "./playlistPageUtils";
import { usePlaylistStatus } from "./usePlaylistStatus";
import { usePublicPlaylist } from "./usePublicPlaylist.tsx";
import { useHiddenPlaylistTracks } from "../../contexts/PlaylistBulkActions.ts";
import type { PlaylistStats, StaticPlaylist } from "../../utils/playlistStats.ts";
import {
  apiFetchWithin,
  asApiError,
  resolveAuthenticatedApiAssetUrl,
} from "../../utils/api/core.ts";
import { getApiErrorText } from "../../utils/api/errors.ts";
import { routeStateOf } from "../../navigation/routeState.ts";
import { isNativeImportProvider, minSyncIntervalHours } from "../../../../lib/importProviders.ts";

interface PlaylistDetailProps {
  playlistTracks: ReturnType<typeof usePlaylistTracks>;
  playlist: StaticPlaylist;
  stats: PlaylistStats;
  staticPlaylists: StaticPlaylist[];
  fetchStatus: () => Promise<unknown>;
}

const sharedPlaylist = staticPlaylistsClient["static-playlists"][":playlistId"];
const nameList = new Intl.ListFormat("en", { style: "long", type: "conjunction" });
const syncFetch = apiFetchWithin(5 * 60 * 1000);

function PlaylistMissingState({
  waiting,
  status,
  error,
  fetchStatus,
}: {
  waiting: boolean;
  status: unknown;
  error: unknown;
  fetchStatus: () => void;
}) {
  if (waiting) {
    return (
      <SkeletonStatus label="Loading playlist" className="native-library-detail">
        <SkeletonCollectionHeader />
        <SkeletonCollectionTracks />
      </SkeletonStatus>
    );
  }
  if (error && !status) {
    return (
      <div className="native-library-state" role="alert">
        <strong>Playlist unavailable</strong>
        <span>Aurral could not load this playlist.</span>
        <button type="button" className="native-library-state__action" onClick={fetchStatus}>
          Retry
        </button>
      </div>
    );
  }
  return (
    <div className="native-library-state">
      <strong>Playlist not found</strong>
      <span>It may have been deleted.</span>
      <Link to="/library/playlists" className="native-library-state__action">
        Back to playlists
      </Link>
    </div>
  );
}

export default function PlaylistDetailPage() {
  const { playlistId } = useParams();
  const location = useLocation();
  const { confirmedStatus, loading, error, fetchStatus, getPlaylistStats, staticPlaylists } =
    usePlaylistStatus();
  const playlist = staticPlaylists.find((entry) => entry.id === playlistId) || null;
  const playlistTracks = usePlaylistTracks(playlistId, { watchDownloads: true });
  useDocumentTitle(playlist?.name || "Playlist");

  if (!playlist) {
    const waiting = loading || Boolean(routeStateOf(location.state).created);
    return (
      <div className="library-page native-library-page playlist-page">
        <div className="native-library-content">
          <PlaylistMissingState
            waiting={waiting}
            status={confirmedStatus}
            error={error}
            fetchStatus={fetchStatus}
          />
        </div>
      </div>
    );
  }

  return (
    <PlaylistDetail
      key={playlist.id}
      playlistTracks={playlistTracks}
      playlist={playlist}
      stats={getPlaylistStats(playlist.id)}
      staticPlaylists={staticPlaylists}
      fetchStatus={fetchStatus}
    />
  );
}

function resolveImportSourceSummary(
  importSource: StaticPlaylist["importSource"],
  isSynced: boolean,
  providerLabel: string,
) {
  if (importSource?.provider === "smart") return "Smart playlist";
  if (isSynced) return `Synced from ${providerLabel || "another service"}`;
  if (importSource?.provider === "aurral-community" && importSource.lastSyncError) {
    return "No longer public";
  }
  return null;
}

function resolveProviderDisplayLabel(
  playlist: StaticPlaylist,
  importSource: StaticPlaylist["importSource"],
  fromPlugin: boolean,
  isSyncable: boolean,
) {
  if (fromPlugin) return playlist.sourceName || "a plugin";
  if (isSyncable && importSource) return getImportedProviderLabel(importSource.provider);
  return "";
}

function isSyncableImportSource(
  importSource: StaticPlaylist["importSource"],
  importLists: { pluginId: string; sync?: boolean }[] | undefined,
) {
  if (!importSource) return false;
  if (importSource.provider.startsWith("plugin:")) {
    return (
      importLists?.find((entry) => `plugin:${entry.pluginId}` === importSource.provider)?.sync !==
      false
    );
  }
  return isNativeImportProvider(importSource.provider);
}

function resolveImportMeta(
  playlist: StaticPlaylist,
  importLists: { pluginId: string; sync?: boolean }[] | undefined,
) {
  const importSource = playlist.importSource || null;
  const isSynced = importSource?.syncEnabled === true;
  const fromPlugin = importSource?.provider.startsWith("plugin:") === true;
  const isSyncable = isSyncableImportSource(importSource, importLists);
  const canSync = isSynced && isSyncable && !playlist.members?.length;
  const providerLabel = resolveProviderDisplayLabel(playlist, importSource, fromPlugin, isSyncable);
  return {
    importSource,
    isSynced,
    recommendTracks: !GUEST && !isSynced,
    canSync,
    providerLabel,
    sourceSummary: resolveImportSourceSummary(importSource, isSynced, providerLabel),
    syncInterval: importSource?.syncIntervalHours ?? 0,
  };
}

function buildManageMenuItems(params: {
  smartOrganize: LibraryMenuItem | null;
  playlist: StaticPlaylist;
  publicMenuItem: ReturnType<typeof usePublicPlaylist>["menuItem"];
  isSynced: boolean;
  canSync: boolean;
  syncInterval: number;
  keepRemovedTracks: boolean;
  pluginActions: ReturnType<typeof usePlaylistPluginActions>;
  onEdit: () => void;
  onOpenMembers: () => void;
  syncNow: LibraryMenuItem;
  onUpdateSyncInterval: (hours: number) => void;
  onUpdateKeepRemoved: (keep: boolean) => void;
  onRestoreHistory: () => void;
  onOpenDetach: () => void;
  onOpenDelete: () => void;
}) {
  const minSyncInterval = minSyncIntervalHours(params.playlist.importSource?.provider);
  const scheduleOptions = SYNC_INTERVAL_OPTIONS.filter((option) => option.value >= minSyncInterval);
  const autoSyncItem = params.canSync
    ? {
        id: "auto-sync",
        label: "Auto-sync",
        icon: Clock,
        submenuItems: scheduleOptions.map((option) =>
          choiceMenuItem({
            id: `sync-${option.value}`,
            label: option.label,
            checked: params.syncInterval === option.value,
            onSelect: () => params.onUpdateSyncInterval(option.value),
          }),
        ),
      }
    : null;
  const manageItems = groupMenuItems(
    [
      params.canSync
        ? optionMenuItem({
            id: "keep-removed",
            label: "Keep tracks removed on sync",
            checked: params.keepRemovedTracks,
            onSelect: () => params.onUpdateKeepRemoved(!params.keepRemovedTracks),
          })
        : null,
    ],
    [
      params.isSynced
        ? {
            id: "stop-syncing",
            label: "Stop syncing",
            icon: Unlink,
            onSelect: params.onOpenDetach,
          }
        : null,
    ],
  );

  return groupMenuItems(
    [
      params.smartOrganize,
      params.publicMenuItem,
      params.playlist.recordHistory === false && {
        id: "restore-history",
        label: "Include in listening history",
        icon: Clock,
        onSelect: params.onRestoreHistory,
      },
      { id: "edit", label: "Edit details", icon: Pencil, onSelect: params.onEdit },
      !GUEST && !params.isSynced
        ? {
            id: "collaborators",
            label: params.playlist.members?.length
              ? "Manage collaborators"
              : "Invite collaborators",
            icon: Users,
            onSelect: params.onOpenMembers,
          }
        : null,
    ],
    [
      params.canSync && params.syncNow,
      autoSyncItem,
      params.isSynced
        ? {
            id: "manage",
            label: "Manage",
            icon: SlidersHorizontal,
            submenuItems: manageItems,
          }
        : null,
      ...params.pluginActions,
      {
        id: "delete",
        label: "Delete playlist…",
        icon: Trash2,
        danger: true,
        onSelect: params.onOpenDelete,
      },
    ],
  );
}

function PlaylistDetailCover({
  playlist,
  artworkUrl,
  canManage,
  onEdit,
}: {
  playlist: StaticPlaylist;
  artworkUrl: string | null;
  canManage: boolean;
  onEdit: () => void;
}) {
  const thumb = <PlaylistArtworkThumb sizes="18rem" artworkUrl={artworkUrl} name={playlist.name} />;
  if (canManage) {
    return (
      <button
        type="button"
        className="playlist-detail__cover"
        onClick={onEdit}
        aria-label={`Edit ${playlist.name} details`}
      >
        {thumb}
      </button>
    );
  }
  return <span className="playlist-detail__cover">{thumb}</span>;
}

function deletePlaylistMessage(deleteTracks: boolean) {
  if (GUEST) return "This removes the playlist from this browser.";
  return deleteTracks
    ? "Removes this playlist and deletes tracks downloaded for it. Tracks already in your Library, starred, or in other playlists stay."
    : "Your music will stay in your Library.";
}

function PlaylistDetailModals({
  playlist,
  userId,
  owner,
  canManage,
  canDeleteTracks,
  totalTracks,
  editOpen,
  membersOpen,
  confirmLeave,
  leaving,
  confirmDetach,
  detaching,
  providerLabel,
  confirmDelete,
  deleteTracks,
  deleting,
  publicModal,
  onCloseEdit,
  onSaveDetails,
  onChanged,
  onOpenLeaveFromMembers,
  onCloseMembers,
  onCancelLeave,
  onConfirmLeave,
  onCancelDetach,
  onConfirmDetach,
  onCancelDelete,
  onConfirmDelete,
  onChangeDeleteTracks,
}: {
  playlist: StaticPlaylist;
  userId: number | null;
  owner: string | null;
  canManage: boolean;
  canDeleteTracks: boolean;
  totalTracks: number;
  editOpen: boolean;
  membersOpen: boolean;
  confirmLeave: boolean;
  leaving: boolean;
  confirmDetach: boolean;
  detaching: boolean;
  providerLabel: string;
  confirmDelete: boolean;
  deleteTracks: boolean;
  deleting: boolean;
  publicModal: ReturnType<typeof usePublicPlaylist>["modal"];
  onCloseEdit: () => void;
  onSaveDetails: (changes: PlaylistEdits) => Promise<void>;
  onChanged: () => Promise<unknown>;
  onOpenLeaveFromMembers: () => void;
  onCloseMembers: () => void;
  onCancelLeave: () => void;
  onConfirmLeave: () => void;
  onCancelDetach: () => void;
  onConfirmDetach: () => void;
  onCancelDelete: () => void;
  onConfirmDelete: () => void;
  onChangeDeleteTracks: (checked: boolean) => void;
}) {
  return (
    <>
      {publicModal}
      {editOpen ? (
        <Suspense fallback={null}>
          <PlaylistEditModal
            entry={playlist}
            title="Edit playlist"
            onClose={onCloseEdit}
            onSaveDetails={onSaveDetails}
          />
        </Suspense>
      ) : null}
      {membersOpen ? (
        <Suspense fallback={null}>
          <PlaylistMembersModal
            playlist={playlist}
            userId={userId}
            canManage={canManage}
            onChanged={onChanged}
            onLeave={onOpenLeaveFromMembers}
            onClose={onCloseMembers}
          />
        </Suspense>
      ) : null}
      {confirmLeave ? (
        <Suspense fallback={null}>
          <ConfirmModal
            open
            title={`Leave ${playlist.name}?`}
            body={`${owner || "The owner"} can add you back.`}
            confirmLabel="Leave playlist"
            busyLabel="Leaving…"
            busy={leaving}
            onCancel={onCancelLeave}
            onConfirm={onConfirmLeave}
          />
        </Suspense>
      ) : null}
      {confirmDetach ? (
        <Suspense fallback={null}>
          <ConfirmModal
            open
            title={`Stop syncing ${playlist.name}?`}
            body={`This playlist will stay in your Library as a regular playlist you can edit. It won't sync with ${providerLabel || "its source"} again.`}
            confirmLabel="Stop syncing"
            busyLabel="Stopping…"
            tone="primary"
            busy={detaching}
            onCancel={onCancelDetach}
            onConfirm={onConfirmDetach}
          />
        </Suspense>
      ) : null}
      {confirmDelete ? (
        <Suspense fallback={null}>
          <ConfirmModal
            open
            title={`Delete ${playlist.name}?`}
            body={deletePlaylistMessage(deleteTracks)}
            confirmLabel="Delete playlist"
            busyLabel="Deleting…"
            busy={deleting}
            onCancel={onCancelDelete}
            onConfirm={onConfirmDelete}
          >
            {canDeleteTracks && totalTracks > 0 ? (
              <div>
                <label className="artist-checkbox-label">
                  <input
                    type="checkbox"
                    checked={deleteTracks}
                    onChange={(event) => onChangeDeleteTracks(event.target.checked)}
                    disabled={deleting}
                    className="artist-checkbox"
                  />
                  <span>Also delete tracks downloaded for this playlist</span>
                </label>
              </div>
            ) : null}
          </ConfirmModal>
        </Suspense>
      ) : null}
    </>
  );
}

function buildPlaylistMetaNode(params: {
  playlist: StaticPlaylist;
  owner: string | null;
  isPublic: boolean;
  sourceSummary: string | null;
  onOpenMembers: () => void;
}) {
  const memberNames = params.playlist.members?.length
    ? [params.owner, ...params.playlist.members.map((member) => member.username)].filter(
        (name): name is string => Boolean(name),
      )
    : null;
  const ownerNode = memberNames ? (
    <button
      key="members"
      type="button"
      className="playlist-detail__members"
      onClick={params.onOpenMembers}
    >
      {nameList.format(memberNames)}
    </button>
  ) : (
    params.owner
  );
  return joinMeta([
    params.sourceSummary && (
      <>
        {params.playlist.importSource?.syncEnabled && <Check aria-hidden="true" />}
        {params.sourceSummary}
      </>
    ),
    (!params.sourceSummary || memberNames || params.isPublic) && ownerNode,
    params.isPublic ? "Public" : null,
  ]);
}

function buildDetailActionMenuItems(params: {
  smartOrganize: LibraryMenuItem | null;
  canManage: boolean;
  playlist: StaticPlaylist;
  publicMenuItem: ReturnType<typeof usePublicPlaylist>["menuItem"];
  importMeta: ReturnType<typeof resolveImportMeta>;
  pluginActions: ReturnType<typeof usePlaylistPluginActions>;
  onEdit: () => void;
  onOpenMembers: () => void;
  syncNow: LibraryMenuItem;
  onUpdateSyncInterval: (hours: number) => void;
  onUpdateKeepRemoved: (keep: boolean) => void;
  onRestoreHistory: () => void;
  onOpenDetach: () => void;
  onOpenDelete: () => void;
  onOpenLeave: () => void;
}) {
  if (!params.canManage) {
    return groupMenuItems(params.pluginActions, [
      {
        id: "leave",
        label: "Leave playlist…",
        icon: LogOut,
        danger: true,
        onSelect: params.onOpenLeave,
      },
    ]);
  }
  return buildManageMenuItems({
    smartOrganize: params.smartOrganize,
    playlist: params.playlist,
    publicMenuItem: params.publicMenuItem,
    isSynced: params.importMeta.isSynced,
    canSync: params.importMeta.canSync,
    syncInterval: params.importMeta.syncInterval,
    keepRemovedTracks: params.importMeta.importSource?.keepRemovedTracks !== false,
    pluginActions: params.pluginActions,
    onEdit: params.onEdit,
    onOpenMembers: params.onOpenMembers,
    syncNow: params.syncNow,
    onUpdateSyncInterval: params.onUpdateSyncInterval,
    onUpdateKeepRemoved: params.onUpdateKeepRemoved,
    onRestoreHistory: params.onRestoreHistory,
    onOpenDetach: params.onOpenDetach,
    onOpenDelete: params.onOpenDelete,
  });
}

function canUserManagePlaylist(
  user: { role?: string; id?: number } | null | undefined,
  ownerUserId: number | null | undefined,
) {
  return user?.role === "admin" || ownerUserId === user?.id;
}

function useSmartOrganize(
  playlist: StaticPlaylist,
  refresh: () => Promise<unknown>,
  fetchStatus: () => Promise<unknown>,
) {
  const { hasFeature } = useAuth();
  const { showSuccess, showError } = useToast();
  const [busy, setBusy] = useState(false);
  const lastEdit = useRef(playlist.updatedAt);
  useEffect(() => {
    if (playlist.smartOrganize && !busy && lastEdit.current !== playlist.updatedAt) void refresh();
    lastEdit.current = playlist.updatedAt;
  }, [busy, playlist.smartOrganize, playlist.updatedAt, refresh]);
  if (
    !hasFeature("smartOrganize") ||
    playlist.smartOrganize == null ||
    playlist.importSource?.syncEnabled
  )
    return null;
  const order = sharedPlaylist["track-order"].$put;
  type Change = Exclude<InferRequestType<typeof order>["json"], { jobIds: string[] }>;
  const save = async (json: Change) => {
    setBusy(true);
    try {
      const result = await parseResponse(
        order({ param: { playlistId: encodeURIComponent(playlist.id) }, json }),
      );
      await Promise.all([refresh(), fetchStatus()]);
      const undo = "undo" in result ? result.undo : undefined;
      if (undo) {
        showSuccess({
          message: "Smart organize is on",
          action: { label: "Undo", onClick: () => save({ smartOrganize: false, undo }) },
          duration: 8000,
        });
      } else if (json.smartOrganize) {
        showSuccess("Smart organize is on");
      } else {
        showSuccess(json.undo ? "Previous order restored" : "Smart organize is off");
      }
    } catch (err) {
      showError(getApiErrorMessage(err, "Could not update Smart organize"));
    } finally {
      setBusy(false);
    }
  };
  return {
    id: "smart-organize",
    label: "Smart organize",
    icon: Sparkles,
    checked: playlist.smartOrganize,
    disabled: busy,
    onSelect: () => save({ smartOrganize: !playlist.smartOrganize }),
  } satisfies LibraryMenuItem;
}

function exportPlaylist(name: string, tracks: Parameters<typeof buildM3u>[1]) {
  const url = URL.createObjectURL(new Blob([buildM3u(name, tracks)], { type: "audio/x-mpegurl" }));
  Object.assign(document.createElement("a"), {
    href: url,
    download: `${name.replace(/[\\/:*?"<>|]/g, "_")}.m3u8`,
  }).click();
  URL.revokeObjectURL(url);
}

function useSharePlaylist(playlist: StaticPlaylist) {
  const share = useShareAction();
  return !GUEST
    ? [
        {
          id: "share",
          label: "Share",
          icon: Share,
          onSelect: () =>
            share(
              { kind: "playlist", playlistId: playlist.id, title: playlist.name },
              playlist.name,
            ),
        },
      ]
    : [];
}

function PlaylistDetail({
  playlist,
  playlistTracks,
  stats,
  staticPlaylists,
  fetchStatus,
}: PlaylistDetailProps) {
  const navigate = useNavigate();
  const { user, hasPermission, hasFeature } = useAuth();
  const [editingRules, setEditingRules] = useState(false);
  const smart = isSmartPlaylist(playlist);
  const { showSuccess, showError } = useToast();
  const { artworkUrlFor } = usePlaylistArtwork();
  const shareActions = useSharePlaylist(playlist);
  const pluginActions = usePlaylistPluginActions(playlist.id);
  const { tracks: savedTracks, loading, error, refresh } = playlistTracks;
  const smartOrganize = useSmartOrganize(playlist, refresh, fetchStatus);
  const hiddenTrackIds = useHiddenPlaylistTracks().get(playlist.id);
  const source = browsePlaylistSource(playlist.importSource);
  const tracks = useMemo(() => {
    const visible = hiddenTrackIds
      ? savedTracks.filter((track) => !hiddenTrackIds.has(track.id))
      : savedTracks;
    return playlist.importSource
      ? withSyncedPreviews(visible, resolveAuthenticatedApiAssetUrl)
      : visible;
  }, [hiddenTrackIds, savedTracks, playlist.importSource]);
  const playbackSource = playlistPlaybackSource(playlist, source);
  const playback = usePlaylistTrackPlayback({
    tracks,
    playbackSource,
    radio: { seed: { playlistId: playlist.id }, label: playlist.name },
  });
  const [editOpen, setEditOpen] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [deleteTracks, setDeleteTracks] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [syncing, setSyncing] = useState(false);
  const [membersOpen, setMembersOpen] = useState(false);
  const [confirmLeave, setConfirmLeave] = useState(false);
  const [leaving, setLeaving] = useState(false);
  const [confirmDetach, setConfirmDetach] = useState(false);
  const [detaching, setDetaching] = useState(false);
  const canManage = canUserManagePlaylist(user, playlist.ownerUserId);
  const canDeleteTracks = hasPermission("deleteTrack") || hasPermission("deleteAlbum");

  const fromPlugin = isPluginPlaylist(playlist);
  const pluginImportLists = useQuery(pluginImportListsQueryOptions(fromPlugin));
  const importMeta = resolveImportMeta(playlist, pluginImportLists.data?.importLists);
  const totalTracks = Math.max(
    0,
    getStaticPlaylistTrackCount(playlist, stats, savedTracks.length) -
      (savedTracks.length - tracks.length),
  );
  const owner = playlist.ownerUsername || user?.username || null;
  const publicPlaylist = usePublicPlaylist(playlist, () => setEditOpen(true));
  const currentUserId = user?.id ?? null;

  const updatePlaylist = async (json: InferRequestType<typeof sharedPlaylist.$put>["json"]) => {
    await parseResponse(
      sharedPlaylist.$put({ param: { playlistId: encodeURIComponent(playlist.id) }, json }),
    );
    await fetchStatus();
  };

  const handleDelete = async () => {
    setDeleting(true);
    try {
      await parseResponse(
        sharedPlaylist.$delete({
          param: { playlistId: encodeURIComponent(playlist.id) },
          query: deleteTracks ? { deleteTracks: "true" } : {},
        }),
      );
      showSuccess(GUEST ? `Deleted ${playlist.name}` : `Removal of ${playlist.name} queued`);
      await fetchStatus();
      navigate("/library/playlists", { replace: true });
    } catch (err) {
      showError(
        getApiErrorText(err, "message") || asApiError(err)?.message || "Failed to delete playlist",
      );
      setDeleting(false);
      setConfirmDelete(false);
      setDeleteTracks(false);
    }
  };

  const handleLeave = async () => {
    if (user?.id == null) return;
    setLeaving(true);
    try {
      await parseResponse(
        sharedPlaylist.members[":userId"].$delete({
          param: { playlistId: encodeURIComponent(playlist.id), userId: String(user.id) },
        }),
      );
      showSuccess(`Left ${playlist.name}`);
      await fetchStatus();
      navigate("/library/playlists", { replace: true });
    } catch (err) {
      showError(getApiErrorMessage(err, "Couldn't leave the playlist"));
      setLeaving(false);
      setConfirmLeave(false);
    }
  };

  const handleSync = async () => {
    if (syncing) return;
    setSyncing(true);
    try {
      const result = await parseResponse(
        sharedPlaylist.sync.$post(
          { param: { playlistId: encodeURIComponent(playlist.id) } },
          { fetch: syncFetch },
        ),
      );
      if (smart) {
        showSuccess("Smart playlist refreshed");
      } else if (!("tracksQueued" in result)) {
        showSuccess("Playlist is already up to date");
      } else {
        const queued = result.tracksQueued;
        showSuccess(
          queued > 0
            ? `Synced ${queued} new track${queued === 1 ? "" : "s"} from ${importMeta.providerLabel}`
            : `${importMeta.providerLabel} playlist synced`,
        );
      }
      await fetchStatus();
      await refresh();
    } catch (err) {
      showError(getApiErrorMessage(err, "Failed to sync playlist"));
    } finally {
      setSyncing(false);
    }
  };

  const saveSetting = async (
    action: () => Promise<void>,
    successMessage: string,
    fallbackMessage: string,
  ) => {
    try {
      await action();
      showSuccess(successMessage);
    } catch (err) {
      showError(getApiErrorMessage(err, fallbackMessage));
    }
  };

  const handleDetach = async () => {
    setDetaching(true);
    try {
      await updatePlaylist({ importSource: null });
      showSuccess("Stopped syncing. You can now edit this playlist.");
      setConfirmDetach(false);
    } catch (err) {
      showError(getApiErrorMessage(err, "Failed to stop syncing"));
    } finally {
      setDetaching(false);
    }
  };

  const updateSyncInterval = (hours: number) =>
    saveSetting(
      () => updatePlaylist({ importSource: { syncIntervalHours: hours, syncEnabled: true } }),
      "Sync schedule updated",
      "Failed to update sync schedule",
    );

  const updateKeepRemoved = (keepRemovedTracks: boolean) =>
    saveSetting(
      () => updatePlaylist({ importSource: { keepRemovedTracks } }),
      keepRemovedTracks
        ? "Tracks removed on sync will stay in the library"
        : "Tracks removed on sync will be deleted when unshared",
      "Failed to update removed-track setting",
    );

  const exportItem = {
    id: "export",
    label: "Export as M3U",
    icon: Download,
    disabled: tracks.length === 0,
    onSelect: () => exportPlaylist(playlist.name, tracks),
  };
  const menuItems = buildDetailActionMenuItems({
    smartOrganize,
    canManage,
    playlist,
    publicMenuItem: publicPlaylist.menuItem,
    importMeta,
    pluginActions,
    onEdit: () => setEditOpen(true),
    onOpenMembers: () => setMembersOpen(true),
    syncNow: {
      id: "sync-now",
      label: syncing ? "Syncing…" : "Sync now",
      icon: RefreshCw,
      disabled: syncing,
      onSelect: handleSync,
    },
    onUpdateSyncInterval: (hours) => void updateSyncInterval(hours),
    onUpdateKeepRemoved: (keep) => void updateKeepRemoved(keep),
    onRestoreHistory: () =>
      saveSetting(
        () => updatePlaylist({ recordHistory: true }),
        "Listening history enabled",
        "Failed to enable listening history",
      ),
    onOpenDetach: () => setConfirmDetach(true),
    onOpenDelete: () => {
      setDeleteTracks(false);
      setConfirmDelete(true);
    },
    onOpenLeave: () => setConfirmLeave(true),
  });

  const artworkUrl = artworkUrlFor(playlist.id);

  return (
    <CollectionPage tintSrc={artworkUrl} className="playlist-page">
      <PlaylistHeader
        cover={
          <PlaylistDetailCover
            playlist={playlist}
            artworkUrl={artworkUrl}
            canManage={canManage}
            onEdit={() => setEditOpen(true)}
          />
        }
        title={playlist.name}
        description={playlist.description}
        source={buildPlaylistMetaNode({
          playlist,
          owner,
          isPublic: publicPlaylist.isPublic,
          sourceSummary: importMeta.sourceSummary,
          onOpenMembers: () => setMembersOpen(true),
        })}
        trackTotal={totalTracks}
        playback={playback}
        items={[
          ...shareActions,
          exportItem,
          ...smartActions(
            playlist,
            currentUserId,
            hasFeature("smartPlaylists"),
            () => setEditingRules(true),
            syncing,
            handleSync,
          ),
          ...menuItems,
        ]}
      >
        {source && (
          <CatalogFavoriteButton
            item={{ kind: "playlist", ...source, name: playlist.name, trackCount: totalTracks }}
          />
        )}
      </PlaylistHeader>
      <PlaylistTracks
        entry={playlist}
        kind="shared"
        playlistCounts={playback.counts}
        tracks={tracks}
        loading={loading}
        error={error}
        refresh={refresh}
        staticPlaylists={staticPlaylists}
        fetchStatus={fetchStatus}
        emptyMessage={emptyPlaylistText(playlist)}
        playbackSource={playbackSource}
      />
      {importMeta.recommendTracks ? (
        <PlaylistRecommendedSection
          playlist={playlist}
          existingTracks={tracks}
          onTrackAdded={async () => {
            await Promise.all([refresh(), fetchStatus()]);
          }}
        />
      ) : null}
      <PluginContextualSections placement="playlist" target={{ playlistId: playlist.id }} />
      {editingRules && (
        <Suspense fallback={null}>
          <SmartPlaylistEditor
            playlist={playlist}
            onClose={() => setEditingRules(false)}
            onSaved={() => {
              void fetchStatus();
              void refresh();
            }}
          />
        </Suspense>
      )}
      <PlaylistDetailModals
        playlist={playlist}
        userId={currentUserId}
        owner={owner}
        canManage={canManage}
        canDeleteTracks={allowFileRemoval(playlist, canDeleteTracks)}
        totalTracks={totalTracks}
        editOpen={editOpen}
        membersOpen={membersOpen}
        confirmLeave={confirmLeave}
        leaving={leaving}
        confirmDetach={confirmDetach}
        detaching={detaching}
        providerLabel={importMeta.providerLabel}
        confirmDelete={confirmDelete}
        deleteTracks={deleteTracks}
        deleting={deleting}
        publicModal={publicPlaylist.modal}
        onCloseEdit={() => setEditOpen(false)}
        onSaveDetails={updatePlaylist}
        onChanged={fetchStatus}
        onOpenLeaveFromMembers={() => {
          setMembersOpen(false);
          setConfirmLeave(true);
        }}
        onCloseMembers={() => setMembersOpen(false)}
        onCancelLeave={() => setConfirmLeave(false)}
        onConfirmLeave={() => void handleLeave()}
        onCancelDetach={() => setConfirmDetach(false)}
        onConfirmDetach={() => void handleDetach()}
        onCancelDelete={() => {
          setConfirmDelete(false);
          setDeleteTracks(false);
        }}
        onConfirmDelete={() => void handleDelete()}
        onChangeDeleteTracks={setDeleteTracks}
      />
    </CollectionPage>
  );
}

const isSmartPlaylist = (playlist: StaticPlaylist) => playlist.importSource?.provider === "smart";
const isPluginPlaylist = (playlist: StaticPlaylist) =>
  playlist.importSource?.provider.startsWith("plugin:") === true;
const emptyPlaylistText = (playlist: StaticPlaylist) =>
  isSmartPlaylist(playlist) ? "No tracks match your rules yet." : "No tracks yet.";
const allowFileRemoval = (playlist: StaticPlaylist, allowed: boolean) =>
  !isSmartPlaylist(playlist) && allowed;
function smartActions(
  playlist: StaticPlaylist,
  userId: number | null,
  enabled: boolean,
  edit: () => void,
  syncing: boolean,
  sync: () => void,
): LibraryMenuItem[] {
  if (!enabled || !isSmartPlaylist(playlist) || playlist.ownerUserId !== userId) return [];
  return [
    { id: "rules", label: "Edit rules", icon: SlidersHorizontal, onSelect: edit },
    {
      id: "refresh",
      label: syncing ? "Refreshing…" : "Refresh now",
      icon: RefreshCw,
      disabled: syncing,
      onSelect: sync,
    },
  ];
}
