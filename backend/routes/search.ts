import { Hono } from "hono";
import * as v from "valibot";
import { noCache } from "../middleware/cacheHeaders.ts";
import { requireAuth } from "../middleware/guards.ts";
import type { AppEnv } from "../middleware/requestUser.ts";
import { validate } from "../middleware/validate.ts";
import {
  searchAlbums,
  searchArtists,
  searchLabels,
  searchTags,
} from "../services/searchService.ts";
import { resolveStreamingLink } from "../services/streamingLinks.ts";
import { logger, safeLogDiagnostic } from "../services/logger.ts";
import {
  searchCatalogPlaylists,
  searchLibrary,
  searchUnified,
} from "../services/unifiedSearchService.ts";
import { getMadeForYou } from "../services/discovery/browsePlaylists.ts";
import { asAppError } from "../../lib/errors.ts";
import { errorStatus } from "./shared/errorStatus.ts";

const text = v.optional(v.string());
const missingQuery = { error: "q parameter is required" };

const musicbrainzUnifiedParam = v.optional(v.picklist(["all", "tracks", "albums"]));

const catalogQuery = v.object({
  q: text,
  scope: text,
  limit: text,
  offset: text,
  releaseTypes: text,
  sort: text,
  musicbrainz: v.optional(v.literal("1")),
});

export default new Hono<AppEnv>()
  .basePath("/search")
  .get("/", noCache, validate("query", catalogQuery), async (c) => {
    try {
      const {
        q = "",
        scope = "artist",
        limit,
        offset,
        releaseTypes = "",
        sort = "relevance",
        musicbrainz,
      } = c.req.valid("query");
      if (!q.trim()) return c.json(missingQuery, 400);
      if (scope === "album") {
        return c.json(
          await searchAlbums(q, limit, offset, releaseTypes, sort, {
            includeMusicbrainz: musicbrainz === "1",
            signal: c.req.raw.signal,
          }),
          200,
        );
      }
      if (scope === "tag") return c.json(await searchTags(q, limit, offset), 200);
      if (scope === "label") return c.json(await searchLabels(q, limit, offset), 200);
      return c.json(await searchArtists(q, limit, offset), 200);
    } catch (error) {
      return c.json({ error: "Failed to search", message: asAppError(error)?.message }, 500);
    }
  })
  .get("/library", noCache, validate("query", v.object({ q: text, limit: text })), (c) => {
    try {
      const { q = "", limit } = c.req.valid("query");
      if (!q.trim()) return c.json(missingQuery, 400);
      return c.json(searchLibrary(q, { limit, user: c.var.user }), 200);
    } catch (error) {
      return c.json(
        { error: "Failed to search library", message: asAppError(error)?.message },
        500,
      );
    }
  })
  .get(
    "/playlists",
    noCache,
    validate("query", v.object({ q: text, catalog: v.optional(v.literal("aurral")) })),
    async (c) => {
      const { q = "", catalog } = c.req.valid("query");
      if (!q.trim()) return c.json(missingQuery, 400);
      try {
        const user = c.var.user;
        if (catalog && !user) return c.json({ error: "Unauthorized" }, 401);
        const generated = user
          ? getMadeForYou(user).then(
              ({ discovery, mixes }) => [...discovery, ...mixes],
              () => [],
            )
          : [];
        return c.json(
          {
            playlists: await searchCatalogPlaylists(
              q,
              generated,
              catalog === "aurral" ? user?.id : undefined,
            ),
          },
          200,
        );
      } catch (error) {
        logger.info("search", "Playlist search failed", { reason: safeLogDiagnostic(error) });
        return c.json(
          { error: "Failed to search playlists", message: asAppError(error)?.message },
          502,
        );
      }
    },
  )
  .get("/link", requireAuth, noCache, validate("query", v.object({ url: text })), async (c) => {
    try {
      return c.json(await resolveStreamingLink(c.req.valid("query").url), 200);
    } catch (error) {
      const failure = asAppError(error);
      const status = errorStatus(failure);
      if (status >= 500) {
        logger.warn("search", "Failed to resolve link", { reason: safeLogDiagnostic(error) });
      }
      return c.json(
        {
          error: "Failed to resolve link",
          message: failure?.message || "Unknown error",
          ...(failure?.code && { code: failure.code }),
        },
        status,
      );
    }
  })
  .get(
    "/unified",
    noCache,
    validate("query", v.object({ q: text, limit: text, musicbrainz: musicbrainzUnifiedParam })),
    async (c) => {
      try {
        const { q = "", limit, musicbrainz } = c.req.valid("query");
        if (!q.trim()) return c.json(missingQuery, 400);
        return c.json(
          await searchUnified(q, { limit, signal: c.req.raw.signal, musicbrainz }),
          200,
        );
      } catch (error) {
        return c.json(
          { error: "Failed to run unified search", message: asAppError(error)?.message },
          500,
        );
      }
    },
  );
