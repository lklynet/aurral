import { Hono } from "hono";
import * as v from "valibot";
import { asAppError } from "../../lib/errors.ts";
import { UUID_REGEX } from "../../lib/uuid.ts";
import { noCache } from "../middleware/cacheHeaders.ts";
import type { AppEnv } from "../middleware/requestUser.ts";
import { validate } from "../middleware/validate.ts";
import { buildImageProxyUrl } from "../services/imageProxyService.ts";
import { getLabelByMbid } from "../services/providers/metadataProvider.ts";
import { albumStatusesByReference } from "../services/searchService.ts";

const VARIOUS_ARTISTS_MBID = "89ad4ac3-39f7-470e-963a-56509c546377";
const LABEL_RELEASE_TYPES = new Set(["Album", "EP", "Single"]);
const LABEL_SORT_MODES = new Set(["dateDesc", "dateAsc", "popular", "titleAsc"]);

const labelQuerySchema = v.object({
  limit: v.optional(v.string()),
  offset: v.optional(v.string()),
  type: v.optional(v.string()),
  sort: v.optional(v.string()),
});

function parseBoundedInt(raw: string | undefined, fallback: number, min: number, max: number) {
  const parsed = Number.parseInt(String(raw ?? ""), 10);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(Math.max(parsed, min), max);
}

export default new Hono<AppEnv>()
  .basePath("/labels")
  .get("/:mbid", noCache, validate("query", labelQuerySchema), async (c) => {
    const mbid = c.req.param("mbid");
    if (!UUID_REGEX.test(mbid)) {
      return c.json({ error: "Invalid MBID format" }, 400);
    }
    const {
      limit: rawLimit,
      offset: rawOffset,
      type: rawType,
      sort: rawSort,
    } = c.req.valid("query");
    const limit = parseBoundedInt(rawLimit, 100, 1, 100);
    const offset = parseBoundedInt(rawOffset, 0, 0, 100_000);
    const type = rawType && LABEL_RELEASE_TYPES.has(rawType) ? rawType : "";
    const sort = rawSort && LABEL_SORT_MODES.has(rawSort) ? rawSort : "dateDesc";

    try {
      const label = await getLabelByMbid(mbid, {
        limit,
        offset,
        type,
        sort,
        signal: c.req.raw.signal,
      });
      if (!label) {
        return c.json({ error: "Label not found" }, 404);
      }
      const statuses = albumStatusesByReference(
        label.releases.map((release) => release.id).filter(Boolean),
      );
      const releases = label.releases.map((release) => {
        const status = statuses.get(release.id);
        const isVariousArtists = release.artistId === VARIOUS_ARTISTS_MBID;
        return {
          type: "album" as const,
          id: release.id,
          title: release.title,
          artistName: release.artistName,
          artistMbid: release.artistId,
          releaseDate: release.releaseDate,
          primaryType: release.type,
          secondaryTypes: release.secondaryTypes,
          coverUrl: buildImageProxyUrl(release.cover),
          catalogNumber: release.catalogNumber,
          listeners: release.listeners,
          inLibrary: status !== undefined,
          status: status ?? "missing",
          isVariousArtists,
        };
      });
      return c.json(
        {
          id: label.id,
          name: label.name,
          country: label.country,
          disambiguation: label.disambiguation || null,
          releaseCount: label.releaseCount,
          filteredCount: label.filteredCount,
          offset: label.offset,
          limit: label.limit,
          sort,
          hasMore: label.offset + releases.length < label.filteredCount,
          releases,
        },
        200,
      );
    } catch (error) {
      return c.json({ error: "Failed to load label", message: asAppError(error)?.message }, 500);
    }
  });
