import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  PLAYER_CONNECT_CHANNEL,
  PLAYER_CONNECT_VERSION,
  type ConnectCommand,
  type ConnectCommandOutcome,
  type ConnectDeviceSummary,
  type ConnectPlayerState,
  type ConnectTransferPayload,
} from "../../../lib/playerConnect.ts";
import {
  getUpcomingTracks,
  type QueueEntry,
  type QueueSource,
  type QueueState,
} from "../utils/audioQueue.ts";
import type { createAudioEngine } from "../utils/audioEngine.ts";
import {
  buildTransferWindow,
  deserializeConnectTrack,
  deserializeTransferPayload,
  fitsConnectMessageBudget,
  interpolatePosition,
  serializeConnectTrack,
  type LocalDeviceIdentity,
} from "../utils/connectDevice.ts";
import {
  isWebSocketOpen,
  sendWebSocketMessage,
  subscribeToChannel,
  subscribeToStatus,
} from "../utils/webSocketConnection.ts";
import type { AudioConnectValue } from "./audioQueueContext.ts";

type AudioEngine = ReturnType<typeof createAudioEngine>;

export type LocalPlayerAdapter = {
  owner: string | null;
  identity: LocalDeviceIdentity;
  engine: AudioEngine;
  outputLabel: string | null;
  state: QueueState;
  playback: ReturnType<AudioEngine["getSnapshot"]>;
  volume: number;
  muted: boolean;
  autoplayEnabled: boolean;
  getLocalPosition: () => number;
  pauseLocal: () => void;
  exportLocalSnapshot: () => ConnectTransferPayload | null;
  importLocalSnapshot: (
    snapshot: ConnectTransferPayload,
  ) => Promise<{ ok: boolean; autoplayBlocked?: boolean; revision: number }>;
  clearLocalSilently: () => void;
  executeLocalCommand: (
    command: ConnectCommand,
    meta?: { requestId: string; toClientId: string },
  ) => Promise<ConnectCommandOutcome>;
  showInfo: (message: string) => void;
  showError: (message: string) => void;
};

export type RemoteMirroredView = {
  revision: number;
  windowStart: number;
  queue: QueueEntry[];
  playbackOrder: number[];
  upcoming: { index: number; track: QueueEntry }[];
  currentTrack: QueueEntry | null;
  currentIndex: number;
  source: QueueSource | null;
  activeSource: QueueSource | null;
  playbackError: string | null;
  isActive: boolean;
  isPlaying: boolean;
  isLoading: boolean;
  isStarting: boolean;
  duration: number;
  volume: number;
  muted: boolean;
  canSetVolume: boolean;
  isShuffleEnabled: boolean;
  repeatMode: QueueState["repeatMode"];
  autoplayEnabled: boolean;
  outputLabel: string | null;
};

type RemoteAnchor = {
  state: ConnectPlayerState;
  anchoredAtMs: number;
};

type PendingCommand = {
  resolve: (outcome: ConnectCommandOutcome) => void;
  timer: ReturnType<typeof setTimeout>;
};

const COMMAND_TIMEOUT_MS = 8000;
const VOLUME_THROTTLE_MS = 80;
const STATE_QUEUE_WINDOWS = [1000, 200, 60, 20] as const;

type PublishedWindow = {
  start: number;
  length: number;
};

type PublishedQueueSnapshot = {
  revision: number;
  queue: QueueEntry[];
  playbackOrder: number[];
  source: QueueSource | null;
};

type LocalQueueGuard = {
  revision: number;
  queue: QueueEntry[];
  playbackOrder: number[];
};

function captureLocalQueueGuard(
  movingFromRemoteId: string | null,
  state: QueueState,
): LocalQueueGuard | null {
  if (movingFromRemoteId) return null;
  return {
    revision: state.queueRevision,
    queue: state.queue,
    playbackOrder: state.playbackOrder,
  };
}

function fitsTransferCommand(targetClientId: string, snapshot: ConnectTransferPayload): boolean {
  return fitsConnectMessageBudget({
    type: "player_command",
    requestId: "size_check",
    targetClientId,
    command: { type: "transfer_in", snapshot },
  });
}

function isLocalQueueUnchanged(before: LocalQueueGuard, current: QueueState): boolean {
  return (
    current.queueRevision === before.revision &&
    current.queue === before.queue &&
    current.playbackOrder === before.playbackOrder
  );
}

