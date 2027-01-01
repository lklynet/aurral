import { WebSocketServer, type RawData, type WebSocket } from "ws";
import type { IncomingMessage, Server } from "node:http";
import { EventEmitter } from "node:events";
import * as v from "valibot";
import { dbOps, userOps } from "../db/helpers/index.ts";
import { asAppError } from "../../lib/errors.ts";
import { isRecord } from "../../lib/isRecord.ts";
import {
  MAX_CONNECT_MESSAGE_BYTES,
  PLAYER_CONNECT_CHANNEL,
  PLAYER_CONNECT_CLIENT_MESSAGE_TYPES,
  type PlayerConnectChannelPayload,
} from "../../lib/playerConnect.ts";
import { LOUNGE_CHANNEL, type LoungeChannelPayload } from "../../lib/lounge.ts";
import { APP_VERSION } from "../config/constants.ts";
import { logger } from "./logger.ts";
import { isSetupLocked } from "./setupLink.ts";
import { bindLoungeTransport, loungeTransport } from "./loungeTransport.ts";
import { createPlayerConnectRegistry, type PlayerConnectRegistry } from "./playerConnectService.ts";
import { attachPluginPlaybackObserver } from "./plugins/pluginPlayback.ts";
import {
  isCrossSite,
  isProxyAuthEnabled,
  resolveLocalNetworkBypassUser,
  resolveSessionUserFromToken,
  resolveProxyUser,
} from "./auth.ts";
import type { getPlaylistStatusSnapshot } from "./playlists/playlistStatusSnapshot.ts";
import type { ReadyQueueTrack } from "./queueTracks.ts";

type DiscoveryUpdateFields = {
  isUpdating: boolean;
  configured?: boolean;
  phase?: string | null;
  progress?: number;
  progressMessage?: string;
  error?: string;
  reason?: string;
  provider?: string | null;
  lastUpdated?: string | null;
};

export type WebSocketChannelPayload =
  | {
      type: "library_scan_completed";
      albumMbids?: string[] | null;
      artistMbids?: string[] | null;
      readyTracks?: ReadyQueueTrack[];
    }
  | { type: "library_downloads_changed" }
  | { type: "library_genres_updated" }
  | { type: "library_names_updated" }
  | { type: "friend_libraries_updated" }
  | { type: "release_metadata_refreshed" }
  | { type: "playlist_status"; status: ReturnType<typeof getPlaylistStatusSnapshot> }
  | ({ type: "discovery_update" } & DiscoveryUpdateFields)
  | {
      type: "plugin_action_finished";
      ok: boolean;
      message: string;
      refresh?: "page" | "library" | "playlists" | { section: string };
    }
  | { type: "play_queue_changed"; changed: number; changedBy: string }
  | LoungeChannelPayload
  | PlayerConnectChannelPayload;

export type WebSocketChannelMessage = {
  channel: string;
  timestamp: number;
} & WebSocketChannelPayload;

export type WebSocketServerMessage =
  | { type: "connected"; clientId: string; subscriptions: string[]; version: string }
  | { type: "subscribed"; channels: string[]; subscriptions: string[] }
  | { type: "unsubscribed"; channels: string[]; subscriptions: string[] }
  | { type: "pong"; timestamp: number }
  | WebSocketChannelMessage;

const clientMessageSchema = v.fallback(
  v.object({ type: v.optional(v.string()), channels: v.optional(v.array(v.string())) }),
  {},
);

type ClientUser = NonNullable<ReturnType<typeof resolveSessionUserFromToken>>;

type WebSocketClient = {
  id: string;
  ws: WebSocket;
  user: ClientUser | null;
  authSource: "session" | "local-network-bypass" | null;
  sessionToken?: string;
  subscriptions: Set<string>;
  connectedAt: number;
  lastSentAt?: number;
  _lastPlaylistStatusHashByChannel?: Map<string, string>;
};

const isAuthRequired = () => {
  const settings = dbOps.getSettings();
  if (!settings.onboardingComplete) return false;
  return isProxyAuthEnabled() || userOps.countUsers() > 0;
};

const MAX_CLIENT_BUFFER_BYTES = 1024 * 1024;
export const SERVER_HEARTBEAT_INTERVAL_MS = 20_000;

function rawDataByteLength(data: RawData): number {
  if (typeof data === "string") return Buffer.byteLength(data);
  if (Buffer.isBuffer(data)) return data.byteLength;
  if (Array.isArray(data)) return data.reduce((sum, chunk) => sum + chunk.byteLength, 0);
  return data.byteLength;
}

