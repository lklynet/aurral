import { usePlaylistArtwork } from "../../hooks/usePlaylistArtwork.ts";
import { lazy, Suspense, useMemo, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Link, useLocation, useNavigate, useParams } from "react-router";
import {
  Clock,
  LogOut,
  Pencil,
  RefreshCw,
  Share,
  SlidersHorizontal,
  Trash2,
  Unlink,
  Users,
} from "../../components/icons";
import { useShareAction } from "../../hooks/useShareAction.ts";
import { DotLoader } from "../../components/DotLoader";
import {
  SkeletonCollectionHeader,
  SkeletonCollectionTracks,
  SkeletonStatus,
} from "../../components/Skeletons";
import {
  CollectionHeader,
  CollectionPage,
  CollectionPlayButtons,
} from "../../components/CollectionHeader";
import { groupMenuItems, LibraryItemMenu } from "../../components/LibraryItemMenu";
import { usePlaylistPluginActions } from "../../hooks/usePluginActions.ts";
import TooltipButton from "../../components/TooltipButton";
import { useAuth } from "../../contexts/AuthContext";
import { useToast } from "../../contexts/ToastContext";
import { useDocumentTitle } from "../../hooks/useDocumentTitle";
import { queryClient, queryKeys } from "../../queryClient.ts";
import { pluginImportListsQueryOptions } from "../../utils/playlistQueryOptions.ts";
import { parseResponse, type InferRequestType } from "hono/client";
import { staticPlaylistsClient } from "../../utils/api/clients/staticPlaylists.ts";
import { getApiErrorMessage } from "../../utils/api/errors.ts";
import { PlaylistArtworkThumb } from "../../components/PlaylistArtworkThumb.tsx";
import { getStaticPlaylistTrackCount } from "../../utils/playlistStats";
import { PlaylistTracks } from "./PlaylistTracks.tsx";
import { PlaylistRecommendedSection } from "./PlaylistRecommendedSection.tsx";

const ConfirmModal = lazy(() =>
  import("../../components/ConfirmModal.tsx").then((m) => ({ default: m.ConfirmModal })),
);
const PlaylistEditModal = lazy(() =>
  import("./PlaylistEditModal.tsx").then((m) => ({ default: m.PlaylistEditModal })),
);
const PlaylistMembersModal = lazy(() =>
  import("./PlaylistMembersModal.tsx").then((m) => ({ default: m.PlaylistMembersModal })),
);
import { joinMeta, PlaylistTrackCount } from "./components/PlaylistTrackCount.tsx";
import { usePlaylistTrackPlayback } from "./components/playlistTrackComponents.tsx";
import {
  SYNC_INTERVAL_OPTIONS,
  formatTrackTotal,
  getImportedProviderLabel,
  choiceMenuItem,
  optionMenuItem,
  usePlaylistTracks,
} from "./playlistPageUtils";
import { countAvailableTracks } from "../../utils/trackAvailability.ts";
import { usePlaylistStatus } from "./usePlaylistStatus";
import { usePublicPlaylist } from "./usePublicPlaylist.tsx";
import { useHiddenPlaylistTracks } from "../../contexts/PlaylistBulkActions.ts";
import type { PlaylistStats, PlaylistStatus, StaticPlaylist } from "../../utils/playlistStats.ts";
import { apiFetchWithin, asApiError } from "../../utils/api/core.ts";
import { getApiErrorText } from "../../utils/api/errors.ts";
import { routeStateOf } from "../../navigation/routeState.ts";
import { isNativeImportProvider } from "../../../../lib/importProviders.ts";

interface PlaylistDetailProps {
  playlist: StaticPlaylist;
  stats: PlaylistStats;
  staticPlaylists: StaticPlaylist[];
  fetchStatus: () => Promise<unknown>;
}

const sharedPlaylist = staticPlaylistsClient["static-playlists"][":playlistId"];
const nameList = new Intl.ListFormat("en", { style: "long", type: "conjunction" });
const syncFetch = apiFetchWithin(5 * 60 * 1000);

