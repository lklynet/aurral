import { Hono, type Context } from "hono";
import * as v from "valibot";
import { requireAuth, requirePermission } from "../../../middleware/guards.ts";
import type { AppEnv } from "../../../middleware/requestUser.ts";
import { validate } from "../../../middleware/validate.ts";
import {
  browseProviderSchema,
  getBrowseCover,
  getBrowsePlaylist,
  getCommunityPlaylists,
  getMadeForYou,
  getPlaylistShelf,
  saveBrowsePlaylist,
} from "../../../services/discovery/browsePlaylists.ts";
import { weeklyCards, musicNeighbor } from "../../../services/discovery/listenBrainz.ts";
import { getExplorePage } from "../../../services/discovery/explore.ts";
import { browseCoverFile } from "../../../services/discovery/browseCovers.ts";
import {
  getCatalogShelf,
  getPlaylistDirectory,
} from "../../../services/discovery/catalogPlaylists.ts";
import { sendImageFile } from "../../shared/sendImageFile.ts";
import { resolveEditorialTrackLinks } from "../../../services/discovery/editorialPlaylists.ts";
import { logger, safeLogDiagnostic } from "../../../services/logger.ts";
import { errorStatus } from "../../shared/errorStatus.ts";
import { asAppError } from "../../../../lib/errors.ts";

import { timeZone } from "../../shared/timeZone.ts";

const sendPlaylistError = <E extends AppEnv>(c: Context<E>, error: unknown, fallback: string) => {
  const failure = asAppError(error);
  const status = errorStatus(failure);
  logger[status >= 500 ? "warn" : "debug"]("discovery", fallback, {
    reason: safeLogDiagnostic(error),
  });
  return c.json(
    {
      error: fallback,
      message: failure?.message || "Unknown error",
      ...(failure?.code && { code: failure.code }),
    },
    status,
  );
};

const linksQuery = v.object({
  artist: v.optional(v.string()),
  album: v.optional(v.string()),
  albumId: v.optional(v.string()),
  track: v.optional(v.string()),
});

const shelfQuery = v.object({
  scope: v.optional(v.picklist(["featured", "all"])),
  catalog: v.optional(v.literal("aurral")),
  category: v.optional(v.pipe(v.string(), v.maxLength(200))),
});

const playlistParams = v.object({ provider: browseProviderSchema, playlistId: v.string() });

export default new Hono<AppEnv>()
  .get("/playlists/listenbrainz", requireAuth, async (c) => {
    c.header("Cache-Control", "no-store");
    try {
      return c.json({ playlists: await weeklyCards(c.var.user.id) }, 200);
    } catch (error) {
      logger.warn("discovery", "Failed to load ListenBrainz weekly mixes", {
        reason: safeLogDiagnostic(error),
      });
      return c.json({ playlists: [] }, 200);
    }
  })
  .get("/music-neighbor", requireAuth, async (c) => {
    c.header("Cache-Control", "no-store");
    try {
      return c.json({ neighbor: await musicNeighbor(c.var.user.id) }, 200);
    } catch (error) {
      logger.warn("discovery", "Failed to load ListenBrainz music neighbor", {
        reason: safeLogDiagnostic(error),
      });
      return c.json({ neighbor: null }, 200);
    }
  })
  .get("/playlists", requireAuth, validate("query", shelfQuery), async (c) => {
    try {
      c.header("Cache-Control", "private, no-cache");
      const { scope, catalog, category } = c.req.valid("query");
      return c.json(
        catalog === "aurral"
          ? await getCatalogShelf(c.var.user.id, scope, category)
          : await getPlaylistShelf(c.var.user, scope),
        200,
      );
    } catch (error) {
      return sendPlaylistError(c, error, "Failed to load playlists");
    }
  })
  .get(
    "/playlists/explore",
    requireAuth,
    validate(
      "query",
      v.object({
        category: shelfQuery.entries.category,
        section: v.optional(v.pipe(v.string(), v.maxLength(40))),
        timeZone: v.optional(timeZone),
      }),
    ),
    async (c) => {
      try {
        c.header("Cache-Control", "private, no-cache");
        const { category, section, timeZone: tz } = c.req.valid("query");
        return c.json(await getExplorePage(c.var.user.id, category, section, tz), 200);
      } catch (error) {
        return sendPlaylistError(c, error, "Failed to load Explore");
      }
    },
  )
  .get("/playlists/directory", requireAuth, async (c) => {
    try {
      c.header("Cache-Control", "private, no-cache");
      return c.json(await getPlaylistDirectory(c.var.user.id), 200);
    } catch (error) {
      return sendPlaylistError(c, error, "Failed to load genres");
    }
  })
  .get(
    "/playlists/made-for-you",
    requireAuth,
    validate("query", v.object({ timeZone: v.optional(timeZone) })),
    async (c) => {
      try {
        c.header("Cache-Control", "private, no-cache");
        return c.json(await getMadeForYou(c.var.user, c.req.valid("query").timeZone), 200);
      } catch (error) {
        return sendPlaylistError(c, error, "Failed to load your playlists");
      }
    },
  )
  .get(
    "/playlists/community",
    requireAuth,
    validate("query", v.object({ catalog: v.optional(v.literal("aurral")) })),
    async (c) => {
      c.header("Cache-Control", "private, no-cache");
      return c.json(
        await getCommunityPlaylists(c.req.valid("query").catalog ? c.var.user.id : undefined),
        200,
      );
    },
  )
  .get("/playlists/links", requireAuth, validate("query", linksQuery), async (c) => {
    const { artist, album, albumId, track } = c.req.valid("query");
    try {
      return c.json(
        await resolveEditorialTrackLinks({
          artistName: artist,
          albumName: album,
          deezerAlbumId: albumId,
          trackName: track,
        }),
        200,
      );
    } catch (error) {
      return sendPlaylistError(c, error, "Failed to find this artist or album");
    }
  })
  .get(
    "/playlists/:provider/:playlistId",
    requireAuth,
    validate("param", playlistParams),
    async (c) => {
      const { provider, playlistId } = c.req.valid("param");
      try {
        c.header("Cache-Control", "private, no-cache");
        return c.json(await getBrowsePlaylist(c.var.user, provider, playlistId), 200);
      } catch (error) {
        return sendPlaylistError(c, error, "Failed to load playlist");
      }
    },
  )
  .get(
    "/playlists/:provider/:playlistId/cover",
    requireAuth,
    validate("param", playlistParams),
    validate("query", v.object({ w: v.optional(v.string()) })),
    async (c) => {
      const { provider, playlistId } = c.req.valid("param");
      try {
        const cover = await getBrowseCover(c.var.user, provider, playlistId);
        if (!cover) return c.json({ error: "Cover not found" }, 404);
        const file = await browseCoverFile(cover);
        c.header("Cache-Control", "private, max-age=31536000, immutable");
        const sent = await sendImageFile(c, file, Number(c.req.valid("query").w), {
          contentType: "image/webp",
        });
        return sent || c.json({ error: "Cover not found" }, 404);
      } catch (error) {
        return sendPlaylistError(c, error, "Failed to draw cover");
      }
    },
  )
  .post(
    "/playlists/:provider/:playlistId/library",
    requireAuth,
    requirePermission("accessPlaylists"),
    validate("param", playlistParams),
    async (c) => {
      const { provider, playlistId } = c.req.valid("param");
      try {
        return c.json(await saveBrowsePlaylist(c.var.user, provider, playlistId), 200);
      } catch (error) {
        return sendPlaylistError(c, error, "Failed to add playlist");
      }
    },
  );
