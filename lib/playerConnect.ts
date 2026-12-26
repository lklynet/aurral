export const PLAYER_CONNECT_VERSION = 1;
export const PLAYER_CONNECT_CHANNEL = "player-connect";
export const MAX_CONNECT_QUEUE_ENTRIES = 1000;
export const MAX_CONNECT_MESSAGE_BYTES = 128 * 1024;
export const CONNECT_COMMAND_RATE_WINDOW_MS = 2000;
export const CONNECT_COMMAND_RATE_MAX = 40;

export type ConnectDeviceKind = "desktop" | "mobile" | "web";
export const REPEAT_MODES = ["off", "all", "one", "smart"] as const;
export type ConnectRepeatMode = (typeof REPEAT_MODES)[number];

export type ConnectQueueSource = {
  type: string;
  id: string | number;
  label?: string;
  href?: string;
  seed?: Record<string, unknown>;
  libraryQueue?: Record<string, unknown>;
};

export type ConnectTrack = {
  entryId: string;
  id: string;
  title: string;
  artist: string;
  album: string;
  src: string;
  artwork: string | null;
  artworkSource?: string | null;
  streamFormat?: string | null;
  durationMs?: number | null;
  isPreview?: boolean;
  recordHistory?: boolean;
  artistMbid?: string | null;
  albumMbid?: string | null;
  trackMbid?: string | null;
  libraryTrackId?: string | number | null;
  libraryAlbumId?: string | number | null;
  libraryArtistId?: string | number | null;
  favoriteId?: string | null;
  queueSource?: ConnectQueueSource | null;
  queued?: boolean;
};

export type ConnectTransferPayload = {
  queue: ConnectTrack[];
  playbackOrder: number[];
  currentIndex: number;
  position: number;
  isShuffleEnabled: boolean;
  repeatMode: ConnectRepeatMode;
  source: ConnectQueueSource | null;
  autoplay: boolean;
};

export type ConnectDeviceSummary = {
  clientId: string;
  writerId: string;
  name: string;
  kind: ConnectDeviceKind;
  canSetVolume: boolean;
  outputLabel: string | null;
  hasQueue: boolean;
  isPlaying: boolean;
  trackTitle: string | null;
  trackArtist: string | null;
};

export type ConnectPlayerState = {
  revision: number;
  queueIncluded: boolean;
  windowStart?: number;
  queue?: ConnectTrack[];
  playbackOrder?: number[];
  currentIndex: number;
  currentTrack: ConnectTrack | null;
  source?: ConnectQueueSource | null;
  isPlaying: boolean;
  isStarting: boolean;
  isLoading: boolean;
  position: number;
  duration: number;
  volume: number;
  muted: boolean;
  canSetVolume: boolean;
  isShuffleEnabled: boolean;
  repeatMode: ConnectRepeatMode;
  autoplayEnabled?: boolean;
  outputLabel: string | null;
  playbackError: string | null;
  updatedAt: number;
};

export type ConnectCommand =
  | { type: "toggle_play_pause" }
  | { type: "play" }
  | { type: "pause" }
  | { type: "next" }
  | { type: "previous" }
  | { type: "seek"; position: number }
  | { type: "set_volume"; volume: number }
  | { type: "set_muted"; muted: boolean }
  | { type: "toggle_mute" }
  | { type: "set_shuffle"; enabled: boolean }
  | { type: "toggle_shuffle" }
  | { type: "toggle_repeat" }
  | { type: "set_autoplay"; enabled: boolean }
  | { type: "skip_to"; playbackIndex: number; revision?: number }
  | { type: "remove_entry"; entryId: string; revision?: number }
  | { type: "reorder_upcoming"; entryIds: string[]; revision?: number }
  | { type: "clear_queue"; revision?: number }
  | { type: "clear_upcoming"; revision?: number }
  | {
      type: "undo_clear";
      undoToken: string;
      expectedRevision?: number;
    }
  | {
      type: "play_queue";
      tracks: ConnectTrack[];
      startTrackId?: string | number | null;
      source?: ConnectQueueSource | null;
      shuffle?: boolean;
    }
  | {
      type: "queue_next";
      tracks: ConnectTrack[];
      source?: ConnectQueueSource | null;
    }
  | {
      type: "add_to_queue";
      tracks: ConnectTrack[];
      source?: ConnectQueueSource | null;
    }
  | {
      type: "start_radio";
      seed: Record<string, unknown>;
      label: string;
      first?: ConnectTrack | null;
    }
  | {
      type: "start_library_queue";
      spec: Record<string, unknown>;
      label: string;
      shuffle?: boolean;
      first?: ConnectTrack | null;
      initialTracks?: ConnectTrack[];
      startTrackId?: string | number | null;
    }
  | { type: "transfer_in"; snapshot: ConnectTransferPayload }
  | { type: "export_snapshot" };

export type ConnectCommandOutcome = {
  ok: boolean;
  result?: unknown;
  error?: string;
  autoplayBlocked?: boolean;
  revision?: number;
  undoToken?: string;
  snapshot?: ConnectTransferPayload;
};

export type PlayerConnectClientMessage =
  | {
      type: "player_hello";
      version: number;
      writerId: string;
      name: string;
      kind: ConnectDeviceKind;
      canSetVolume: boolean;
      outputLabel: string | null;
    }
  | {
      type: "player_state";
      state: ConnectPlayerState;
    }
  | {
      type: "player_attach";
      targetClientId: string | null;
    }
  | {
      type: "player_command";
      requestId: string;
      targetClientId: string;
      command: ConnectCommand;
    }
  | {
      type: "player_command_result";
      requestId: string;
      toClientId: string;
      ok: boolean;
      result?: unknown;
      error?: string;
      autoplayBlocked?: boolean;
      revision?: number;
      undoToken?: string;
      snapshot?: ConnectTransferPayload;
    };

export type PlayerConnectChannelPayload =
  | {
      type: "player_roster";
      selfClientId: string;
      devices: ConnectDeviceSummary[];
    }
  | {
      type: "player_state";
      fromClientId: string;
      state: ConnectPlayerState;
    }
  | {
      type: "player_state_request";
      reason: "attach";
    }
  | {
      type: "player_command";
      requestId: string;
      fromClientId: string;
      command: ConnectCommand;
    }
  | {
      type: "player_command_result";
      requestId: string;
      fromClientId: string;
      ok: boolean;
      result?: unknown;
      error?: string;
      autoplayBlocked?: boolean;
      revision?: number;
      undoToken?: string;
      snapshot?: ConnectTransferPayload;
    }
  | {
      type: "player_detached";
      targetClientId: string;
      reason: "offline" | "rejected";
    };

export const PLAYER_CONNECT_CLIENT_MESSAGE_TYPES = new Set<string>([
  "player_hello",
  "player_state",
  "player_attach",
  "player_command",
  "player_command_result",
]);

export function mergePlayerState(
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