function updateCachedPlaylist(playlistId: string, changes: Partial<StaticPlaylist>) {
  queryClient.setQueryData<PlaylistStatus>(queryKeys.playlistStatus, (current) =>
    current
      ? {
          ...current,
          staticPlaylists: current.staticPlaylists.map((playlist) =>
            playlist.id === playlistId ? { ...playlist, ...changes } : playlist,
          ),
        }
      : current,
  );
}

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
  const { status, loading, error, fetchStatus, getPlaylistStats, staticPlaylists } =
    usePlaylistStatus();
  const playlist = staticPlaylists.find((entry) => entry.id === playlistId) || null;
  usePlaylistTracks(playlistId, {
    pollAvailability: playlist?.showTrackAvailability === true,
  });
  useDocumentTitle(playlist?.name || "Playlist");

  if (!playlist) {
    const waiting = (loading && !status) || Boolean(routeStateOf(location.state).created);
    return (
      <div className="library-page native-library-page playlist-page">
        <div className="native-library-content">
          <PlaylistMissingState
            waiting={waiting}
            status={status}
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
    canSync,
    providerLabel,
    sourceSummary: resolveImportSourceSummary(importSource, isSynced, providerLabel),
    syncInterval: importSource?.syncIntervalHours ?? 0,
  };
}

function buildManageMenuItems(params: {
  playlist: StaticPlaylist;
  publicMenuItem: ReturnType<typeof usePublicPlaylist>["menuItem"];
  isSynced: boolean;
  canSync: boolean;
  syncInterval: number;
  keepRemovedTracks: boolean;
  showTrackAvailability: boolean;
  pluginActions: ReturnType<typeof usePlaylistPluginActions>;
  onEdit: () => void;
  onOpenMembers: () => void;
  onUpdateSyncInterval: (hours: number) => void;
  onUpdateKeepRemoved: (keep: boolean) => void;
  onOpenDetach: () => void;
  onUpdateRecordHistory: (enabled: boolean) => void;
  onUpdateTrackAvailability: (enabled: boolean) => void;
  onOpenDelete: () => void;
}) {
  const scheduleOptions = SYNC_INTERVAL_OPTIONS.filter((option) => option.value > 0);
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
      optionMenuItem({
        id: "scrobble",
        label: "Scrobble tracks",
        checked: params.playlist.recordHistory !== false,
        onSelect: () => params.onUpdateRecordHistory(params.playlist.recordHistory === false),
      }),
      optionMenuItem({
        id: "availability",
        label: "Show track availability",
        checked: params.showTrackAvailability,
        onSelect: () => params.onUpdateTrackAvailability(!params.showTrackAvailability),
      }),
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
      params.publicMenuItem,
      { id: "edit", label: "Edit details", icon: Pencil, onSelect: params.onEdit },
      !params.isSynced
        ? {
            id: "collaborators",
            label: "Collaborators",
            icon: Users,
            onSelect: params.onOpenMembers,
          }
        : null,
    ],
    [
      autoSyncItem,
      {
        id: "manage",
        label: "Manage",
        icon: SlidersHorizontal,
        submenuItems: manageItems,
      },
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
  onRename,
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
  onRename: (name: string) => Promise<void>;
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
            onRename={onRename}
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
            body={
              deleteTracks
                ? "Removes this playlist and deletes tracks downloaded for it. Tracks already in your Library, starred, or in other playlists stay."
                : "Its tracks stay in your Library."
            }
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
                  <div>
                    <span className="artist-card-title">Also delete downloaded tracks</span>
                    <p className="artist-modal__subcopy">
                      Removes files downloaded for this playlist that aren&apos;t starred or in
                      other playlists.
                    </p>
                  </div>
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
  trackLabel: ReturnType<typeof formatTrackTotal> | ReturnType<typeof PlaylistTrackCount>;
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
    ownerNode,
    params.isPublic ? "Public" : null,
    params.trackLabel,
    params.sourceSummary,
  ]);
}

function PlaylistSyncCorner({
  canSync,
  canManage,
  syncing,
  onSync,
}: {
  canSync: boolean;
  canManage: boolean;
  syncing: boolean;
  onSync: () => void;
}) {
  if (!canSync || !canManage) return null;
  return (
    <TooltipButton
      className="native-library-icon-button"
      label={syncing ? "Syncing…" : "Sync now"}
      onClick={() => !syncing && onSync()}
      aria-disabled={syncing}
    >
      {syncing ? <DotLoader size="sm" label={null} /> : <RefreshCw aria-hidden="true" />}
    </TooltipButton>
  );
}

function resolveTrackLabel(params: {
  showTrackAvailability: boolean;
  loading: boolean;
  error: string;
  tracks: ReturnType<typeof usePlaylistTracks>["tracks"];
  totalTracks: number;
}) {
  if (params.showTrackAvailability && !params.loading && !params.error) {
    return (
      <PlaylistTrackCount
        available={countAvailableTracks(params.tracks)}
        total={params.totalTracks}
      />
    );
  }
  return formatTrackTotal(params.totalTracks);
}

