import { hiddenArtistKeys } from "../../../lib/discoveryFeedback.ts";
import {
  getArtistByMbid,
  getCachedArtistsByMbid,
  isMetadataNotFoundError,
} from "../providers/metadataProvider.ts";
import { similarScoreToMatch } from "../providers/metadataMappers.ts";
import { dbOps } from "../../db/helpers/index.ts";
import type { DiscoveryBasedOn, DiscoveryRefreshSource } from "../../db/helpers/discovery.ts";
import { MUSIC_DATA_SOURCE } from "../musicDataSource/index.ts";
import { DISCOVERY_REFRESH_MS, getDiscoveryMode } from "./helpers.ts";
import { getDiscoveryFeedback, type DiscoveryFeedbackEntry } from "./feedback.ts";
import { getBlockedTagKeys, hasBlockedTag, withoutBlockedTags } from "./blockedTags.ts";
import { getDiscoveryCache, getDiscoveryRefreshState } from "./persistence.ts";
import { enqueueUserRefreshJob, getUserDiscoveryNamespace } from "./userRefreshRequests.ts";
import {
  serveRecommendations,
  hasPersonalSeeds,
  addRecommendationCandidate,
  finalizeRecommendationAccumulator,
  type RecommendationAccumulator,
  STARTER_SEED_SOURCE,
  withArtistRouteId,
  type DiscoveryRecommendation,
} from "./recommendationPipeline.ts";
import { matchesArtistKeys, type ArtistMatchFields } from "../../../lib/artistMatch.ts";
import { artistKeySetSignature, getUserKnownArtistKeys } from "./knownArtists.ts";

type VisibleArtist = ArtistMatchFields & { tags?: unknown };

const FAILED_REFRESH_BACKOFF_MS = 15 * 60 * 1000;
const servedRecommendationsByUser = new Map<
  string | number,
  { key: string; recommendations: ReturnType<typeof serveRecommendations> }
>();

const getServedRecommendations = ({
  userId,
  source,
  feedback,
  discoveryMode,
  feed,
  knownSignature,
  blockedTags,
  isVisible,
}: {
  userId: string | number;
  source: {
    namespace: string | null;
    lastUpdated?: string | null;
    discoveryRunId?: string | null;
    recommendations?: DiscoveryRecommendation[];
  };
  feedback: DiscoveryFeedbackEntry[];
  discoveryMode: string;
  feed: boolean;
  knownSignature: string;
  blockedTags: Set<string>;
  isVisible: (artist: VisibleArtist) => boolean;
}) => {
  const key = [
    source.namespace,
    source.lastUpdated,
    source.discoveryRunId,
    discoveryMode,
    knownSignature,
    feedback.map((entry) => `${entry.id}:${entry.action}`).join(","),
    [...blockedTags].join(","),
  ].join("|");
  const cacheId = feed ? `feed:${userId}` : userId;
  const cached = servedRecommendationsByUser.get(cacheId);
  if (cached?.key === key) return cached.recommendations;
  const recommendations = serveRecommendations((source.recommendations || []).filter(isVisible), {
    feedback,
    discoveryMode,
    feedPosition: feed ? 0 : undefined,
  });
  servedRecommendationsByUser.set(cacheId, { key, recommendations });
  return recommendations;
};

const ensureUserRefresh = (userId: number | null, userCache: DiscoveryRefreshSource) => {
  if (userId == null || userId <= 0) return;
  const refreshState = getDiscoveryRefreshState(userCache.metadata);
  if (refreshState.pending || refreshState.running) return;
  const lastUpdatedMs = Date.parse(userCache.lastUpdated || "") || 0;
  const finishedAt = Number(userCache.metadata.refreshFinishedAt) || 0;
  const needsRefresh = !lastUpdatedMs || Date.now() - lastUpdatedMs > DISCOVERY_REFRESH_MS;
  if (!needsRefresh || Date.now() - finishedAt < FAILED_REFRESH_BACKOFF_MS) return;
  enqueueUserRefreshJob(userId, {
    reason: lastUpdatedMs ? "stale" : "missing",
  });
};

