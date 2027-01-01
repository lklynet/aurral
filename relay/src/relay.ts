import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { Duplex } from "node:stream";
import { WebSocket, WebSocketServer, type RawData } from "ws";
import {
  API_CORS_EXPOSE_HEADERS,
  API_CORS_PREFLIGHT_HEADERS,
  SHARE_CORS_EXPOSE_HEADERS,
  isAppOrigin,
  shareCorsPreflightHeaders,
} from "../../lib/connectCors.ts";
import {
  CONNECT_SLUG_PATTERN,
  parseConnectJwks,
  parseTunnelTicket,
  verifyConnectToken,
  type ConnectPublicJwk,
  type TunnelTicketPayload,
} from "../../lib/connectTokens.ts";
import {
  FRAME_PING,
  FRAME_PONG,
  FRAME_REQ_DATA,
  FRAME_REQ_END,
  FRAME_REQ_HEAD,
  FRAME_REQ_HEAD_END,
  FRAME_RES_DATA,
  FRAME_RES_END,
  FRAME_RES_FULL,
  FRAME_RES_HEAD,
  FRAME_STREAM_PAUSE,
  FRAME_STREAM_RESUME,
  FRAME_STREAM_RST,
  FRAME_TICKET_REFRESH,
  FRAME_WS_ACCEPTED,
  FRAME_WS_CLOSE,
  FRAME_WS_DATA_BIN,
  FRAME_WS_DATA_TEXT,
  FRAME_WS_OPEN,
  TUNNEL_CLOSE_EXPIRED,
  TUNNEL_CLOSE_REPLACED,
  TUNNEL_PROTOCOL_HEADER,
  TUNNEL_PROTOCOL_V2,
  TUNNEL_WINDOW_ACK_THRESHOLD_BYTES,
  decodeFrame,
  decodeJsonPayload,
  decodeResFullPayload,
  decodeTextPayload,
  encodeFrame,
  encodeJsonFrame,
  encodeWindowUpdateFrame,
  filterHeaders,
  isRootHtmlNavigation,
  parseResHead,
  parseWsAccepted,
  parseWsClose,
  safeWsCloseCode,
  safeWsCloseReason,
} from "../../lib/connectTunnel.ts";

interface RelayOptions {
  connectDomain?: string;
  appOrigin?: string;
  hubOrigin?: string;
  relaySecret?: string;
  trustedProxies?: readonly string[];
  publicKeys?: readonly ConnectPublicJwk[];
  maxStreamsPerTunnel?: number;
  maxBufferedBytes?: number;
  maxBytesPerSecondPerTunnel?: number;
  burstBytesPerTunnel?: number;
  expiryCheckIntervalMs?: number;
  now?: () => number;
  fetchImpl?: typeof fetch;
}

type PendingHttpStream = {
  kind: "http";
  res: ServerResponse;
  headersSent: boolean;
  backpressured: boolean;
  shaped: boolean;
  ended: boolean;
  sentBytes: number;
  unackedBytes: number;
  pendingChunks: Uint8Array[];
  pendingBytes: number;
};

type PendingWsStream = {
  kind: "ws";
  ws: WebSocket;
  accepted: boolean;
  pendingFrames: Uint8Array[];
  pendingBytes: number;
};

type ActiveTunnel = {
  slug: string;
  instanceId: string;
  ws: WebSocket;
  protocolVersion: 1 | 2;
  expiresAtMs: number;
  nextStreamId: number;
  streams: Map<number, PendingHttpStream | PendingWsStream>;
  bucketTokens: number;
  bucketUpdatedAtMs: number;
  pendingShapedBytes: number;
  shapedResumeTimer: ReturnType<typeof setTimeout> | null;
};

const JWKS_CACHE_TTL_MS = 60 * 60 * 1000;
const JWKS_MIN_REFRESH_MS = 30 * 1000;
const DEFAULT_MAX_BYTES_PER_SECOND_PER_TUNNEL = 2_500_000;
const DEFAULT_BURST_SECONDS = 10;
const MAX_SHAPED_QUEUE_BYTES_PER_STREAM = 16 * 1024 * 1024;
const MAX_SHAPED_QUEUE_BYTES_PER_TUNNEL = 32 * 1024 * 1024;
const SHAPING_FLUSH_SLICE_MS = 50;
const MIN_SHAPING_RESUME_DELAY_MS = 10;
const MAX_PENDING_WS_FRAMES = 64;
const MAX_PENDING_WS_BYTES = 256 * 1024;
const REQUEST_HEADER_STRIP = new Set([
  "host",
  "x-forwarded-for",
  "x-forwarded-host",
  "x-forwarded-proto",
  "x-real-ip",
  "cf-connecting-ip",
  "forwarded",
  "sec-ch-ua",
  "sec-ch-ua-mobile",
  "sec-ch-ua-platform",
  "sec-ch-ua-full-version",
  "sec-ch-ua-full-version-list",
  "sec-ch-ua-arch",
  "sec-ch-ua-model",
  "sec-fetch-dest",
  "sec-fetch-mode",
  "sec-fetch-user",
  "accept-language",
  "priority",
  "dnt",
  "sec-gpc",
  "upgrade-insecure-requests",
]);

function requestHasBody(req: IncomingMessage): boolean {
  if (req.headers["transfer-encoding"]) return true;
  const rawLength = req.headers["content-length"];
  if (rawLength === undefined) return false;
  const length = Number(Array.isArray(rawLength) ? rawLength[0] : rawLength);
  return Number.isFinite(length) && length > 0;
}

function toBytes(data: RawData): Uint8Array {
  if (Buffer.isBuffer(data)) return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  if (Array.isArray(data)) {
    const joined = Buffer.concat(data);
    return new Uint8Array(joined.buffer, joined.byteOffset, joined.byteLength);
  }
  return new Uint8Array(data);
}

