import { usePlaylistArtwork } from "../../hooks/usePlaylistArtwork.ts";
import { flowPath } from "../../navigation/playlistPaths";
import { lazy, Suspense, useEffect, useRef, useState } from "react";
import { Link, useLocation, useNavigate, useParams } from "react-router";
import {
  Ban,
  ClipboardCopy,
  Download,
  FilePlus2,
  Pencil,
  RefreshCw,
  SlidersHorizontal,
  Trash2,
} from "../../components/icons";
import { DotLoader } from "../../components/DotLoader";
import {
  SkeletonCollectionHeader,
  SkeletonCollectionTracks,
  SkeletonStatus,
  SkeletonTrackList,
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
import { parseResponse } from "hono/client";
import { flowsClient } from "../../utils/api/clients/flows.ts";
import { getApiErrorMessage } from "../../utils/api/errors.ts";
import { PlaylistArtworkThumb } from "../../components/PlaylistArtworkThumb.tsx";
import { useFlowEnabled } from "./FlowEnabledSwitch.tsx";
import { formatAlbumDuration } from "../library/libraryShared.tsx";
import { describeFlowRecipe, formatFlowFreshness, formatFlowSchedule } from "./flowPageUtils";
import { PlaylistTracks } from "./PlaylistTracks.tsx";
import { joinMeta, PlaylistTrackCount } from "./components/PlaylistTrackCount.tsx";
import { usePlaylistTrackPlayback } from "./components/playlistTrackComponents.tsx";
import { formatTrackTotal, getFlowActivity, usePlaylistTracks } from "./playlistPageUtils";
import { usePlaylistStatus } from "./usePlaylistStatus";
import type { Flow } from "../../utils/playlistStats.ts";
import { asApiError } from "../../utils/api/core.ts";
import { copyText } from "../../utils/shareLink.ts";
import { routeStateOf } from "../../navigation/routeState.ts";
import { normalizeNameKey, reserveUniqueName } from "../../utils/staticPlaylists.ts";
import { serverUrl } from "../../utils/server.ts";

const FlowEditor = lazy(() => import("./FlowEditor.tsx"));
const ConfirmModal = lazy(() =>
  import("../../components/ConfirmModal.tsx").then((m) => ({ default: m.ConfirmModal })),
);

function FlowMissingState({
  loading,
  status,
  error,
  fetchStatus,
}: {
  loading: boolean;
  status: unknown;
  error: unknown;
  fetchStatus: () => void;
}) {
  if (loading && !status) {
    return (
      <SkeletonStatus label="Loading flow" className="native-library-detail">
        <SkeletonCollectionHeader icons={3} />
        <SkeletonCollectionTracks toolbar={false} />
      </SkeletonStatus>
    );
  }
  if (error && !status) {
    return (
      <div className="native-library-state" role="alert">
        <strong>Couldn&apos;t load this flow</strong>
        <span>Aurral didn&apos;t answer. Check that the server is running.</span>
        <button type="button" className="native-library-state__action" onClick={fetchStatus}>
          Try again
        </button>
      </div>
    );
  }
  return (
    <div className="native-library-state">
      <strong>Flow not found</strong>
      <span>It may have been deleted.</span>
      <Link to="/flows" className="native-library-state__action">
        Back to flows
      </Link>
    </div>
  );
}

export default function FlowDetailPage() {
  const { flowId } = useParams();
  const { confirmedStatus, loading, error, fetchStatus, flows } = usePlaylistStatus();
  const flow = flows.find((entry) => entry.id === flowId) || null;
  usePlaylistTracks(flowId);
  useDocumentTitle(flow?.name || "Flow");

  if (!flow) {
    return (
      <div className="library-page native-library-page playlist-page">
        <div className="native-library-content">
          <FlowMissingState
            loading={loading}
            status={confirmedStatus}
            error={error}
            fetchStatus={fetchStatus}
          />
        </div>
      </div>
    );
  }

  return <FlowDetail key={flow.id} flow={flow} />;
}

function getBuildingFlowLabel(hasLastRunAt: boolean) {
  return hasLastRunAt ? "Building a new mix…" : "Building your first mix…";
}

function FlowStatusBanner({
  enabled,
  building,
  refreshing,
  hasLastRunAt,
  activityMessage,
}: {
  enabled: boolean;
  building: boolean;
  refreshing: boolean;
  hasLastRunAt: boolean;
  activityMessage: string | undefined;
}) {
  if (!enabled) {
    return (
      <p className="native-library-detail__meta playlist-detail__activity">
        Off. Turn it on to build a new mix.
      </p>
    );
  }
  if (!building && !refreshing) return null;
  const label = building ? getBuildingFlowLabel(hasLastRunAt) : activityMessage;
  return (
    <p className="native-library-detail__meta playlist-detail__activity" role="status">
      <RefreshCw aria-hidden="true" />
      {label}
    </p>
  );
}

function FlowTracksBody({
  flow,
  tracks,
  loading,
  error,
  building,
  refresh,
  staticPlaylists,
  fetchStatus,
  onEdit,
}: {
  flow: Flow;
  tracks: ReturnType<typeof usePlaylistTracks>["tracks"];
  loading: boolean;
  error: string;
  building: boolean;
  refresh: () => Promise<void>;
  staticPlaylists: ReturnType<typeof usePlaylistStatus>["staticPlaylists"];
  fetchStatus: () => Promise<unknown>;
  onEdit: () => void;
}) {
  if (!loading && !error && tracks.length === 0) {
    if (building) {
      return (
        <SkeletonStatus label="Building your first mix">
          <SkeletonTrackList count={4} />
        </SkeletonStatus>
      );
    }
    return (
      <div className="native-library-state">
        <strong>This refresh found no tracks</strong>
        <span>Try fewer tags, a wider year range, or another source.</span>
        <button type="button" className="native-library-state__action" onClick={onEdit}>
          Edit flow
        </button>
      </div>
    );
  }
  return (
    <PlaylistTracks
      entry={flow}
      kind="flow"
      tracks={tracks}
      loading={loading}
      error={error}
      refresh={refresh}
      staticPlaylists={staticPlaylists}
      fetchStatus={fetchStatus}
      playbackSource={buildFlowPlaybackSource(flow)}
    />
  );
}

function isFlowBuilding(params: {
  enabled: boolean;
  tracksLength: number;
  refreshing: boolean;
  awaitingRun: boolean;
  lastRunAt: Flow["lastRunAt"];
  statusTrackCount: number;
  queueProcessing: boolean;
}) {
  if (!params.enabled || params.tracksLength > 0) return false;
  return [
    params.refreshing,
    params.awaitingRun,
    !params.lastRunAt,
    params.statusTrackCount > 0,
    params.queueProcessing,
  ].some(Boolean);
}

function buildFlowFacts(params: {
  flow: Flow;
  enabled: boolean;
  owner: string | null;
  tracks: ReturnType<typeof usePlaylistTracks>["tracks"];
  counts: ReturnType<typeof usePlaylistTrackPlayback>["counts"];
  countdownNow: number;
}) {
  if (!params.enabled) return [params.owner];
  const duration =
    params.counts.full === params.tracks.length &&
    formatAlbumDuration(
      params.tracks.reduce((total, track) => total + Number(track.durationMs || 0), 0),
    );
  const countNode =
    params.tracks.length > 0 ? (
      <>
        <PlaylistTrackCount counts={params.counts} />
        {duration ? `, ${duration}` : null}
      </>
    ) : null;
  return [
    params.owner,
    formatFlowFreshness(params.flow.lastRunAt, params.countdownNow),
    countNode,
    formatFlowSchedule(params.flow.scheduleDays, params.flow.scheduleTime),
  ];
}

function buildFlowMenuItems(params: {
  enabled: boolean;
  hasTracks: boolean;
  savedCount: number;
  doneCount: number;
  onOffPending: boolean;
  tasteItem: ReturnType<typeof usePlaylistTrackPlayback>["tasteItem"];
  queueMenuItems: ReturnType<typeof usePlaylistTrackPlayback>["queueMenuItems"];
  pluginActions: ReturnType<typeof usePlaylistPluginActions>;
  onDownloadSaved: () => void;
  onConvertToStatic: () => void;
  canDownload: boolean;
  canSave: boolean;
  onCopyLidarrUrl: () => void;
  onTurnOff: () => void;
  onDelete: () => void;
}) {
  const showQueue = params.enabled || params.hasTracks;
  const manageItems = groupMenuItems([
    {
      id: "lidarr-url",
      label: "Copy Lidarr import URL",
      icon: ClipboardCopy,
      onSelect: params.onCopyLidarrUrl,
    },
    params.enabled
      ? {
          id: "turn-off",
          label: "Turn off",
          icon: Ban,
          disabled: params.onOffPending,
          onSelect: params.onTurnOff,
        }
      : null,
  ]);
  return groupMenuItems(
    showQueue ? params.queueMenuItems : [],
    [
      params.tasteItem,
      params.canDownload && params.savedCount > 0
        ? {
            id: "download",
            label: `Download ${formatTrackTotal(params.savedCount)}`,
            icon: Download,
            onSelect: params.onDownloadSaved,
          }
        : null,
      params.canSave && {
        id: "convert",
        label: "Save as playlist",
        icon: FilePlus2,
        disabled: params.doneCount === 0,
        onSelect: params.onConvertToStatic,
      },
    ],
    [
      {
        id: "manage",
        label: "Manage",
        icon: SlidersHorizontal,
        submenuItems: manageItems,
      },
      ...params.pluginActions,
      {
        id: "delete",
        label: "Delete flow…",
        icon: Trash2,
        danger: true,
        onSelect: params.onDelete,
      },
    ],
  );
}

function FlowHeaderActions({
  flowName,
  enabled,
  playback,
  canRefresh,
  running,
  onOffPending,
  menuItems,
  onRunNow,
  onTurnOn,
  onEdit,
}: {
  flowName: string;
  enabled: boolean;
  playback: ReturnType<typeof usePlaylistTrackPlayback>;
  canRefresh: boolean;
  running: boolean;
  onOffPending: boolean;
  menuItems: ReturnType<typeof buildFlowMenuItems>;
  onRunNow: () => void;
  onTurnOn: () => void;
  onEdit: () => void;
}) {
  return (
    <>
      {enabled ? (
        <>
          <CollectionPlayButtons
            label={flowName}
            previewOnly={playback.previewOnly}
            preview={playback.preview}
            disabled={playback.disabled}
            isPlaying={playback.isListPlaying}
            isShuffleEnabled={playback.isShuffleEnabled}
            firstTrack={playback.firstTrack}
            onPlay={playback.handlePlayAll}
            onShuffle={playback.handleShufflePlay}
          />
          <TooltipButton
            className="native-library-icon-button"
            onClick={() => canRefresh && onRunNow()}
            aria-disabled={!canRefresh}
            label={canRefresh ? "Refresh now" : "Refreshing"}
          >
            {running ? <DotLoader size="sm" label={null} /> : <RefreshCw aria-hidden="true" />}
          </TooltipButton>
        </>
      ) : (
        <button
          type="button"
          className="native-library-page-play"
          disabled={onOffPending}
          onClick={onTurnOn}
        >
          {onOffPending ? <DotLoader size="sm" label={null} /> : null}
          Turn on
        </button>
      )}
      <TooltipButton className="native-library-icon-button" label="Edit flow" onClick={onEdit}>
        <Pencil aria-hidden="true" />
      </TooltipButton>
      <LibraryItemMenu label={flowName} contextMenu={false} items={menuItems} />
    </>
  );
}

function useFlowStatusSync(
  flow: Flow,
  stats: ReturnType<ReturnType<typeof usePlaylistStatus>["getPlaylistStats"]>,
  refresh: () => Promise<void>,
) {
  const statusCounts = [
    flow.enabled,
    flow.lastRunAt,
    stats.total,
    stats.pending,
    stats.downloading,
    stats.blocked,
    stats.done,
    stats.failed,
  ].join(":");
  const seenStatusCounts = useRef(statusCounts);
  useEffect(() => {
    if (seenStatusCounts.current === statusCounts) return;
    seenStatusCounts.current = statusCounts;
    void refresh();
  }, [statusCounts, refresh]);
}

function FlowDetailModals({
  flow,
  editOpen,
  confirmDelete,
  deleting,
  onOffModal,
  onCloseEdit,
  onCancelDelete,
  onConfirmDelete,
}: {
  flow: Flow;
  editOpen: boolean;
  confirmDelete: boolean;
  deleting: boolean;
  onOffModal: ReturnType<typeof useFlowEnabled>["confirmModal"];
  onCloseEdit: () => void;
  onCancelDelete: () => void;
  onConfirmDelete: () => void;
}) {
  return (
    <>
      {editOpen ? (
        <Suspense fallback={null}>
          <FlowEditor flowId={flow.id} onClose={onCloseEdit} />
        </Suspense>
      ) : null}
      {onOffModal}
      {confirmDelete ? (
        <Suspense fallback={null}>
          <ConfirmModal
            open
            title={`Delete ${flow.name}?`}
            body="Removes this flow, its tracks, and its schedule."
            confirmLabel="Delete flow"
            busyLabel="Deleting…"
            busy={deleting}
            onCancel={onCancelDelete}
            onConfirm={onConfirmDelete}
          />
        </Suspense>
      ) : null}
    </>
  );
}

function buildFlowPlaybackSource(flow: Flow) {
  return {
    type: "flow",
    id: flow.id,
    label: flow.name || "Flow",
    href: flowPath(flow.id),
    recordHistory: flow.recordHistory !== false,
  };
}

function FlowDetail({ flow }: { flow: Flow }) {
  const navigate = useNavigate();
  const location = useLocation();
  const { user, hasPermission } = useAuth();
  const { showSuccess, showError } = useToast();
  const { status, fetchStatus, getPlaylistStats, countdownNow, staticPlaylists } =
    usePlaylistStatus();
  const { artworkUrlFor } = usePlaylistArtwork();
  const { tracks, loading, error, refresh } = usePlaylistTracks(flow.id);
  const pluginActions = usePlaylistPluginActions(flow.id);
  const playback = usePlaylistTrackPlayback({
    tracks,
    playbackSource: buildFlowPlaybackSource(flow),
    radio: { seed: { playlistId: flow.id }, label: flow.name },
  });
  const [editOpen, setEditOpen] = useState(routeStateOf(location.state).edit === true);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [running, setRunning] = useState(false);

  const stats = getPlaylistStats(flow.id);
  const onOff = useFlowEnabled(flow, { trackCount: tracks.length, onChanged: fetchStatus });
  const enabled = flow.enabled === true;
  const savedCount = tracks.filter((track) => track.status === "saved").length;
  const activity = getFlowActivity({ flow, status, stats, rerunning: running });
  const refreshing = activity !== null && !["downloading", "queued"].includes(activity.phase);
  const building = isFlowBuilding({
    enabled,
    tracksLength: tracks.length,
    refreshing,
    awaitingRun: onOff.awaitingRun,
    lastRunAt: flow.lastRunAt,
    statusTrackCount: Number(stats.total || 0),
    queueProcessing: status?.operationQueue.processing === true,
  });
  useFlowStatusSync(flow, stats, refresh);

  const owner =
    flow.ownerUsername && flow.ownerUsername !== user?.username ? flow.ownerUsername : null;
  const facts = buildFlowFacts({
    flow,
    enabled,
    owner,
    tracks,
    counts: playback.counts,
    countdownNow,
  });
  const canRefresh = [enabled, !running, !activity].every(Boolean);

  const handleRunNow = async () => {
    setRunning(true);
    try {
      await parseResponse(
        flowsClient.start[":flowId"].$post({
          param: { flowId: encodeURIComponent(flow.id) },
          json: { limit: flow.size },
        }),
      );
      await fetchStatus();
      await refresh();
    } catch (err) {
      showError(getApiErrorMessage(err, "Failed to refresh flow"));
    } finally {
      setRunning(false);
    }
  };

  const handleDelete = async () => {
    setDeleting(true);
    try {
      await parseResponse(
        flowsClient.flows[":flowId"].$delete({ param: { flowId: encodeURIComponent(flow.id) } }),
      );
      showSuccess(`Removal of ${flow.name} queued`);
      await fetchStatus();
      navigate("/flows", { replace: true });
    } catch (err) {
      showError(getApiErrorMessage(err, "Failed to delete flow"));
      setDeleting(false);
      setConfirmDelete(false);
    }
  };

  const handleConvertToStatic = async () => {
    try {
      const reservedNames = new Set(
        staticPlaylists.map((playlist) => normalizeNameKey(playlist.name)).filter(Boolean),
      );
      const response = await parseResponse(
        flowsClient.flows[":flowId"]["static-playlist"].$post({
          param: { flowId: encodeURIComponent(flow.id) },
          json: { name: reserveUniqueName(reservedNames, `${flow.name} Static`) },
        }),
      );
      showSuccess(`Saved ${flow.name} as ${response.playlist.name || "a playlist"}`);
      await fetchStatus();
    } catch (err) {
      showError(getApiErrorMessage(err, "Failed to save flow as a playlist"));
    }
  };

  const handleDownloadSaved = async () => {
    try {
      await parseResponse(
        flowsClient.flows[":flowId"].download.$post({
          param: { flowId: encodeURIComponent(flow.id) },
        }),
      );
      showSuccess(`Downloading ${formatTrackTotal(savedCount)}`);
      await fetchStatus();
      await refresh();
    } catch (err) {
      showError(getApiErrorMessage(err, "Failed to download flow tracks"));
    }
  };

  const handleCopyLidarrUrl = async () => {
    try {
      const response = await parseResponse(
        flowsClient.flows[":flowId"]["lidarr-import-list"].$get({
          param: { flowId: encodeURIComponent(flow.id) },
        }),
      );
      const token = String(response.token || "").trim();
      if (!token) throw new Error("Feed URL unavailable");
      const url = new URL(serverUrl(`/api/feeds/lidarr/flows/${encodeURIComponent(flow.id)}.json`));
      url.searchParams.set("token", token);
      if (!(await copyText(url.toString())))
        throw new Error("Could not copy the Lidarr import URL");
      showSuccess("Copied Lidarr import URL");
    } catch (err) {
      showError(asApiError(err)?.message || "Failed to copy Lidarr import URL");
    }
  };

  const menuItems = buildFlowMenuItems({
    enabled,
    hasTracks: tracks.length > 0,
    savedCount,
    canDownload: hasPermission("addAlbum"),
    canSave: hasPermission("accessPlaylists"),
    doneCount: Number(stats.done || 0),
    onOffPending: onOff.pending,
    queueMenuItems: playback.queueMenuItems,
    tasteItem: playback.tasteItem,
    pluginActions,
    onDownloadSaved: () => void handleDownloadSaved(),
    onConvertToStatic: () => void handleConvertToStatic(),
    onCopyLidarrUrl: () => void handleCopyLidarrUrl(),
    onTurnOff: () => onOff.setEnabled(false),
    onDelete: () => setConfirmDelete(true),
  });

  return (
    <CollectionPage tintSrc={artworkUrlFor(flow.id)} className="playlist-page">
      <CollectionHeader
        cover={
          <button
            type="button"
            className={`playlist-detail__cover${enabled ? "" : " is-off"}`}
            onClick={() => setEditOpen(true)}
            aria-label={`Edit ${flow.name}`}
          >
            <PlaylistArtworkThumb
              sizes="18rem"
              artworkUrl={artworkUrlFor(flow.id)}
              name={flow.name}
            />
          </button>
        }
        title={flow.name}
        subtitle={describeFlowRecipe(flow)}
        meta={joinMeta(facts)}
        status={
          <FlowStatusBanner
            enabled={enabled}
            building={building}
            refreshing={refreshing}
            hasLastRunAt={Boolean(flow.lastRunAt)}
            activityMessage={activity?.message}
          />
        }
        actions={
          <FlowHeaderActions
            flowName={flow.name}
            enabled={enabled}
            playback={playback}
            canRefresh={canRefresh}
            running={running}
            onOffPending={onOff.pending}
            menuItems={menuItems}
            onRunNow={() => void handleRunNow()}
            onTurnOn={() => onOff.setEnabled(true)}
            onEdit={() => setEditOpen(true)}
          />
        }
      />

      {enabled || tracks.length > 0 ? (
        <div className="playlist-detail__panel">
          <FlowTracksBody
            flow={flow}
            tracks={tracks}
            loading={loading}
            error={error}
            building={building}
            refresh={refresh}
            staticPlaylists={staticPlaylists}
            fetchStatus={fetchStatus}
            onEdit={() => setEditOpen(true)}
          />
        </div>
      ) : null}

      <FlowDetailModals
        flow={flow}
        editOpen={editOpen}
        confirmDelete={confirmDelete}
        deleting={deleting}
        onOffModal={onOff.confirmModal}
        onCloseEdit={() => setEditOpen(false)}
        onCancelDelete={() => setConfirmDelete(false)}
        onConfirmDelete={() => void handleDelete()}
      />
    </CollectionPage>
  );
}
