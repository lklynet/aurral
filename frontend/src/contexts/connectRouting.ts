import { useCallback, useMemo } from "react";
import type { ConnectCommand, ConnectCommandOutcome } from "../../../lib/playerConnect.ts";
import {
  withOrigin,
  type LibraryQueueSpec,
  type QueueEntry,
  type QueueSource,
  type QueueTrackInput,
  type RadioSeed,
} from "../utils/audioQueue.ts";
import { getAppRoutePath } from "../utils/basePath.ts";
import { buildTransferPayload, serializeTrackInput } from "../utils/connectDevice.ts";
import type {
  AudioQueueActionsValue,
  AudioQueueValue,
  AudioVolumeValue,
} from "./audioQueueContext.ts";
import { serializeTrackListForRemote } from "./connectCommandRouter.ts";
import type { RemoteMirroredView } from "./usePlaybackConnect.ts";

type RoutingInput = {
  isControllingRemote: boolean;
  controlledId: string | null;
  remoteView: RemoteMirroredView | null;
  remoteDeviceName: string | null;
  canSetLocalVolume: boolean;
  localVolume: {
    volume: number;
    muted: boolean;
    setVolume: (volume: number) => void;
    setMuted: (muted: boolean) => void;
    toggleMute: () => void;
  };
  localActions: AudioQueueActionsValue;
  localState: {
    queue: QueueEntry[];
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
    isShuffleEnabled: boolean;
    repeatMode: AudioQueueValue["repeatMode"];
    autoplayEnabled: boolean;
    levelingEnabled: boolean;
    queueElsewhere: AudioQueueValue["queueElsewhere"];
  };
  sendCommandTo: (
    targetClientId: string,
    command: ConnectCommand,
  ) => Promise<ConnectCommandOutcome>;
  sendRemoteCommand: (command: ConnectCommand) => Promise<ConnectCommandOutcome>;
  sendRemoteVolume: (volume: number) => void;
  sendRemoteSeek: (position: number) => void;
  getRemotePosition: () => number;
  getRemoteBufferedEnd: () => number;
  subscribeRemoteSeek: (listener: () => void) => () => void;
  showInfo: (message: string) => void;
  showError: (message: string) => void;
};

function notifyIfBlocked(
  promise: Promise<ConnectCommandOutcome>,
  deviceName: string | null,
  showInfo: (message: string) => void,
) {
  void promise.then((outcome) => {
    if (outcome.autoplayBlocked) {
      showInfo(`Tap Play on ${deviceName || "the device"} to start audio.`);
    }
  });
}

function serializeSourceForRemote(source: QueueSource | null | undefined) {
  const originSource = withOrigin(source ?? null, getAppRoutePath());
  if (!originSource) return null;
  return {
    type: originSource.type,
    id: originSource.id,
    ...(originSource.label !== undefined && { label: originSource.label }),
    ...(originSource.href !== undefined && { href: originSource.href }),
  };
}

const EMPTY_REMOTE_VIEW: RemoteMirroredView = {
  revision: 0,
  windowStart: 0,
  queue: [],
  playbackOrder: [],
  upcoming: [],
  currentTrack: null,
  currentIndex: -1,
  source: null,
  activeSource: null,
  playbackError: null,
  isActive: false,
  isPlaying: false,
  isLoading: false,
  isStarting: false,
  duration: 0,
  volume: 1,
  muted: false,
  canSetVolume: false,
  isShuffleEnabled: false,
  repeatMode: "off",
  autoplayEnabled: true,
  outputLabel: null,
};

function resolveRoutedVolumeState(
  isControllingRemote: boolean,
  remoteVolume: number,
  remoteMuted: boolean,
  remoteCanSetVolume: boolean,
  localVolume: number,
  localMuted: boolean,
  canSetLocalVolume: boolean,
) {
  if (isControllingRemote) {
    return {
      volume: remoteVolume,
      muted: remoteMuted,
      canSetVolume: remoteCanSetVolume,
    };
  }
  return {
    volume: localVolume,
    muted: localMuted,
    canSetVolume: canSetLocalVolume,
  };
}