class WebSocketService extends EventEmitter {
  declare wss: WebSocketServer | null;
  declare clients: Set<WebSocketClient>;
  declare clientsById: Map<string, WebSocketClient>;
  declare subscriptions: Map<string, unknown>;
  declare startTime: number;
  declare playerConnect: PlayerConnectRegistry;
  declare heartbeatTimer: NodeJS.Timeout | null;

  constructor() {
    super();
    this.wss = null;
    this.clients = new Set();
    this.clientsById = new Map();
    this.subscriptions = new Map();
    this.startTime = Date.now();
    this.heartbeatTimer = null;
    this.playerConnect = createPlayerConnectRegistry((clientId, payload) =>
      this.sendToClientChannel(clientId, PLAYER_CONNECT_CHANNEL, payload),
    );
    attachPluginPlaybackObserver(this.playerConnect);
  }

  initialize(server: Server) {
    this.startTime = Date.now();
    this.wss = new WebSocketServer({
      server,
      path: "/ws",
    });

    this.wss.on("connection", (ws, req) => {
      this.handleConnection(ws, req);
    });

    this.syncHeartbeatTimer();

    logger.info("system", "WebSocket server initialized on /ws");
    return this;
  }

  private syncHeartbeatTimer() {
    if (this.clients.size > 0) {
      if (!this.heartbeatTimer) {
        this.heartbeatTimer = setInterval(
          () => this.sendIdleHeartbeats(),
          Math.floor(SERVER_HEARTBEAT_INTERVAL_MS / 2),
        );
        this.heartbeatTimer.unref();
      }
      return;
    }
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
  }

  authenticateConnection(req: IncomingMessage, strict: boolean) {
    const requestUrl = new URL(req.url || "", "http://localhost");
    const token = requestUrl.searchParams.get("token")?.trim();
    let user: WebSocketClient["user"] = resolveSessionUserFromToken(token);
    const sessionToken = user && token ? token : undefined;
    if (!user && !strict) user = resolveProxyUser(req);
    if (user) {
      return { user, authSource: "session" as const, sessionToken };
    }
    if (!strict) {
      user = resolveLocalNetworkBypassUser({
        headers: req.headers,
        socket: req.socket,
        connection: req.connection,
        ip: req.socket.remoteAddress || "",
      });
      if (user) {
        return { user, authSource: "local-network-bypass" as const, sessionToken: undefined };
      }
    }
    return null;
  }

  handleConnection(
    ws: WebSocket,
    req: IncomingMessage,
    options: { strictSessionOnly?: boolean } = {},
  ) {
    if (isSetupLocked(req.headers.cookie)) {
      ws.close(4401, "Unauthorized");
      return;
    }
    const strict = options.strictSessionOnly === true;
    let sessionUser: WebSocketClient["user"] = null;
    let authSource: WebSocketClient["authSource"] = null;
    let sessionToken: string | undefined;
    if (strict || isAuthRequired() || isCrossSite(req)) {
      const auth = this.authenticateConnection(req, strict);
      if (!auth) {
        ws.close(4401, "Unauthorized");
        return;
      }
      sessionUser = auth.user;
      authSource = auth.authSource;
      sessionToken = auth.sessionToken;
    }

    const clientId = this.generateClientId();

    const now = Date.now();
    const client: WebSocketClient = {
      id: clientId,
      ws,
      user: sessionUser,
      authSource,
      sessionToken,
      subscriptions: new Set(["status"]),
      connectedAt: now,
      lastSentAt: now,
    };

    this.clients.add(client);
    this.clientsById.set(clientId, client);
    this.syncHeartbeatTimer();
    logger.info("system", "Client connected", { clientId, totalClients: this.clients.size });

    ws.on("message", (message) => {
      this.handleMessage(client, message);
    });

    ws.on("close", () => {
      this.clients.delete(client);
      this.clientsById.delete(clientId);
      this.syncHeartbeatTimer();
      this.playerConnect.handleDisconnect(clientId);
      delete client._lastPlaylistStatusHashByChannel;
      this.emit("subscriptions-changed");
      logger.info("system", "Client disconnected", { clientId, totalClients: this.clients.size });
    });

    ws.on("error", (error) => {
      logger.error("system", "Client error", { clientId, error: error.message });
      this.clients.delete(client);
      this.clientsById.delete(clientId);
      this.syncHeartbeatTimer();
      this.playerConnect.handleDisconnect(clientId);
      delete client._lastPlaylistStatusHashByChannel;
      this.emit("subscriptions-changed");
    });

    this.send(client, {
      type: "connected",
      clientId,
      subscriptions: Array.from(client.subscriptions),
      version: APP_VERSION,
    });
  }

