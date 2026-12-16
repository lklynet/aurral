import * as v from "valibot";
import {
  CONNECT_COMMAND_RATE_MAX,
  CONNECT_COMMAND_RATE_WINDOW_MS,
  MAX_CONNECT_QUEUE_ENTRIES,
  PLAYER_CONNECT_VERSION,
  REPEAT_MODES,
  type ConnectDeviceKind,
  type ConnectDeviceSummary,
  type ConnectPlayerState,
  type PlayerConnectChannelPayload,
} from "../../lib/playerConnect.ts";

const shortString = (max: number) => v.pipe(v.string(), v.maxLength(max));
const displayText = (limit: number) =>
  v.pipe(
    v.string(),
    v.transform((text) => {
      if (text.length <= limit) return text;
      const end = text.charCodeAt(limit - 1);
      return text.slice(0, end >= 0xd800 && end <= 0xdbff ? limit - 1 : limit);
    }),
  );
const nonEmptyShort = (max: number) =>
  v.pipe(v.string(), v.trim(), v.minLength(1), v.maxLength(max));
const nullableString = (max: number) => v.nullable(shortString(max));
const idValue = v.union([shortString(128), v.number()]);
const nullableId = v.nullable(idValue);
const repeatModeSchema = v.picklist(REPEAT_MODES);
const deviceKindSchema = v.picklist(["desktop", "mobile", "web"]);

const queueSourceSchema = v.object({
  type: shortString(64),
  id: idValue,
  label: v.optional(displayText(200)),
  href: v.optional(shortString(500)),
  seed: v.optional(v.record(v.string(), v.unknown())),
  libraryQueue: v.optional(v.record(v.string(), v.unknown())),
});

const trackSchema = v.object({
  entryId: shortString(128),
  id: shortString(128),
  title: displayText(300),
  artist: displayText(300),
  album: displayText(300),
  src: shortString(1000),
  artwork: nullableString(1000),
  artworkSource: v.optional(nullableString(64)),
  streamFormat: v.optional(nullableString(32)),
  durationMs: v.optional(v.nullable(v.number())),
  isPreview: v.optional(v.boolean()),
  recordHistory: v.optional(v.boolean()),
  artistMbid: v.optional(nullableString(64)),
  albumMbid: v.optional(nullableString(64)),
  trackMbid: v.optional(nullableString(64)),
  libraryTrackId: v.optional(nullableId),
  libraryAlbumId: v.optional(nullableId),
  libraryArtistId: v.optional(nullableId),
  favoriteId: v.optional(nullableString(128)),
  queueSource: v.optional(v.nullable(queueSourceSchema)),
});

const trackListSchema = v.pipe(v.array(trackSchema), v.maxLength(MAX_CONNECT_QUEUE_ENTRIES));
const orderSchema = v.pipe(
  v.array(v.pipe(v.number(), v.integer(), v.minValue(0))),
  v.maxLength(MAX_CONNECT_QUEUE_ENTRIES),
);

const transferPayloadSchema = v.object({
  queue: trackListSchema,
  playbackOrder: orderSchema,
  currentIndex: v.pipe(v.number(), v.integer(), v.minValue(-1)),
  position: v.pipe(v.number(), v.minValue(0)),
  isShuffleEnabled: v.boolean(),
  repeatMode: repeatModeSchema,
  source: v.nullable(queueSourceSchema),
  autoplay: v.boolean(),
});

const playerStateSchema = v.object({
  revision: v.pipe(v.number(), v.integer(), v.minValue(0)),
  queueIncluded: v.boolean(),
  windowStart: v.optional(v.pipe(v.number(), v.integer(), v.minValue(0))),
  queue: v.optional(trackListSchema),
  playbackOrder: v.optional(orderSchema),
  currentIndex: v.pipe(v.number(), v.integer(), v.minValue(-1)),
  currentTrack: v.nullable(trackSchema),
  source: v.optional(v.nullable(queueSourceSchema)),
  isPlaying: v.boolean(),
  isStarting: v.boolean(),
  isLoading: v.boolean(),
  position: v.pipe(v.number(), v.minValue(0)),
  duration: v.pipe(v.number(), v.minValue(0)),
  volume: v.pipe(v.number(), v.minValue(0), v.maxValue(1)),
  muted: v.boolean(),
  canSetVolume: v.boolean(),
  isShuffleEnabled: v.boolean(),
  repeatMode: repeatModeSchema,
  autoplayEnabled: v.optional(v.boolean()),
  outputLabel: nullableString(120),
  playbackError: nullableString(300),
  updatedAt: v.optional(v.number(), 0),
});