function hasQueueStructureChanged(
  prev: PublishedQueueSnapshot | null,
  current: QueueState,
): boolean {
  if (!prev) return true;
  if (prev.revision !== current.queueRevision) return true;
  return (
    prev.queue !== current.queue ||
    prev.playbackOrder !== current.playbackOrder ||
    prev.source !== current.source
  );
}

function isIndexOutsideWindow(currentIndex: number, window: PublishedWindow | null): boolean {
  if (currentIndex < 0 || !window) return false;
  return currentIndex < window.start || currentIndex >= window.start + window.length;
}

function buildStateSignature(state: ConnectPlayerState): string {
  return JSON.stringify([
    state.revision,
    state.queueIncluded,
    state.windowStart ?? 0,
    state.currentIndex,
    state.currentTrack?.entryId ?? null,
    state.isPlaying,
    state.isStarting,
    state.isLoading,
    Math.round(state.position * 4),
    Math.round(state.duration),
    Math.round(state.volume * 100),
    state.muted,
    state.isShuffleEnabled,
    state.repeatMode,
    state.autoplayEnabled,
    state.outputLabel,
    state.playbackError,
  ]);
}

function trackAtLocal(state: QueueState, index: number) {
  const queueIndex = state.playbackOrder[index];
  return queueIndex === undefined ? null : (state.queue[queueIndex] ?? null);
}

function buildWindowedStateMessage(
  base: ConnectPlayerState,
  adapter: LocalPlayerAdapter,
): { state: ConnectPlayerState; window: PublishedWindow | null } {
  const { state, playback } = adapter;
  for (const limit of STATE_QUEUE_WINDOWS) {
    const windowed = buildTransferWindow(
      {
        queue: state.queue,
        playbackOrder: state.playbackOrder,
        currentIndex: state.currentIndex,
        position: base.position,
        isShuffleEnabled: state.isShuffleEnabled,
        repeatMode: state.repeatMode,
        source: state.source,
        autoplay: playback.isPlaying || playback.isStarting,
      },
      limit,
    );
    const candidate: ConnectPlayerState = windowed
      ? {
          ...base,
          queueIncluded: true,
          windowStart: windowed.windowStart,
          queue: windowed.payload.queue,
          playbackOrder: windowed.payload.playbackOrder,
          currentIndex: windowed.payload.currentIndex,
          source: windowed.payload.source,
        }
      : {
          ...base,
          queueIncluded: true,
          windowStart: 0,
          queue: [],
          playbackOrder: [],
          currentIndex: -1,
          source: null,
        };
    if (fitsConnectMessageBudget({ type: "player_state", state: candidate })) {
      return {
        state: candidate,
        window: windowed
          ? { start: windowed.windowStart, length: windowed.payload.playbackOrder.length }
          : { start: 0, length: 0 },
      };
    }
  }
  return { state: base, window: null };
}

function buildCompactStateMessage(
  adapter: LocalPlayerAdapter,
  includeQueue: boolean,
  lastWindow: PublishedWindow | null,
): { state: ConnectPlayerState; window: PublishedWindow | null } {
  const { state, playback, volume, muted, autoplayEnabled, identity, outputLabel } = adapter;
  const current = state.currentIndex >= 0 ? trackAtLocal(state, state.currentIndex) : null;
  const windowStart = lastWindow?.start ?? 0;
  const rebasedIndex =
    state.currentIndex >= 0 && lastWindow ? state.currentIndex - windowStart : state.currentIndex;
  const base: ConnectPlayerState = {
    revision: state.queueRevision,
    queueIncluded: false,
    windowStart,
    currentIndex: rebasedIndex,
    currentTrack: current ? serializeConnectTrack(current) : null,
    isPlaying: playback.isPlaying,
    isStarting: playback.isStarting,
    isLoading: playback.isLoading,
    position: adapter.getLocalPosition(),
    duration: playback.duration,
    volume,
    muted,
    canSetVolume: identity.canSetVolume,
    isShuffleEnabled: state.isShuffleEnabled,
    repeatMode: state.repeatMode,
    autoplayEnabled,
    outputLabel,
    playbackError: state.error,
    updatedAt: Date.now(),
  };

  if (!includeQueue) return { state: base, window: lastWindow };
  return buildWindowedStateMessage(base, adapter);
}

