import { Hono } from "hono";
import * as v from "valibot";
import { UUID_REGEX } from "../../../../lib/uuid.ts";
import { asAppError } from "../../../../lib/errors.ts";
import type { AppEnv } from "../../../middleware/requestUser.ts";
import { validate } from "../../../middleware/validate.ts";
import { requireAuth } from "../../../middleware/guards.ts";
import { getArtistPlaylists } from "../../../services/discovery/browsePlaylists.ts";
import { getArtistEditions } from "../../../services/discovery/catalogPlaylists.ts";
import { logger, safeLogDiagnostic } from "../../../services/logger.ts";
import { errorStatus } from "../../shared/errorStatus.ts";
import { resolveDeezerArtistId } from "../shared/deezerArtist.ts";
import { invalidMbid, queryText } from "../utils.ts";

export default new Hono<AppEnv>()
  .basePath("/artists")
  .get(
    "/:mbid/playlists",
    requireAuth,
    validate(
      "query",
      v.object({ artistName: queryText, catalog: v.optional(v.literal("aurral")) }),
    ),
    async (c) => {
      const mbid = c.req.param("mbid");
      if (!UUID_REGEX.test(mbid)) return c.json(invalidMbid(mbid), 400);
      try {
        const { catalog, artistName } = c.req.valid("query");
        if (catalog === "aurral") {
          c.header("Cache-Control", "no-store");
          return c.json({ playlists: await getArtistEditions(c.var.user.id, mbid) }, 200);
        }
        const deezerArtistId = await resolveDeezerArtistId(mbid, artistName);
        if (!deezerArtistId) return c.json({ playlists: [] }, 200);
        return c.json({ playlists: await getArtistPlaylists(deezerArtistId) }, 200);
      } catch (error) {
        const failure = asAppError(error);
        logger.info("api", "Playlists for this artist could not be loaded", {
          reason: safeLogDiagnostic(error),
        });
        return c.json(
          { error: "Failed to load playlists", message: failure?.message || "Unknown error" },
          errorStatus(failure),
        );
      }
    },
  );
