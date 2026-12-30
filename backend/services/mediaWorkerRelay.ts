import type { ChildProcess } from "node:child_process";
import { asAppError } from "../../lib/errors.ts";

type SupervisorRequest = (
  method: string,
  args: unknown[],
  options: { timeoutMs: number },
) => Promise<unknown>;

type WorkerClientRequestMessage = {
  type: "download-owner-client-request";
  requestId: number;
  method: string;
  args?: unknown[];
  timeoutMs?: number;
};

const YOUTUBE_PLAYLIST_CACHE_TTL_MS = 15 * 60_000;
const YOUTUBE_PLAYLIST_CACHE_MAX = 20;

function youtubeRateLimitedError(retryUntil: number) {
  return Object.assign(
    new Error("YouTube Music is rate limiting playlist requests; try again later"),
    { code: "YOUTUBE_PLAYLIST_RATE_LIMITED", statusCode: 429, retryUntil },
  );
}

function readRetryUntil(error: unknown): number | undefined {
  if (
    error instanceof Error &&
    "retryUntil" in error &&
    typeof error.retryUntil === "number" &&
    Number.isFinite(error.retryUntil)
  ) {
    return error.retryUntil;
  }
  return undefined;
}

export function createMediaWorkerRelay(
  requestMedia: SupervisorRequest,
  {
    now = Date.now,
    runYtdlp = () => Promise.reject(new Error("yt-dlp is not running here")),
  }: { now?: () => number; runYtdlp?: (method: string, args: unknown[]) => Promise<unknown> } = {},
) {
  const playlistCache = new Map<
    string,
    {
      promise: Promise<unknown>;
      expiresAt: number;
      evictTimer: ReturnType<typeof setTimeout> | null;
    }
  >();
  let rateLimitedUntil = 0;

  function deleteCacheEntry(id: string) {
    const entry = playlistCache.get(id);
    if (!entry) return;
    if (entry.evictTimer) clearTimeout(entry.evictTimer);
    playlistCache.delete(id);
  }

  function noteYoutubeRateLimit(retryUntil: number) {
    if (Number.isFinite(retryUntil)) {
      rateLimitedUntil = Math.max(rateLimitedUntil, retryUntil);
    }
  }

  function trimPlaylistCache(maxSize: number) {
    while (playlistCache.size > maxSize) {
      const evictable = [...playlistCache].find(
        ([, entry]) => entry.expiresAt !== Number.POSITIVE_INFINITY,
      );
      if (!evictable) break;
      deleteCacheEntry(evictable[0]);
    }
  }

  async function requestYoutubePlaylist(
    playlistId: string,
    forceRefresh: boolean,
    options: { timeoutMs: number },
  ) {
    const current = now();
    const cached = playlistCache.get(playlistId);
    if (cached && cached.expiresAt > current && !forceRefresh) {
      return cached.promise;
    }
    if (current < rateLimitedUntil) {
      throw youtubeRateLimitedError(rateLimitedUntil);
    }
    if (cached) deleteCacheEntry(playlistId);
    for (const [id, entry] of playlistCache) {
      if (entry.expiresAt <= current) deleteCacheEntry(id);
    }
    trimPlaylistCache(YOUTUBE_PLAYLIST_CACHE_MAX - 1);

    const promise = requestMedia("media:youtubeMusicPlaylist", [playlistId, forceRefresh], options);
    const entry: {
      promise: Promise<unknown>;
      expiresAt: number;
      evictTimer: ReturnType<typeof setTimeout> | null;
    } = { promise, expiresAt: Number.POSITIVE_INFINITY, evictTimer: null };
    playlistCache.set(playlistId, entry);
    try {
      const result = await promise;
      if (playlistCache.get(playlistId) === entry) {
        entry.expiresAt = now() + YOUTUBE_PLAYLIST_CACHE_TTL_MS;
        entry.evictTimer = setTimeout(() => {
          if (playlistCache.get(playlistId) === entry) deleteCacheEntry(playlistId);
        }, YOUTUBE_PLAYLIST_CACHE_TTL_MS);
        entry.evictTimer.unref();
        trimPlaylistCache(YOUTUBE_PLAYLIST_CACHE_MAX);
      }
      return result;
    } catch (error) {
      if (playlistCache.get(playlistId) === entry) deleteCacheEntry(playlistId);
      const retryUntil = readRetryUntil(error);
      if (retryUntil !== undefined) {
        noteYoutubeRateLimit(retryUntil);
      }
      throw error;
    }
  }

  function request(method: string, args: unknown[], options: { timeoutMs: number }) {
    if (method === "media:youtubeMusicPlaylist" && typeof args[0] === "string") {
      return requestYoutubePlaylist(args[0], Boolean(args[1]), options);
    }
    return requestMedia(method, args, options);
  }

  function relayWorkerClientRequest(
    message: WorkerClientRequestMessage,
    child: Pick<ChildProcess, "connected" | "send">,
    requestDownloadOwner: SupervisorRequest,
  ) {
    const timeoutMs = Math.min(30 * 60 * 1000, Number(message.timeoutMs) || 30000);
    const args = message.args ?? [];
    const send = () => {
      if (message.method.startsWith("ytdlp:")) return runYtdlp(message.method, args);
      return message.method.startsWith("media:")
        ? request(message.method, args, { timeoutMs })
        : requestDownloadOwner(message.method, args, { timeoutMs });
    };
    return send()
      .then((result) => {
        if (child.connected) {
          child.send({
            type: "download-owner-client-response",
            requestId: message.requestId,
            result,
          });
        }
      })
      .catch((error) => {
        const failure = asAppError(error);
        if (child.connected) {
          child.send({
            type: "download-owner-client-response",
            requestId: message.requestId,
            error: failure?.message || String(error),
            ...(failure?.code !== undefined && { errorCode: failure.code }),
            ...(failure?.statusCode !== undefined && { errorStatusCode: failure.statusCode }),
          });
        }
      });
  }

  return {
    request,
    relayWorkerClientRequest,
    noteYoutubeRateLimit,
    cachedPlaylistCount: () => playlistCache.size,
  };
}