const commandSchema = v.variant("type", [
  v.object({ type: v.literal("toggle_play_pause") }),
  v.object({ type: v.literal("play") }),
  v.object({ type: v.literal("pause") }),
  v.object({ type: v.literal("next") }),
  v.object({ type: v.literal("previous") }),
  v.object({ type: v.literal("seek"), position: v.pipe(v.number(), v.minValue(0)) }),
  v.object({
    type: v.literal("set_volume"),
    volume: v.pipe(v.number(), v.minValue(0), v.maxValue(1)),
  }),
  v.object({ type: v.literal("set_muted"), muted: v.boolean() }),
  v.object({ type: v.literal("toggle_mute") }),
  v.object({ type: v.literal("set_shuffle"), enabled: v.boolean() }),
  v.object({ type: v.literal("toggle_shuffle") }),
  v.object({ type: v.literal("toggle_repeat") }),
  v.object({ type: v.literal("set_autoplay"), enabled: v.boolean() }),
  v.object({
    type: v.literal("skip_to"),
    playbackIndex: v.pipe(v.number(), v.integer(), v.minValue(0)),
    revision: v.optional(v.pipe(v.number(), v.integer(), v.minValue(0))),
  }),
  v.object({
    type: v.literal("remove_entry"),
    entryId: nonEmptyShort(128),
    revision: v.optional(v.pipe(v.number(), v.integer(), v.minValue(0))),
  }),
  v.object({
    type: v.literal("reorder_upcoming"),
    entryIds: v.pipe(v.array(nonEmptyShort(128)), v.maxLength(MAX_CONNECT_QUEUE_ENTRIES)),
    revision: v.optional(v.pipe(v.number(), v.integer(), v.minValue(0))),
  }),
  v.object({
    type: v.literal("clear_queue"),
    revision: v.optional(v.pipe(v.number(), v.integer(), v.minValue(0))),
  }),
  v.object({
    type: v.literal("clear_upcoming"),
    revision: v.optional(v.pipe(v.number(), v.integer(), v.minValue(0))),
  }),
  v.object({
    type: v.literal("undo_clear"),
    undoToken: nonEmptyShort(128),
    expectedRevision: v.optional(v.pipe(v.number(), v.integer(), v.minValue(0))),
  }),
  v.object({
    type: v.literal("play_queue"),
    tracks: trackListSchema,
    startTrackId: v.optional(nullableId),
    source: v.optional(v.nullable(queueSourceSchema)),
    shuffle: v.optional(v.boolean()),
  }),
  v.object({
    type: v.literal("queue_next"),
    tracks: trackListSchema,
    source: v.optional(v.nullable(queueSourceSchema)),
  }),
  v.object({
    type: v.literal("add_to_queue"),
    tracks: trackListSchema,
    source: v.optional(v.nullable(queueSourceSchema)),
  }),
  v.object({
    type: v.literal("start_radio"),
    seed: v.record(v.string(), v.unknown()),
    label: displayText(200),
    first: v.optional(v.nullable(trackSchema)),
  }),
  v.object({
    type: v.literal("start_library_queue"),
    spec: v.record(v.string(), v.unknown()),
    label: displayText(200),
    shuffle: v.optional(v.boolean()),
    first: v.optional(v.nullable(trackSchema)),
    initialTracks: v.optional(trackListSchema),
    startTrackId: v.optional(nullableId),
  }),
  v.object({
    type: v.literal("transfer_in"),
    snapshot: transferPayloadSchema,
  }),
  v.object({ type: v.literal("export_snapshot") }),
]);

