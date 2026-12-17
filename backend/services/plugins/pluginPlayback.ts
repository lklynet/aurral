import * as v from "valibot";
import { userOps } from "../../db/helpers/users.ts";
import { logger } from "../logger.ts";
import type { PlaybackSnapshot, PlayerConnectRegistry } from "../playerConnectService.ts";
import { callPlugin, PluginError } from "./pluginHost.ts";
import { activePluginWith, pluginInput, pluginsForEvent } from "./pluginStore.ts";

const PLAYBACK_EVENT_TIMEOUT_MS = 10_000;
const PLAYING_SEEK_THRESHOLD_S = 2.0;
const PAUSED_SEEK_THRESHOLD_S = 0.5;
const VOLUME_THRESHOLD = 0.01;

type EmittedRecord = {
  revision: number;
  snapshot: PlaybackSnapshot;
  emittedAt: number;
};

type DeliverySlot = {
  inFlight: boolean;
  pending: {
    revision: number;
    snapshot: PlaybackSnapshot;
    user: { id: number; username: string | null };
  } | null;
};

const lastByUser = new Map<number, EmittedRecord>();
const slots = new Map<string, DeliverySlot>();

function snapshotIdentityKey(snapshot: PlaybackSnapshot) {
  return [
    snapshot.status,
    snapshot.device?.id ?? "",
    snapshot.track?.entryId ?? "",
    snapshot.track?.id ?? "",
    snapshot.isShuffleEnabled ? "1" : "0",
    snapshot.repeatMode,
    snapshot.muted ? "1" : "0",
  ].join("|");
}

function isSignificantChange(
  previous: EmittedRecord | undefined,
  next: PlaybackSnapshot,
  now: number,
) {
  if (!previous) return true;
  const prev = previous.snapshot;
  if (snapshotIdentityKey(prev) !== snapshotIdentityKey(next)) return true;
  if (Math.abs(prev.volume - next.volume) >= VOLUME_THRESHOLD) return true;
  if (next.status === "playing") {
    const elapsedS = Math.max(0, (now - previous.emittedAt) / 1000);
    return Math.abs(next.position - (prev.position + elapsedS)) >= PLAYING_SEEK_THRESHOLD_S;
  }
  return (
    next.status === "paused" && Math.abs(next.position - prev.position) >= PAUSED_SEEK_THRESHOLD_S
  );
}

async function drainSlot(slotKey: string, pluginId: string) {
  const slot = slots.get(slotKey);
  if (!slot || slot.inFlight) return;
  slot.inFlight = true;
  try {
    while (slot.pending) {
      const delivery = slot.pending;
      slot.pending = null;
      const plugin = activePluginWith(pluginId, "event:playback.changed");
      if (!plugin?.manifest.events.includes("playback.changed")) break;
      try {
        await callPlugin(
          plugin,
          {
            path: "events.playback.changed",
            input: {
              ...pluginInput(plugin),
              event: "playback.changed",
              user: delivery.user,
              revision: delivery.revision,
              ...delivery.snapshot,
            },
          },
          v.unknown(),
          PLAYBACK_EVENT_TIMEOUT_MS,
        );
      } catch (error) {
        if (!(error instanceof PluginError)) {
          logger.warn("plugins", "Could not deliver playback.changed event", {
            pluginId,
            reason: error instanceof Error ? error.message : String(error),
          });
        }
      }
    }
  } finally {
    slot.inFlight = false;
    if (!slot.pending) slots.delete(slotKey);
  }
}

export function handlePlaybackStateChanged(
  userId: number,
  registry: PlayerConnectRegistry,
  now = Date.now(),
) {
  const subscribers = pluginsForEvent("playback.changed");
  if (!subscribers.length) return false;

  const snapshot = registry.getPlaybackSnapshotForUser(userId);
  const previous = lastByUser.get(userId);
  if (!isSignificantChange(previous, snapshot, now)) return false;

  const revision = (previous?.revision ?? 0) + 1;
  lastByUser.set(userId, { revision, snapshot, emittedAt: now });

  const userRow = userOps.getUserById(userId);
  const user = { id: userId, username: userRow?.username ?? null };

  for (const plugin of subscribers) {
    const slotKey = `${plugin.id}:${userId}`;
    let slot = slots.get(slotKey);
    if (!slot) {
      slot = { inFlight: false, pending: null };
      slots.set(slotKey, slot);
    }
    slot.pending = { revision, snapshot, user };
    if (!slot.inFlight) void drainSlot(slotKey, plugin.id);
  }
  return true;
}

export function attachPluginPlaybackObserver(registry: PlayerConnectRegistry) {
  return registry.onStateChange((userId) => {
    handlePlaybackStateChanged(userId, registry);
  });
}

export function resetPluginPlaybackObserver() {
  lastByUser.clear();
  slots.clear();
}

export function waitForPluginPlaybackIdle() {
  return new Promise<void>((resolve) => {
    const check = () => {
      if (slots.size === 0) return resolve();
      setTimeout(check, 10);
    };
    check();
  });
}
