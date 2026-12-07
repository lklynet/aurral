import { createHash } from "node:crypto";
import { websocketService, type WebSocketChannelPayload } from "../websocketService.ts";
import { logger } from "../logger.ts";
import { asAppError } from "../../../lib/errors.ts";
import { downloadTracker } from "../downloadJobs/downloadTracker.ts";
import {
  clearPlaylistStatusCache,
  getPlaylistStatusSnapshot,
  getPlaylistStatusVersion,
} from "./playlistStatusSnapshot.ts";

type PlaylistStatusClient = Parameters<
  Parameters<typeof websocketService.broadcastPerClient>[1]
>[0];

const audienceKeyForClient = (client: PlaylistStatusClient) => {
  if (client.user?.role === "admin") return "admin";
  if (client.user?.id != null) return `user:${client.user.id}`;
  return `anon:${client.id || "unknown"}`;
};

export function startPlaylistStatusBroadcasts({ websocket = websocketService, log = logger } = {}) {
  let interval: ReturnType<typeof setInterval> | null = null;
  let lastVersion: string | null = null;
  const broadcast = (force = false) => {
    try {
      const channels = websocket.getStats().channels;
      if (!channels.playlists && !channels["*"]) {
        if (interval) clearInterval(interval);
        interval = null;
        lastVersion = null;
        clearPlaylistStatusCache();
        return;
      }
      if (!interval) {
        interval = setInterval(broadcast, 4000);
        interval.unref();
      }
      const version = getPlaylistStatusVersion();
      if (!force && version === lastVersion) return;
      const sharedQueueStats = downloadTracker.getStatsByPlaylistType([
        "library",
        "quality-upgrade",
      ]);
      const payloadByAudience = new Map<
        string,
        { hash: string; message: Extract<WebSocketChannelPayload, { type: "playlist_status" }> }
      >();
      const buildPayload = (channel: string) => (client: PlaylistStatusClient) => {
        const cacheKey = audienceKeyForClient(client);
        let cached = payloadByAudience.get(cacheKey);
        if (!cached) {
          const status = getPlaylistStatusSnapshot({ user: client.user || null });
          const latestUpgradeCheckedAt = downloadTracker.getLatestUpgradeCheckedAt([
            "library",
            ...status.flows.map((flow) => flow.id),
            ...status.staticPlaylists.map((playlist) => playlist.id),
          ]);
          cached = {
            hash: createHash("sha256")
              .update(JSON.stringify([status, sharedQueueStats, latestUpgradeCheckedAt]))
              .digest("hex"),
            message: { type: "playlist_status", status },
          };
          payloadByAudience.set(cacheKey, cached);
        }
        client._lastPlaylistStatusHashByChannel ||= new Map();
        if (client._lastPlaylistStatusHashByChannel.get(channel) === cached.hash) return null;
        client._lastPlaylistStatusHashByChannel.set(channel, cached.hash);
        return cached.message;
      };
      websocket.broadcastPerClient("playlists", buildPayload("playlists"));
      lastVersion = version;
    } catch (error) {
      log.warn("system", "Failed to broadcast playlist status:", {
        message: asAppError(error)?.message,
      });
    }
  };
  const subscriptionsChanged = () => broadcast(true);
  websocket.on("subscriptions-changed", subscriptionsChanged);
  broadcast();
  return () => {
    if (interval) clearInterval(interval);
    websocket.off("subscriptions-changed", subscriptionsChanged);
    clearPlaylistStatusCache();
    for (const client of websocket.clients) delete client._lastPlaylistStatusHashByChannel;
  };
}