const playerHelloSchema = v.object({
  type: v.literal("player_hello"),
  version: v.literal(PLAYER_CONNECT_VERSION),
  writerId: nonEmptyShort(128),
  name: nonEmptyShort(80),
  kind: deviceKindSchema,
  canSetVolume: v.boolean(),
  outputLabel: nullableString(120),
});

const playerStateMsgSchema = v.object({
  type: v.literal("player_state"),
  state: playerStateSchema,
});

const playerAttachSchema = v.object({
  type: v.literal("player_attach"),
  targetClientId: v.nullable(nonEmptyShort(128)),
});

const playerCommandMsgSchema = v.object({
  type: v.literal("player_command"),
  requestId: nonEmptyShort(128),
  targetClientId: nonEmptyShort(128),
  command: commandSchema,
});

const playerCommandResultSchema = v.object({
  type: v.literal("player_command_result"),
  requestId: nonEmptyShort(128),
  toClientId: nonEmptyShort(128),
  ok: v.boolean(),
  result: v.optional(v.unknown()),
  error: v.optional(shortString(300)),
  autoplayBlocked: v.optional(v.boolean()),
  revision: v.optional(v.pipe(v.number(), v.integer(), v.minValue(0))),
  undoToken: v.optional(nonEmptyShort(128)),
  snapshot: v.optional(transferPayloadSchema),
});

const connectMessageSchema = v.variant("type", [
  playerHelloSchema,
  playerStateMsgSchema,
  playerAttachSchema,
  playerCommandMsgSchema,
  playerCommandResultSchema,
]);

export type ConnectSender = (clientId: string, payload: PlayerConnectChannelPayload) => boolean;

type DeviceSession = {
  clientId: string;
  userId: number;
  writerId: string;
  baseName: string;
  kind: ConnectDeviceKind;
  canSetVolume: boolean;
  outputLabel: string | null;
  connectedAt: number;
  lastState: ConnectPlayerState | null;
  attachedTo: string | null;
  needsFullState: boolean;
  resyncTimer: ReturnType<typeof setTimeout> | null;
  resyncAttempts: number;
  commandTimestamps: number[];
};

type PendingRequest = {
  requestId: string;
  fromClientId: string;
  targetClientId: string;
  userId: number;
  createdAt: number;
};

const PENDING_REQUEST_TTL_MS = 15_000;
const STATE_RESYNC_BASE_DELAY_MS = 250;
const STATE_RESYNC_MAX_DELAY_MS = 5_000;