function buildDetailActionMenuItems(params: {
  canManage: boolean;
  playlist: StaticPlaylist;
  publicMenuItem: ReturnType<typeof usePublicPlaylist>["menuItem"];
  importMeta: ReturnType<typeof resolveImportMeta>;
  showTrackAvailability: boolean;
  pluginActions: ReturnType<typeof usePlaylistPluginActions>;
  onEdit: () => void;
  onOpenMembers: () => void;
  onUpdateSyncInterval: (hours: number) => void;
  onUpdateKeepRemoved: (keep: boolean) => void;
  onOpenDetach: () => void;
  onUpdateRecordHistory: (enabled: boolean) => void;
  onUpdateTrackAvailability: (enabled: boolean) => void;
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
    playlist: params.playlist,
    publicMenuItem: params.publicMenuItem,
    isSynced: params.importMeta.isSynced,
    canSync: params.importMeta.canSync,
    syncInterval: params.importMeta.syncInterval,
    keepRemovedTracks: params.importMeta.importSource?.keepRemovedTracks !== false,
    showTrackAvailability: params.showTrackAvailability,
    pluginActions: params.pluginActions,
    onEdit: params.onEdit,
    onOpenMembers: params.onOpenMembers,
    onUpdateSyncInterval: params.onUpdateSyncInterval,
    onUpdateKeepRemoved: params.onUpdateKeepRemoved,
    onOpenDetach: params.onOpenDetach,
    onUpdateRecordHistory: params.onUpdateRecordHistory,
    onUpdateTrackAvailability: params.onUpdateTrackAvailability,
    onOpenDelete: params.onOpenDelete,
  });
}

function canUserManagePlaylist(
  user: { role?: string; id?: number } | null | undefined,
  ownerUserId: number | null | undefined,
) {
  return user?.role === "admin" || ownerUserId === user?.id;
}

