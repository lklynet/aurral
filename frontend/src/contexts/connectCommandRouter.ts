import type {
  ConnectCommand,
  ConnectCommandOutcome,
  ConnectTransferPayload,
} from "../../../lib/playerConnect.ts";
import { isRecord } from "../../../lib/isRecord.ts";
import type {
  LibraryQueueSpec,
  QueueSource,
  QueueTrackInput,
  RadioSeed,
} from "../utils/audioQueue.ts";
import {
  deserializeConnectTrack,
  deserializeTransferPayload,
  fitsConnectMessageBudget,
  serializeTrackInput,
} from "../utils/connectDevice.ts";

export type LocalCommandHandlers = {
  getRevision: () => number;
  isRunning: () => boolean;
  togglePlayPause: () => void;
  playLocal: () => Promise<"playing" | "blocked" | "failed" | "paused">;
  pauseLocal: () => void;
  playNext: () => void;
  playPrevious: () => void;
  seek: (position: number) => void;
  setVolumeRemote: (volume: number) => void;
  setMutedRemote: (muted: boolean) => void;
  toggleMuteRemote: () => void;
  setShuffleEnabled: (enabled: boolean) => void;
  toggleShuffle: () => void;
  toggleRepeat: () => void;
  setAutoplayEnabled: (enabled: boolean) => void;
  skipTo: (playbackIndex: number) => void;
  removeFromQueue: (entryId: string) => void;
  getUpcomingEntryIds: () => string[];
  reorderUpcoming: (entryIds: string[]) => void;
  clearQueue: () => () => void;
  clearUpcoming: () => () => void;
  registerUndo: (run: () => void, expectedRevision: number) => string;
  runUndo: (token: string, currentRevision: number) => boolean;
  playQueue: (
    tracks: QueueTrackInput[],
    options?: {
      startTrackId?: string | number | null;
      source?: QueueSource | null;
      shuffle?: boolean;
    },
  ) => boolean;
  queueNext: (
    tracks: QueueTrackInput | QueueTrackInput[],
    options?: { source?: QueueSource | null },
  ) => false | "started" | "queued";
  addToQueue: (
    tracks: QueueTrackInput | QueueTrackInput[],
    options?: { source?: QueueSource | null },
  ) => false | "started" | "queued";
  startRadio: (
    seed: RadioSeed,
    options: { label: string; first?: QueueTrackInput | null },
  ) => Promise<boolean>;
  startLibraryQueue: (
    spec: LibraryQueueSpec,
    options: {
      label: string;
      shuffle?: boolean;
      first?: QueueTrackInput | null;
      initialTracks?: QueueTrackInput[];
      startTrackId?: string | number | null;
    },
  ) => Promise<boolean>;
  exportSnapshot: () => ConnectTransferPayload | null;
  importSnapshot: (
    snapshot: ConnectTransferPayload,
  ) => Promise<{ ok: boolean; autoplayBlocked?: boolean; revision: number }>;
};

const STALE_QUEUE_ERROR: ConnectCommandOutcome = {
  ok: false,
  error: "Queue changed on target device",
};

function revisionMatches(expected: number | undefined, actual: number): boolean {
  return expected === undefined || expected === actual;
}

export function mergeReorderedUpcoming(
  fullUpcomingIds: string[],
  reorderedIds: string[],
): string[] | null {
  if (reorderedIds.length === 0) return fullUpcomingIds.length === 0 ? [] : null;
  const fullSet = new Set(fullUpcomingIds);
  const subsetSet = new Set<string>();
  for (const id of reorderedIds) {
    if (!fullSet.has(id) || subsetSet.has(id)) return null;
    subsetSet.add(id);
  }
  let cursor = 0;
  return fullUpcomingIds.map((id) => {
    if (!subsetSet.has(id)) return id;
    const replacement = reorderedIds[cursor];
    cursor += 1;
    return replacement ?? id;
  });
}

function deserializeOptionalSource(
  source: Extract<ConnectCommand, { type: "play_queue" }>["source"],
): QueueSource | null {
  if (!source) return null;
  return deserializeTransferPayload({
    queue: [],
    playbackOrder: [],
    currentIndex: -1,
    position: 0,
    isShuffleEnabled: false,
    repeatMode: "off",
    source,
    autoplay: false,
  }).source;
}