type RefreshState = ReturnType<typeof getDiscoveryRefreshState>;

const describeActiveRefresh = (global: RefreshState, user: RefreshState) => {
  if (global.running) {
    return {
      updatePhase: global.phase || "starting",
      updateProgress: global.progress,
      updateProgressMessage: global.message || "Refreshing discovery",
    };
  }
  if (global.pending) {
    return {
      updatePhase: "queued",
      updateProgress: null,
      updateProgressMessage: "Discovery refresh queued",
    };
  }
  if (user.running) {
    return {
      updatePhase: user.phase || "personalizing",
      updateProgress: user.progress,
      updateProgressMessage: user.message || "Building your recommendations",
    };
  }
  if (user.pending) {
    return {
      updatePhase: "queued",
      updateProgress: null,
      updateProgressMessage: "Waiting to build your recommendations",
    };
  }
  return null;
};

export function getDiscoveryStatus(userId: number | null) {
  const globalSource = dbOps.getDiscoveryRefreshSource();
  const userSource =
    userId != null ? dbOps.getDiscoveryRefreshSource(getUserDiscoveryNamespace(userId)) : null;
  const global = getDiscoveryRefreshState(globalSource.metadata);
  const user = getDiscoveryRefreshState(userSource?.metadata);
  const active = describeActiveRefresh(global, user);
  const latestFinished = user.finishedAt > global.finishedAt ? user : global;
  const lastUpdated = userSource?.lastUpdated || globalSource.lastUpdated || null;
  if (active) {
    return {
      isUpdating: true,
      updatePhase: active.updatePhase,
      updateProgress: active.updateProgress,
      updateProgressMessage: active.updateProgressMessage,
      lastUpdated,
      error: null,
    };
  }
  return {
    isUpdating: false,
    updatePhase: null,
    updateProgress: null,
    updateProgressMessage: null,
    lastUpdated,
    error: latestFinished.error,
  };
}

const visibleSeeds = (seeds: DiscoveryBasedOn[] = []) =>
  seeds.filter((seed) => seed.source !== STARTER_SEED_SOURCE);

export function getUserDiscoverySeeds(userId: number) {
  const source = dbOps.getDiscoverySeedSource(getUserDiscoveryNamespace(userId));
  ensureUserRefresh(userId, source);
  return visibleSeeds(source.lastUpdated ? source.basedOn : getDiscoveryCache().basedOn);
}

function buildUserDiscoveryMetadata(
  source: Partial<ReturnType<typeof getDiscoveryCache>>,
  blockedTags: Set<string>,
) {
  return {
    basedOn: visibleSeeds(source.basedOn),
    topTags: withoutBlockedTags(source.topTags || [], blockedTags),
    topGenres: withoutBlockedTags(source.topGenres || [], blockedTags),
    lastUpdated: source.lastUpdated || null,
    recommendationQuality: source.recommendationQuality || null,
    isEnriching: source.isEnriching === true,
    discoveryRunId: source.discoveryRunId || null,
    enrichmentStartedAt: source.enrichmentStartedAt || null,
    enrichmentCompletedAt: source.enrichmentCompletedAt || null,
    enrichmentProgressMessage: source.enrichmentProgressMessage || null,
  };
}

function discoveryContext(userId: number | null) {
  const globalCache = getDiscoveryCache();
  const namespace = userId != null ? getUserDiscoveryNamespace(userId) : null;
  const userCache = namespace ? dbOps.getDiscoveryCache(namespace) : null;
  const hasUserPool = Boolean(userCache?.lastUpdated);
  if (userCache) ensureUserRefresh(userId, userCache);
  const source = hasUserPool
    ? { namespace, ...userCache }
    : { namespace: "global", ...globalCache };

  const feedbackUserId = userId ?? "global";
  const feedback = getDiscoveryFeedback(feedbackUserId);
  const blockedKeys = hiddenArtistKeys(feedback);
  const likedArtists = feedback
    .filter((entry) => entry.action === "more_like_this")
    .map((entry) => ({ mbid: entry.artistId, artistName: entry.artistName }));
  const blockedTags = getBlockedTagKeys(userId);
  const knownKeys = getUserKnownArtistKeys(userId, [...(source.basedOn || []), ...likedArtists]);
  const knownSignature = artistKeySetSignature(knownKeys);
  const discoveryMode = getDiscoveryMode(userId);
  const isNotBlocked = (artist: VisibleArtist) =>
    !matchesArtistKeys(artist, blockedKeys) && !hasBlockedTag(artist.tags, blockedTags);
  const isVisible = (artist: VisibleArtist) =>
    isNotBlocked(artist) && !matchesArtistKeys(artist, knownKeys);

  return {
    globalCache,
    source,
    feedbackUserId,
    feedback,
    blockedTags,
    knownSignature,
    discoveryMode,
    isNotBlocked,
    isVisible,
  };
}