  private dispatchStandardMessage(client: WebSocketClient, parsed: unknown) {
    const message = v.parse(clientMessageSchema, parsed);
    switch (message.type) {
      case "subscribe":
        this.handleSubscribe(client, message.channels || []);
        break;
      case "unsubscribe":
        this.handleUnsubscribe(client, message.channels || []);
        break;
      case "ping":
        this.send(client, { type: "pong", timestamp: Date.now() });
        break;
      case undefined:
      default:
        logger.warn("system", "Unknown WebSocket message type", { messageType: message.type });
    }
  }

  handleMessage(client: WebSocketClient, rawMessage: RawData) {
    try {
      if (rawDataByteLength(rawMessage) > MAX_CONNECT_MESSAGE_BYTES) {
        logger.info("system", "Ignored oversize WebSocket message", { clientId: client.id });
        return;
      }
      const parsed: unknown = JSON.parse(rawMessage.toString());
      if (
        isRecord(parsed) &&
        typeof parsed.type === "string" &&
        PLAYER_CONNECT_CLIENT_MESSAGE_TYPES.has(parsed.type)
      ) {
        const userId = client.user?.id == null ? null : Number(client.user.id);
        this.playerConnect.handleMessage(client.id, userId, parsed);
        return;
      }
      this.dispatchStandardMessage(client, parsed);
    } catch (error) {
      logger.error("system", "Failed to parse WebSocket message", {
        error: asAppError(error)?.message,
      });
    }
  }

  handleSubscribe(client: WebSocketClient, channels: string[]) {
    for (const channel of channels) client.subscriptions.add(channel);

    this.send(client, {
      type: "subscribed",
      channels,
      subscriptions: Array.from(client.subscriptions),
    });
    if (channels.includes(PLAYER_CONNECT_CHANNEL) || channels.includes("*")) {
      const userId = client.user?.id == null ? null : Number(client.user.id);
      this.playerConnect.resendRosterForClient(client.id, userId);
    }
    if (channels.includes(LOUNGE_CHANNEL) || channels.includes("*")) {
      const userId = client.user?.id == null ? 0 : Number(client.user.id);
      const initial = loungeTransport.getInitialStateForUser?.(userId);
      if (initial) {
        this.send(client, {
          type: "lounge_sync",
          channel: LOUNGE_CHANNEL,
          timestamp: Date.now(),
          lounges: initial.lounges,
          current: initial.current,
        });
      }
    }
    this.emit("subscriptions-changed");
  }

  handleUnsubscribe(client: WebSocketClient, channels: string[]) {
    for (const channel of channels) {
      client.subscriptions.delete(channel);
      client._lastPlaylistStatusHashByChannel?.delete(channel);
      if (channel === "*") delete client._lastPlaylistStatusHashByChannel;
      if (channel === PLAYER_CONNECT_CHANNEL || channel === "*") {
        this.playerConnect.handleDisconnect(client.id);
      }
    }

    this.send(client, {
      type: "unsubscribed",
      channels,
      subscriptions: Array.from(client.subscriptions),
    });
    this.emit("subscriptions-changed");
  }

  send(client: WebSocketClient, data: WebSocketServerMessage, now = Date.now()) {
    if (client.ws.readyState === 1 && client.ws.bufferedAmount < MAX_CLIENT_BUFFER_BYTES) {
      client.ws.send(JSON.stringify(data));
      client.lastSentAt = now;
      return true;
    }
    return false;
  }

  sendIdleHeartbeats(now = Date.now(), intervalMs = SERVER_HEARTBEAT_INTERVAL_MS) {
    let sent = 0;
    for (const client of this.clients) {
      if (now - (client.lastSentAt ?? client.connectedAt) < intervalMs) continue;
      if (this.send(client, { type: "pong", timestamp: now }, now)) {
        sent++;
      }
    }
    return sent;
  }

  sendToClientChannel(clientId: string, channel: string, data: WebSocketChannelPayload) {
    const client = this.clientsById.get(clientId);
    if (!client) return false;
    if (!client.subscriptions.has(channel) && !client.subscriptions.has("*")) return false;
    return this.send(client, {
      channel,
      timestamp: Date.now(),
      ...data,
    });
  }

  clientReceivesChannel(client: WebSocketClient, channel: string, targetUserId: number | null) {
    if (targetUserId != null) {
      const clientUserId = client.user ? Number(client.user.id) : 0;
      if (clientUserId !== targetUserId) return false;
    }
    if (!client.subscriptions.has(channel) && !client.subscriptions.has("*")) return false;
    return client.ws.readyState === 1;
  }