export type CommandEnvelopeMeta = {
  requestId: string;
  toClientId: string;
};

const MAX_ENVELOPE_ID_PLACEHOLDER = "x".repeat(128);

type CommandExecutorMap = {
  [K in ConnectCommand["type"]]: (
    command: Extract<ConnectCommand, { type: K }>,
    handlers: LocalCommandHandlers,
    meta?: CommandEnvelopeMeta,
  ) => ConnectCommandOutcome | Promise<ConnectCommandOutcome>;
};

const COMMAND_EXECUTORS: CommandExecutorMap = {
  toggle_play_pause: async (_cmd, h) => {
    if (h.isRunning()) {
      h.pauseLocal();
      return { ok: true };
    }
    return { ok: true, autoplayBlocked: (await h.playLocal()) === "blocked" };
  },
  play: async (_cmd, h) => {
    if (h.isRunning()) return { ok: true };
    return { ok: true, autoplayBlocked: (await h.playLocal()) === "blocked" };
  },
  pause: (_cmd, h) => {
    h.pauseLocal();
    return { ok: true };
  },
  next: (_cmd, h) => {
    h.playNext();
    return { ok: true };
  },
  previous: (_cmd, h) => {
    h.playPrevious();
    return { ok: true };
  },
  seek: (cmd, h) => {
    h.seek(cmd.position);
    return { ok: true };
  },
  set_volume: (cmd, h) => {
    h.setVolumeRemote(cmd.volume);
    return { ok: true };
  },
  set_muted: (cmd, h) => {
    h.setMutedRemote(cmd.muted);
    return { ok: true };
  },
  toggle_mute: (_cmd, h) => {
    h.toggleMuteRemote();
    return { ok: true };
  },
  set_shuffle: (cmd, h) => {
    h.setShuffleEnabled(cmd.enabled);
    return { ok: true };
  },
  toggle_shuffle: (_cmd, h) => {
    h.toggleShuffle();
    return { ok: true };
  },
  toggle_repeat: (_cmd, h) => {
    h.toggleRepeat();
    return { ok: true };
  },
  set_autoplay: (cmd, h) => {
    h.setAutoplayEnabled(cmd.enabled);
    return { ok: true };
  },
  skip_to: (cmd, h) => {
    if (!revisionMatches(cmd.revision, h.getRevision())) return STALE_QUEUE_ERROR;
    h.skipTo(cmd.playbackIndex);
    return { ok: true };
  },
  remove_entry: (cmd, h) => {
    if (!revisionMatches(cmd.revision, h.getRevision())) return STALE_QUEUE_ERROR;
    h.removeFromQueue(cmd.entryId);
    return { ok: true };
  },
  reorder_upcoming: (cmd, h) => {
    if (!revisionMatches(cmd.revision, h.getRevision())) return STALE_QUEUE_ERROR;
    const merged = mergeReorderedUpcoming(h.getUpcomingEntryIds(), cmd.entryIds);
    if (!merged) return STALE_QUEUE_ERROR;
    h.reorderUpcoming(merged);
    return { ok: true };
  },
  clear_queue: (cmd, h) => {
    if (!revisionMatches(cmd.revision, h.getRevision())) return STALE_QUEUE_ERROR;
    const nextRevision = h.getRevision() + 1;
    const undo = h.clearQueue();
    const undoToken = h.registerUndo(undo, nextRevision);
    return { ok: true, revision: nextRevision, undoToken };
  },
  clear_upcoming: (cmd, h) => {
    if (!revisionMatches(cmd.revision, h.getRevision())) return STALE_QUEUE_ERROR;
    const revision = h.getRevision();
    const undo = h.clearUpcoming();
    const undoToken = h.registerUndo(undo, revision);
    return { ok: true, revision, undoToken };
  },
  undo_clear: (cmd, h) => {
    const currentRevision = h.getRevision();
    if (!revisionMatches(cmd.expectedRevision, currentRevision)) return STALE_QUEUE_ERROR;
    if (!h.runUndo(cmd.undoToken, currentRevision)) return STALE_QUEUE_ERROR;
    return { ok: true, revision: currentRevision };
  },
  play_queue: (cmd, h) => {
    const ok = h.playQueue(cmd.tracks.map(deserializeConnectTrack), {
      startTrackId: cmd.startTrackId ?? null,
      source: deserializeOptionalSource(cmd.source),
      shuffle: cmd.shuffle,
    });
    return { ok };
  },
  queue_next: (cmd, h) => {
    const result = h.queueNext(cmd.tracks.map(deserializeConnectTrack), {
      source: deserializeOptionalSource(cmd.source),
    });
    return { ok: result !== false, result };
  },
  add_to_queue: (cmd, h) => {
    const result = h.addToQueue(cmd.tracks.map(deserializeConnectTrack), {
      source: deserializeOptionalSource(cmd.source),
    });
    return { ok: result !== false, result };
  },
  start_radio: async (cmd, h) => {
    if (!isRecord(cmd.seed)) return { ok: false, error: "Invalid radio seed" };
    const first = cmd.first ? deserializeConnectTrack(cmd.first) : null;
    const ok = await h.startRadio(cmd.seed, { label: cmd.label, first });
    return { ok };
  },
  start_library_queue: async (cmd, h) => {
    if (!isRecord(cmd.spec)) return { ok: false, error: "Invalid library queue" };
    const first = cmd.first ? deserializeConnectTrack(cmd.first) : null;
    const initialTracks = cmd.initialTracks?.map(deserializeConnectTrack);
    const ok = await h.startLibraryQueue(cmd.spec, {
      label: cmd.label,
      shuffle: cmd.shuffle,
      first,
      initialTracks,
      startTrackId: cmd.startTrackId ?? null,
    });
    return { ok };
  },
  transfer_in: async (cmd, h) => {
    const imported = await h.importSnapshot(cmd.snapshot);
    return {
      ok: imported.ok,
      autoplayBlocked: imported.autoplayBlocked,
      revision: imported.revision,
    };
  },
  export_snapshot: (_cmd, h, meta) => {
    const snapshot = h.exportSnapshot();
    if (
      snapshot &&
      !fitsConnectMessageBudget({
        type: "player_command_result",
        requestId: meta?.requestId ?? MAX_ENVELOPE_ID_PLACEHOLDER,
        toClientId: meta?.toClientId ?? MAX_ENVELOPE_ID_PLACEHOLDER,
        ok: true,
        snapshot,
      })
    ) {
      return { ok: false, error: "Queue is too large to move right now." };
    }
    h.pauseLocal();
    return { ok: true, snapshot: snapshot ?? undefined };
  },
};

