import { usePlaylistArtwork } from "../../hooks/usePlaylistArtwork.ts";
import { lazy, Suspense, useMemo, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Link, useLocation, useNavigate, useParams } from "react-router";
import { Clock, LogOut, Pencil, RefreshCw, Share, Trash2, Users } from "../../components/icons";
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
import { LibraryItemMenu } from "../../components/LibraryItemMenu";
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
          {waiting ? (
            <SkeletonStatus label="Loading playlist" className="native-library-detail">
              <SkeletonCollectionHeader />
              <SkeletonCollectionTracks />
            </SkeletonStatus>
          ) : error && !status ? (
            <div className="native-library-state" role="alert">
              <strong>Playlist unavailable</strong>
              <span>Aurral could not load this playlist.</span>
              <button type="button" className="native-library-state__action" onClick={fetchStatus}>
                Retry
              </button>
            </div>
          ) : (
            <div className="native-library-state">
              <strong>Playlist not found</strong>
              <span>It may have been deleted.</span>
              <Link to="/library/playlists" className="native-library-state__action">
                Back to playlists
              </Link>
            </div>
          )}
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
  const playbackSource = {
    type: "playlist",
    id: playlist.id,
    label: playlist.name || "Playlist",
    recordHistory: playlist.recordHistory !== false,
  };
  const playback = usePlaylistTrackPlayback({ tracks, playbackSource });
  const [editOpen, setEditOpen] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [deleteTracks, setDeleteTracks] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [syncing, setSyncing] = useState(false);
  const [membersOpen, setMembersOpen] = useState(false);
  const [confirmLeave, setConfirmLeave] = useState(false);
  const [leaving, setLeaving] = useState(false);
  const canManage = user?.role === "admin" || playlist.ownerUserId === user?.id;
  const canDeleteTracks = hasPermission("deleteTrack") || hasPermission("deleteAlbum");

  const importSource = playlist.importSource || null;
  const fromPlugin = importSource?.provider.startsWith("plugin:") === true;
  const pluginImportLists = useQuery(pluginImportListsQueryOptions(fromPlugin));
  const pluginSyncs =
    pluginImportLists.data?.importLists.find(
      (entry) => `plugin:${entry.pluginId}` === importSource?.provider,
    )?.sync !== false;
  const isSyncable = fromPlugin ? pluginSyncs : isNativeImportProvider(importSource?.provider);
  const canSync = isSyncable && !playlist.members?.length;
  const providerLabel = fromPlugin
    ? playlist.sourceName || "a plugin"
    : isSyncable
      ? getImportedProviderLabel(importSource!.provider)
      : "";
  const totalTracks = Math.max(
    0,
    getStaticPlaylistTrackCount(playlist, stats, savedTracks.length) -
      (savedTracks.length - tracks.length),
  );
  const trackLabel =
    showTrackAvailability && !loading && !error ? (
      <PlaylistTrackCount available={countAvailableTracks(tracks)} total={totalTracks} />
    ) : (
      formatTrackTotal(totalTracks)
    );
  const owner = playlist.ownerUsername || user?.username || null;
  const syncInterval = importSource?.syncIntervalHours ?? 0;
  const publicPlaylist = usePublicPlaylist(playlist, () => setEditOpen(true));
  const metaParts = [publicPlaylist.isPublic ? "Public" : null, trackLabel];
  if (isSyncable || fromPlugin) {
    metaParts.push(
      importSource?.syncEnabled === true
        ? `Synced from ${providerLabel}`
        : importSource?.provider === "aurral-community" && importSource.lastSyncError
          ? "No longer public"
          : `Imported from ${providerLabel}`,
    );
  }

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
      const result = await parseResponse(
        sharedPlaylist.$delete({
          param: { playlistId: encodeURIComponent(playlist.id) },
          query: deleteTracks ? { deleteTracks: "true" } : {},
        }),
      );
      showSuccess(
        result?.queued ? `Removal of ${playlist.name} queued` : `Deleted ${playlist.name}`,
      );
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

  const memberNames = playlist.members?.length
    ? [owner, ...playlist.members.map((member) => member.username)].filter((name): name is string =>
        Boolean(name),
      )
    : null;
  const meta = joinMeta([
    memberNames ? (
      <button
        key="members"
        type="button"
        className="playlist-detail__members"
        onClick={() => setMembersOpen(true)}
      >
        {nameList.format(memberNames)}
      </button>
    ) : (
      owner
    ),
    ...metaParts,
  ]);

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
            ? `Synced ${queued} new track${queued === 1 ? "" : "s"} from ${providerLabel}`
            : `${providerLabel} playlist synced`,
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

  const updateSyncInterval = (hours: number) =>
    saveSetting(
      async () => {
        await updatePlaylist({
          importSource: { syncIntervalHours: hours, syncEnabled: hours > 0 },
        });
        await fetchStatus();
      },
      hours > 0 ? "Sync schedule updated" : "Auto-sync turned off",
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

  const menuItems = canManage
    ? [
        ...(publicPlaylist.menuItem ? [publicPlaylist.menuItem] : []),
        {
          id: "edit",
          label: "Edit details",
          icon: Pencil,
          onSelect: () => setEditOpen(true),
        },
        {
          id: "collaborators",
          label: "Collaborators",
          icon: Users,
          onSelect: () => setMembersOpen(true),
        },
        ...(canSync
          ? [
              {
                id: "auto-sync",
                label: "Auto-sync",
                icon: Clock,
                separatorBefore: true,
                submenuItems: SYNC_INTERVAL_OPTIONS.map((option) =>
                  choiceMenuItem({
                    id: `sync-${option.value}`,
                    label: option.label,
                    checked: syncInterval === option.value,
                    onSelect: () => updateSyncInterval(option.value),
                  }),
                ),
              },
              optionMenuItem({
                id: "keep-removed",
                label: "Keep tracks removed on sync",
                checked: importSource?.keepRemovedTracks !== false,
                onSelect: () => updateKeepRemoved(importSource?.keepRemovedTracks === false),
              }),
            ]
          : []),
        optionMenuItem({
          id: "scrobble",
          label: "Scrobble tracks",
          checked: playlist.recordHistory !== false,
          separatorBefore: !canSync,
          onSelect: () => updateRecordHistory(playlist.recordHistory === false),
        }),
        optionMenuItem({
          id: "availability",
          label: "Show track availability",
          checked: showTrackAvailability,
          onSelect: () => updateTrackAvailability(!showTrackAvailability),
        }),
        ...pluginActions,
        {
          id: "delete",
          label: "Delete playlist",
          icon: Trash2,
          danger: true,
          separatorBefore: true,
          onSelect: () => {
            setDeleteTracks(false);
            setConfirmDelete(true);
          },
        },
      ]
    : [
        ...pluginActions,
        {
          id: "leave",
          label: "Leave playlist",
          icon: LogOut,
          danger: true,
          separatorBefore: true,
          onSelect: () => setConfirmLeave(true),
        },
      ];

  return (
    <CollectionPage tintSrc={artworkUrlFor(playlist.id)} className="playlist-page">
      <CollectionHeader
        cover={
          canManage ? (
            <button
              type="button"
              className="playlist-detail__cover"
              onClick={() => setEditOpen(true)}
              aria-label={`Edit ${playlist.name} details`}
            >
              <PlaylistArtworkThumb
                sizes="18rem"
                artworkUrl={artworkUrlFor(playlist.id)}
                name={playlist.name}
              />
            </button>
          ) : (
            <span className="playlist-detail__cover">
              <PlaylistArtworkThumb
                sizes="18rem"
                artworkUrl={artworkUrlFor(playlist.id)}
                name={playlist.name}
              />
            </span>
          )
        }
        corner={
          canSync && canManage ? (
            <TooltipButton
              className="native-library-icon-button"
              label={syncing ? "Syncing…" : "Sync now"}
              onClick={() => !syncing && handleSync()}
              aria-disabled={syncing}
            >
              {syncing ? <DotLoader size="sm" label={null} /> : <RefreshCw aria-hidden="true" />}
            </TooltipButton>
          ) : null
        }
        title={playlist.name}
        meta={meta}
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
        recordHistory={playlist.recordHistory !== false}
      />

      {publicPlaylist.modal}
      {editOpen ? (
        <Suspense fallback={null}>
          <PlaylistEditModal
            entry={playlist}
            title="Edit playlist"
            onClose={() => setEditOpen(false)}
            onRename={handleRename}
          />
        </Suspense>
      ) : null}
      {membersOpen ? (
        <Suspense fallback={null}>
          <PlaylistMembersModal
            playlist={playlist}
            userId={user?.id ?? null}
            canManage={canManage}
            onChanged={fetchStatus}
            onLeave={() => {
              setMembersOpen(false);
              setConfirmLeave(true);
            }}
            onClose={() => setMembersOpen(false)}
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
            onCancel={() => setConfirmLeave(false)}
            onConfirm={handleLeave}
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
            onCancel={() => {
              setConfirmDelete(false);
              setDeleteTracks(false);
            }}
            onConfirm={handleDelete}
          >
            {canDeleteTracks && totalTracks > 0 ? (
              <div>
                <label className="artist-checkbox-label">
                  <input
                    type="checkbox"
                    checked={deleteTracks}
                    onChange={(event) => setDeleteTracks(event.target.checked)}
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
    </CollectionPage>
  );
}
