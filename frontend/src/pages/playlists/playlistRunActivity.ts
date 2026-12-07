import type { PlaylistStats, PlaylistStatus } from "../../utils/playlistStats.ts";

const GENERATION_ACTIONS = new Set(["enable", "scheduled", "manual-start"]);
const CLEANUP_ACTIONS = new Set(["disable", "delete", "reset"]);

export function parseOperationQueueLabel(label: string | null | undefined) {
  const trimmed = String(label || "").trim();
  if (!trimmed.includes(":")) {
    return { action: trimmed, flowId: "" };
  }
  const index = trimmed.indexOf(":");
  return {
    action: trimmed.slice(0, index),
    flowId: trimmed.slice(index + 1),
  };
}

type PlaylistRunActivityInput = {
  playlistId?: string | null;
  kind?: string;
  enabled?: boolean;
  status?: PlaylistStatus | null;
  stats?: Partial<PlaylistStats> | null;
  rerunning?: boolean;
  togglingToEnabled?: boolean | null;
  addingTrack?: boolean;
  reSearchingCount?: number;
};

const RUN_ACTIVITY_DEFAULTS = {
  kind: "flow",
  enabled: true,
  status: null as PlaylistStatus | null,
  stats: null as Partial<PlaylistStats> | null,
  rerunning: false,
  togglingToEnabled: null as boolean | null,
  addingTrack: false,
  reSearchingCount: 0,
};

function getImmediateActivity(input: {
  togglingToEnabled: boolean | null;
  addingTrack: boolean;
  reSearchingCount: number;
}) {
  if (input.togglingToEnabled === true) {
    return { message: "Enabling flow…", phase: "preparing" };
  }
  if (input.togglingToEnabled === false) {
    return { message: "Disabling flow…", phase: "preparing" };
  }
  if (input.addingTrack) {
    return { message: "Adding track…", phase: "preparing" };
  }
  if (input.reSearchingCount > 0) {
    const label =
      input.reSearchingCount === 1
        ? "Re-searching track…"
        : `Re-searching ${input.reSearchingCount} tracks…`;
    return { message: label, phase: "searching" };
  }
  return null;
}

function getQueueState(status: PlaylistStatus | null, playlistId: string) {
  const operationQueue = status?.operationQueue;
  const queueProcessing = operationQueue?.processing === true;
  const { action, flowId } = parseOperationQueueLabel(operationQueue?.currentLabel);
  const targetsThisPlaylist = flowId === playlistId;
  return {
    queueProcessing,
    targetsThisPlaylist,
    isGenerating: queueProcessing && GENERATION_ACTIONS.has(action) && targetsThisPlaylist,
    isCleaning: queueProcessing && CLEANUP_ACTIONS.has(action) && targetsThisPlaylist,
  };
}

function isJobForPlaylist(
  currentJob: PlaylistStatus["worker"]["currentJob"] | undefined,
  playlistId: string,
) {
  return Boolean(
    currentJob?.playlistType === playlistId && currentJob.artistName && currentJob.trackName,
  );
}

function getDownloadActivity(
  stats: Partial<PlaylistStats> | null,
  status: PlaylistStatus | null,
  playlistId: string,
) {
  const isCurrentJobForPlaylist = isJobForPlaylist(status?.worker.currentJob, playlistId);
  const pendingCount = Number(stats?.pending || 0);
  const downloadingCount = Number(stats?.downloading || 0);
  const doneCount = Number(stats?.done || 0);
  if (downloadingCount > 0 || isCurrentJobForPlaylist) {
    const total = pendingCount + downloadingCount + doneCount;
    return { message: `Downloading ${doneCount} of ${total}`, phase: "downloading" };
  }
  return pendingCount > 0 ? { message: "Queued", phase: "queued" } : null;
}

function getHintActivity(
  status: PlaylistStatus | null,
  queueProcessing: boolean,
  targetsThisPlaylist: boolean,
) {
  if (!queueProcessing || !targetsThisPlaylist) return null;
  const hintPhase = String(status?.hint.phase || "").trim();
  const hintMessage = String(status?.hint.message || "").trim();
  if (!hintMessage || hintPhase === "completed") return null;
  return {
    message: hintMessage.endsWith("…") ? hintMessage : `${hintMessage}…`,
    phase: hintPhase || "preparing",
  };
}

export function getPlaylistRunActivity(rawInput: PlaylistRunActivityInput = {}) {
  const input = { ...RUN_ACTIVITY_DEFAULTS, ...rawInput };
  const { playlistId } = input;
  if (!playlistId) return null;

  const immediate = getImmediateActivity(input);
  if (immediate) return immediate;

  const queue = getQueueState(input.status, playlistId);
  const inactiveFlow =
    input.kind === "flow" && !input.enabled && !input.rerunning && !queue.isCleaning;
  if (inactiveFlow) return null;

  if (input.rerunning || queue.isGenerating) {
    return { message: "Picking new tracks…", phase: "generating" };
  }
  if (queue.isCleaning) {
    return { message: "Removing tracks…", phase: "cleaning" };
  }

  return (
    getDownloadActivity(input.stats, input.status, playlistId) ??
    getHintActivity(input.status, queue.queueProcessing, queue.targetsThisPlaylist)
  );
}
