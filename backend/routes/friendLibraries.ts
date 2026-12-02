import { Hono } from "hono";
import * as v from "valibot";
import { requireAdmin, requireAuth, requirePermission } from "../middleware/guards.ts";
import type { AppEnv } from "../middleware/requestUser.ts";
import { validate } from "../middleware/validate.ts";
import { queueFriendCopy } from "../services/friendLibraries/friendCopy.ts";
import {
  acceptFriendLibraryOffer,
  getFriendLibrariesOverview,
  offerFriendLibraryShare,
  removeFriendLibraryShare,
  syncConnectedFriendLibrary,
} from "../services/friendLibraries/friendLibraryService.ts";
import { listConnectedFriendLibraries } from "../services/friendLibraries/friendLibraryStore.ts";
import { FriendLibraryError } from "../services/friendLibraries/peerClient.ts";
import { FriendError } from "../services/hubFriends.ts";

const copyInput = v.object({
  albumId: v.pipe(v.number(), v.integer(), v.minValue(1)),
  trackId: v.optional(v.pipe(v.number(), v.integer(), v.minValue(1))),
  friendLibraryId: v.optional(v.pipe(v.string(), v.nonEmpty())),
});

export default new Hono<AppEnv>()
  .basePath("/friend-libraries")
  .get("/connected", requireAuth, (c) =>
    c.json({
      libraries: listConnectedFriendLibraries().map((row) => ({
        id: row.id,
        handle: row.handle,
        serverName: row.server_name,
        colorSlot: row.color_slot,
        status: row.status,
        trackCount: row.track_count,
        lastSyncedAt: row.last_synced_at,
      })),
    }),
  )
  .post("/copy", requireAuth, requirePermission("addAlbum"), validate("json", copyInput), (c) => {
    try {
      return c.json(queueFriendCopy(c.req.valid("json")), 202);
    } catch (error) {
      if (error instanceof FriendLibraryError) {
        return c.json({ error: error.message }, error.status);
      }
      throw error;
    }
  })
  .get("/", requireAuth, requireAdmin, async (c) => {
    try {
      return c.json(await getFriendLibrariesOverview(c.var.user.id));
    } catch (error) {
      if (error instanceof FriendLibraryError || error instanceof FriendError) {
        return c.json({ error: error.message }, error.status);
      }
      throw error;
    }
  })
  .put("/share/:handle", requireAuth, requireAdmin, async (c) => {
    try {
      const share = await offerFriendLibraryShare(c.var.user.id, c.req.param("handle"));
      return c.json({ share });
    } catch (error) {
      if (error instanceof FriendLibraryError || error instanceof FriendError) {
        return c.json({ error: error.message }, error.status);
      }
      throw error;
    }
  })
  .post("/:grantId/accept", requireAuth, requireAdmin, async (c) => {
    try {
      const connected = await acceptFriendLibraryOffer(c.var.user.id, c.req.param("grantId"));
      return c.json({ connected });
    } catch (error) {
      if (error instanceof FriendLibraryError || error instanceof FriendError) {
        return c.json({ error: error.message }, error.status);
      }
      throw error;
    }
  })
  .post("/:grantId/sync", requireAuth, requireAdmin, async (c) => {
    try {
      return c.json(await syncConnectedFriendLibrary(c.req.param("grantId"), c.var.user.id));
    } catch (error) {
      if (error instanceof FriendLibraryError || error instanceof FriendError) {
        return c.json({ error: error.message }, error.status);
      }
      throw error;
    }
  })
  .delete("/:grantId", requireAuth, requireAdmin, async (c) => {
    try {
      await removeFriendLibraryShare(c.var.user.id, c.req.param("grantId"));
      return c.json({ ok: true });
    } catch (error) {
      if (error instanceof FriendLibraryError || error instanceof FriendError) {
        return c.json({ error: error.message }, error.status);
      }
      throw error;
    }
  });
