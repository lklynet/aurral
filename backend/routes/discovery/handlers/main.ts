import { UUID_REGEX } from "../../../../lib/uuid.ts";
import { Hono } from "hono";
import * as v from "valibot";
import { normalizeDiscoverLayout } from "../../../../lib/discoverLayout.ts";
import { dbOps } from "../../../db/helpers/index.ts";
import { requireAuth } from "../../../middleware/guards.ts";
import type { AppEnv } from "../../../middleware/requestUser.ts";
import { validate } from "../../../middleware/validate.ts";
import { getDiscoveryFeedback } from "../../../services/discovery/index.ts";
import type { DiscoveryRecommendation } from "../../../services/discovery/recommendationPipeline.ts";
import { getReleaseRail } from "../../../services/discovery/releaseFeed.ts";
import {
  exploreRelatedArtists,
  getDiscoveryStatus,
  getUserDiscovery,
} from "../../../services/discovery/userDiscovery.ts";
import { buildImageProxyUrl } from "../../../services/imageProxyService.ts";
import {
  buildLibraryArtworkUrl,
  getLibraryArtworkVersions,
} from "../../../services/libraryArtwork.ts";
import {
  getLibraryArtistMbids,
  getRecentlyAddedLibraryArtists,
} from "../../../services/libraryQueryService.ts";

const RAIL_RELEASE_LIMIT = 24;

const toDiscoveryArtistScores = (artist: DiscoveryRecommendation) => ({
  discoveryTier: artist.discoveryTier || null,
  discoveryDepth: artist.discoveryDepth || 1,
  firstDiscoveredAt: artist.firstDiscoveredAt || null,
  score: artist.score ?? null,
  scoreTotal: artist.scoreTotal ?? null,
  matchPercent: artist.matchPercent ?? null,
  popularityLabel: artist.popularityLabel || null,
  popularityRank: artist.popularityRank || null,
  listeners: artist.listeners || 0,
  playcount: artist.playcount || 0,
});

const toDiscoveryArtist = (artist: DiscoveryRecommendation) => ({
  id: artist.id ?? null,
  navigateTo: artist.navigateTo ?? null,
  name: artist.name,
  type: artist.type || "Artist",
  image: buildImageProxyUrl(artist.image) || null,
  tags: artist.tags || [],
  matchedTags: artist.matchedTags || [],
  sourceArtist: artist.sourceArtist || null,
  sourceArtists: artist.sourceArtists || [],
  sourceType: artist.sourceType || null,
  supportingSeeds: (artist.supportingSeeds || []).map((seed) => ({ artistName: seed.artistName })),
  ...toDiscoveryArtistScores(artist),
});

const pageQuery = v.object({ limit: v.optional(v.string()), offset: v.optional(v.string()) });

export default new Hono<AppEnv>()
  .get(
    "/explore",
    requireAuth,
    validate(
      "query",
      v.object({
        position: v.optional(v.pipe(v.string(), v.digits(), v.toNumber(), v.safeInteger())),
        seeds: v.pipe(
          v.string(),
          v.transform((value) => value.split(",")),
          v.array(v.pipe(v.string(), v.regex(UUID_REGEX))),
          v.maxLength(12),
        ),
      }),
    ),
    async (c) => {
      const { seeds, position } = c.req.valid("query");
      const { consumed, recommendations } = await exploreRelatedArtists(
        c.var.user.id,
        seeds,
        c.req.raw.signal,
        position,
      );
      c.header("Cache-Control", "private, no-store");
      return c.json({ consumed, recommendations: recommendations.map(toDiscoveryArtist) }, 200);
    },
  )
  .get("/status", requireAuth, (c) => {
    c.header("Cache-Control", "no-store");
    return c.json(getDiscoveryStatus(c.var.user.id), 200);
  })
  .get("/home", requireAuth, async (c) => {
    const userId = c.var.user.id;
    const { body } = getUserDiscovery(userId, 0, 0, "feed");
    const recommendations = body.recommendations.map(toDiscoveryArtist);
    const globalTop = body.globalTop.map(toDiscoveryArtist);
    const status = getDiscoveryStatus(userId);
    const feedback = getDiscoveryFeedback(userId);
    const layout = normalizeDiscoverLayout(dbOps.getUserDiscoverLayout(userId));
    const recentArtists = getRecentlyAddedLibraryArtists({ availableOnly: true, limit: 20 });
    const versions = getLibraryArtworkVersions(
      "artist",
      recentArtists.map((artist) => artist.id),
    );
    const recentlyAdded = recentArtists.map((artist) => ({
      ...artist,
      added: artist.addedAt,
      coverUrl: buildLibraryArtworkUrl("artist", artist.id, versions.get(artist.id)),
    }));
    const recentReleases = await getReleaseRail({ userId, limit: RAIL_RELEASE_LIMIT });

    const lookupIds = [
      ...new Set(
        [
          ...recommendations.map((artist) => artist.id || artist.navigateTo),
          ...recentlyAdded.map((artist) => artist.mbid),
        ]
          .map((id) => String(id || "").trim())
          .filter(Boolean),
      ),
    ];
    const existingArtistIds =
      lookupIds.length > 0
        ? getLibraryArtistMbids({ source: "all", availableOnly: false, mbids: lookupIds })
        : new Set<string>();
    const libraryLookup: Record<string, boolean> = {};
    for (const id of lookupIds) {
      libraryLookup[id] = existingArtistIds.has(id);
    }

    c.header("Cache-Control", "private, no-store");
    return c.json(
      {
        discover: {
          ...body,
          recommendations,
          globalTop,
        },
        status,
        feedback,
        layout,
        recentlyAdded,
        recentReleases,
        libraryLookup,
      },
      200,
    );
  })
  .get("/", requireAuth, validate("query", pageQuery), (c) => {
    const { limit, offset } = c.req.valid("query");
    const { body } = limit?.trim()
      ? getUserDiscovery(
          c.var.user.id,
          Math.max(1, Math.min(200, parseInt(limit, 10) || 0)),
          Math.max(0, parseInt(offset ?? "", 10) || 0),
          "feed",
        )
      : getUserDiscovery(c.var.user.id, 0, 0, "feed");

    c.header("Cache-Control", "private, no-cache");
    return c.json(
      {
        ...body,
        recommendations: body.recommendations.map(toDiscoveryArtist),
        globalTop: body.globalTop.map(toDiscoveryArtist),
      },
      200,
    );
  });
