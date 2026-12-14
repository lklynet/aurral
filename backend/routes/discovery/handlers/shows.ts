import { Hono } from "hono";
import * as v from "valibot";
import { requireAuth } from "../../../middleware/guards.ts";
import type { AppEnv } from "../../../middleware/requestUser.ts";
import { validate } from "../../../middleware/validate.ts";
import { getLibraryArtistNames } from "../../../services/libraryQueryService.ts";
import { getUserDiscovery } from "../../../services/discovery/userDiscovery.ts";
import {
  getNearbyShows,
  getRememberedNearbyLocation,
  resolveLocation,
  rememberNearbyLocation,
} from "../../../services/nearbyShowsService.ts";
import { asAppError } from "../../../../lib/errors.ts";

const locationQuery = v.object({ zip: v.optional(v.string()), country: v.optional(v.string()) });
const choice = v.variant("mode", [
  v.object({ mode: v.literal("none") }),
  v.object({ mode: v.literal("ip") }),
  v.object({
    mode: v.literal("zip"),
    zip: v.pipe(v.string(), v.trim(), v.nonEmpty()),
    country: v.optional(v.string()),
  }),
]);

export default new Hono<AppEnv>()
  .put("/nearby-shows/location", requireAuth, validate("json", choice), async (c) => {
    const input = c.req.valid("json");
    try {
      const location =
        input.mode === "none"
          ? null
          : await resolveLocation(input.mode === "ip" ? { ip: c.var.clientIp } : input);
      if (location && (location.latitude == null || location.longitude == null)) {
        return c.json(
          {
            error: "Location not found",
            message:
              input.mode === "zip"
                ? "ZIP or postal code not found."
                : "Couldn’t find your location.",
          },
          400,
        );
      }
      rememberNearbyLocation(c.var.user.id, location);
      return c.json({ location }, 200);
    } catch {
      return c.json(
        { error: "Location unavailable", message: "Couldn’t save your location." },
        502,
      );
    }
  })
  .get("/nearby-shows", requireAuth, validate("query", locationQuery), async (c) => {
    try {
      const { zip, country } = c.req.valid("query");
      const userId = c.var.user.id;
      const location = zip
        ? await resolveLocation({ zip, country })
        : getRememberedNearbyLocation(userId);
      c.header("Cache-Control", "no-store");
      if (!location?.resolved) return c.json({ configured: true, location, shows: [] }, 200);
      const { body } = getUserDiscovery(userId, 0);
      const shows = await getNearbyShows(
        location,
        getLibraryArtistNames(),
        body.recommendations,
        body.globalTop,
      );
      return c.json({ configured: true, location, shows }, 200);
    } catch (error) {
      return c.json(
        { error: "Failed to load nearby shows", message: asAppError(error)?.message },
        500,
      );
    }
  });
