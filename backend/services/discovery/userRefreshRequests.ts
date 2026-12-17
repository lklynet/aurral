import { db } from "../../config/db-sqlite.ts";
import { DISCOVERY_REFRESH_MS } from "./helpers.ts";
import { hasPersonalSeeds } from "./recommendationPipeline.ts";
import { dbOps, userOps } from "../../db/helpers/index.ts";
import { discoveryPlaylistQueue, discoveryUserRefreshQueue } from "../jobs/queues.ts";
import { websocketService } from "../websocketService.ts";
import {
  getDiscoveryRefreshState,
  markDiscoveryRefreshRequested,
  markInterruptedDiscoveryRefresh,
} from "./persistence.ts";

const USER_REFRESH_DELAY_SECONDS = 10;
const USER_REFRESH_STAGGER_SECONDS = 15;

export const getUserDiscoveryNamespace = (userId: number) => `user:${userId}`;

export const emitUserDiscoveryUpdate = (
  userId: number,
  data: Parameters<typeof websocketService.emitDiscoveryUpdate>[0],
) => websocketService.emitDiscoveryUpdate({ configured: true, ...data }, { userId });

export const enqueueUserRefreshJob = (
  userId: number,
  { reason, delaySeconds }: { reason: string; delaySeconds: number },
) => {
  const requestedAt = Date.now();
  markDiscoveryRefreshRequested(getUserDiscoveryNamespace(userId), requestedAt);
  const operationId = discoveryUserRefreshQueue.enqueue(
    { userId, requestedAt, reason },
    { delayMs: delaySeconds * 1000, priority: -10 },
  );
  emitUserDiscoveryUpdate(userId, {
    isUpdating: true,
    phase: "queued",
    progressMessage: "Waiting to build your recommendations",
  });
  return operationId;
};

export const markInterruptedUserDiscoveryRefresh = (userId: number, error: string) => {
  const namespace = getUserDiscoveryNamespace(userId);
  if (!markInterruptedDiscoveryRefresh(error, { namespace })) return false;
  emitUserDiscoveryUpdate(userId, {
    isUpdating: false,
    phase: "error",
    progressMessage: "Discovery refresh failed",
    error,
  });
  return true;
};

export const requestUserDiscoveryRefresh = (
  userId: number | null,
  {
    reason = "manual",
    delaySeconds = USER_REFRESH_DELAY_SECONDS,
  }: { reason?: string; delaySeconds?: number } = {},
) => {
  if (userId == null || userId <= 0) {
    return { enqueued: false, reason: "not_configured" };
  }
  const { metadata } = dbOps.getDiscoveryCache(getUserDiscoveryNamespace(userId));
  if (getDiscoveryRefreshState(metadata).pending) {
    return { enqueued: false, reason: "queued" };
  }
  const operationId = enqueueUserRefreshJob(userId, { reason, delaySeconds });
  return { enqueued: true, operationId };
};

const LISTENING_BATCH = 8;
const LISTENING_COOLDOWN_MS = 6 * 60 * 60 * 1000;
const latestDiscoveryPlaylist = db.prepare<[number], { latest: number | null }>(
  "SELECT MAX(built_at) AS latest FROM discovery_playlists WHERE user_id = ?",
);

export function hasStaleDiscoveryPlaylists(userId: number, now = Date.now()) {
  const latest = latestDiscoveryPlaylist.get(userId)?.latest;
  return latest != null && now - latest >= DISCOVERY_REFRESH_MS;
}

const recentPlays = db.prepare<[number, number, number, number], { plays: number }>(`
  SELECT COUNT(*) AS plays FROM (
    SELECT 1 FROM taste_plays WHERE user_id = ? AND played_at > ? AND played_at <= ? LIMIT ?
  )
`);

function enqueueListeningRefresh(userId: number, since: number, now: number) {
  const count = recentPlays.get(userId, since, now, LISTENING_BATCH)?.plays;
  if (!count) return;
  if (count < LISTENING_BATCH || now - since < LISTENING_COOLDOWN_MS) {
    const seeds = dbOps.getDiscoveryBasedOn(getUserDiscoveryNamespace(userId));
    if (hasPersonalSeeds(seeds)) return;
  }
  discoveryUserRefreshQueue.enqueue(
    { userId, listeningSince: since },
    { dedupeKey: `listening:${userId}`, priority: -20 },
  );
}

export function enqueueUserDiscoveryRefreshes(
  reason: "scheduled" | "charts_ready" | "global_refresh_completed",
) {
  const now = Date.now();
  let queued = 0;
  for (const user of userOps.getAllUsers()) {
    if (user.status !== "active") continue;
    const namespace = getUserDiscoveryNamespace(user.id);
    const { metadata } = dbOps.getDiscoveryRefreshSource(namespace);
    const state = getDiscoveryRefreshState(metadata, now);
    if (state.pending || state.running) continue;
    if (reason === "charts_ready" && dbOps.getDiscoveryBasedOn(namespace).length) continue;
    if (reason === "scheduled" && now - state.finishedAt < DISCOVERY_REFRESH_MS) {
      const since = metadata.listeningThrough ?? metadata.lastRunStartedAt;
      if (since) enqueueListeningRefresh(user.id, since, now);
      if (hasStaleDiscoveryPlaylists(user.id, now)) {
        discoveryPlaylistQueue.enqueue(
          { userId: user.id },
          { mergeInto: (waiting) => (waiting.userId === user.id ? { userId: user.id } : null) },
        );
      }
      continue;
    }
    enqueueUserRefreshJob(user.id, {
      reason,
      delaySeconds: USER_REFRESH_DELAY_SECONDS + queued * USER_REFRESH_STAGGER_SECONDS,
    });
    queued++;
  }
  return queued;
}