function mergeStoredState(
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

export class PlayerConnectRegistry {
  declare sessions: Map<string, DeviceSession>;
  declare userSessions: Map<number, Set<string>>;
  declare pendingRequests: Map<string, PendingRequest>;
  declare sendToClient: ConnectSender;

  constructor(sendToClient: ConnectSender) {
    this.sessions = new Map();
    this.userSessions = new Map();
    this.pendingRequests = new Map();
    this.sendToClient = sendToClient;
  }

  private getUserSessionList(userId: number): DeviceSession[] {
    const ids = this.userSessions.get(userId);
    if (!ids) return [];
    const list: DeviceSession[] = [];
    for (const id of ids) {
      const session = this.sessions.get(id);
      if (session) list.push(session);
    }
    list.sort((a, b) => a.connectedAt - b.connectedAt || a.clientId.localeCompare(b.clientId));
    return list;
  }

  private sessionPlaybackSummary(session: DeviceSession) {
    const state = session.lastState;
    const track = state?.currentTrack ?? null;
    return {
      canSetVolume: state ? state.canSetVolume : session.canSetVolume,
      outputLabel: state ? state.outputLabel : session.outputLabel,
      hasQueue: track !== null,
      isPlaying: state ? state.isPlaying || state.isStarting : false,
      trackTitle: track ? track.title : null,
      trackArtist: track ? track.artist : null,
    };
  }

  private buildRoster(userId: number): ConnectDeviceSummary[] {
    const sessions = this.getUserSessionList(userId);
    const nameCounts = new Map<string, number>();
    for (const session of sessions) {
      nameCounts.set(session.baseName, (nameCounts.get(session.baseName) ?? 0) + 1);
    }
    const nameIndices = new Map<string, number>();

    return sessions.map((session) => {
      const total = nameCounts.get(session.baseName) ?? 1;
      const index = (nameIndices.get(session.baseName) ?? 0) + 1;
      nameIndices.set(session.baseName, index);
      const name = total > 1 ? `${session.baseName} (${index})` : session.baseName;
      return {
        clientId: session.clientId,
        writerId: session.writerId,
        name,
        kind: session.kind,
        ...this.sessionPlaybackSummary(session),
      };
    });
  }

  private broadcastRoster(userId: number) {
    const devices = this.buildRoster(userId);
    const ids = this.userSessions.get(userId);
    if (!ids) return;
    for (const clientId of ids) {
      this.sendToClient(clientId, {
        type: "player_roster",
        selfClientId: clientId,
        devices,
      });
    }
  }

  private prunePendingRequests(now: number) {
    for (const [key, entry] of this.pendingRequests) {
      if (now - entry.createdAt > PENDING_REQUEST_TTL_MS) {
        this.pendingRequests.delete(key);
      }
    }
  }

  private allowCommand(session: DeviceSession, now: number) {
    const cutoff = now - CONNECT_COMMAND_RATE_WINDOW_MS;
    session.commandTimestamps = session.commandTimestamps.filter((ts) => ts > cutoff);
    if (session.commandTimestamps.length >= CONNECT_COMMAND_RATE_MAX) return false;
    session.commandTimestamps.push(now);
    return true;
  }

  private handleHello(
    clientId: string,
    userId: number,
    message: v.InferOutput<typeof playerHelloSchema>,
  ) {
    const existing = this.sessions.get(clientId);
    if (existing && existing.userId !== userId) {
      this.handleDisconnect(clientId);
    }
    if (existing && existing.userId === userId) {
      existing.writerId = message.writerId;
      existing.baseName = message.name;
      existing.kind = message.kind;
      existing.canSetVolume = message.canSetVolume;
      existing.outputLabel = message.outputLabel;
    } else {
      const next: DeviceSession = {
        clientId,
        userId,
        writerId: message.writerId,
        baseName: message.name,
        kind: message.kind,
        canSetVolume: message.canSetVolume,
        outputLabel: message.outputLabel,
        connectedAt: Date.now(),
        lastState: null,
        attachedTo: null,
        needsFullState: false,
        resyncTimer: null,
        resyncAttempts: 0,
        commandTimestamps: [],
      };
      this.sessions.set(clientId, next);
    }
    let bucket = this.userSessions.get(userId);
    if (!bucket) {
      bucket = new Set();
      this.userSessions.set(userId, bucket);
    }
    bucket.add(clientId);
    this.broadcastRoster(userId);
  }

  private clearPeerResync(peer: DeviceSession) {
    if (peer.resyncTimer) {
      clearTimeout(peer.resyncTimer);
      peer.resyncTimer = null;
    }
    peer.needsFullState = false;
    peer.resyncAttempts = 0;
  }

  private schedulePeerResync(peer: DeviceSession, hostClientId: string) {
    if (peer.resyncTimer) return;
    const delayMs = Math.min(
      STATE_RESYNC_BASE_DELAY_MS * 2 ** Math.min(peer.resyncAttempts, 5),
      STATE_RESYNC_MAX_DELAY_MS,
    );
    peer.resyncAttempts += 1;
    const timer = setTimeout(() => {
      peer.resyncTimer = null;
      const currentPeer = this.sessions.get(peer.clientId);
      const currentHost = this.sessions.get(hostClientId);
      if (currentPeer) currentPeer.resyncTimer = null;
      if (
        !currentPeer ||
        !currentHost ||
        currentPeer.attachedTo !== hostClientId ||
        !currentHost.lastState
      ) {
        return;
      }
      this.deliverStateToPeer(currentPeer, currentHost, currentHost.lastState, true);
    }, delayMs);
    timer.unref();
    peer.resyncTimer = timer;
  }

  private deliverStateToPeer(
    peer: DeviceSession,
    host: DeviceSession,
    state: ConnectPlayerState,
    forceFull = false,
  ) {
    const needsQueue = (forceFull || peer.needsFullState) && !state.queueIncluded;
    const cached = host.lastState;
    const outgoing: ConnectPlayerState =
      needsQueue && cached?.queue !== undefined
        ? {
            ...state,
            queueIncluded: true,
            windowStart: state.windowStart ?? cached.windowStart ?? 0,
            queue: cached.queue,
            playbackOrder: cached.playbackOrder,
            source: cached.source,
          }
        : state;

    const delivered = this.sendToClient(peer.clientId, {
      type: "player_state",
      fromClientId: host.clientId,
      state: outgoing,
    });
    if (delivered) {
      this.clearPeerResync(peer);
      return;
    }
    if (outgoing.queueIncluded || peer.needsFullState) {
      peer.needsFullState = true;
      this.schedulePeerResync(peer, host.clientId);
    }
  }

  private handleState(
    clientId: string,
    userId: number,
    message: v.InferOutput<typeof playerStateMsgSchema>,
  ) {
    const session = this.sessions.get(clientId);
    if (!session || session.userId !== userId) return;

    const prevSummaryKey = this.summaryKey(session);
    const stampedState: ConnectPlayerState = {
      ...message.state,
      updatedAt: Date.now(),
    };
    session.lastState = mergeStoredState(session.lastState, stampedState);
    session.canSetVolume = stampedState.canSetVolume;
    session.outputLabel = stampedState.outputLabel;

    const ids = this.userSessions.get(userId);
    if (ids) {
      for (const peerId of ids) {
        if (peerId === clientId) continue;
        const peer = this.sessions.get(peerId);
        if (peer?.attachedTo === clientId) {
          this.deliverStateToPeer(peer, session, stampedState);
        }
      }
    }

    if (this.summaryKey(session) !== prevSummaryKey) {
      this.broadcastRoster(userId);
    }
  }

  private summaryKey(session: DeviceSession) {
    return JSON.stringify([session.baseName, this.sessionPlaybackSummary(session)]);
  }

  private handleAttach(
    clientId: string,
    userId: number,
    message: v.InferOutput<typeof playerAttachSchema>,
  ) {
    const session = this.sessions.get(clientId);
    if (!session || session.userId !== userId) return;

    this.clearPeerResync(session);

    if (message.targetClientId === null) {
      session.attachedTo = null;
      return;
    }

    if (message.targetClientId === clientId) {
      session.attachedTo = null;
      return;
    }

    const target = this.sessions.get(message.targetClientId);
    if (!target || target.userId !== userId) {
      session.attachedTo = null;
      this.sendToClient(clientId, {
        type: "player_detached",
        targetClientId: message.targetClientId,
        reason: "offline",
      });
      return;
    }

    session.attachedTo = target.clientId;
    if (target.lastState) {
      this.deliverStateToPeer(session, target, target.lastState, true);
    }
    this.sendToClient(target.clientId, {
      type: "player_state_request",
      reason: "attach",
    });
  }

  private handleCommand(
    clientId: string,
    userId: number,
    message: v.InferOutput<typeof playerCommandMsgSchema>,
  ) {
    const session = this.sessions.get(clientId);
    if (!session || session.userId !== userId) return;

    const now = Date.now();
    this.prunePendingRequests(now);

    if (!this.allowCommand(session, now)) {
      this.sendToClient(clientId, {
        type: "player_command_result",
        requestId: message.requestId,
        fromClientId: message.targetClientId,
        ok: false,
        error: "Too many playback commands",
      });
      return;
    }

    const target = this.sessions.get(message.targetClientId);
    if (!target || target.userId !== userId || target.clientId === clientId) {
      this.sendToClient(clientId, {
        type: "player_command_result",
        requestId: message.requestId,
        fromClientId: message.targetClientId,
        ok: false,
        error: "Target device is offline",
      });
      return;
    }

    const pendingKey = `${clientId}:${message.requestId}`;
    this.pendingRequests.set(pendingKey, {
      requestId: message.requestId,
      fromClientId: clientId,
      targetClientId: target.clientId,
      userId,
      createdAt: now,
    });

    const delivered = this.sendToClient(target.clientId, {
      type: "player_command",
      requestId: message.requestId,
      fromClientId: clientId,
      command: message.command,
    });
    if (!delivered) {
      this.pendingRequests.delete(pendingKey);
      this.sendToClient(clientId, {
        type: "player_command_result",
        requestId: message.requestId,
        fromClientId: target.clientId,
        ok: false,
        error: "Target device is unavailable",
      });
    }
  }

  private handleCommandResult(
    clientId: string,
    userId: number,
    message: v.InferOutput<typeof playerCommandResultSchema>,
  ) {
    const pendingKey = `${message.toClientId}:${message.requestId}`;
    const pending = this.pendingRequests.get(pendingKey);
    if (
      !pending ||
      pending.targetClientId !== clientId ||
      pending.userId !== userId ||
      pending.fromClientId !== message.toClientId
    ) {
      return;
    }
    this.pendingRequests.delete(pendingKey);

    this.sendToClient(message.toClientId, {
      type: "player_command_result",
      requestId: message.requestId,
      fromClientId: clientId,
      ok: message.ok,
      result: message.result,
      error: message.error,
      autoplayBlocked: message.autoplayBlocked,
      revision: message.revision,
      undoToken: message.undoToken,
      snapshot: message.snapshot,
    });
  }

  handleMessage(clientId: string, userId: number | null, raw: unknown): boolean {
    if (userId == null || !Number.isFinite(userId)) return false;
    const parsed = v.safeParse(connectMessageSchema, raw);
    if (!parsed.success) return false;

    const message = parsed.output;
    switch (message.type) {
      case "player_hello":
        this.handleHello(clientId, userId, message);
        return true;
      case "player_state":
        this.handleState(clientId, userId, message);
        return true;
      case "player_attach":
        this.handleAttach(clientId, userId, message);
        return true;
      case "player_command":
        this.handleCommand(clientId, userId, message);
        return true;
      case "player_command_result":
        this.handleCommandResult(clientId, userId, message);
        return true;
    }
  }

  handleDisconnect(clientId: string) {
    const session = this.sessions.get(clientId);
    if (!session) return;
    this.clearPeerResync(session);
    const { userId } = session;
    this.sessions.delete(clientId);
    const bucket = this.userSessions.get(userId);
    if (bucket) {
      bucket.delete(clientId);
      if (bucket.size === 0) this.userSessions.delete(userId);
    }

    for (const [key, pending] of this.pendingRequests) {
      if (pending.targetClientId === clientId) {
        this.pendingRequests.delete(key);
        this.sendToClient(pending.fromClientId, {
          type: "player_command_result",
          requestId: pending.requestId,
          fromClientId: clientId,
          ok: false,
          error: "Target device disconnected",
        });
      } else if (pending.fromClientId === clientId) {
        this.pendingRequests.delete(key);
      }
    }

    if (bucket) {
      for (const peerId of bucket) {
        const peer = this.sessions.get(peerId);
        if (peer?.attachedTo === clientId) {
          this.clearPeerResync(peer);
          peer.attachedTo = null;
          this.sendToClient(peerId, {
            type: "player_detached",
            targetClientId: clientId,
            reason: "offline",
          });
        }
      }
    }

    this.broadcastRoster(userId);
  }

  clear() {
    for (const session of this.sessions.values()) {
      this.clearPeerResync(session);
    }
    this.sessions.clear();
    this.userSessions.clear();
    this.pendingRequests.clear();
  }

  resendRosterForClient(clientId: string, userId: number | null) {
    if (userId == null || !Number.isFinite(userId)) return;
    const session = this.sessions.get(clientId);
    if (!session || session.userId !== userId) return;
    this.sendToClient(clientId, {
      type: "player_roster",
      selfClientId: clientId,
      devices: this.buildRoster(userId),
    });
  }

  getDevicesForUser(userId: number): ConnectDeviceSummary[] {
    return this.buildRoster(userId);
  }
}

export const createPlayerConnectRegistry = (sendToClient: ConnectSender) =>
  new PlayerConnectRegistry(sendToClient);