function PlaylistDetail({ playlist, stats, staticPlaylists, fetchStatus }: PlaylistDetailProps) {
  const navigate = useNavigate();
  const { user, hasPermission } = useAuth();
  const { showSuccess, showError } = useToast();
  const { artworkUrlFor } = usePlaylistArtwork();
  const share = useShareAction();
  const pluginActions = usePlaylistPluginActions(playlist.id);
  const showTrackAvailability = playlist.showTrackAvailability === true;
  const {
    tracks: savedTracks,
    loading,
    error,
    refresh,
  } = usePlaylistTracks(playlist.id, {
    pollAvailability: showTrackAvailability,
  });
  const hiddenTrackIds = useHiddenPlaylistTracks().get(playlist.id);
  const tracks = useMemo(
    () =>
      hiddenTrackIds ? savedTracks.filter((track) => !hiddenTrackIds.has(track.id)) : savedTracks,
    [hiddenTrackIds, savedTracks],
  );
  const recordHistory = playlist.recordHistory !== false;
  const playback = usePlaylistTrackPlayback({
    tracks,
    playbackSource: {
      type: "playlist",
      id: playlist.id,
      label: playlist.name || "Playlist",
      recordHistory,
    },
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

  const fromPlugin = playlist.importSource?.provider.startsWith("plugin:") === true;
  const pluginImportLists = useQuery(pluginImportListsQueryOptions(fromPlugin));
  const importMeta = resolveImportMeta(playlist, pluginImportLists.data?.importLists);
  const totalTracks = Math.max(
    0,
    getStaticPlaylistTrackCount(playlist, stats, savedTracks.length) -
      (savedTracks.length - tracks.length),
  );
  const trackLabel = resolveTrackLabel({
    showTrackAvailability,
    loading,
    error,
    tracks,
    totalTracks,
  });
  const owner = playlist.ownerUsername || user?.username || null;
  const publicPlaylist = usePublicPlaylist(playlist, () => setEditOpen(true));
  const currentUserId = user?.id ?? null;

  const updatePlaylist = (json: InferRequestType<typeof sharedPlaylist.$put>["json"]) =>
    parseResponse(
      sharedPlaylist.$put({ param: { playlistId: encodeURIComponent(playlist.id) }, json }),
    );

  const handleRename = async (name: string) => {
    await updatePlaylist({ name });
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
      showSuccess(`Removal of ${playlist.name} queued`);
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
      if (!("tracksQueued" in result)) {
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
      await fetchStatus();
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
      async () => {
        await updatePlaylist({
          importSource: { syncIntervalHours: hours, syncEnabled: true },
        });
        await fetchStatus();
      },
      "Sync schedule updated",
      "Failed to update sync schedule",
    );

  const updateKeepRemoved = (keepRemovedTracks: boolean) =>
    saveSetting(
      async () => {
        await updatePlaylist({ importSource: { keepRemovedTracks } });
        await fetchStatus();
      },
      keepRemovedTracks
        ? "Tracks removed on sync will stay in the library"
        : "Tracks removed on sync will be deleted when unshared",
      "Failed to update removed-track setting",
    );

  const updateRecordHistory = (enabled: boolean) =>
    saveSetting(
      async () => {
        const result = await parseResponse(
          sharedPlaylist["record-history"].$put({
            param: { playlistId: encodeURIComponent(playlist.id) },
            json: { enabled },
          }),
        );
        updateCachedPlaylist(playlist.id, { recordHistory: result.recordHistory });
        await fetchStatus();
      },
      enabled ? "Scrobbling turned on" : "Scrobbling turned off",
      "Failed to update scrobbling setting",
    );

  const updateTrackAvailability = (enabled: boolean) =>
    saveSetting(
      async () => {
        const result = await parseResponse(
          sharedPlaylist["track-availability"].$put({
            param: { playlistId: encodeURIComponent(playlist.id) },
            json: { enabled },
          }),
        );
        await queryClient.cancelQueries({ queryKey: queryKeys.playlistStatus });
        updateCachedPlaylist(playlist.id, { showTrackAvailability: result.showTrackAvailability });
        if (enabled) await refresh();
      },
      enabled ? "Showing track availability" : "Hiding track availability",
      "Failed to update track availability",
    );

  const menuItems = buildDetailActionMenuItems({
    canManage,
    playlist,
    publicMenuItem: publicPlaylist.menuItem,
    importMeta,
    showTrackAvailability,
    pluginActions,
    onEdit: () => setEditOpen(true),
    onOpenMembers: () => setMembersOpen(true),
    onUpdateSyncInterval: (hours) => void updateSyncInterval(hours),
    onUpdateKeepRemoved: (keep) => void updateKeepRemoved(keep),
    onOpenDetach: () => setConfirmDetach(true),
    onUpdateRecordHistory: (enabled) => void updateRecordHistory(enabled),
    onUpdateTrackAvailability: (enabled) => void updateTrackAvailability(enabled),
    onOpenDelete: () => {
      setDeleteTracks(importMeta.isSynced && canDeleteTracks && totalTracks > 0);
      setConfirmDelete(true);
    },
    onOpenLeave: () => setConfirmLeave(true),
  });

  const artworkUrl = artworkUrlFor(playlist.id);

  return (
    <CollectionPage tintSrc={artworkUrl} className="playlist-page">
      <CollectionHeader
        cover={
          <PlaylistDetailCover
            playlist={playlist}
            artworkUrl={artworkUrl}
            canManage={canManage}
            onEdit={() => setEditOpen(true)}
          />
        }
        corner={
          <PlaylistSyncCorner
            canSync={importMeta.canSync}
            canManage={canManage}
            syncing={syncing}
            onSync={() => void handleSync()}
          />
        }
        title={playlist.name}
        meta={buildPlaylistMetaNode({
          playlist,
          owner,
          isPublic: publicPlaylist.isPublic,
          trackLabel,
          sourceSummary: importMeta.sourceSummary,
          onOpenMembers: () => setMembersOpen(true),
        })}
        actions={
          <>
            <CollectionPlayButtons
              label={playlist.name}
              disabled={playback.disabled}
              isPlaying={playback.isListPlaying}
              isShuffleEnabled={playback.isShuffleEnabled}
              onPlay={playback.handlePlayAll}
              onShuffle={playback.handleShufflePlay}
            />
            <LibraryItemMenu
              label={playlist.name}
              contextMenu={false}
              items={[
                ...playback.queueMenuItems,
                {
                  id: "share",
                  label: "Share playlist",
                  icon: Share,
                  separatorBefore: true,
                  onSelect: () =>
                    share(
                      { kind: "playlist", playlistId: playlist.id, title: playlist.name },
                      playlist.name,
                    ),
                },
                ...menuItems,
              ]}
            />
          </>
        }
      />
      <PlaylistTracks
        entry={playlist}
        kind="shared"
        tracks={tracks}
        loading={loading}
        error={error}
        refresh={refresh}
        staticPlaylists={staticPlaylists}
        fetchStatus={fetchStatus}
        emptyMessage="No tracks yet."
        showTrackAvailability={showTrackAvailability}
        recordHistory={recordHistory}
      />
      {!importMeta.isSynced ? (
        <PlaylistRecommendedSection
          playlist={playlist}
          existingTracks={tracks}
          onTrackAdded={async () => {
            await Promise.all([refresh(), fetchStatus()]);
          }}
        />
      ) : null}
      <PlaylistDetailModals
        playlist={playlist}
        userId={currentUserId}
        owner={owner}
        canManage={canManage}
        canDeleteTracks={canDeleteTracks}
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
        onRename={handleRename}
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
