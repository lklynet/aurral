import { WebSocketServer, type RawData, type WebSocket } from "ws";
import type { IncomingMessage, Server } from "node:http";
import { EventEmitter } from "node:events";
import * as v from "valibot";
import { dbOps, userOps } from "../db/helpers/index.ts";
import { asAppError } from "../../lib/errors.ts";
import { APP_VERSION } from "../config/constants.ts";
import { logger } from "./logger.ts";
import {
  isCrossSite,
  isProxyAuthEnabled,
  resolveLocalNetworkBypassUser,
  resolveSessionUserFromToken,
  resolveProxyUser,
} from "./auth.ts";
import type {
  LibraryDownloadRef,
  LibraryDownloadsChange,
} from "./downloadJobs/libraryDownloadEvents.ts";
import type { getPlaylistStatusSnapshot } from "./playlists/playlistStatusSnapshot.ts";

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
  | { type: "library_scan_completed"; albumMbids?: string[] | null; artistMbids?: string[] | null }
  | ({ type: "library_downloads_changed" } & LibraryDownloadsChange)
  | {
      type: "library_downloads_snapshot";
      jobs: LibraryDownloadRef[];
      first: boolean;
      complete: boolean;
    }
  | { type: "friend_libraries_updated" }
  | { type: "release_metadata_refreshed" }
  | { type: "playlist_status"; status: ReturnType<typeof getPlaylistStatusSnapshot> }
  | ({ type: "discovery_update" } & DiscoveryUpdateFields)
  | { type: "plugin_action_finished"; ok: boolean; message: string }
  | { type: "play_queue_changed"; changed: number; changedBy: string };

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

const EXPLICIT_CHANNELS = new Set(["library-downloads"]);

const isSubscribed = (client: { subscriptions: Set<string> }, channel: string) =>
  client.subscriptions.has(channel) ||
  (client.subscriptions.has("*") && !EXPLICIT_CHANNELS.has(channel));

type ClientUser = NonNullable<ReturnType<typeof resolveSessionUserFromToken>>;

export type WebSocketClient = {
  id: string;
  ws: WebSocket;
  user: ClientUser | null;
  authSource: "session" | "local-network-bypass" | null;
  sessionToken?: string;
  subscriptions: Set<string>;
  connectedAt: number;
  _lastPlaylistStatusHashByChannel?: Map<string, string>;
};

const isAuthRequired = () => {
  const settings = dbOps.getSettings();
  if (!settings.onboardingComplete) return false;
  return isProxyAuthEnabled() || userOps.countUsers() > 0;
};

class WebSocketService extends EventEmitter {
  declare wss: WebSocketServer | null;
  declare clients: Set<WebSocketClient>;
  declare subscriptions: Map<string, unknown>;
  declare startTime: number;

  constructor() {
    super();
    this.wss = null;
    this.clients = new Set();
    this.subscriptions = new Map();
    this.startTime = Date.now();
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

    logger.info("system", "WebSocket server initialized on /ws");
    return this;
  }

  handleConnection(
    ws: WebSocket,
    req: IncomingMessage,
    options: { strictSessionOnly?: boolean } = {},
  ) {
    let sessionUser: WebSocketClient["user"] = null;
    let authSource: WebSocketClient["authSource"] = null;
    let sessionToken: string | undefined;
    const strict = options.strictSessionOnly === true;
    if (strict || isAuthRequired() || isCrossSite(req)) {
      const requestUrl = new URL(req.url || "", "http://localhost");
      const token = requestUrl.searchParams.get("token")?.trim();
      sessionUser = resolveSessionUserFromToken(token);
      if (sessionUser && token) {
        sessionToken = token;
      } else if (!strict) {
        sessionUser = resolveProxyUser(req);
      }
      if (sessionUser) {
        authSource = "session";
      } else if (!strict) {
        sessionUser = resolveLocalNetworkBypassUser({
          headers: req.headers || {},
          socket: req.socket || {},
          connection: req.connection || {},
          ip: req.socket?.remoteAddress || "",
        });
        if (sessionUser) {
          authSource = "local-network-bypass";
        }
      }
      if (!sessionUser) {
        ws.close(4401, "Unauthorized");
        return;
      }
    }

    const clientId = this.generateClientId();

    const client: WebSocketClient = {
      id: clientId,
      ws,
      user: sessionUser,
      authSource,
      sessionToken,
      subscriptions: new Set(["status"]),
      connectedAt: Date.now(),
    };

    this.clients.add(client);
    logger.info("system", "Client connected", { clientId, totalClients: this.clients.size });

    ws.on("message", (message) => {
      this.handleMessage(client, message);
    });

    ws.on("close", () => {
      this.clients.delete(client);
      delete client._lastPlaylistStatusHashByChannel;
      this.emit("subscriptions-changed");
      logger.info("system", "Client disconnected", { clientId, totalClients: this.clients.size });
    });

    ws.on("error", (error) => {
      logger.error("system", "Client error", { clientId, error: error.message });
      this.clients.delete(client);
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

  handleMessage(client: WebSocketClient, rawMessage: RawData) {
    try {
      const message = v.parse(clientMessageSchema, JSON.parse(rawMessage.toString()));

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
    this.emit("subscribed", client, channels);
    this.emit("subscriptions-changed");
  }

  handleUnsubscribe(client: WebSocketClient, channels: string[]) {
    for (const channel of channels) {
      client.subscriptions.delete(channel);
      client._lastPlaylistStatusHashByChannel?.delete(channel);
      if (channel === "*") delete client._lastPlaylistStatusHashByChannel;
    }

    this.send(client, {
      type: "unsubscribed",
      channels,
      subscriptions: Array.from(client.subscriptions),
    });
    this.emit("subscriptions-changed");
  }

  send(client: WebSocketClient, data: WebSocketServerMessage) {
    if (client.ws.readyState === 1) {
      client.ws.send(JSON.stringify(data));
    }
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
    const message = JSON.stringify({
      channel,
      timestamp: Date.now(),
      ...data,
    });

    let sent = 0;
    for (const client of this.clients) {
      if (targetUserId != null && Number(client.user?.id) !== targetUserId) continue;
      if (isSubscribed(client, channel)) {
        if (client.ws.readyState === 1) {
          client.ws.send(message);
          sent++;
        }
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
      if (!isSubscribed(client, channel)) continue;
      if (client.ws.readyState !== 1) {
        continue;
      }
      const payload = buildData(client);
      if (!payload) {
        continue;
      }
      client.ws.send(
        JSON.stringify({
          channel,
          timestamp: Date.now(),
          ...payload,
        }),
      );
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
      client.subscriptions.clear();
      delete client._lastPlaylistStatusHashByChannel;
      client.user = null;
      try {
        client.ws.close(code, reason);
      } catch {}
      disconnected++;
    }
    if (disconnected) this.emit("subscriptions-changed");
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

  generateClientId() {
    return `ws_${Date.now()}_${Math.random().toString(36).substr(2, 9)}`;
  }

  close() {
    if (this.wss) {
      for (const client of this.clients) {
        client.ws.close();
      }
      this.clients.clear();
      this.wss.close();
      this.wss = null;
      this.emit("subscriptions-changed");
    }
  }
}

export const websocketService = new WebSocketService();