function buildRemoteAudioQueueValue(
  view: RemoteMirroredView,
  actionsValue: AudioQueueActionsValue,
  localState: RoutingInput["localState"],
  matchesSource: AudioQueueValue["matchesSource"],
): AudioQueueValue {
  return {
    queue: view.queue,
    upcoming: view.upcoming,
    currentTrack: view.currentTrack,
    currentIndex: view.currentIndex,
    source: view.source,
    activeSource: view.activeSource,
    playbackError: view.playbackError,
    isActive: view.isActive,
    isPlaying: view.isPlaying,
    isLoading: view.isLoading,
    isStarting: view.isStarting,
    duration: view.duration,
    ...actionsValue,
    isShuffleEnabled: view.isShuffleEnabled,
    repeatMode: view.repeatMode,
    autoplayEnabled: view.autoplayEnabled,
    levelingEnabled: localState.levelingEnabled,
    matchesSource,
    queueElsewhere: localState.queueElsewhere,
  };
}

export function useRoutedAudioValues(input: RoutingInput) {
  const {
    isControllingRemote,
    controlledId,
    remoteView,
    remoteDeviceName,
    canSetLocalVolume,
    localVolume,
    localActions,
    localState,
    sendCommandTo,
    sendRemoteCommand,
    sendRemoteVolume,
    sendRemoteSeek,
    getRemotePosition,
    getRemoteBufferedEnd,
    subscribeRemoteSeek,
    showInfo,
    showError,
  } = input;

  const setVolume = useCallback(
    (nextVolume: number) => {
      if (isControllingRemote) sendRemoteVolume(nextVolume);
      else localVolume.setVolume(nextVolume);
    },
    [isControllingRemote, localVolume, sendRemoteVolume],
  );

  const setMuted = useCallback(
    (muted: boolean) => {
      if (isControllingRemote) void sendRemoteCommand({ type: "set_muted", muted });
      else localVolume.setMuted(muted);
    },
    [isControllingRemote, localVolume, sendRemoteCommand],
  );

  const toggleMute = useCallback(() => {
    if (isControllingRemote) void sendRemoteCommand({ type: "toggle_mute" });
    else localVolume.toggleMute();
  }, [isControllingRemote, localVolume, sendRemoteCommand]);

  const seek = useCallback(
    (position: number) => {
      if (isControllingRemote) sendRemoteSeek(position);
      else localActions.seek(position);
    },
    [isControllingRemote, localActions, sendRemoteSeek],
  );

  const togglePlayPause = useCallback(() => {
    if (isControllingRemote) {
      notifyIfBlocked(sendRemoteCommand({ type: "toggle_play_pause" }), remoteDeviceName, showInfo);
      return;
    }
    localActions.togglePlayPause();
  }, [isControllingRemote, localActions, remoteDeviceName, sendRemoteCommand, showInfo]);

  const playNext = useCallback(() => {
    if (isControllingRemote) void sendRemoteCommand({ type: "next" });
    else localActions.playNext();
  }, [isControllingRemote, localActions, sendRemoteCommand]);

  const playPrevious = useCallback(() => {
    if (isControllingRemote) void sendRemoteCommand({ type: "previous" });
    else localActions.playPrevious();
  }, [isControllingRemote, localActions, sendRemoteCommand]);

  const setShuffleEnabled = useCallback(
    (enabled: boolean) => {
      if (isControllingRemote) void sendRemoteCommand({ type: "set_shuffle", enabled });
      else localActions.setShuffleEnabled(enabled);
    },
    [isControllingRemote, localActions, sendRemoteCommand],
  );

  const toggleShuffle = useCallback(() => {
    if (isControllingRemote) void sendRemoteCommand({ type: "toggle_shuffle" });
    else localActions.toggleShuffle();
  }, [isControllingRemote, localActions, sendRemoteCommand]);

  const toggleRepeat = useCallback(() => {
    if (isControllingRemote) void sendRemoteCommand({ type: "toggle_repeat" });
    else localActions.toggleRepeat();
  }, [isControllingRemote, localActions, sendRemoteCommand]);

  const setAutoplayEnabled = useCallback(
    (enabled: boolean) => {
      if (isControllingRemote) void sendRemoteCommand({ type: "set_autoplay", enabled });
      else localActions.setAutoplayEnabled(enabled);
    },
    [isControllingRemote, localActions, sendRemoteCommand],
  );

  const skipTo = useCallback(
    (playbackIndex: number) => {
      if (isControllingRemote) {
        void sendRemoteCommand({
          type: "skip_to",
          playbackIndex: (remoteView?.windowStart ?? 0) + playbackIndex,
          revision: remoteView?.revision,
        });
        return;
      }
      localActions.skipTo(playbackIndex);
    },
    [
      isControllingRemote,
      localActions,
      remoteView?.revision,
      remoteView?.windowStart,
      sendRemoteCommand,
    ],
  );

  const removeFromQueue = useCallback(
    (entryId: string) => {
      if (isControllingRemote) {
        void sendRemoteCommand({
          type: "remove_entry",
          entryId,
          revision: remoteView?.revision,
        });
        return;
      }
      localActions.removeFromQueue(entryId);
    },
    [isControllingRemote, localActions, remoteView?.revision, sendRemoteCommand],
  );

  const reorderUpcoming = useCallback(
    (entryIds: string[]) => {
      if (isControllingRemote) {
        void sendRemoteCommand({
          type: "reorder_upcoming",
          entryIds,
          revision: remoteView?.revision,
        });
        return;
      }
      localActions.reorderUpcoming(entryIds);
    },
    [isControllingRemote, localActions, remoteView?.revision, sendRemoteCommand],
  );

  const clearQueue = useCallback(() => {
    if (!isControllingRemote) return localActions.clearQueue();
    const targetId = controlledId;
    if (!targetId) return () => {};
    const snapshot = remoteView
      ? buildTransferPayload({
          queue: remoteView.queue,
          playbackOrder: remoteView.playbackOrder,
          currentIndex: remoteView.currentIndex,
          position: getRemotePosition(),
          isShuffleEnabled: remoteView.isShuffleEnabled,
          repeatMode: remoteView.repeatMode,
          source: remoteView.source,
          autoplay: remoteView.isPlaying || remoteView.isStarting,
        })
      : null;
    const clearPromise = sendCommandTo(targetId, {
      type: "clear_queue",
      revision: remoteView?.revision,
    });
    return () => {
      if (!snapshot) return;
      void clearPromise.then((outcome) => {
        if (!outcome.ok || outcome.revision === undefined) return;
        void sendCommandTo(targetId, {
          type: "restore_queue",
          snapshot,
          expectedRevision: outcome.revision,
        });
      });
    };
  }, [
    controlledId,
    getRemotePosition,
    isControllingRemote,
    localActions,
    remoteView,
    sendCommandTo,
  ]);

  const clearUpcoming = useCallback(() => {
    if (!isControllingRemote) return localActions.clearUpcoming();
    const targetId = controlledId;
    if (!targetId || !remoteView) return () => {};
    const fallbackSnapshot = buildTransferPayload({
      queue: remoteView.queue,
      playbackOrder: remoteView.playbackOrder,
      currentIndex: remoteView.currentIndex,
      position: getRemotePosition(),
      isShuffleEnabled: remoteView.isShuffleEnabled,
      repeatMode: remoteView.repeatMode,
      source: remoteView.source,
      autoplay: remoteView.isPlaying || remoteView.isStarting,
    });
    const clearPromise = sendCommandTo(targetId, {
      type: "clear_upcoming",
      revision: remoteView.revision,
    });
    return () => {
      void clearPromise.then((outcome) => {
        const snapshot = outcome.snapshot ?? fallbackSnapshot;
        if (!outcome.ok || !snapshot || outcome.revision === undefined) return;
        void sendCommandTo(targetId, {
          type: "restore_order",
          snapshot,
          expectedRevision: outcome.revision,
        });
      });
    };
  }, [
    controlledId,
    getRemotePosition,
    isControllingRemote,
    localActions,
    remoteView,
    sendCommandTo,
  ]);

  const playQueue = useCallback(
    (
      tracks: QueueTrackInput[],
      options: {
        startTrackId?: string | number | null;
        source?: QueueSource | null;
        shuffle?: boolean;
      } = {},
    ) => {
      if (!isControllingRemote) return localActions.playQueue(tracks, options);
      const serialized = serializeTrackListForRemote(tracks);
      if (serialized.length === 0) return false;
      void sendRemoteCommand({
        type: "play_queue",
        tracks: serialized,
        startTrackId: options.startTrackId ?? null,
        source: serializeSourceForRemote(options.source),
        shuffle: options.shuffle,
      }).then((outcome) => {
        if (!outcome.ok && outcome.error) showError(outcome.error);
      });
      return true;
    },
    [isControllingRemote, localActions, sendRemoteCommand, showError],
  );

  const playTrack = useCallback(
    (
      track: QueueTrackInput,
      options: { queue?: QueueTrackInput[]; source?: QueueSource | null } = {},
    ) => {
      if (!isControllingRemote) return localActions.playTrack(track, options);
      const single = serializeTrackInput(track);
      if (!single) return false;
      const list =
        Array.isArray(options.queue) && options.queue.length > 0 ? options.queue : [track];
      return playQueue(list, {
        startTrackId: single.id,
        source: options.source ?? null,
      });
    },
    [isControllingRemote, localActions, playQueue],
  );

  const queueNext = useCallback(
    (tracks: QueueTrackInput | QueueTrackInput[], options?: { source?: QueueSource | null }) => {
      if (!isControllingRemote) return localActions.queueNext(tracks, options);
      const serialized = serializeTrackListForRemote(tracks);
      if (serialized.length === 0) return false as const;
      const started = !remoteView?.currentTrack;
      void sendRemoteCommand({
        type: "queue_next",
        tracks: serialized,
        source: serializeSourceForRemote(options?.source),
      }).then((outcome) => {
        if (!outcome.ok && outcome.error) showError(outcome.error);
      });
      return started ? ("started" as const) : ("queued" as const);
    },
    [isControllingRemote, localActions, remoteView?.currentTrack, sendRemoteCommand, showError],
  );

  const addToQueue = useCallback(
    (tracks: QueueTrackInput | QueueTrackInput[], options?: { source?: QueueSource | null }) => {
      if (!isControllingRemote) return localActions.addToQueue(tracks, options);
      const serialized = serializeTrackListForRemote(tracks);
      if (serialized.length === 0) return false as const;
      const started = !remoteView?.currentTrack;
      void sendRemoteCommand({
        type: "add_to_queue",
        tracks: serialized,
        source: serializeSourceForRemote(options?.source),
      }).then((outcome) => {
        if (!outcome.ok && outcome.error) showError(outcome.error);
      });
      return started ? ("started" as const) : ("queued" as const);
    },
    [isControllingRemote, localActions, remoteView?.currentTrack, sendRemoteCommand, showError],
  );

  const startRadio = useCallback(
    async (seed: RadioSeed, options: { label: string; first?: QueueTrackInput | null }) => {
      if (!isControllingRemote) return localActions.startRadio(seed, options);
      const first = options.first ? serializeTrackInput(options.first) : null;
      const outcome = await sendRemoteCommand({
        type: "start_radio",
        seed,
        label: options.label,
        first,
      });
      if (!outcome.ok && outcome.error) showError(outcome.error);
      return outcome.ok;
    },
    [isControllingRemote, localActions, sendRemoteCommand, showError],
  );

  const startLibraryQueue = useCallback(
    async (
      spec: LibraryQueueSpec,
      options: {
        label: string;
        shuffle?: boolean;
        first?: QueueTrackInput | null;
        initialTracks?: QueueTrackInput[];
        startTrackId?: string | number | null;
      },
    ) => {
      if (!isControllingRemote) return localActions.startLibraryQueue(spec, options);
      const first = options.first ? serializeTrackInput(options.first) : null;
      const initialTracks = options.initialTracks
        ? serializeTrackListForRemote(options.initialTracks)
        : undefined;
      const outcome = await sendRemoteCommand({
        type: "start_library_queue",
        spec,
        label: options.label,
        shuffle: options.shuffle,
        first,
        initialTracks,
        startTrackId: options.startTrackId ?? null,
      });
      if (!outcome.ok && outcome.error) showError(outcome.error);
      return outcome.ok;
    },
    [isControllingRemote, localActions, sendRemoteCommand, showError],
  );

  const effectiveSource = isControllingRemote
    ? (remoteView?.activeSource ?? null)
    : localState.activeSource;

  const matchesSource = useCallback(
    (candidate: Partial<QueueSource> | null | undefined) => {
      if (!candidate || !effectiveSource) return false;
      if (candidate.type && candidate.type !== effectiveSource.type) return false;
      if (candidate.id != null && String(candidate.id) !== String(effectiveSource.id)) return false;
      return true;
    },
    [effectiveSource],
  );

  const remoteState = remoteView ?? EMPTY_REMOTE_VIEW;

  const volumeValue = useMemo<AudioVolumeValue>(
    () => ({
      ...resolveRoutedVolumeState(
        isControllingRemote,
        remoteState.volume,
        remoteState.muted,
        remoteState.canSetVolume,
        localVolume.volume,
        localVolume.muted,
        canSetLocalVolume,
      ),
      setVolume,
      setMuted,
      toggleMute,
    }),
    [
      canSetLocalVolume,
      isControllingRemote,
      localVolume.muted,
      localVolume.volume,
      remoteState.canSetVolume,
      remoteState.muted,
      remoteState.volume,
      setMuted,
      setVolume,
      toggleMute,
    ],
  );

  const actionsValue = useMemo<AudioQueueActionsValue>(
    () => ({
      getPosition: isControllingRemote ? getRemotePosition : localActions.getPosition,
      getBufferedEnd: isControllingRemote ? getRemoteBufferedEnd : localActions.getBufferedEnd,
      subscribeSeek: isControllingRemote ? subscribeRemoteSeek : localActions.subscribeSeek,
      seek,
      setVolume,
      setMuted,
      toggleMute,
      setShuffleEnabled,
      toggleRepeat,
      setAutoplayEnabled,
      setLevelingEnabled: localActions.setLevelingEnabled,
      startRadio,
      startLibraryQueue,
      playQueue,
      playTrack,
      togglePlayPause,
      playNext,
      playPrevious,
      clearQueue,
      skipTo,
      toggleShuffle,
      queueNext,
      addToQueue,
      removeFromQueue,
      reorderUpcoming,
      clearUpcoming,
      updateQueueArtwork: localActions.updateQueueArtwork,
      pickUpQueueElsewhere: localActions.pickUpQueueElsewhere,
    }),
    [
      addToQueue,
      clearQueue,
      clearUpcoming,
      getRemoteBufferedEnd,
      getRemotePosition,
      isControllingRemote,
      localActions,
      playNext,
      playPrevious,
      playQueue,
      playTrack,
      queueNext,
      removeFromQueue,
      reorderUpcoming,
      seek,
      setAutoplayEnabled,
      setMuted,
      setShuffleEnabled,
      setVolume,
      skipTo,
      startLibraryQueue,
      startRadio,
      subscribeRemoteSeek,
      toggleMute,
      togglePlayPause,
      toggleRepeat,
      toggleShuffle,
    ],
  );

  const value = useMemo<AudioQueueValue>(() => {
    if (isControllingRemote) {
      return buildRemoteAudioQueueValue(
        remoteView ?? EMPTY_REMOTE_VIEW,
        actionsValue,
        localState,
        matchesSource,
      );
    }
    return {
      ...localState,
      ...actionsValue,
      matchesSource,
    };
  }, [actionsValue, isControllingRemote, localState, matchesSource, remoteView]);

  return { volumeValue, actionsValue, value };
}
