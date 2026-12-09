import { Hono } from "hono";
import * as v from "valibot";
import type { AppEnv } from "../../../middleware/requestUser.ts";
import { validate } from "../../../middleware/validate.ts";
import { dbOps } from "../../../db/helpers/index.ts";
import { MUSIC_DATA_SOURCE, getTagArtists } from "../../../services/musicDataSource/index.ts";
import { buildImageProxyUrl } from "../../../services/imageProxyService.ts";
import { getUserDiscoveryNamespace } from "../../../services/discovery/index.ts";
import type { DiscoveryRecommendation } from "../../../services/discovery/recommendationPipeline.ts";
import { getUserDiscovery } from "../../../services/discovery/userDiscovery.ts";
import { listMusicbrainzGenres } from "../../../services/musicGenres.ts";
import { asAppError } from "../../../../lib/errors.ts";

const tagMatchBucket = (key: string, prefix: string): 0 | 1 | 2 => {
  if (key === prefix) return 0;
  if (key.startsWith(prefix)) return 1;
  return 2;
};

const rankTagSuggestions = (names: unknown[], prefix: string) => {
  const seen = new Set();
  const groups: [string[], string[], string[]] = [[], [], []];

  for (const rawName of names) {
    const name = String(rawName ?? "").trim();
    const key = name.toLowerCase();
    if (!name || seen.has(key) || (prefix && !key.includes(prefix))) continue;
    seen.add(key);
    groups[tagMatchBucket(key, prefix)].push(name);
  }
  return groups.flat();
};

const tagsQuery = v.object({
  q: v.optional(v.string()),
  limit: v.optional(v.string()),
  genres: v.optional(v.literal("1")),
});

const byTagQuery = v.object({
  tag: v.optional(v.union([v.string(), v.array(v.string())])),
  limit: v.optional(v.string()),
  offset: v.optional(v.string()),
  includeLibrary: v.optional(v.string()),
  scope: v.optional(v.string()),
});

async function fetchGlobalTagPage(tag: string, limitInt: number, offsetInt: number) {
  const { artists, hasMore } = await getTagArtists(tag, {
    limit: limitInt,
    offset: offsetInt,
  });
  return {
    recommendations: artists
      .filter((artist) => artist.mbid)
      .map((artist) => ({
        id: artist.mbid,
        name: artist.name,
        sortName: artist.name,
        type: "Artist",
        tags: [tag],
        image: buildImageProxyUrl(artist.image),
      })),
    tag,
    total: offsetInt + artists.length + (hasMore ? 1 : 0),
    offset: offsetInt,
    provider: MUSIC_DATA_SOURCE,
  };
}

function filterDiscoveryByTag(
  userId: number | null,
  tag: string,
  limitInt: number,
  offsetInt: number,
) {
  const { body: discovery } = getUserDiscovery(userId, 0);
  const tagLower = tag.trim().toLowerCase();
  const matches = discovery.recommendations.filter((artist: DiscoveryRecommendation) => {
    const tags = Array.isArray(artist.tags) ? artist.tags : [];
    return tags.some((t) => String(t).toLowerCase() === tagLower);
  });
  return {
    recommendations: matches.slice(offsetInt, offsetInt + limitInt),
    tag,
    total: matches.length,
    offset: offsetInt,
  };
}

const parsePagination = (query: v.InferOutput<typeof byTagQuery>) => ({
  limitInt: Math.min(parseInt(query.limit ?? "24") || 24, 50),
  offsetInt: parseInt(query.offset ?? "0") || 0,
  useGlobal:
    query.scope === "all" || query.includeLibrary === "true" || query.includeLibrary === "1",
});

export default new Hono<AppEnv>()
  .get("/tags", validate("query", tagsQuery), async (c) => {
    try {
      const query = c.req.valid("query");
      const limitInt = Math.min(parseInt(query.limit ?? "10") || 10, 20);
      const rawPrefix = (query.q ?? "").trim();
      const prefix = rawPrefix.toLowerCase();
      const userId = c.var.user?.id;
      const userGenres =
        userId != null ? dbOps.getDiscoveryCache(getUserDiscoveryNamespace(userId)).topGenres : [];
      const suggestions = rankTagSuggestions([...userGenres, ...listMusicbrainzGenres()], prefix);
      if (!query.genres && prefix.length >= 2 && suggestions[0]?.toLowerCase() !== prefix) {
        suggestions.unshift(rawPrefix);
      }
      return c.json({ tags: suggestions.slice(0, limitInt) }, 200);
    } catch (error) {
      return c.json(
        { error: "Failed to fetch tag suggestions", message: asAppError(error)?.message },
        500,
      );
    }
  })
  .get("/by-tag", validate("query", byTagQuery), async (c) => {
    try {
      const query = c.req.valid("query");
      const { tag } = query;
      if (typeof tag !== "string" || !tag) {
        return c.json({ error: "Tag parameter is required" }, 400);
      }

      const { limitInt, offsetInt, useGlobal } = parsePagination(query);
      if (useGlobal) return c.json(await fetchGlobalTagPage(tag, limitInt, offsetInt), 200);

      return c.json(filterDiscoveryByTag(c.var.user?.id ?? null, tag, limitInt, offsetInt), 200);
    } catch (error) {
      return c.json({ error: "Failed to search by tag", message: asAppError(error)?.message }, 500);
    }
  });