function extractSlug(hostHeader: string | undefined, connectDomain: string): string | null {
  if (!hostHeader) return null;
  const hostname = hostHeader.split(":")[0]?.trim().toLowerCase() ?? "";
  const suffix = `.${connectDomain}`;
  if (!hostname.endsWith(suffix)) return null;
  const slug = hostname.slice(0, -suffix.length);
  return CONNECT_SLUG_PATTERN.test(slug) ? slug : null;
}

function bearerOrQueryTicket(req: IncomingMessage): string | null {
  const auth = req.headers.authorization ?? "";
  if (auth.startsWith("Bearer ")) return auth.slice(7).trim() || null;
  try {
    const url = new URL(req.url ?? "/", "http://relay.local");
    return url.searchParams.get("ticket")?.trim() || null;
  } catch {
    return null;
  }
}

function rejectUpgrade(socket: Duplex, status: number, text: string) {
  socket.write(
    `HTTP/1.1 ${status} ${text}\r\nConnection: close\r\nContent-Type: text/plain\r\nContent-Length: ${text.length}\r\n\r\n${text}`,
  );
  socket.destroy();
}

function safeCloseWs(target: WebSocket, code: number | undefined, reason?: string) {
  if (target.readyState !== WebSocket.OPEN && target.readyState !== WebSocket.CONNECTING) return;
  try {
    target.close(safeWsCloseCode(code), safeWsCloseReason(reason));
  } catch {
    target.terminate();
  }
}

function normalizeRemoteIp(value: string | undefined): string {
  const raw = (value ?? "").trim().toLowerCase();
  return raw.startsWith("::ffff:") ? raw.slice(7) : raw;
}

function resolveShapingConfig(options: RelayOptions, maxStreamResponseBytes: number) {
  const maxBytesPerSecond = Math.max(
    0,
    options.maxBytesPerSecondPerTunnel ?? DEFAULT_MAX_BYTES_PER_SECOND_PER_TUNNEL,
  );
  let burstBytes = 0;
  if (maxBytesPerSecond > 0) {
    burstBytes =
      options.burstBytesPerTunnel !== undefined && options.burstBytesPerTunnel > 0
        ? options.burstBytesPerTunnel
        : maxBytesPerSecond * DEFAULT_BURST_SECONDS;
  }
  const maxShapedQueueBytes = Math.max(maxStreamResponseBytes, MAX_SHAPED_QUEUE_BYTES_PER_STREAM);
  const maxShapedQueueBytesPerTunnel = Math.max(
    maxShapedQueueBytes,
    MAX_SHAPED_QUEUE_BYTES_PER_TUNNEL,
  );
  const shapingFlushTargetBytes =
    maxBytesPerSecond > 0
      ? Math.min(
          burstBytes,
          Math.max(1, Math.floor((maxBytesPerSecond * SHAPING_FLUSH_SLICE_MS) / 1000)),
        )
      : 0;
  return {
    maxBytesPerSecond,
    burstBytes,
    maxShapedQueueBytes,
    maxShapedQueueBytesPerTunnel,
    shapingFlushTargetBytes,
  };
}

function resolveRelayConfig(options: RelayOptions) {
  const maxBufferedBytes = options.maxBufferedBytes ?? 1024 * 1024;
  const maxStreamResponseBytes = maxBufferedBytes * 4;
  return {
    connectDomain: (options.connectDomain ?? "aurral.dev").replace(/^\.+|\.+$/g, "").toLowerCase(),
    appOrigin: (options.appOrigin ?? "https://music.aurral.org").replace(/\/+$/, ""),
    hubOrigin: (options.hubOrigin ?? "https://aurral.org").replace(/\/+$/, ""),
    trustedProxies: new Set((options.trustedProxies ?? []).map((ip) => normalizeRemoteIp(ip))),
    maxStreams: options.maxStreamsPerTunnel ?? 200,
    maxBufferedBytes,
    maxStreamResponseBytes,
    ...resolveShapingConfig(options, maxStreamResponseBytes),
    now: options.now ?? (() => Date.now()),
    fetchImpl: options.fetchImpl ?? fetch,
  };
}