type TransportType = "toggle_play_pause" | "play" | "pause" | "next" | "previous" | "seek";
type AudioModeType =
  | "set_volume"
  | "set_muted"
  | "toggle_mute"
  | "set_shuffle"
  | "toggle_shuffle"
  | "toggle_repeat"
  | "set_autoplay";
type QueueEditType =
  | "skip_to"
  | "remove_entry"
  | "reorder_upcoming"
  | "clear_queue"
  | "clear_upcoming"
  | "undo_clear"
  | "transfer_in"
  | "export_snapshot";
type QueueStartType =
  | "play_queue"
  | "queue_next"
  | "add_to_queue"
  | "start_radio"
  | "start_library_queue";

const TRANSPORT_TYPES = new Set<string>([
  "toggle_play_pause",
  "play",
  "pause",
  "next",
  "previous",
  "seek",
]);
const AUDIO_MODE_TYPES = new Set<string>([
  "set_volume",
  "set_muted",
  "toggle_mute",
  "set_shuffle",
  "toggle_shuffle",
  "toggle_repeat",
  "set_autoplay",
]);
const QUEUE_EDIT_TYPES = new Set<string>([
  "skip_to",
  "remove_entry",
  "reorder_upcoming",
  "clear_queue",
  "clear_upcoming",
  "undo_clear",
  "transfer_in",
  "export_snapshot",
]);

function isTransportCommand(
  command: ConnectCommand,
): command is Extract<ConnectCommand, { type: TransportType }> {
  return TRANSPORT_TYPES.has(command.type);
}

function isAudioModeCommand(
  command: ConnectCommand,
): command is Extract<ConnectCommand, { type: AudioModeType }> {
  return AUDIO_MODE_TYPES.has(command.type);
}