function mergeRemoteState(
  previous: ConnectPlayerState | null,
  incoming: ConnectPlayerState,
): ConnectPlayerState {
  if (incoming.queueIncluded || !previous) return incoming;
  return {
    ...incoming,
    windowStart: incoming.windowStart ?? previous.windowStart ?? 0,
    queue: previous.queue,
    playbackOrder: previous.playbackOrder,
    source: previous.source,
  };
}

function resolveRemoteSource(source: ConnectPlayerState["source"]): QueueSource | null {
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

function resolveActiveSource(
  currentTrack: QueueEntry | null,
  source: QueueSource | null,
): QueueSource | null {
  if (currentTrack && "queueSource" in currentTrack && currentTrack.queueSource !== undefined) {
    return currentTrack.queueSource ?? null;
  }
  return source;
}

function toRemoteMirroredView(state: ConnectPlayerState): RemoteMirroredView {
  const queue = (state.queue ?? []).map(deserializeConnectTrack);
  const playbackOrder = state.playbackOrder ?? queue.map((_, index) => index);
  const orderIndex = state.currentIndex >= 0 ? (playbackOrder[state.currentIndex] ?? -1) : -1;
  const currentFromOrder = orderIndex >= 0 ? (queue[orderIndex] ?? null) : null;
  const currentTrack =
    currentFromOrder ?? (state.currentTrack ? deserializeConnectTrack(state.currentTrack) : null);
  const source = resolveRemoteSource(state.source);
  const upcoming = getUpcomingTracks({
    queue,
    playbackOrder,
    currentIndex: state.currentIndex,
    source,
    error: state.playbackError,
    isShuffleEnabled: state.isShuffleEnabled,
    repeatMode: state.repeatMode,
    queueRevision: state.revision,
    nextEntryId: 0,
    autoplay: state.isPlaying,
    missingStreak: 0,
  });

  return {
    revision: state.revision,
    windowStart: state.windowStart ?? 0,
    queue,
    playbackOrder,
    upcoming,
    currentTrack,
    currentIndex: state.currentIndex,
    source,
    activeSource: resolveActiveSource(currentTrack, source),
    playbackError: state.playbackError,
    isActive: Boolean(currentTrack),
    isPlaying: state.isPlaying,
    isLoading: state.isLoading,
    isStarting: state.isStarting,
    duration: state.duration,
    volume: state.volume,
    muted: state.muted,
    canSetVolume: state.canSetVolume,
    isShuffleEnabled: state.isShuffleEnabled,
    repeatMode: state.repeatMode,
    autoplayEnabled: state.autoplayEnabled ?? true,
    outputLabel: state.outputLabel,
  };
}

export function usePlaybackConnect(adapter: LocalPlayerAdapter) {
  const adapterRef = useRef(adapter);

  const [prevOwner, setPrevOwner] = useState<string | null>(adapter.owner);
  const [selfClientId, setSelfClientId] = useState<string | null>(null);
  const [devices, setDevices] = useState<ConnectDeviceSummary[]>([]);
  const [rosterReady, setRosterReady] = useState(false);
  const [controlledId, setControlledId] = useState<string | null>(null);
  const [remoteAnchor, setRemoteAnchor] = useState<RemoteAnchor | null>(null);
  const [busyTargetId, setBusyTargetId] = useState<string | null>(null);

  if (prevOwner !== adapter.owner) {
    setPrevOwner(adapter.owner);
    setSelfClientId(null);
    setDevices([]);
    setRosterReady(false);
    setControlledId(null);
    setRemoteAnchor(null);
    setBusyTargetId(null);
  }

  const controlledIdRef = useRef<string | null>(null);
  const remoteAnchorRef = useRef<RemoteAnchor | null>(null);
  const devicesRef = useRef<ConnectDeviceSummary[]>([]);

  const effectiveSelfClientId = adapter.owner ? selfClientId : null;
  const effectiveDevices = useMemo(() => (adapter.owner ? devices : []), [adapter.owner, devices]);
  const effectiveRosterReady = adapter.owner ? rosterReady : false;
  const effectiveControlledId = adapter.owner ? controlledId : null;
  const effectiveRemoteAnchor = adapter.owner ? remoteAnchor : null;

  useEffect(() => {
    adapterRef.current = adapter;
    controlledIdRef.current = effectiveControlledId;
    remoteAnchorRef.current = effectiveRemoteAnchor;
    devicesRef.current = effectiveDevices;
  });

  const pendingCommandsRef = useRef(new Map<string, PendingCommand>());
  const commandSeqRef = useRef(0);
  const remoteSeekListenersRef = useRef(new Set<() => void>());
  const lastPublishedQueueRef = useRef<PublishedQueueSnapshot | null>(null);
  const lastPublishedWindowRef = useRef<PublishedWindow | null>(null);
  const lastPublishedSignatureRef = useRef("");
  const volumeThrottleRef = useRef<{
    timer: ReturnType<typeof setTimeout> | null;
    pending: { targetId: string; volume: number } | null;
  }>({ timer: null, pending: null });

  const emitRemoteSeek = useCallback(() => {
    for (const listener of remoteSeekListenersRef.current) listener();
  }, []);

  const clearPendingCommands = useCallback((reason: string) => {
    for (const [, pending] of pendingCommandsRef.current) {
      clearTimeout(pending.timer);
      pending.resolve({ ok: false, error: reason });
    }
    pendingCommandsRef.current.clear();
  }, []);

  const clearVolumeThrottle = useCallback(() => {
    const state = volumeThrottleRef.current;
    if (state.timer) {
      clearTimeout(state.timer);
      state.timer = null;
    }
    state.pending = null;
  }, []);

  const sendHello = useCallback(() => {
    const current = adapterRef.current;
    if (!current.owner || !isWebSocketOpen()) return;
    sendWebSocketMessage({
      type: "player_hello",
      version: PLAYER_CONNECT_VERSION,
      writerId: current.identity.writerId,
      name: current.identity.name,
      kind: current.identity.kind,
      canSetVolume: current.identity.canSetVolume,
      outputLabel: current.outputLabel,
    });
  }, []);

  const publishLocalState = useCallback((forceQueue: boolean) => {
    const current = adapterRef.current;
    if (!current.owner || !isWebSocketOpen()) return;
    const prevWindow = lastPublishedWindowRef.current;
    const includeQueue =
      forceQueue ||
      hasQueueStructureChanged(lastPublishedQueueRef.current, current.state) ||
      isIndexOutsideWindow(current.state.currentIndex, prevWindow);
    const built = buildCompactStateMessage(current, includeQueue, prevWindow);
    const state = built.state;
    const signature = buildStateSignature(state);
    if (!includeQueue && signature === lastPublishedSignatureRef.current) return;
    lastPublishedSignatureRef.current = signature;
    if (state.queueIncluded) {
      lastPublishedQueueRef.current = {
        revision: current.state.queueRevision,
        queue: current.state.queue,
        playbackOrder: current.state.playbackOrder,
        source: current.state.source,
      };
      lastPublishedWindowRef.current = built.window;
    }
    sendWebSocketMessage({ type: "player_state", state });
  }, []);

  const sendCommand = useCallback(
    (targetClientId: string, command: ConnectCommand): Promise<ConnectCommandOutcome> => {
      if (!isWebSocketOpen()) {
        return Promise.resolve({ ok: false, error: "Not connected to server" });
      }
      const requestId = `cmd_${Date.now()}_${++commandSeqRef.current}`;
      const payload = {
        type: "player_command" as const,
        requestId,
        targetClientId,
        command,
      };
      if (!fitsConnectMessageBudget(payload)) {
        return Promise.resolve({ ok: false, error: "Queue is too large to send" });
      }
      if (!sendWebSocketMessage(payload)) {
        return Promise.resolve({ ok: false, error: "Couldn't send playback command" });
      }

      return new Promise<ConnectCommandOutcome>((resolve) => {
        const timer = setTimeout(() => {
          pendingCommandsRef.current.delete(requestId);
          resolve({ ok: false, error: "Device did not respond" });
        }, COMMAND_TIMEOUT_MS);
        pendingCommandsRef.current.set(requestId, { resolve, timer });
      });
    },
    [],
  );

  const sendRemoteCommand = useCallback(
    (command: ConnectCommand): Promise<ConnectCommandOutcome> => {
      const targetId = controlledIdRef.current;
      if (!targetId) return Promise.resolve({ ok: false, error: "No remote device connected" });
      return sendCommand(targetId, command);
    },
    [sendCommand],
  );

  const sendRemoteVolume = useCallback(
    (volume: number) => {
      const targetId = controlledIdRef.current;
      if (!targetId) return;
      const clamped = Math.max(0, Math.min(1, volume));
      setRemoteAnchor((previous) =>
        previous
          ? {
              ...previous,
              state: { ...previous.state, volume: clamped, muted: clamped <= 0 },
            }
          : previous,
      );
      const throttle = volumeThrottleRef.current;
      throttle.pending = { targetId, volume: clamped };
      if (throttle.timer) return;
      const dispatchVolume = () => {
        const next = throttle.pending;
        throttle.pending = null;
        if (!next) {
          throttle.timer = null;
          return;
        }
        void sendCommand(next.targetId, { type: "set_volume", volume: next.volume });
        throttle.timer = setTimeout(() => {
          throttle.timer = null;
          if (throttle.pending) dispatchVolume();
        }, VOLUME_THROTTLE_MS);
      };
      dispatchVolume();
    },
    [sendCommand],
  );

  const sendRemoteSeek = useCallback(
    (position: number) => {
      const targetId = controlledIdRef.current;
      if (!targetId || !Number.isFinite(position)) return;
      const clamped = Math.max(0, position);
      setRemoteAnchor((previous) =>
        previous
          ? {
              state: { ...previous.state, position: clamped },
              anchoredAtMs: performance.now(),
            }
          : previous,
      );
      emitRemoteSeek();
      void sendCommand(targetId, { type: "seek", position: clamped });
    },
    [emitRemoteSeek, sendCommand],
  );

  const detachLocally = useCallback(
    (notifyMessage?: string) => {
      clearVolumeThrottle();
      setControlledId(null);
      setRemoteAnchor(null);
      if (notifyMessage) adapterRef.current.showInfo(notifyMessage);
    },
    [clearVolumeThrottle],
  );

  const handleIncomingCommand = useCallback(
    async (requestId: string, fromClientId: string, command: ConnectCommand) => {
      let outcome: ConnectCommandOutcome;
      try {
        outcome = await adapterRef.current.executeLocalCommand(command, {
          requestId,
          toClientId: fromClientId,
        });
      } catch {
        outcome = { ok: false, error: "Command failed" };
      }
      if (command.type === "transfer_in" && outcome.ok && controlledIdRef.current) {
        sendWebSocketMessage({ type: "player_attach", targetClientId: null });
        detachLocally();
      }
      const resultMessage = {
        type: "player_command_result" as const,
        requestId,
        toClientId: fromClientId,
        ...outcome,
      };
      sendWebSocketMessage(
        fitsConnectMessageBudget(resultMessage)
          ? resultMessage
          : {
              type: "player_command_result",
              requestId,
              toClientId: fromClientId,
              ok: false,
              error: "Queue is too large to move right now.",
            },
      );
      publishLocalState(false);
    },
    [detachLocally, publishLocalState],
  );

  useEffect(() => {
    if (!adapter.owner) {
      clearVolumeThrottle();
      clearPendingCommands("Signed out");
      lastPublishedSignatureRef.current = "";
      lastPublishedQueueRef.current = null;
      lastPublishedWindowRef.current = null;
      return undefined;
    }

    const unsubscribeChannel = subscribeToChannel(PLAYER_CONNECT_CHANNEL, (message) => {
      if (message.type === "player_roster") {
        setSelfClientId(message.selfClientId);
        setDevices(message.devices);
        setRosterReady(true);
        return;
      }
      if (message.type === "player_state_request") {
        publishLocalState(true);
        return;
      }
      if (message.type === "player_state") {
        if (message.fromClientId !== controlledIdRef.current) return;
        setRemoteAnchor((previous) => ({
          state: mergeRemoteState(previous?.state ?? null, message.state),
          anchoredAtMs: performance.now(),
        }));
        emitRemoteSeek();
        return;
      }
      if (message.type === "player_command") {
        void handleIncomingCommand(message.requestId, message.fromClientId, message.command);
        return;
      }
      if (message.type === "player_command_result") {
        const pending = pendingCommandsRef.current.get(message.requestId);
        if (!pending) return;
        pendingCommandsRef.current.delete(message.requestId);
        clearTimeout(pending.timer);
        pending.resolve({
          ok: message.ok,
          result: message.result,
          error: message.error,
          autoplayBlocked: message.autoplayBlocked,
          revision: message.revision,
          undoToken: message.undoToken,
          snapshot: message.snapshot,
        });
        return;
      }
      if (message.type === "player_detached") {
        if (message.targetClientId !== controlledIdRef.current) return;
        const name =
          devicesRef.current.find((entry) => entry.clientId === message.targetClientId)?.name ??
          "remote device";
        detachLocally(`Disconnected from ${name}`);
      }
    });

    const unsubscribeStatus = subscribeToStatus((connected) => {
      if (connected) {
        lastPublishedSignatureRef.current = "";
        lastPublishedQueueRef.current = null;
        lastPublishedWindowRef.current = null;
        sendHello();
        publishLocalState(true);
        return;
      }
      clearPendingCommands("Connection lost");
      if (controlledIdRef.current) {
        detachLocally("Connection lost. Select a device again once reconnected.");
      }
    });

    return () => {
      unsubscribeChannel();
      unsubscribeStatus();
      clearVolumeThrottle();
      clearPendingCommands("Player unmounted");
    };
  }, [
    adapter.owner,
    clearPendingCommands,
    clearVolumeThrottle,
    detachLocally,
    emitRemoteSeek,
    handleIncomingCommand,
    publishLocalState,
    sendHello,
  ]);

  useEffect(() => {
    sendHello();
  }, [adapter.outputLabel, sendHello]);

  useEffect(() => {
    publishLocalState(false);
  }, [
    adapter.autoplayEnabled,
    adapter.muted,
    adapter.outputLabel,
    adapter.playback.duration,
    adapter.playback.isLoading,
    adapter.playback.isPlaying,
    adapter.playback.isStarting,
    adapter.state,
    adapter.volume,
    publishLocalState,
  ]);

  useEffect(() => {
    return adapter.engine.subscribeSeek(() => {
      publishLocalState(false);
    });
  }, [adapter.engine, publishLocalState]);

  const attachToDevice = useCallback(
    (targetClientId: string) => {
      if (!targetClientId || targetClientId === selfClientId) return;
      adapterRef.current.pauseLocal();
      clearVolumeThrottle();
      setControlledId(targetClientId);
      setRemoteAnchor(null);
      sendWebSocketMessage({ type: "player_attach", targetClientId });
    },
    [clearVolumeThrottle, selfClientId],
  );

  const disconnectRemote = useCallback(() => {
    if (!controlledIdRef.current) return;
    sendWebSocketMessage({ type: "player_attach", targetClientId: null });
    detachLocally();
  }, [detachLocally]);

  const resolveMoveSnapshot = useCallback(
    async (movingFromRemoteId: string | null) => {
      if (!movingFromRemoteId) {
        return { ok: true as const, snapshot: adapterRef.current.exportLocalSnapshot() };
      }
      const exported = await sendCommand(movingFromRemoteId, { type: "export_snapshot" });
      if (!exported.ok || !exported.snapshot) {
        adapterRef.current.showError(exported.error || "Couldn't read queue from active device.");
        return { ok: false as const, snapshot: null };
      }
      return { ok: true as const, snapshot: exported.snapshot };
    },
    [sendCommand],
  );

  const movePlaybackToDevice = useCallback(
    async (targetClientId: string) => {
      const target = devicesRef.current.find((entry) => entry.clientId === targetClientId);
      if (!target || targetClientId === effectiveSelfClientId) return false;
      setBusyTargetId(targetClientId);
      try {
        const movingFromRemoteId = controlledIdRef.current;
        const source = await resolveMoveSnapshot(movingFromRemoteId);
        if (!source.ok) return false;
        if (!source.snapshot) {
          attachToDevice(targetClientId);
          return true;
        }

        if (!fitsTransferCommand(targetClientId, source.snapshot)) {
          adapterRef.current.showError("Queue is too large to move right now.");
          return false;
        }

        const localGuard = captureLocalQueueGuard(movingFromRemoteId, adapterRef.current.state);
        if (localGuard) adapterRef.current.pauseLocal();
        const outcome = await sendCommand(targetClientId, {
          type: "transfer_in",
          snapshot: source.snapshot,
        });
        if (!outcome.ok) {
          adapterRef.current.showError(
            outcome.error || `Couldn't move playback to ${target.name}.`,
          );
          return false;
        }
        if (localGuard && isLocalQueueUnchanged(localGuard, adapterRef.current.state)) {
          adapterRef.current.clearLocalSilently();
        }

        clearVolumeThrottle();
        setControlledId(targetClientId);
        setRemoteAnchor(null);
        sendWebSocketMessage({ type: "player_attach", targetClientId });
        if (outcome.autoplayBlocked) {
          adapterRef.current.showInfo(`Tap Play on ${target.name} to start audio.`);
        }
        return true;
      } finally {
        setBusyTargetId(null);
      }
    },
    [attachToDevice, clearVolumeThrottle, effectiveSelfClientId, resolveMoveSnapshot, sendCommand],
  );

  const pullPlaybackHere = useCallback(async () => {
    const targetId = controlledIdRef.current;
    if (!targetId) return false;
    setBusyTargetId(targetId);
    try {
      const exported = await sendCommand(targetId, { type: "export_snapshot" });
      if (!exported.ok) {
        adapterRef.current.showError(exported.error || "Couldn't move playback to this device.");
        return false;
      }
      if (!exported.snapshot) {
        adapterRef.current.showError("Queue is too large to move right now.");
        return false;
      }
      sendWebSocketMessage({ type: "player_attach", targetClientId: null });
      detachLocally();
      const imported = await adapterRef.current.importLocalSnapshot(exported.snapshot);
      if (imported.autoplayBlocked) {
        adapterRef.current.showInfo("Tap Play to resume audio on this device.");
      }
      return imported.ok;
    } finally {
      setBusyTargetId(null);
    }
  }, [detachLocally, sendCommand]);

  const getRemotePosition = useCallback(() => {
    const anchor = remoteAnchorRef.current;
    if (!anchor) return 0;
    return interpolatePosition(
      anchor.state.position,
      anchor.state.duration,
      anchor.state.isPlaying,
      anchor.anchoredAtMs,
      performance.now(),
    );
  }, []);

  const getRemoteBufferedEnd = useCallback(() => {
    const anchor = remoteAnchorRef.current;
    return anchor ? anchor.state.duration : 0;
  }, []);

  const subscribeRemoteSeek = useCallback((listener: () => void) => {
    remoteSeekListenersRef.current.add(listener);
    return () => {
      remoteSeekListenersRef.current.delete(listener);
    };
  }, []);

  const otherDevices = useMemo(
    () => effectiveDevices.filter((entry) => entry.clientId !== effectiveSelfClientId),
    [effectiveDevices, effectiveSelfClientId],
  );

  const controlledDevice = useMemo(
    () =>
      effectiveControlledId
        ? (effectiveDevices.find((entry) => entry.clientId === effectiveControlledId) ?? null)
        : null,
    [effectiveControlledId, effectiveDevices],
  );

  const remoteView = useMemo(
    () =>
      effectiveControlledId && effectiveRemoteAnchor
        ? toRemoteMirroredView(effectiveRemoteAnchor.state)
        : null,
    [effectiveControlledId, effectiveRemoteAnchor],
  );

  const connectValue = useMemo<AudioConnectValue>(
    () => ({
      selfClientId: effectiveSelfClientId,
      selfWriterId: adapter.identity.writerId,
      selfName: adapter.identity.name,
      devices: effectiveDevices,
      otherDevices,
      rosterReady: effectiveRosterReady,
      controlledDevice,
      isControllingRemote: Boolean(effectiveControlledId),
      busyTargetId,
      attachToDevice,
      movePlaybackToDevice,
      pullPlaybackHere,
      disconnectRemote,
    }),
    [
      adapter.identity.name,
      adapter.identity.writerId,
      attachToDevice,
      busyTargetId,
      controlledDevice,
      disconnectRemote,
      effectiveControlledId,
      effectiveDevices,
      effectiveRosterReady,
      effectiveSelfClientId,
      movePlaybackToDevice,
      otherDevices,
      pullPlaybackHere,
    ],
  );

  return {
    connectValue,
    controlledId: effectiveControlledId,
    remoteView,
    remoteAnchorRef,
    sendCommand,
    sendRemoteCommand,
    sendRemoteVolume,
    sendRemoteSeek,
    getRemotePosition,
    getRemoteBufferedEnd,
    subscribeRemoteSeek,
  };
}
