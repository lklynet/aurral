import { GUEST } from "./server.ts";
import type {
  WebSocketChannelMessage,
  WebSocketServerMessage,
} from "../../../backend/services/websocketService.ts";
import { isRecord } from "../../../lib/isRecord.ts";
import {
  MAX_CONNECT_MESSAGE_BYTES,
  type PlayerConnectClientMessage,
} from "../../../lib/playerConnect.ts";
import { API_BASE_URL, getRequestToken } from "./api/core.ts";

function getWsUrl() {
  const url = new URL("/ws", new URL(API_BASE_URL, window.location.href));
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  const token = getRequestToken();
  if (token) url.searchParams.set("token", token);
  return url.toString();
}

type ChannelListener = (message: WebSocketChannelMessage) => void;
type StatusListener = (isConnected: boolean) => void;

const RELOADED_FOR_VERSION_KEY = "aurral:reloaded-for-version";

const isServerMessage = (value: unknown): value is WebSocketServerMessage =>
  isRecord(value) && typeof value.type === "string";

const reloadIfServerChanged = (serverVersion: string) => {
  if (import.meta.env.VITE_HOSTED || serverVersion === import.meta.env.VITE_APP_VERSION) {
    return false;
  }
  try {
    if (sessionStorage.getItem(RELOADED_FOR_VERSION_KEY) === serverVersion) return false;
    sessionStorage.setItem(RELOADED_FOR_VERSION_KEY, serverVersion);
  } catch {
    return false;
  }
  window.location.reload();
  return true;
};

const OPEN = WebSocket.OPEN;
const CONNECTING = WebSocket.CONNECTING;
const CLOSING = WebSocket.CLOSING;
const CLOSE_DELAY_MS = 1000;
const HEARTBEAT_INTERVAL_MS = 30000;
const HEARTBEAT_TIMEOUT_MS = 10000;

let socket: WebSocket | null = null;
let socketClientId: string | null = null;
let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
let closeTimer: ReturnType<typeof setTimeout> | null = null;
let heartbeatInterval: ReturnType<typeof setInterval> | null = null;
let heartbeatTimeout: ReturnType<typeof setTimeout> | null = null;
let lastInboundAt = 0;
let reconnectAttempts = 0;
let shouldReconnect = false;
let closeWhenPossible = false;

const channelListeners = new Map<string, Set<ChannelListener>>();
const statusListeners = new Set<StatusListener>();
const clientIdWaiters = new Set<(clientId: string) => void>();

const notifyConnectionState = (isConnected: boolean) => {
  for (const listener of statusListeners) {
    listener(isConnected);
  }
};

const hasActiveListeners = () =>
  statusListeners.size > 0 ||
  Array.from(channelListeners.values()).some((listeners) => listeners.size > 0);

const getActiveChannels = () =>
  Array.from(channelListeners.entries())
    .filter(([, listeners]) => listeners.size > 0)
    .map(([channel]) => channel);

const clearReconnectTimer = () => {
  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
};

const clearCloseTimer = () => {
  if (closeTimer) {
    clearTimeout(closeTimer);
    closeTimer = null;
  }
};

const clearHeartbeatTimeout = () => {
  if (heartbeatTimeout) {
    clearTimeout(heartbeatTimeout);
    heartbeatTimeout = null;
  }
};

const clearHeartbeat = () => {
  clearHeartbeatTimeout();
  lastInboundAt = 0;
  if (heartbeatInterval) {
    clearInterval(heartbeatInterval);
    heartbeatInterval = null;
  }
};

const sendSubscriptionUpdate = (type: "subscribe" | "unsubscribe", channels: string[]) => {
  if (!channels.length || socket?.readyState !== OPEN) return;
  try {
    socket.send(JSON.stringify({ type, channels }));
  } catch {}
};

const syncSubscriptions = () => {
  sendSubscriptionUpdate("subscribe", getActiveChannels());
};

const scheduleReconnect = () => {
  if (!shouldReconnect || !hasActiveListeners()) return;
  clearReconnectTimer();
  const delay = Math.min(1000 * Math.pow(2, reconnectAttempts), 15000);
  reconnectAttempts += 1;
  reconnectTimer = setTimeout(() => {
    connectSocket();
  }, delay);
};

const retireSocket = (currentSocket: WebSocket) => {
  if (socket !== currentSocket) return;
  socket = null;
  socketClientId = null;
  clearHeartbeat();
  notifyConnectionState(false);
  try {
    currentSocket.close(4000, "Heartbeat timeout");
  } catch {}
  if (shouldReconnect && hasActiveListeners()) {
    scheduleReconnect();
  }
};

const sendHeartbeat = (currentSocket: WebSocket) => {
  if (socket !== currentSocket || currentSocket.readyState !== OPEN) return false;
  clearHeartbeatTimeout();
  try {
    currentSocket.send(JSON.stringify({ type: "ping", timestamp: Date.now() }));
  } catch {
    retireSocket(currentSocket);
    return false;
  }
  heartbeatTimeout = setTimeout(() => {
    heartbeatTimeout = null;
    retireSocket(currentSocket);
  }, HEARTBEAT_TIMEOUT_MS);
  return true;
};