export function createRelayServer(options: RelayOptions = {}) {
  const {
    connectDomain,
    appOrigin,
    hubOrigin,
    trustedProxies,
    maxStreams,
    maxBufferedBytes,
    maxStreamResponseBytes,
    maxBytesPerSecond,
    burstBytes,
    maxShapedQueueBytes,
    maxShapedQueueBytesPerTunnel,
    shapingFlushTargetBytes,
    now,
    fetchImpl,
  } = resolveRelayConfig(options);

  function resolveClientIp(req: IncomingMessage): string {
    const socketIp = normalizeRemoteIp(req.socket.remoteAddress);
    if (socketIp && trustedProxies.has(socketIp)) {
      const forwarded = req.headers["x-forwarded-for"];
      const raw = Array.isArray(forwarded) ? forwarded.join(",") : forwarded;
      if (raw) {
        const hops = raw
          .split(",")
          .map((hop) => normalizeRemoteIp(hop))
          .filter(Boolean);
        for (let index = hops.length - 1; index >= 0; index -= 1) {
          const hop = hops[index];
          if (hop && !trustedProxies.has(hop)) return hop;
        }
      }
    }
    return socketIp;
  }

  let cachedKeys: readonly ConnectPublicJwk[] = options.publicKeys ?? [];
  let keysFetchedAt = options.publicKeys ? Number.POSITIVE_INFINITY : 0;

  async function loadPublicKeys(forceRefresh = false): Promise<readonly ConnectPublicJwk[]> {
    if (options.publicKeys) return options.publicKeys;
    const current = now();
    if (!forceRefresh && cachedKeys.length > 0 && current - keysFetchedAt < JWKS_CACHE_TTL_MS) {
      return cachedKeys;
    }
    if (forceRefresh && current - keysFetchedAt < JWKS_MIN_REFRESH_MS && cachedKeys.length > 0) {
      return cachedKeys;
    }
    try {
      const response = await fetchImpl(`${hubOrigin}/v1/connect/keys`, {
        signal: AbortSignal.timeout(5000),
      });
      if (!response.ok) return cachedKeys;
      const parsed = parseConnectJwks(await response.json());
      if (parsed) {
        cachedKeys = parsed.keys;
        keysFetchedAt = current;
      }
    } catch {
      return cachedKeys;
    }
    return cachedKeys;
  }

  async function verifyTicket(ticket: string): Promise<TunnelTicketPayload | null> {
    const keys = await loadPublicKeys(false);
    let verified = await verifyConnectToken(ticket, keys, parseTunnelTicket, {
      expectedIss: hubOrigin,
      expectedAud: "aurral-relay",
      nowMs: now(),
    });
    if (!verified && !options.publicKeys) {
      const refreshed = await loadPublicKeys(true);
      verified = await verifyConnectToken(ticket, refreshed, parseTunnelTicket, {
        expectedIss: hubOrigin,
        expectedAud: "aurral-relay",
        nowMs: now(),
      });
    }
    return verified;
  }

  const tunnelsBySlug = new Map<string, ActiveTunnel>();
  const tunnelsByInstance = new Map<string, ActiveTunnel>();
  const statusQueue = new Map<string, Promise<void>>();

  function reportStatus(instanceId: string, online: boolean) {
    if (!options.relaySecret) return;
    const prev = statusQueue.get(instanceId) ?? Promise.resolve();
    const next = prev
      .then(async () => {
        await fetchImpl(`${hubOrigin}/v1/connect/relay/status`, {
          method: "POST",
          headers: {
            authorization: `Bearer ${options.relaySecret}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({ updates: [{ instanceId, online }] }),
          signal: AbortSignal.timeout(5000),
        });
      })
      .catch(() => undefined)
      .finally(() => {
        if (statusQueue.get(instanceId) === next) statusQueue.delete(instanceId);
      });
    statusQueue.set(instanceId, next);
  }

  function closeAllStreams(tunnel: ActiveTunnel) {
    for (const [, stream] of tunnel.streams) {
      if (stream.kind === "http") {
        if (!stream.headersSent && !stream.res.writableEnded) {
          stream.res.writeHead(502, { "content-type": "application/json" });
          stream.res.end(JSON.stringify({ error: "tunnel_closed" }));
        } else if (!stream.res.writableEnded) {
          stream.res.destroy();
        }
      } else {
        safeCloseWs(stream.ws, 1012, "Tunnel disconnected");
      }
    }
    tunnel.streams.clear();
  }

  function clearShapedResumeTimer(tunnel: ActiveTunnel) {
    if (tunnel.shapedResumeTimer !== null) {
      clearTimeout(tunnel.shapedResumeTimer);
      tunnel.shapedResumeTimer = null;
    }
  }

  function refillBucket(tunnel: ActiveTunnel, currentMs: number) {
    if (maxBytesPerSecond <= 0) return;
    const elapsedMs = Math.max(0, currentMs - tunnel.bucketUpdatedAtMs);
    if (elapsedMs > 0) {
      tunnel.bucketTokens = Math.min(
        burstBytes,
        tunnel.bucketTokens + (elapsedMs / 1000) * maxBytesPerSecond,
      );
      tunnel.bucketUpdatedAtMs = currentMs;
    }
  }

  function dropPendingShapedBytes(tunnel: ActiveTunnel, stream: PendingHttpStream) {
    if (stream.pendingBytes > 0) {
      tunnel.pendingShapedBytes = Math.max(0, tunnel.pendingShapedBytes - stream.pendingBytes);
      stream.pendingBytes = 0;
      stream.pendingChunks.length = 0;
    }
  }

  function pauseHttpStreamForShaping(
    tunnel: ActiveTunnel,
    streamId: number,
    stream: PendingHttpStream,
  ) {
    if (!stream.shaped) {
      const alreadyPaused = stream.backpressured;
      stream.shaped = true;
      if (!alreadyPaused && tunnel.ws.readyState === WebSocket.OPEN) {
        tunnel.ws.send(encodeFrame(FRAME_STREAM_PAUSE, streamId));
      }
    }
  }

  function flushWindowAck(
    tunnel: ActiveTunnel,
    streamId: number,
    stream: PendingHttpStream,
    force = false,
  ) {
    if (tunnel.protocolVersion < 2 || stream.unackedBytes <= 0) return;
    if (
      !force &&
      (stream.backpressured || stream.unackedBytes < TUNNEL_WINDOW_ACK_THRESHOLD_BYTES)
    ) {
      return;
    }
    if (tunnel.ws.readyState !== WebSocket.OPEN) return;
    const ackBytes = stream.unackedBytes;
    stream.unackedBytes = 0;
    tunnel.ws.send(encodeWindowUpdateFrame(streamId, ackBytes));
  }

  function writeHttpChunk(
    tunnel: ActiveTunnel,
    streamId: number,
    stream: PendingHttpStream,
    chunk: Uint8Array,
  ): boolean {
    if (stream.res.writableEnded) return false;
    if (stream.res.writableLength + chunk.byteLength > maxStreamResponseBytes) {
      resetHttpStream(tunnel, streamId, stream);
      return false;
    }
    const ok = stream.res.write(chunk);
    stream.sentBytes += chunk.byteLength;
    if (tunnel.protocolVersion >= 2) stream.unackedBytes += chunk.byteLength;
    if (!ok && !stream.backpressured) {
      const alreadyPaused = stream.shaped;
      stream.backpressured = true;
      if (!alreadyPaused && tunnel.ws.readyState === WebSocket.OPEN) {
        tunnel.ws.send(encodeFrame(FRAME_STREAM_PAUSE, streamId));
      }
      stream.res.once("drain", () => {
        stream.backpressured = false;
        if (tunnel.streams.get(streamId) !== stream) return;
        flushWindowAck(tunnel, streamId, stream, true);
        if (stream.pendingChunks.length > 0) {
          flushShapedStreams(tunnel);
          return;
        }
        if (!stream.shaped && tunnel.ws.readyState === WebSocket.OPEN) {
          tunnel.ws.send(encodeFrame(FRAME_STREAM_RESUME, streamId));
        }
      });
    } else {
      flushWindowAck(tunnel, streamId, stream);
    }
    return true;
  }

  function takePendingChunk(
    tunnel: ActiveTunnel,
    entry: PendingHttpStream,
    available: number,
  ): Uint8Array | null {
    const head = entry.pendingChunks[0];
    if (!head) return null;
    let toWrite: Uint8Array;
    if (head.byteLength <= available) {
      entry.pendingChunks.shift();
      toWrite = head;
    } else {
      toWrite = head.subarray(0, available);
      entry.pendingChunks[0] = head.subarray(available);
    }
    entry.pendingBytes -= toWrite.byteLength;
    tunnel.pendingShapedBytes = Math.max(0, tunnel.pendingShapedBytes - toWrite.byteLength);
    return toWrite;
  }

  function collectReadyShapedStreams(tunnel: ActiveTunnel): [number, PendingHttpStream][] {
    const ready: [number, PendingHttpStream][] = [];
    for (const [streamId, entry] of tunnel.streams) {
      if (entry.kind === "http" && !entry.backpressured && entry.pendingChunks.length > 0) {
        ready.push([streamId, entry]);
      }
    }
    if (ready.length > 1) {
      ready.sort(([, a], [, b]) => a.sentBytes - b.sentBytes);
    }
    return ready;
  }

  function flushOneShapedPass(tunnel: ActiveTunnel): boolean {
    let progressed = false;
    for (const [streamId, entry] of collectReadyShapedStreams(tunnel)) {
      const available = Math.floor(tunnel.bucketTokens);
      if (available < 1) break;
      const toWrite = takePendingChunk(tunnel, entry, available);
      if (!toWrite) continue;
      progressed = true;
      if (!writeHttpChunk(tunnel, streamId, entry, toWrite)) continue;
      tunnel.bucketTokens -= toWrite.byteLength;
      if (entry.pendingChunks.length === 0 && entry.ended) {
        tunnel.streams.delete(streamId);
        if (!entry.res.writableEnded) entry.res.end();
      }
    }
    return progressed;
  }

  function resumeIdleShapedStreams(tunnel: ActiveTunnel) {
    let hasReadyPending = false;
    let hasShapedStreams = false;
    for (const [streamId, entry] of tunnel.streams) {
      if (entry.kind !== "http") continue;
      if (entry.pendingChunks.length > 0 && !entry.backpressured) hasReadyPending = true;
      if (!entry.shaped) continue;
      if (tunnel.bucketTokens >= 1 && entry.pendingChunks.length === 0) {
        entry.shaped = false;
        if (!entry.backpressured) tunnel.ws.send(encodeFrame(FRAME_STREAM_RESUME, streamId));
      } else {
        hasShapedStreams = true;
      }
    }
    return hasReadyPending || (hasShapedStreams && tunnel.bucketTokens < 1);
  }

  function flushShapedStreams(tunnel: ActiveTunnel) {
    if (maxBytesPerSecond <= 0 || tunnel.ws.readyState !== WebSocket.OPEN) return;
    refillBucket(tunnel, now());
    while (Math.floor(tunnel.bucketTokens) >= 1 && flushOneShapedPass(tunnel)) {
      // Keep draining while tokens and ready chunks remain.
    }
    if (resumeIdleShapedStreams(tunnel)) scheduleShapedResume(tunnel);
  }

  function scheduleShapedResume(tunnel: ActiveTunnel) {
    if (maxBytesPerSecond <= 0 || tunnel.shapedResumeTimer !== null) return;
    const needed = Math.max(1, shapingFlushTargetBytes - tunnel.bucketTokens);
    const delayMs = Math.max(
      MIN_SHAPING_RESUME_DELAY_MS,
      Math.ceil((needed / maxBytesPerSecond) * 1000),
    );
    tunnel.shapedResumeTimer = setTimeout(() => {
      tunnel.shapedResumeTimer = null;
      flushShapedStreams(tunnel);
    }, delayMs);
    tunnel.shapedResumeTimer.unref();
  }

  function tryForwardImmediately(
    tunnel: ActiveTunnel,
    streamId: number,
    stream: PendingHttpStream,
    payload: Uint8Array,
  ): Uint8Array | null {
    if (stream.pendingChunks.length !== 0 || stream.backpressured) return payload;
    const available = Math.floor(tunnel.bucketTokens);
    if (available < 1) return payload;
    if (available >= payload.byteLength) {
      if (!writeHttpChunk(tunnel, streamId, stream, payload)) return null;
      tunnel.bucketTokens -= payload.byteLength;
      if (tunnel.bucketTokens < 1) {
        pauseHttpStreamForShaping(tunnel, streamId, stream);
        scheduleShapedResume(tunnel);
      }
      return null;
    }
    const slice = payload.subarray(0, available);
    if (!writeHttpChunk(tunnel, streamId, stream, slice)) return null;
    tunnel.bucketTokens -= slice.byteLength;
    return payload.subarray(available);
  }

  function forwardOrShapeHttpData(
    tunnel: ActiveTunnel,
    streamId: number,
    stream: PendingHttpStream,
    payload: Uint8Array,
  ) {
    if (maxBytesPerSecond <= 0) {
      writeHttpChunk(tunnel, streamId, stream, payload);
      return;
    }
    refillBucket(tunnel, now());
    const remaining = tryForwardImmediately(tunnel, streamId, stream, payload);
    if (!remaining) return;
    const nextPendingBytes = stream.pendingBytes + remaining.byteLength;
    const exceedsLimits =
      (stream.backpressured &&
        stream.res.writableLength + nextPendingBytes > maxStreamResponseBytes) ||
      nextPendingBytes > maxShapedQueueBytes ||
      tunnel.pendingShapedBytes + remaining.byteLength > maxShapedQueueBytesPerTunnel;
    if (exceedsLimits) {
      resetHttpStream(tunnel, streamId, stream);
      return;
    }
    stream.pendingChunks.push(remaining);
    stream.pendingBytes = nextPendingBytes;
    tunnel.pendingShapedBytes += remaining.byteLength;
    pauseHttpStreamForShaping(tunnel, streamId, stream);
    if (!stream.backpressured) scheduleShapedResume(tunnel);
  }

  function unregisterTunnel(tunnel: ActiveTunnel, notifyOffline: boolean) {
    clearShapedResumeTimer(tunnel);
    if (tunnelsBySlug.get(tunnel.slug) === tunnel) tunnelsBySlug.delete(tunnel.slug);
    if (tunnelsByInstance.get(tunnel.instanceId) === tunnel) {
      tunnelsByInstance.delete(tunnel.instanceId);
      if (notifyOffline) reportStatus(tunnel.instanceId, false);
    }
    closeAllStreams(tunnel);
  }

  function resetHttpStream(tunnel: ActiveTunnel, streamId: number, stream: PendingHttpStream) {
    dropPendingShapedBytes(tunnel, stream);
    tunnel.streams.delete(streamId);
    if (!stream.headersSent && !stream.res.writableEnded) {
      try {
        stream.res.writeHead(502, { "content-type": "application/json" });
        stream.res.end(JSON.stringify({ error: "bad_upstream_response" }));
      } catch {
        stream.res.destroy();
      }
    } else if (!stream.res.writableEnded) {
      stream.res.destroy();
    }
    if (tunnel.ws.readyState === WebSocket.OPEN) {
      tunnel.ws.send(encodeFrame(FRAME_STREAM_RST, streamId));
    }
  }

  function applyHttpHeadFrame(
    tunnel: ActiveTunnel,
    stream: PendingHttpStream,
    frame: NonNullable<ReturnType<typeof decodeFrame>>,
  ) {
    const head = decodeJsonPayload(frame.payload, parseResHead);
    if (!head) {
      resetHttpStream(tunnel, frame.streamId, stream);
      return;
    }
    if (stream.headersSent || stream.res.writableEnded) return;
    try {
      applyResponseHeaders(stream.res, head.headers);
      stream.res.writeHead(head.status);
      stream.headersSent = true;
    } catch {
      resetHttpStream(tunnel, frame.streamId, stream);
    }
  }

  function handleHttpStreamReset(
    tunnel: ActiveTunnel,
    streamId: number,
    stream: PendingHttpStream,
  ) {
    dropPendingShapedBytes(tunnel, stream);
    tunnel.streams.delete(streamId);
    if (!stream.headersSent && !stream.res.writableEnded) {
      stream.res.writeHead(502, { "content-type": "application/json" });
      stream.res.end(JSON.stringify({ error: "upstream_reset" }));
    } else {
      stream.res.destroy();
    }
  }

  function endHttpStream(tunnel: ActiveTunnel, streamId: number, stream: PendingHttpStream) {
    if (stream.pendingChunks.length > 0) {
      stream.ended = true;
      return;
    }
    tunnel.streams.delete(streamId);
    if (!stream.res.writableEnded) stream.res.end();
  }

  function handleHttpFullFrame(
    tunnel: ActiveTunnel,
    stream: PendingHttpStream,
    frame: NonNullable<ReturnType<typeof decodeFrame>>,
  ) {
    const decoded = decodeResFullPayload(frame.payload);
    if (!decoded) {
      resetHttpStream(tunnel, frame.streamId, stream);
      return;
    }
    if (stream.headersSent || stream.res.writableEnded) return;
    try {
      applyResponseHeaders(stream.res, decoded.head.headers);
      stream.res.writeHead(decoded.head.status);
      stream.headersSent = true;
    } catch {
      resetHttpStream(tunnel, frame.streamId, stream);
      return;
    }
    const { body } = decoded;
    if (body.byteLength === 0) {
      tunnel.streams.delete(frame.streamId);
      stream.res.end();
      return;
    }
    if (maxBytesPerSecond <= 0) {
      tunnel.streams.delete(frame.streamId);
      stream.res.end(body);
      return;
    }
    refillBucket(tunnel, now());
    if (Math.floor(tunnel.bucketTokens) >= body.byteLength) {
      tunnel.bucketTokens -= body.byteLength;
      tunnel.streams.delete(frame.streamId);
      stream.res.end(body);
      if (tunnel.bucketTokens < 1) scheduleShapedResume(tunnel);
      return;
    }
    forwardOrShapeHttpData(tunnel, frame.streamId, stream, body);
    if (tunnel.streams.get(frame.streamId) === stream) {
      endHttpStream(tunnel, frame.streamId, stream);
    }
  }

  function handleHttpStreamFrame(
    tunnel: ActiveTunnel,
    stream: PendingHttpStream,
    frame: NonNullable<ReturnType<typeof decodeFrame>>,
  ) {
    if (frame.type === FRAME_RES_FULL) {
      handleHttpFullFrame(tunnel, stream, frame);
      return;
    }
    if (frame.type === FRAME_RES_HEAD) {
      applyHttpHeadFrame(tunnel, stream, frame);
      return;
    }
    if (frame.type === FRAME_RES_DATA) {
      if (!stream.headersSent || stream.res.writableEnded || stream.ended) return;
      if (frame.payload.byteLength === 0) return;
      forwardOrShapeHttpData(tunnel, frame.streamId, stream, frame.payload);
      return;
    }
    if (frame.type === FRAME_RES_END) {
      endHttpStream(tunnel, frame.streamId, stream);
      return;
    }
    if (frame.type === FRAME_STREAM_RST) handleHttpStreamReset(tunnel, frame.streamId, stream);
  }

  function sendToClient(ws: WebSocket, data: string | Uint8Array) {
    if (ws.readyState !== WebSocket.OPEN) return;
    // One WebSocket can't be paused through the tunnel, so a client that stopped reading is dropped.
    if (ws.bufferedAmount > maxStreamResponseBytes) ws.terminate();
    else ws.send(data);
  }

  function handleWsStreamFrame(
    tunnel: ActiveTunnel,
    ws: WebSocket,
    stream: PendingWsStream,
    frame: NonNullable<ReturnType<typeof decodeFrame>>,
  ) {
    if (frame.type === FRAME_WS_ACCEPTED) {
      decodeJsonPayload(frame.payload, parseWsAccepted);
      stream.accepted = true;
      if (ws.readyState === WebSocket.OPEN) {
        for (const queued of stream.pendingFrames) ws.send(queued);
      }
      stream.pendingFrames.length = 0;
      stream.pendingBytes = 0;
      return;
    }
    if (frame.type === FRAME_WS_DATA_TEXT) {
      sendToClient(stream.ws, decodeTextPayload(frame.payload));
      return;
    }
    if (frame.type === FRAME_WS_DATA_BIN) {
      sendToClient(stream.ws, frame.payload);
      return;
    }
    if (frame.type === FRAME_WS_CLOSE) {
      const closed = decodeJsonPayload(frame.payload, parseWsClose);
      tunnel.streams.delete(frame.streamId);
      safeCloseWs(stream.ws, closed?.code, closed?.reason);
      return;
    }
    if (frame.type === FRAME_STREAM_RST) {
      tunnel.streams.delete(frame.streamId);
      safeCloseWs(stream.ws, 1011, "Upstream reset");
    }
  }

  function handleTunnelMessage(
    tunnel: ActiveTunnel,
    ws: WebSocket,
    raw: RawData,
    isBinary: boolean,
  ) {
    if (!isBinary) return;
    const frame = decodeFrame(toBytes(raw));
    if (!frame) return;
    if (frame.type === FRAME_PING) {
      if (ws.readyState === WebSocket.OPEN) ws.send(encodeFrame(FRAME_PONG, 0));
      return;
    }
    if (frame.type === FRAME_TICKET_REFRESH) {
      const nextToken = decodeTextPayload(frame.payload);
      void verifyTicket(nextToken).then((nextTicket) => {
        if (
          !nextTicket ||
          nextTicket.sub !== tunnel.instanceId ||
          nextTicket.slug !== tunnel.slug
        ) {
          safeCloseWs(ws, TUNNEL_CLOSE_EXPIRED, "Invalid refreshed ticket");
          return;
        }
        tunnel.expiresAtMs = nextTicket.exp * 1000;
      });
      return;
    }

    const stream = tunnel.streams.get(frame.streamId);
    if (!stream) return;
    if (stream.kind === "http") handleHttpStreamFrame(tunnel, stream, frame);
    else handleWsStreamFrame(tunnel, ws, stream, frame);
  }

  function registerTunnel(
    ticket: TunnelTicketPayload,
    ws: WebSocket,
    protocolVersion: 1 | 2,
  ): ActiveTunnel {
    const existingBySlug = tunnelsBySlug.get(ticket.slug);
    if (existingBySlug) {
      unregisterTunnel(existingBySlug, existingBySlug.instanceId !== ticket.sub);
      safeCloseWs(existingBySlug.ws, TUNNEL_CLOSE_REPLACED, "Replaced by newer connection");
    }
    const existingByInstance = tunnelsByInstance.get(ticket.sub);
    if (existingByInstance && existingByInstance !== existingBySlug) {
      unregisterTunnel(existingByInstance, false);
      safeCloseWs(existingByInstance.ws, TUNNEL_CLOSE_REPLACED, "Replaced by newer connection");
    }

    const tunnel: ActiveTunnel = {
      slug: ticket.slug,
      instanceId: ticket.sub,
      ws,
      protocolVersion,
      expiresAtMs: ticket.exp * 1000,
      nextStreamId: 1,
      streams: new Map(),
      bucketTokens: burstBytes,
      bucketUpdatedAtMs: now(),
      pendingShapedBytes: 0,
      shapedResumeTimer: null,
    };
    tunnelsBySlug.set(tunnel.slug, tunnel);
    tunnelsByInstance.set(tunnel.instanceId, tunnel);
    reportStatus(tunnel.instanceId, true);

    ws.on("message", (raw, isBinary) => handleTunnelMessage(tunnel, ws, raw, isBinary));
    ws.on("close", () => unregisterTunnel(tunnel, true));
    ws.on("error", () => unregisterTunnel(tunnel, true));
    return tunnel;
  }

  function nextStreamId(tunnel: ActiveTunnel): number {
    let attempts = 0;
    while (attempts < 1000) {
      const id = tunnel.nextStreamId;
      tunnel.nextStreamId = id >= 0x7fffffff ? 1 : id + 1;
      if (!tunnel.streams.has(id)) return id;
      attempts += 1;
    }
    return 0;
  }

  function isPublicCorsPath(pathname: string): boolean {
    return (
      pathname === "/rest" ||
      pathname.startsWith("/rest/") ||
      pathname.startsWith("/api/image-proxy/") ||
      pathname.startsWith("/api/deezer/preview/")
    );
  }

  function writePreflight(res: ServerResponse, headers: Record<string, string>) {
    res.writeHead(204, headers);
    res.end();
  }

  const appPreflightHeaders = (origin: string) => ({
    "Access-Control-Allow-Origin": origin,
    "Access-Control-Expose-Headers": API_CORS_EXPOSE_HEADERS,
    ...API_CORS_PREFLIGHT_HEADERS,
    Vary: "Origin",
  });

  function handleStaticCorsPreflight(
    req: IncomingMessage,
    res: ServerResponse,
    urlPath: string,
  ): boolean {
    const origin = req.headers.origin;
    if (req.method !== "OPTIONS" || !origin) return false;
    const pathname = urlPath.split("?", 1)[0] ?? "/";

    if (pathname.startsWith("/share/")) {
      writePreflight(res, {
        "Access-Control-Allow-Origin": "*",
        "Access-Control-Expose-Headers": SHARE_CORS_EXPOSE_HEADERS,
        ...shareCorsPreflightHeaders(pathname),
      });
      return true;
    }
    if (isPublicCorsPath(pathname)) {
      writePreflight(res, {
        "Access-Control-Allow-Origin": "*",
        "Access-Control-Expose-Headers": API_CORS_EXPOSE_HEADERS,
        ...API_CORS_PREFLIGHT_HEADERS,
      });
      return true;
    }
    if (pathname.startsWith("/api/") && isAppOrigin(origin, appOrigin)) {
      writePreflight(res, appPreflightHeaders(origin));
      return true;
    }
    return false;
  }

  function sendOfflineHttpResponse(req: IncomingMessage, res: ServerResponse) {
    const origin = req.headers.origin;
    if (req.method === "OPTIONS" && isAppOrigin(origin, appOrigin)) {
      writePreflight(res, appPreflightHeaders(origin));
      return;
    }
    res.writeHead(503, {
      "content-type": "application/json",
      "cache-control": "no-store",
      vary: "Origin",
      ...(isAppOrigin(origin, appOrigin) && { "access-control-allow-origin": origin }),
    });
    res.end(
      JSON.stringify({
        error: "server_offline",
        message: "This Aurral server is currently offline.",
      }),
    );
  }

  function handleRelayHealthRequest(req: IncomingMessage, res: ServerResponse, urlPath: string) {
    if (urlPath !== "/_relay/health" || (req.method !== "GET" && req.method !== "HEAD")) {
      return false;
    }
    res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
    res.end(
      req.method === "HEAD" ? undefined : JSON.stringify({ ok: true, tunnels: tunnelsBySlug.size }),
    );
    return true;
  }

  function resolveActiveTunnel(
    req: IncomingMessage,
    res: ServerResponse,
    slug: string,
  ): ActiveTunnel | null {
    const tunnel = tunnelsBySlug.get(slug);
    if (!tunnel || tunnel.ws.readyState !== WebSocket.OPEN) {
      sendOfflineHttpResponse(req, res);
      return null;
    }
    return tunnel;
  }

  function sendToTunnel(
    tunnel: ActiveTunnel,
    frame: Uint8Array,
    source: IncomingMessage | WebSocket,
  ) {
    if (tunnel.ws.bufferedAmount + frame.byteLength > maxBufferedBytes) {
      source.pause();
      tunnel.ws.send(frame, () => source.resume());
    } else {
      tunnel.ws.send(frame);
    }
  }

  function forwardHttpRequestBody(tunnel: ActiveTunnel, streamId: number, req: IncomingMessage) {
    req.on("data", (chunk: Buffer) => {
      if (tunnel.ws.readyState !== WebSocket.OPEN) return;
      const frame = encodeFrame(
        FRAME_REQ_DATA,
        streamId,
        new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength),
      );
      sendToTunnel(tunnel, frame, req);
    });
    req.on("end", () => {
      if (tunnel.ws.readyState === WebSocket.OPEN && tunnel.streams.has(streamId)) {
        tunnel.ws.send(encodeFrame(FRAME_REQ_END, streamId));
      }
    });
  }

  function dispatchHttpTunnelRequest(
    tunnel: ActiveTunnel,
    req: IncomingMessage,
    res: ServerResponse,
    urlPath: string,
  ) {
    const streamId = tunnel.streams.size < maxStreams ? nextStreamId(tunnel) : 0;
    if (!streamId) {
      res.writeHead(503, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "tunnel_busy" }));
      return;
    }

    tunnel.streams.set(streamId, {
      kind: "http",
      res,
      headersSent: false,
      backpressured: false,
      shaped: false,
      ended: false,
      sentBytes: 0,
      unackedBytes: 0,
      pendingChunks: [],
      pendingBytes: 0,
    });

    const headPayload = {
      method: req.method ?? "GET",
      path: urlPath,
      headers: filterHeaders(req.headers, REQUEST_HEADER_STRIP),
      remoteIp: resolveClientIp(req),
    };

    if (tunnel.protocolVersion >= 2 && !requestHasBody(req)) {
      tunnel.ws.send(encodeJsonFrame(FRAME_REQ_HEAD_END, streamId, headPayload));
    } else {
      tunnel.ws.send(encodeJsonFrame(FRAME_REQ_HEAD, streamId, headPayload));
      forwardHttpRequestBody(tunnel, streamId, req);
    }

    res.on("close", () => {
      const existing = tunnel.streams.get(streamId);
      if (existing?.kind === "http") dropPendingShapedBytes(tunnel, existing);
      if (
        !res.writableEnded &&
        tunnel.streams.delete(streamId) &&
        tunnel.ws.readyState === WebSocket.OPEN
      ) {
        tunnel.ws.send(encodeFrame(FRAME_STREAM_RST, streamId));
      }
    });
  }

  function handleHttpRequest(req: IncomingMessage, res: ServerResponse) {
    const urlPath = req.url ?? "/";
    if (handleRelayHealthRequest(req, res, urlPath)) return;

    const slug = extractSlug(req.headers.host, connectDomain);
    if (!slug) {
      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "not_found" }));
      return;
    }

    if (isRootHtmlNavigation(req.method ?? "GET", urlPath, req.headers.accept)) {
      res.writeHead(302, {
        location: `${appOrigin}/#https://${slug}.${connectDomain}`,
        "cache-control": "no-store",
      });
      res.end();
      return;
    }

    if (handleStaticCorsPreflight(req, res, urlPath)) return;

    const tunnel = resolveActiveTunnel(req, res, slug);
    if (tunnel) dispatchHttpTunnelRequest(tunnel, req, res, urlPath);
  }

  const tunnelWss = new WebSocketServer({
    noServer: true,
    maxPayload: 16 * 1024 * 1024,
    perMessageDeflate: false,
  });
  tunnelWss.on("headers", (headers, req) => {
    if (req.headers[TUNNEL_PROTOCOL_HEADER] === TUNNEL_PROTOCOL_V2) {
      headers.push(`${TUNNEL_PROTOCOL_HEADER}: ${TUNNEL_PROTOCOL_V2}`);
    }
  });
  const clientWss = new WebSocketServer({ noServer: true, maxPayload: 1024 * 1024 });

  const server: Server = createServer(handleHttpRequest);
  server.keepAliveTimeout = 130_000;
  server.headersTimeout = 131_000;
  server.requestTimeout = 0;

  server.on("upgrade", (req, socket, head) => {
    const pathname = (req.url ?? "/").split("?")[0] ?? "/";
    if (pathname === "/tunnel") {
      const ticketToken = bearerOrQueryTicket(req);
      if (!ticketToken) {
        rejectUpgrade(socket, 401, "Unauthorized");
        return;
      }
      const protocolVersion: 1 | 2 =
        req.headers[TUNNEL_PROTOCOL_HEADER] === TUNNEL_PROTOCOL_V2 ? 2 : 1;
      void verifyTicket(ticketToken).then((ticket) => {
        if (!ticket) {
          rejectUpgrade(socket, 401, "Unauthorized");
          return;
        }
        tunnelWss.handleUpgrade(req, socket, head, (ws) => {
          registerTunnel(ticket, ws, protocolVersion);
        });
      });
      return;
    }

    if (pathname === "/ws") {
      const slug = extractSlug(req.headers.host, connectDomain);
      const tunnel = slug ? tunnelsBySlug.get(slug) : null;
      if (!tunnel || tunnel.ws.readyState !== WebSocket.OPEN) {
        rejectUpgrade(socket, 503, "Service Unavailable");
        return;
      }
      if (tunnel.streams.size >= maxStreams) {
        rejectUpgrade(socket, 503, "Service Unavailable");
        return;
      }
      const streamId = nextStreamId(tunnel);
      if (!streamId) {
        rejectUpgrade(socket, 503, "Service Unavailable");
        return;
      }
      clientWss.handleUpgrade(req, socket, head, (clientWs) => {
        const wsStream: PendingWsStream = {
          kind: "ws",
          ws: clientWs,
          accepted: false,
          pendingFrames: [],
          pendingBytes: 0,
        };
        tunnel.streams.set(streamId, wsStream);
        tunnel.ws.send(
          encodeJsonFrame(FRAME_WS_OPEN, streamId, {
            path: req.url ?? "/ws",
            headers: filterHeaders(req.headers, REQUEST_HEADER_STRIP),
            remoteIp: resolveClientIp(req),
          }),
        );
        clientWs.on("message", (data, isBinary) => {
          if (tunnel.ws.readyState !== WebSocket.OPEN) return;
          const bytes = toBytes(data);
          const encoded = encodeFrame(
            isBinary ? FRAME_WS_DATA_BIN : FRAME_WS_DATA_TEXT,
            streamId,
            bytes,
          );
          if (wsStream.accepted) {
            sendToTunnel(tunnel, encoded, clientWs);
          } else if (
            wsStream.pendingFrames.length < MAX_PENDING_WS_FRAMES &&
            wsStream.pendingBytes + encoded.byteLength <= MAX_PENDING_WS_BYTES
          ) {
            wsStream.pendingFrames.push(encoded);
            wsStream.pendingBytes += encoded.byteLength;
          } else {
            tunnel.streams.delete(streamId);
            safeCloseWs(clientWs, 1009, "Too many queued messages");
            tunnel.ws.send(encodeFrame(FRAME_STREAM_RST, streamId));
          }
        });
        clientWs.on("error", () => {
          if (tunnel.streams.delete(streamId) && tunnel.ws.readyState === WebSocket.OPEN) {
            tunnel.ws.send(encodeFrame(FRAME_STREAM_RST, streamId));
          }
          clientWs.terminate();
        });
        clientWs.on("close", (code, reason) => {
          if (tunnel.streams.delete(streamId) && tunnel.ws.readyState === WebSocket.OPEN) {
            tunnel.ws.send(
              encodeJsonFrame(FRAME_WS_CLOSE, streamId, {
                code: safeWsCloseCode(code),
                reason: safeWsCloseReason(reason.toString("utf8")),
              }),
            );
          }
        });
      });
      return;
    }

    rejectUpgrade(socket, 404, "Not Found");
  });

  const expiryTimer = setInterval(() => {
    const current = now();
    for (const tunnel of [...tunnelsBySlug.values()]) {
      if (tunnel.expiresAtMs <= current) {
        safeCloseWs(tunnel.ws, TUNNEL_CLOSE_EXPIRED, "Ticket expired");
      }
    }
  }, options.expiryCheckIntervalMs ?? 30_000);
  expiryTimer.unref();

  return {
    hasTunnel: (slug: string) => tunnelsBySlug.has(slug),
    async listen(port = 0, host = "127.0.0.1") {
      await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(port, host, () => {
          server.off("error", reject);
          resolve();
        });
      });
      const address = server.address();
      if (!address || typeof address === "string") {
        throw new Error("Relay server did not bind to a TCP port");
      }
      return address.port;
    },
    async close() {
      clearInterval(expiryTimer);
      for (const tunnel of [...tunnelsBySlug.values()]) {
        clearShapedResumeTimer(tunnel);
        tunnel.ws.terminate();
      }
      for (const client of tunnelWss.clients) client.terminate();
      for (const client of clientWss.clients) client.terminate();
      tunnelWss.close();
      clientWss.close();
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      });
    },
  };
}

function applyResponseHeaders(res: ServerResponse, headers: [string, string][]) {
  for (const [name, value] of headers) {
    const existing = res.getHeader(name);
    if (existing === undefined) {
      res.setHeader(name, value);
    } else if (Array.isArray(existing)) {
      res.setHeader(name, [...existing, value]);
    } else {
      res.setHeader(name, [String(existing), value]);
    }
  }
}
