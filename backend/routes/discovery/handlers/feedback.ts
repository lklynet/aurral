import {
  catalogFavorite,
  getCatalogFavorites,
  saveCatalogFavorites,
  removeCatalogFavorite,
} from "../../../services/catalogFavorites.ts";
import { Hono } from "hono";
import * as v from "valibot";
import { guestImport } from "../../../../lib/guestCollection.ts";
import { hasPermission } from "../../../services/auth.ts";
import { importGuestCollection } from "../../../services/guestCollection.ts";
import { requireAuth, requireUserAccount } from "../../../middleware/guards.ts";
import type { AppEnv } from "../../../middleware/requestUser.ts";
import { validate } from "../../../middleware/validate.ts";
import {
  getDiscoveryFeedback,
  addDiscoveryFeedback,
  requestUserDiscoveryRefresh,
  removeDiscoveryFeedback,
  restoreDiscoveryFeedback,
  resetDiscoveryFeedback,
} from "../../../services/discovery/index.ts";
import { DISCOVERY_FEEDBACK_LIMIT } from "../../../../lib/discoveryFeedback.ts";
import { UUID_REGEX } from "../../../../lib/uuid.ts";
import { asAppError } from "../../../../lib/errors.ts";

const text = v.nullish(v.string());
const textList = v.nullish(v.array(v.string()));
const timestamp = v.nullish(v.union([v.string(), v.number()]));

const feedbackInput = v.object({
  id: text,
  action: text,
  artistId: v.nullish(v.union([v.string(), v.number()])),
  artistName: text,
  sourceContext: text,
  tagContext: textList,
  seedContext: textList,
});

const artistPicks = v.object({
  artists: v.pipe(
    v.array(
      v.object({
        id: v.pipe(v.string(), v.regex(UUID_REGEX), v.toLowerCase()),
        name: v.pipe(v.string(), v.trim(), v.minLength(1), v.maxLength(500)),
      }),
    ),
    v.minLength(1),
    v.maxLength(DISCOVERY_FEEDBACK_LIMIT),
  ),
});

const restoreInput = v.object({
  removeIds: v.optional(v.array(v.string()), []),
  entries: v.optional(
    v.array(v.object({ ...feedbackInput.entries, createdAt: timestamp, expiresAt: timestamp })),
    [],
  ),
});

export default new Hono<AppEnv>()
  .post(
    "/guest-collection",
    requireAuth,
    requireUserAccount,
    validate("json", guestImport),
    (c) => {
      const user = c.var.user;
      const collection = c.req.valid("json");
      if (collection.playlists.length && !hasPermission(user, "accessPlaylists")) {
        return c.json({ error: "Playlist access required" }, 403);
      }
      importGuestCollection(user.id, collection);
      return c.json({ success: true }, 200);
    },
  )
  .get("/favorites", requireAuth, (c) => c.json(getCatalogFavorites(c.var.user.id), 200))
  .put(
    "/favorites",
    requireAuth,
    validate(
      "json",
      v.object({
        item: catalogFavorite,
        starred: v.boolean(),
        starredAt: v.optional(
          v.pipe(
            v.number(),
            v.safeInteger(),
            v.minValue(1),
            v.check((value) => value <= Date.now()),
          ),
        ),
      }),
    ),
    (c) => {
      const { item, starred, starredAt } = c.req.valid("json");
      if (starred) saveCatalogFavorites(c.var.user.id, [item], starredAt);
      const original = starred ? undefined : removeCatalogFavorite(c.var.user.id, item);
      return c.json({ success: true, starredAt: original }, 200);
    },
  )
  .get("/feedback", requireAuth, (c) =>
    c.json({ feedback: getDiscoveryFeedback(c.var.user.id) }, 200),
  )
  .post("/feedback", requireAuth, validate("json", feedbackInput), (c) => {
    const userId = c.var.user.id;
    try {
      const feedback = addDiscoveryFeedback(userId, c.req.valid("json"));
      return c.json({ success: true, feedback, feedbackList: getDiscoveryFeedback(userId) }, 200);
    } catch (error) {
      return c.json(
        { error: "Failed to save discovery feedback", message: asAppError(error)?.message },
        400,
      );
    }
  })
  .post("/feedback/artists", requireAuth, validate("json", artistPicks), (c) => {
    const userId = c.var.user.id;
    saveCatalogFavorites(
      userId,
      c.req.valid("json").artists.map((artist) => ({ ...artist, kind: "artist" })),
    );
    requestUserDiscoveryRefresh(userId, { reason: "onboarding", delaySeconds: 0 });
    return c.json({ success: true }, 200);
  })
  .delete("/feedback/:id", requireAuth, (c) =>
    c.json(
      {
        success: true,
        feedbackList: removeDiscoveryFeedback(c.var.user.id, c.req.param("id")),
      },
      200,
    ),
  )
  .post("/feedback/restore", requireAuth, validate("json", restoreInput), (c) => {
    const { removeIds, entries } = c.req.valid("json");
    if (removeIds.length + entries.length === 0) {
      return c.json(
        {
          error: "Failed to restore discovery feedback",
          message: "removeIds or entries is required",
        },
        400,
      );
    }
    return c.json(
      {
        success: true,
        feedbackList: restoreDiscoveryFeedback(c.var.user.id, { removeIds, entries }),
      },
      200,
    );
  })
  .post("/feedback/reset", requireAuth, (c) =>
    c.json({ success: true, feedbackList: resetDiscoveryFeedback(c.var.user.id) }, 200),
  );