const startHeartbeat = (currentSocket: WebSocket) => {
  clearHeartbeat();
  lastInboundAt = Date.now();
  heartbeatInterval = setInterval(() => {
    if (Date.now() - lastInboundAt < HEARTBEAT_INTERVAL_MS) return;
    sendHeartbeat(currentSocket);
  }, HEARTBEAT_INTERVAL_MS);
};

function connectSocket() {
  if (GUEST) return;
  clearReconnectTimer();
  clearCloseTimer();

  if (!hasActiveListeners()) {
    shouldReconnect = false;
    return;
  }

  shouldReconnect = true;

  if (socket && (socket.readyState === OPEN || socket.readyState === CONNECTING)) {
    return;
  }

  closeWhenPossible = false;
  let currentSocket: WebSocket;
  try {
    currentSocket = new WebSocket(getWsUrl());
  } catch {
    socket = null;
    notifyConnectionState(false);
    scheduleReconnect();
    return;
  }
  socket = currentSocket;

  currentSocket.onopen = () => {
    if (socket !== currentSocket) {
      try {
        currentSocket.close();
      } catch {}
      return;
    }
    reconnectAttempts = 0;
    syncSubscriptions();
    notifyConnectionState(true);
    startHeartbeat(currentSocket);

    if (closeWhenPossible && !hasActiveListeners()) {
      try {
        socket.close();
      } catch {}
    }
  };

  currentSocket.onmessage = (event) => {
    if (socket !== currentSocket) return;
    lastInboundAt = Date.now();
    clearHeartbeatTimeout();
    try {
      const msg: unknown = JSON.parse(String(event.data));
      if (!isServerMessage(msg)) return;
      if (msg.type === "pong") {
        return;
      }
      if (msg.type === "connected") {
        socketClientId = msg.clientId;
        if (reloadIfServerChanged(msg.version)) {
          socket = null;
          socketClientId = null;
          clearHeartbeat();
          currentSocket.close();
          return;
        }
        for (const waiter of [...clientIdWaiters]) {
          clientIdWaiters.delete(waiter);
          waiter(msg.clientId);
        }
        return;
      }
      if (!("channel" in msg)) return;
      const listeners = channelListeners.get(msg.channel);
      if (!listeners?.size) return;
      for (const listener of listeners) {
        listener(msg);
      }
    } catch {}
  };

  currentSocket.onerror = () => {
    if (socket !== currentSocket) return;
    notifyConnectionState(false);
  };

  currentSocket.onclose = () => {
    if (socket !== currentSocket) return;
    clearHeartbeat();
    notifyConnectionState(false);
    socket = null;
    socketClientId = null;
    if (shouldReconnect && hasActiveListeners()) {
      scheduleReconnect();
    }
  };
}

const scheduleCloseIfIdle = () => {
  clearCloseTimer();
  if (hasActiveListeners()) return;

  shouldReconnect = false;
  clearHeartbeat();
  closeTimer = setTimeout(() => {
    if (hasActiveListeners()) return;
    clearReconnectTimer();

    if (!socket) return;

    if (socket.readyState === CONNECTING) {
      closeWhenPossible = true;
      return;
    }

    if (socket.readyState !== CLOSING) {
      try {
        socket.close();
      } catch {}
    }
  }, CLOSE_DELAY_MS);
};

export const subscribeToChannel = (channel: string, listener: ChannelListener) => {
  clearCloseTimer();

  let listeners = channelListeners.get(channel);
  if (!listeners) {
    listeners = new Set();
    channelListeners.set(channel, listeners);
  }

  const needsSubscribe = listeners.size === 0;
  listeners.add(listener);
  connectSocket();

  if (needsSubscribe) {
    sendSubscriptionUpdate("subscribe", [channel]);
  }

  return () => {
    const currentListeners = channelListeners.get(channel);
    if (!currentListeners) return;

    currentListeners.delete(listener);
    if (currentListeners.size === 0) {
      channelListeners.delete(channel);
      sendSubscriptionUpdate("unsubscribe", [channel]);
    }

    scheduleCloseIfIdle();
  };
};

export const subscribeToStatus = (listener: StatusListener) => {
  clearCloseTimer();
  statusListeners.add(listener);
  listener(socket?.readyState === OPEN);
  connectSocket();

  return () => {
    statusListeners.delete(listener);
    scheduleCloseIfIdle();
  };
};

export const isWebSocketOpen = () => socket?.readyState === OPEN;

export const getWebSocketClientId = () => socketClientId;

export const waitForWebSocketClientId = (timeoutMs = 3000): Promise<string | null> => {
  if (socketClientId) return Promise.resolve(socketClientId);
  return new Promise((resolve) => {
    const finish = (clientId: string | null) => {
      window.clearTimeout(timer);
      clientIdWaiters.delete(onConnected);
      resolve(clientId);
    };
    const onConnected = (clientId: string) => finish(clientId);
    const timer = window.setTimeout(() => finish(socketClientId), timeoutMs);
    clientIdWaiters.add(onConnected);
    connectSocket();
  });
};

export const sendWebSocketMessage = (payload: PlayerConnectClientMessage): boolean => {
  if (socket?.readyState !== OPEN) return false;
  const serialized = JSON.stringify(payload);
  if (new TextEncoder().encode(serialized).byteLength > MAX_CONNECT_MESSAGE_BYTES) {
    return false;
  }
  try {
    socket.send(serialized);
    return true;
  } catch {
    return false;
  }
};