function isQueueEditCommand(
  command: ConnectCommand,
): command is Extract<ConnectCommand, { type: QueueEditType }> {
  return QUEUE_EDIT_TYPES.has(command.type);
}

function dispatchTransport(
  command: Extract<ConnectCommand, { type: TransportType }>,
  handlers: LocalCommandHandlers,
) {
  switch (command.type) {
    case "toggle_play_pause":
      return COMMAND_EXECUTORS.toggle_play_pause(command, handlers);
    case "play":
      return COMMAND_EXECUTORS.play(command, handlers);
    case "pause":
      return COMMAND_EXECUTORS.pause(command, handlers);
    case "next":
      return COMMAND_EXECUTORS.next(command, handlers);
    case "previous":
      return COMMAND_EXECUTORS.previous(command, handlers);
    case "seek":
      return COMMAND_EXECUTORS.seek(command, handlers);
  }
}

function dispatchAudioMode(
  command: Extract<ConnectCommand, { type: AudioModeType }>,
  handlers: LocalCommandHandlers,
) {
  switch (command.type) {
    case "set_volume":
      return COMMAND_EXECUTORS.set_volume(command, handlers);
    case "set_muted":
      return COMMAND_EXECUTORS.set_muted(command, handlers);
    case "toggle_mute":
      return COMMAND_EXECUTORS.toggle_mute(command, handlers);
    case "set_shuffle":
      return COMMAND_EXECUTORS.set_shuffle(command, handlers);
    case "toggle_shuffle":
      return COMMAND_EXECUTORS.toggle_shuffle(command, handlers);
    case "toggle_repeat":
      return COMMAND_EXECUTORS.toggle_repeat(command, handlers);
    case "set_autoplay":
      return COMMAND_EXECUTORS.set_autoplay(command, handlers);
  }
}

function dispatchQueueEdit(
  command: Extract<ConnectCommand, { type: QueueEditType }>,
  handlers: LocalCommandHandlers,
  meta?: CommandEnvelopeMeta,
) {
  switch (command.type) {
    case "skip_to":
      return COMMAND_EXECUTORS.skip_to(command, handlers);
    case "remove_entry":
      return COMMAND_EXECUTORS.remove_entry(command, handlers);
    case "reorder_upcoming":
      return COMMAND_EXECUTORS.reorder_upcoming(command, handlers);
    case "clear_queue":
      return COMMAND_EXECUTORS.clear_queue(command, handlers);
    case "clear_upcoming":
      return COMMAND_EXECUTORS.clear_upcoming(command, handlers);
    case "undo_clear":
      return COMMAND_EXECUTORS.undo_clear(command, handlers);
    case "transfer_in":
      return COMMAND_EXECUTORS.transfer_in(command, handlers);
    case "export_snapshot":
      return COMMAND_EXECUTORS.export_snapshot(command, handlers, meta);
  }
}

function dispatchQueueStart(
  command: Extract<ConnectCommand, { type: QueueStartType }>,
  handlers: LocalCommandHandlers,
) {
  switch (command.type) {
    case "play_queue":
      return COMMAND_EXECUTORS.play_queue(command, handlers);
    case "queue_next":
      return COMMAND_EXECUTORS.queue_next(command, handlers);
    case "add_to_queue":
      return COMMAND_EXECUTORS.add_to_queue(command, handlers);
    case "start_radio":
      return COMMAND_EXECUTORS.start_radio(command, handlers);
    case "start_library_queue":
      return COMMAND_EXECUTORS.start_library_queue(command, handlers);
  }
}

export async function executeConnectCommand(
  command: ConnectCommand,
  handlers: LocalCommandHandlers,
  meta?: CommandEnvelopeMeta,
): Promise<ConnectCommandOutcome> {
  if (isTransportCommand(command)) return dispatchTransport(command, handlers);
  if (isAudioModeCommand(command)) return dispatchAudioMode(command, handlers);
  if (isQueueEditCommand(command)) return dispatchQueueEdit(command, handlers, meta);
  return dispatchQueueStart(command, handlers);
}

export function serializeTrackListForRemote(tracks: QueueTrackInput | QueueTrackInput[]) {
  const list = Array.isArray(tracks) ? tracks : [tracks];
  return list.flatMap((entry) => {
    const serialized = serializeTrackInput(entry);
    return serialized ? [serialized] : [];
  });
}