  broadcast(
    channel: string,
    data: WebSocketChannelPayload,
    { userId = null }: { userId?: number | null } = {},
  ) {
    if (process.env.AURRAL_BACKGROUND_WORKER_GROUP && process.connected && process.send) {
      process.send({ type: "websocket-broadcast", channel, data, userId });
      return 0;
    }
    const targetUserId = userId == null ? null : Number(userId);
    const now = Date.now();
    const message = JSON.stringify({
      channel,
      timestamp: now,
      ...data,
    });

    let sent = 0;
    for (const client of this.clients) {
      if (this.clientReceivesChannel(client, channel, targetUserId)) {
        client.ws.send(message);
        client.lastSentAt = now;
        sent++;
      }
    }

    return sent;
  }

  broadcastPerClient(
    channel: string,
    buildData: (client: WebSocketClient) => WebSocketChannelPayload | null,
  ) {
    let sent = 0;
    for (const client of this.clients) {
      if (!(client.subscriptions.has(channel) || client.subscriptions.has("*"))) {
        continue;
      }
      if (client.ws.readyState !== 1) {
        continue;
      }
      const payload = buildData(client);
      if (!payload) {
        continue;
      }
      const now = Date.now();
      client.ws.send(
        JSON.stringify({
          channel,
          timestamp: now,
          ...payload,
        }),
      );
      client.lastSentAt = now;
      sent++;
    }
    return sent;
  }

  reconcileAuthState() {
    for (const client of this.clients) {
      if (client.authSource !== "local-network-bypass") {
        continue;
      }
      if (client.ws.readyState !== 1) {
        continue;
      }
      try {
        client.ws.close(4401, "Unauthorized");
      } catch {}
    }
  }

  disconnectUser(userId: number) {
    const targetUserId = Number(userId);
    if (!Number.isFinite(targetUserId)) return 0;
    loungeTransport.onDisconnectUser?.(targetUserId);
    return this.disconnect(
      (client) => Number(client.user?.id) === targetUserId,
      4403,
      "Account inactive",
    );
  }

  disconnectSession(token: string) {
    return this.disconnect((client) => client.sessionToken === token, 4401, "Signed out");
  }

  disconnect(matches: (client: WebSocketClient) => boolean, code: number, reason: string) {
    let disconnected = 0;
    for (const client of [...this.clients]) {
      if (!matches(client)) continue;
      this.clients.delete(client);
      this.clientsById.delete(client.id);
      this.playerConnect.handleDisconnect(client.id);
      client.subscriptions.clear();
      delete client._lastPlaylistStatusHashByChannel;
      client.user = null;
      try {
        client.ws.close(code, reason);
      } catch {}
      disconnected++;
    }
    if (disconnected) {
      this.syncHeartbeatTimer();
      this.emit("subscriptions-changed");
    }
    return disconnected;
  }

  emitDiscoveryUpdate(
    data: DiscoveryUpdateFields,
    { userId = null }: { userId?: number | null } = {},
  ) {
    this.broadcast(
      "discovery",
      {
        type: "discovery_update",
        ...data,
      },
      { userId },
    );
  }

  getStats() {
    const channelStats: Record<string, number> = {};
    for (const client of this.clients) {
      for (const channel of client.subscriptions) {
        channelStats[channel] = (channelStats[channel] || 0) + 1;
      }
    }

    return {
      totalClients: this.clients.size,
      channels: channelStats,
      uptime: this.wss ? Date.now() - this.startTime : 0,
    };
  }

  hasConnectedClient(clientId: string, userId: number): boolean {
    const client = this.clientsById.get(clientId);
    if (!client || client.ws.readyState !== 1) return false;
    const clientUserId = client.user?.id == null ? 0 : Number(client.user.id);
    return clientUserId === userId;
  }

  generateClientId() {
    return `ws_${Date.now()}_${Math.random().toString(36).substr(2, 9)}`;
  }

  close() {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    if (this.wss) {
      for (const client of this.clients) {
        client.ws.close();
      }
      this.clients.clear();
      this.clientsById.clear();
      this.playerConnect.clear();
      this.wss.close();
      this.wss = null;
      this.emit("subscriptions-changed");
    }
  }
}

export const websocketService = new WebSocketService();

bindLoungeTransport({
  onBroadcastUserState: (userId, lounge) => {
    websocketService.broadcast(LOUNGE_CHANNEL, { type: "lounge_state", lounge }, { userId });
  },
  onNotifyUserEnded: (userId, loungeId, reason) => {
    websocketService.broadcast(
      LOUNGE_CHANNEL,
      { type: "lounge_ended", loungeId, reason },
      { userId },
    );
  },
  onBroadcastListChanged: (lounges) => {
    websocketService.broadcast(LOUNGE_CHANNEL, { type: "lounge_list_changed", lounges });
  },
  isClientConnected: (clientId, userId) => websocketService.hasConnectedClient(clientId, userId),
});