async function getExploreSeeds(ids: string[], signal: AbortSignal) {
  const artists = await getCachedArtistsByMbid(ids);
  const consumed = [...artists.keys()];
  if (!consumed.length && ids[0]) {
    const first = ids[0];
    try {
      artists.set(first, await getArtistByMbid(first, { signal }));
    } catch (error) {
      if (!isMetadataNotFoundError(error)) throw error;
    }
    consumed.push(first);
  }
  return { artists, consumed };
}

export async function exploreRelatedArtists(
  userId: number,
  ids: string[],
  signal: AbortSignal,
  feedPosition?: number,
) {
  const { artists, consumed } = await getExploreSeeds(ids, signal);
  const { source, feedback, isNotBlocked, isVisible } = discoveryContext(userId);
  const genres = (source.topGenres ?? []).filter(
    (genre): genre is string => typeof genre === "string",
  );
  const profileTagWeights = new Map(
    genres.map((genre, index) => [genre, 1 - index / genres.length]),
  );
  const pool: RecommendationAccumulator = new Map();
  for (const artist of artists.values()) {
    if (!isNotBlocked({ ...artist, tags: artist.genres })) continue;
    for (const related of artist.similar) {
      if (!related.id || !isVisible({ ...related, tags: related.genres })) continue;
      addRecommendationCandidate(pool, {
        candidate: {
          mbid: related.id,
          name: related.name,
          image: related.image,
          match: similarScoreToMatch(related.score),
          discoveryDepth: 2,
        },
        seed: { artistName: artist.name, source: "similar", weight: 0.6 },
        sourceTags: related.genres ?? [],
        profileTagWeights,
      });
    }
  }
  const ranked = finalizeRecommendationAccumulator(pool, pool.size);
  return {
    consumed,
    recommendations: serveRecommendations(ranked, {
      feedback,
      feedPosition: feedPosition ?? source.recommendations?.length ?? 0,
    }),
  };
}

export function getUserDiscovery(
  userId: number | null,
  limit = 50,
  offset = 0,
  ranking: "standard" | "feed" = "standard",
) {
  const {
    globalCache,
    source,
    feedbackUserId,
    feedback,
    blockedTags,
    knownSignature,
    discoveryMode,
    isNotBlocked,
    isVisible,
  } = discoveryContext(userId);
  const recommendations = getServedRecommendations({
    userId: feedbackUserId,
    feed: ranking === "feed",
    source,
    feedback,
    discoveryMode,
    knownSignature,
    blockedTags,
    isVisible,
  });
  const recentPicks = serveRecommendations((source.recentPicks ?? []).filter(isVisible), {
    feedback,
  });
  const globalTop = globalCache.globalTop.filter(isNotBlocked).map(withArtistRouteId);

  const limitClamped = Math.max(limit, 1);
  const offsetClamped = Math.max(offset, 0);

  return {
    personalized: source.namespace !== "global" && hasPersonalSeeds(source.basedOn),
    body: {
      recommendations: limit
        ? recommendations.slice(offsetClamped, offsetClamped + limitClamped)
        : recommendations,
      recommendationCount: recommendations.length,
      recentPicks,
      globalTop,
      ...buildUserDiscoveryMetadata(source, blockedTags),
      configured: true,
      provider: MUSIC_DATA_SOURCE,
      discoveryMode,
    },
  };
}
