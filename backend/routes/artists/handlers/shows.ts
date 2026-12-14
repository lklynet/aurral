import { Hono } from "hono";
import { UUID_REGEX } from "../../../../lib/uuid.ts";
import { asAppError } from "../../../../lib/errors.ts";
import { requireAuth } from "../../../middleware/guards.ts";
import type { AppEnv } from "../../../middleware/requestUser.ts";
import { getArtistShows } from "../../../services/nearbyShowsService.ts";
import { logger, safeLogDiagnostic } from "../../../services/logger.ts";
import { errorStatus } from "../../shared/errorStatus.ts";
import { invalidMbid } from "../utils.ts";

export default new Hono<AppEnv>()
  .basePath("/artists")
  .get("/:mbid/shows", requireAuth, async (c) => {
    const mbid = c.req.param("mbid");
    if (!UUID_REGEX.test(mbid)) return c.json(invalidMbid(mbid), 400);
    try {
      return c.json({ shows: await getArtistShows(c.var.user.id, mbid) }, 200);
    } catch (error) {
      const failure = asAppError(error);
      logger.info("api", "Shows for this artist could not be loaded", {
        reason: safeLogDiagnostic(error),
      });
      return c.json(
        { error: "Failed to load shows", message: failure?.message || "Unknown error" },
        errorStatus(failure),
      );
    }
  });
