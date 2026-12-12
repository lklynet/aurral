import * as v from "valibot";
import { createJobWorker } from "./jobs/worker.ts";
import { discoveryPlaylistQueue, discoveryUserRefreshQueue } from "./jobs/queues.ts";
import { updateUserDiscoveryCache } from "./discovery/index.ts";
import { userOps } from "../db/helpers/index.ts";
import { buildDiscoveryPlaylists } from "./discovery/discoveryPlaylists.ts";
import { emitUserDiscoveryUpdate } from "./discovery/userRefreshRequests.ts";

export const discoveryPlaylistSchema = v.object({
  userId: v.pipe(v.number(), v.integer(), v.minValue(1)),
});

export const discoveryUserRefreshSchema = v.looseObject({
  ...discoveryPlaylistSchema.entries,
  listeningSince: v.optional(v.number()),
  requestedAt: v.optional(v.number()),
});

export const { start: startDiscoveryUserRefreshWorker } = createJobWorker(
  discoveryUserRefreshQueue,
  {
    schema: discoveryUserRefreshSchema,
    processJob: ({ userId, requestedAt, listeningSince }) =>
      updateUserDiscoveryCache(userId, { requestedAt, listeningSince }),
  },
);

export const { start: startDiscoveryPlaylistWorker } = createJobWorker(discoveryPlaylistQueue, {
  schema: discoveryPlaylistSchema,
  async processJob({ userId }) {
    if (!userOps.getUserById(userId)) return;
    await buildDiscoveryPlaylists(userId);
    emitUserDiscoveryUpdate(userId, { isUpdating: false, phase: "playlists_completed" });
  },
});
