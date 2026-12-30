import { randomUUID } from "node:crypto";
import { dbOps, userOps } from "../../db/helpers/index.ts";
import * as v from "valibot";
import { listenbrainzRequest } from "../apiClients/index.ts";
import { listenbrainzTopArtistsSchema } from "../apiClients/listenbrainz.ts";
import { cachedArtistGuess, guessArtistMbid } from "../artistMatch.ts";
import { asAppError } from "../../../lib/errors.ts";
import {
  buildArtistMatchKeySet,
  isSameArtist,
  matchesArtistKeys,
} from "../../../lib/artistMatch.ts";
import { logger, safeLogDiagnostic } from "../logger.ts";
import {
  getListenHistory,
  LISTEN_HISTORY_PROVIDERS,
  type ListenHistoryProvider,
} from "../listeningHistory.ts";
import { sampleLibraryArtistsForDiscovery } from "../libraryQueryService.ts";
import {
  buildDiscoverySeedList,
  mergeResolvedRecommendations,
  mergeRetainedRecommendationPool,
  rerankRecommendations as rerankRecs,
  selectDiscoverySeeds,
  canRetainRecommendations,
  hasPersonalSeeds,
  type DiscoveryRecommendation,
  type DiscoverySeed,
  type RecommendationFeedback,
} from "./recommendationPipeline.ts";
import type { DiscoveryCache, DiscoveryCacheUpdate } from "../../db/helpers/discovery.ts";
import { MUSIC_DATA_SOURCE } from "../musicDataSource/index.ts";
import { withLock } from "../jobs/queue.ts";
import { websocketService } from "../websocketService.ts";
import {
  DISCOVERY_RECOMMENDATIONS_PER_REFRESH,
  getDiscoveryRecommendationPoolLimit,
  getDiscoveryNetworkConcurrency,
  getDiscoveryRecommendationSeedLimit,
  interleaveLists,
  mapWithConcurrency,
  DISCOVERY_QUALITY_ENRICHED,
} from "./helpers.ts";
import { getDiscoveryFeedback, type DiscoveryFeedbackEntry } from "./feedback.ts";
import { getBlockedTagKeys } from "./blockedTags.ts";
import { genreKey } from "../../../lib/genreKey.ts";
import {
  discoveryCache,
  markDiscoveryRefreshFinished,
  markDiscoveryRefreshStarted,
  recordDiscoveryUpdateProgress,
  saveDiscoveryRefreshProgress,
  getDiscoveryRefreshState,
  isGlobalDiscoveryRefreshInProgress,
} from "./persistence.ts";
import {
  buildTagProfile,
  collectSeedTags,
  collectTasteArtists,
  type SourceHealth,
  type TasteListening,
} from "./tasteProfile.ts";
import { getTasteMap } from "./tasteMap.ts";
import { recommendFromTasteMap, type TasteMap } from "../../../lib/tasteMap.ts";
import { buildRecommendationsFromSeeds } from "./recommendations.ts";
import { getUserKnownArtistKeys } from "./knownArtists.ts";
import { adjustScrobbleCounts } from "../tasteExclusions.ts";
import { getRecentlyPlayedArtists, getTopPlayedArtists } from "../playEventService.ts";
import { getTopSpotifyImportArtists } from "../spotify/spotifyImport.ts";
import { getTopFavoriteArtists } from "./favoriteArtists.ts";
import { discoveryPlaylistQueue } from "../jobs/queues.ts";
import {
  emitUserDiscoveryUpdate,
  enqueueUserRefreshJob,
  getUserDiscoveryNamespace,
  enqueueUserDiscoveryRefreshes,
} from "./userRefreshRequests.ts";
import { fetchKoitoTopArtists } from "../koitoClient.ts";
import { scrobbleConnectionStore } from "../scrobbleConnectionStore.ts";
import {
  recordDiscoveryRefreshStarted,
  recordDiscoveryUpdated,
  recordDiscoveryRefreshFailed,
} from "../aurralHistoryService.ts";

const GLOBAL_REFRESH_RETRY_SECONDS = 60;
// ListenBrainz shares no more than this for one listener.
const MAX_HISTORY_ARTISTS = 1000;
const RECENT_ARTISTS = 20;
// Fewer say too little about what someone is into right now.
const MIN_RECENT_ARTISTS = 5;
const RECENT_PICKS = 24;
const DISCOVERY_PLAY_HALF_LIFE_MS = 30 * 24 * 60 * 60 * 1000;

type DiscoveryUser = NonNullable<ReturnType<typeof userOps.getUserById>>;

type ListenHistoryArtist = { mbid: string | null; artistName: string; playcount: number };

const fetchListenHistoryArtists = async (
  userId: number,
  provider: ListenHistoryProvider,
  account: string,
  period: "month" | "all_time" = "month",
): Promise<ListenHistoryArtist[]> => {
  const count = period === "month" ? 50 : MAX_HISTORY_ARTISTS;
  if (provider === "listenbrainz") {
    const data = v.parse(
      listenbrainzTopArtistsSchema,
      await listenbrainzRequest(`/1/stats/user/${encodeURIComponent(account)}/artists`, {
        count,
        range: period,
      }),
    );
    return (data.payload?.artists ?? [])
      .map((artist) => {
        const artistName = artist.artist_name ?? "";
        const mbid = Array.isArray(artist.artist_mbids)
          ? artist.artist_mbids.find(Boolean)
          : artist.artist_mbid || null;
        return {
          mbid: mbid || cachedArtistGuess(artistName) || null,
          artistName,
          playcount: parseInt(String(artist.listen_count || 0), 10) || 0,
        };
      })
      .filter((artist) => artist.artistName);
  }

  const connection = scrobbleConnectionStore.getConnection(userId, "koito");
  return fetchKoitoTopArtists(
    account,
    count,
    connection ? { userId, ...connection } : undefined,
    period,
  );
};

export const rerankCachedRecommendations = ({
  recommendations = [],
  feedback = [],
  discoveryMode = "balanced",
  limit = DISCOVERY_RECOMMENDATIONS_PER_REFRESH,
}: {
  recommendations?: DiscoveryRecommendation[];
  feedback?: RecommendationFeedback[];
  discoveryMode?: string;
  limit?: number;
} = {}) =>
  rerankRecs(recommendations, limit, {
    feedback,
    discoveryMode,
  });

const resolveArtistMbids = (items: DiscoveryRecommendation[]) =>
  mapWithConcurrency(
    items,
    getDiscoveryNetworkConcurrency(),
    async (item: DiscoveryRecommendation) => {
      if (item.id || !item.name) return;
      const resolved = await guessArtistMbid(item.name);
      if (!resolved) return;
      item.id = resolved;
      item.navigateTo = resolved;
    },
  );

const recommendationScore = (item: DiscoveryRecommendation) => item.scoreTotal || item.score || 0;

const compareMatchedRecommendations = (
  left: DiscoveryRecommendation,
  right: DiscoveryRecommendation,
) => {
  const scoreDiff = recommendationScore(right) - recommendationScore(left);
  if (scoreDiff !== 0) return scoreDiff;
  const seedDiff = (right.seedCount || 0) - (left.seedCount || 0);
  if (seedDiff !== 0) return seedDiff;
  return String(left.name || "").localeCompare(String(right.name || ""));
};

const rankMatchedRecommendations = (
  recommendations: DiscoveryRecommendation[],
  existingArtistKeys: Set<string>,
) =>
  mergeResolvedRecommendations(recommendations, existingArtistKeys)
    .filter((item) => item.id || item.navigateTo)
    .sort(compareMatchedRecommendations)
    .slice(0, Math.max(120, DISCOVERY_RECOMMENDATIONS_PER_REFRESH * 2));

const fetchTrendingArtists = async () => {
  const { getChartArtists } = await import("./trendingCharts.ts");
  const trendingArtists = getChartArtists(100).map((artist, index) => ({
    id: artist.mbid,
    name: artist.artistName,
    image: artist.imageUrl,
    type: "Artist",
    popularityLabel: "Trending on Deezer",
    popularityRank: index + 1,
  }));
  const globalTop = mergeResolvedRecommendations(trendingArtists).slice(0, 32);
  await resolveArtistMbids(globalTop);
  return mergeResolvedRecommendations(globalTop)
    .filter((item) => item.id || item.navigateTo)
    .slice(0, 32);
};

const publishGlobalDiscovery = (discoveryData: DiscoveryCacheUpdate) => {
  Object.assign(discoveryCache, discoveryData);
  dbOps.updateDiscoveryCache(discoveryData);
  markDiscoveryRefreshFinished();
  websocketService.emitDiscoveryUpdate({
    isUpdating: false,
    configured: true,
    provider: discoveryData.provider,
    lastUpdated: discoveryData.lastUpdated,
    phase: "completed",
    progress: 100,
    progressMessage: "Discovery refresh completed",
  });
};

const queuePersonalRefreshesAfterGlobal = () => {
  try {
    const queuedUserRefreshes = enqueueUserDiscoveryRefreshes("global_refresh_completed");
    logger.info(
      "discovery",
      `Queued ${queuedUserRefreshes} personal recommendation refresh${queuedUserRefreshes === 1 ? "" : "es"}.`,
    );
  } catch (error) {
    const failure = asAppError(error);
    logger.warn(
      "discovery",
      "Failed to queue personal recommendation refreshes:",
      failure?.message,
    );
  }
};

const cleanupDiscoveryCaches = () => {
  try {
    const cleaned = dbOps.cleanOldImageCache(30);
    if (cleaned.changes > 0) {
      logger.info("discovery", `[Discovery] Cleaned ${cleaned.changes} old image cache entries`);
    }
    dbOps.cleanOldMusicbrainzArtistMbidCache(90);
  } catch (e) {
    logger.warn(
      "discovery",
      "[Discovery] Failed to clean old image cache:",
      asAppError(e)?.message,
    );
  }
};

export const updateDiscoveryCache = async (
  options: { skipLock?: boolean; refreshUsers?: boolean } = {},
): Promise<void> => {
  if (options.skipLock !== true) {
    return withLock(
      "discovery-global-refresh",
      () => updateDiscoveryCache({ ...options, skipLock: true }),
      {
        ttlMs: 3_600_000,
        waitTimeoutMs: 30 * 60 * 1000,
        retryDelayMs: 500,
      },
    );
  }
  markDiscoveryRefreshStarted();
  logger.info("discovery", "Starting background update of discovery data...");
  recordDiscoveryUpdateProgress("starting", "Preparing discovery refresh", 5);
  recordDiscoveryRefreshStarted();

  try {
    logger.info("discovery", "Reading global trending artists from the Deezer charts...");
    recordDiscoveryUpdateProgress("fetching_trending", "Fetching global trending artists", 40, {
      provider: MUSIC_DATA_SOURCE,
    });
    const runStartedAt = new Date().toISOString();
    const globalTop = await fetchTrendingArtists();
    logger.info("discovery", `Found ${globalTop.length} trending artists.`);

    if (options.refreshUsers !== false) queuePersonalRefreshesAfterGlobal();

    publishGlobalDiscovery({
      provider: MUSIC_DATA_SOURCE,
      recommendations: [],
      globalTop,
      basedOn: [],
      topTags: [],
      topGenres: [],
      lastUpdated: runStartedAt,
      recommendationQuality: DISCOVERY_QUALITY_ENRICHED,
      isEnriching: false,
      discoveryRunId: randomUUID(),
      enrichmentStartedAt: null,
      enrichmentCompletedAt: runStartedAt,
      enrichmentProgressMessage: null,
    });

    const { notifyDiscoveryUpdated } = await import("../notificationService.ts");
    notifyDiscoveryUpdated();
    recordDiscoveryUpdated({ recommendationCount: 0, genreCount: 0 });
    cleanupDiscoveryCaches();
  } catch (error) {
    const failure = asAppError(error);
    logger.error("discovery", "Failed to update discovery cache:", failure?.message);
    logger.error("discovery", "Stack trace:", failure?.stack);
    markDiscoveryRefreshFinished(null, { error: failure?.message });
    websocketService.emitDiscoveryUpdate({
      isUpdating: false,
      configured: true,
      phase: "error",
      progress: 100,
      progressMessage: "Discovery refresh failed",
      error: failure?.message,
    });
    recordDiscoveryRefreshFailed(failure?.message);
  }
};

const feedbackArtists = (feedback: DiscoveryFeedbackEntry[], action: string) =>
  feedback
    .filter((entry) => entry.action === action)
    .map((entry) => ({ mbid: entry.artistId, artistName: entry.artistName }));

const collectUserSeeds = async (
  user: DiscoveryUser,
  feedback: DiscoveryFeedbackEntry[],
  existing: DiscoveryCache,
  excludedKeys: Set<string>,
  withAllTime = false,
) => {
  const allTimeHistory: TasteListening[] = [];
  let historyFailure: Error | undefined;
  const history = getListenHistory(user.id);
  const externalHistory = await Promise.all(
    LISTEN_HISTORY_PROVIDERS.map(async (provider) => {
      const account = history[provider];
      if (!account) return [];
      try {
        const [artists, allTime] = await Promise.all([
          fetchListenHistoryArtists(user.id, provider, account),
          withAllTime ? fetchListenHistoryArtists(user.id, provider, account, "all_time") : [],
        ]);
        for (const artist of adjustScrobbleCounts(user.id, provider, account, allTime, 0))
          allTimeHistory.push({ ...artist, source: provider });
        return adjustScrobbleCounts(user.id, provider, account, artists).map((artist) => ({
          ...artist,
          source: provider,
        }));
      } catch (error) {
        const message = `Failed to fetch ${provider} artists: ${safeLogDiagnostic(error)}`;
        if (
          existing.recommendations.length &&
          existing.basedOn.some((seed) => seed.source === provider)
        ) {
          historyFailure = new Error(message);
        }
        logger.info("discovery", message, { userId: user.id });
        return [];
      }
    }),
  );
  const limit = getDiscoveryRecommendationSeedLimit();
  const localHistory = getTopPlayedArtists(user.id, {
    limit,
    halfLifeMs: DISCOVERY_PLAY_HALF_LIFE_MS,
  }).map((artist) => ({
    ...artist,
    source: "local",
  }));
  const spotifyHistory = getTopSpotifyImportArtists(user.id, limit).map((artist) => ({
    ...artist,
    source: "spotify",
  }));
  const favoriteArtists = getTopFavoriteArtists(user.id, limit).map((artist) => ({
    ...artist,
    source: "favorites",
  }));
  const { getChartStarterArtists } = await import("./trendingCharts.ts");

  const seeds = selectDiscoverySeeds({
    likedArtists: feedbackArtists(feedback, "more_like_this"),
    historyArtists: interleaveLists<ListenHistoryArtist & { source: string }>(
      ...externalHistory,
      localHistory,
      favoriteArtists,
      spotifyHistory,
    ),
    getLibraryArtists: () => {
      if (historyFailure) throw historyFailure;
      const library = sampleLibraryArtistsForDiscovery({ recentLimit: 20, randomLimit: 40 });
      return interleaveLists(library.recent, library.random);
    },
    getStarterArtists: () => getChartStarterArtists(limit),
    limit,
    excludedKeys,
  });
  return {
    seeds,
    externalHistory: externalHistory.flat(),
    allTimeHistory,
    complete: !historyFailure,
  };
};

const recommendationProfile = (
  seeds: DiscoverySeed[],
  topGenres: string[],
  previous: DiscoveryCache | null,
) => {
  const basedOn: DiscoveryCache["basedOn"] = seeds.map((seed) => ({
    name: seed.artistName,
    id: seed.mbid,
    source: seed.source,
    profileBucket: seed.profileBucket,
  }));
  if (previous) {
    const recentKeys = buildArtistMatchKeySet(seeds);
    basedOn.push(...previous.basedOn.filter((artist) => !matchesArtistKeys(artist, recentKeys)));
    basedOn.splice(getDiscoveryRecommendationSeedLimit());
    for (const genre of previous.topGenres) {
      if (typeof genre === "string" && !topGenres.includes(genre)) topGenres.push(genre);
    }
    topGenres.splice(24);
  }
  return { basedOn, topGenres };
};

const collectRecentSeeds = (
  userId: number,
  since: number,
  excludedKeys: Set<string>,
  existing: DiscoveryCache,
) => {
  const seeds = buildDiscoverySeedList({
    historyArtists: getTopPlayedArtists(userId, { since, limit: 10 })
      .filter((artist) => !matchesArtistKeys(artist, excludedKeys))
      .slice(0, 3)
      .map((artist) => ({ ...artist, source: "local" })),
  });
  if (
    existing.recommendations.length &&
    canRetainRecommendations(existing.basedOn, seeds) &&
    seeds.every((seed, index) => isSameArtist(seed, existing.basedOn[index]))
  )
    return [];
  return seeds;
};

const profileGenres = async (
  userId: number,
  seeds: DiscoverySeed[],
  sourceHealth: SourceHealth,
) => {
  const { tagMap, tagWeights } = await collectSeedTags(seeds, sourceHealth);
  const blockedTags = getBlockedTagKeys(userId);
  return {
    tagMap,
    ...buildTagProfile(new Map([...tagWeights].filter(([tag]) => !blockedTags.has(genreKey(tag))))),
  };
};

type RefreshContext = {
  user: DiscoveryUser;
  existing: DiscoveryCache;
  startedAt: number;
  listeningSince?: number;
};

const readFeedback = (userId: number) => {
  const feedback = getDiscoveryFeedback(userId);
  const likedArtists = feedbackArtists(feedback, "more_like_this");
  const blockedArtists = feedbackArtists(feedback, "block_artist");
  return {
    feedback,
    likedArtists,
    blockedArtists,
    excludedKeys: buildArtistMatchKeySet([
      ...feedbackArtists(feedback, "less_like_this"),
      ...blockedArtists,
    ]),
  };
};

const refreshProgress =
  ({ user, listeningSince }: RefreshContext) =>
  (phase: string, progressMessage: string, value: number) => {
    if (listeningSince != null) return;
    emitUserDiscoveryUpdate(user.id, {
      isUpdating: true,
      phase,
      progress: saveDiscoveryRefreshProgress(
        getUserDiscoveryNamespace(user.id),
        phase,
        progressMessage,
        value,
      ),
      progressMessage,
    });
  };

const NO_RECOMMENDATIONS = { recommendations: [], recentPicks: [], basedOn: [], topGenres: [] };

// Compared by identity, so an outage isn't mistaken for having nothing new to suggest.
const HISTORY_UNAVAILABLE = { ...NO_RECOMMENDATIONS };

/** Artists close to the last ones someone played, each counting the same however often it was on. */
const recommendFromRecentPlays = (
  tasteMap: TasteMap,
  userId: number,
  excludedKeys: ReadonlySet<string>,
  options: { excludedKeys: ReadonlySet<string>; topGenres: readonly string[] },
) => {
  const artists = getRecentlyPlayedArtists(userId, RECENT_ARTISTS)
    .filter((artist) => !matchesArtistKeys(artist, excludedKeys))
    .map((artist) => ({ ...artist, source: "local", weight: 1 }));
  if (artists.length < MIN_RECENT_ARTISTS) return [];
  return recommendFromTasteMap(tasteMap, artists, { ...options, limit: RECENT_PICKS }) ?? [];
};

/** Null when the taste map can't place enough of what the user plays. */
const recommendFromMap = async (tasteMap: TasteMap, context: RefreshContext) => {
  const { user, existing, startedAt } = context;
  const progress = refreshProgress(context);
  progress("collecting_seeds", "Collecting your seed artists", 10);
  const { feedback, likedArtists, blockedArtists, excludedKeys } = readFeedback(user.id);
  const history = await collectUserSeeds(user, feedback, existing, excludedKeys, true);
  // Picks from a complete history beat newer ones that miss part of it.
  if (context.listeningSince != null && !history.complete) return HISTORY_UNAVAILABLE;
  const taste = collectTasteArtists(user.id, { ...history, likedArtists, excludedKeys });

  progress("building_genres", "Building your genre and tag profile", 30);
  const sourceHealth: SourceHealth = { success: 0, failure: 0 };
  const { topGenres } = await profileGenres(user.id, history.seeds, sourceHealth);

  progress("generating_recommendations", "Finding artists close to your taste", 50);
  const existingArtistKeys = getUserKnownArtistKeys(user.id, [
    ...taste.known,
    ...likedArtists,
    ...blockedArtists,
  ]);
  const limit = getDiscoveryRecommendationPoolLimit();
  const picks = recommendFromTasteMap(tasteMap, taste.artists, {
    excludedKeys: existingArtistKeys,
    topGenres,
    limit,
  });
  if (!picks) return null;
  const recentPicks = recommendFromRecentPlays(tasteMap, user.id, excludedKeys, {
    excludedKeys: existingArtistKeys,
    topGenres,
  });
  const firstDiscoveredAt = new Map(
    existing.recommendations.map((pick) => [pick.id, pick.firstDiscoveredAt]),
  );
  return {
    recommendations: mergeRetainedRecommendationPool({
      freshRecommendations: picks.map((pick) => ({
        ...pick,
        firstDiscoveredAt: firstDiscoveredAt.get(pick.id),
      })),
      existingArtistKeys,
      limit,
      runStartedAt: new Date(startedAt).toISOString(),
      feedback,
    }),
    recentPicks,
    ...recommendationProfile(history.seeds, topGenres, null),
  };
};

const recommendFromSimilarArtists = async (context: RefreshContext) => {
  const { user, existing, startedAt, listeningSince } = context;
  const userId = user.id;
  const recentOnly = listeningSince != null;
  const sourceHealth: SourceHealth = { success: 0, failure: 0 };
  const progress = refreshProgress(context);
  progress("collecting_seeds", "Collecting your seed artists", 10);
  const { feedback, likedArtists, blockedArtists, excludedKeys } = readFeedback(userId);
  const { seeds, externalHistory } = recentOnly
    ? {
        seeds: collectRecentSeeds(userId, listeningSince, excludedKeys, existing),
        externalHistory: [] as ListenHistoryArtist[],
      }
    : await collectUserSeeds(user, feedback, existing, excludedKeys);
  const retain = canRetainRecommendations(existing.basedOn, seeds);
  if (!seeds.length) return NO_RECOMMENDATIONS;
  const existingArtistKeys = getUserKnownArtistKeys(userId, [
    ...seeds,
    ...(retain ? existing.basedOn : []),
    ...externalHistory,
    ...likedArtists,
    ...blockedArtists,
  ]);

  progress("building_genres", "Building your genre and tag profile", 30);
  const { tagMap, profileTagWeights, topGenres } = await profileGenres(userId, seeds, sourceHealth);

  progress("generating_recommendations", "Finding similar artists", 50);
  const rawRecommendations = await buildRecommendationsFromSeeds({
    seeds,
    existingArtistKeys,
    bridgeExclusionKeys: excludedKeys,
    recentOnly,
    sourceHealth,
    profileTagWeights,
    seedTagMap: tagMap,
  });

  const unmatched = rawRecommendations
    .slice(0, DISCOVERY_RECOMMENDATIONS_PER_REFRESH)
    .filter((item) => !item.id && item.name);
  if (unmatched.length > 0) {
    progress("resolving_artists", "Matching artists", 75);
    await resolveArtistMbids(unmatched);
  }
  const freshRecommendations = rerankCachedRecommendations({
    recommendations: rankMatchedRecommendations(rawRecommendations, existingArtistKeys),
  });
  if (recentOnly && !freshRecommendations.length) return NO_RECOMMENDATIONS;
  const recommendations = mergeRetainedRecommendationPool({
    freshRecommendations,
    existingRecommendations: retain ? existing.recommendations : [],
    existingArtistKeys,
    limit: getDiscoveryRecommendationPoolLimit(),
    runStartedAt: new Date(startedAt).toISOString(),
    feedback,
  });
  return {
    recommendations,
    recentPicks: [],
    ...recommendationProfile(seeds, topGenres, recentOnly && retain ? existing : null),
  };
};

const buildUserRecommendations = async (context: RefreshContext) => {
  const tasteMap = await getTasteMap();
  const mapped = tasteMap && (await recommendFromMap(tasteMap, context));
  return {
    result: mapped ?? (await recommendFromSimilarArtists(context)),
    fromTasteMap: mapped != null,
  };
};

type RefreshResult =
  | { skipped: true; reason: string }
  | { refreshed: true; recommendationCount: number };

function queuePlaylists(userId: number) {
  discoveryPlaylistQueue.enqueue(
    { userId },
    { mergeInto: (waiting) => (waiting.userId === userId ? { userId } : null) },
  );
}

const refreshFromListening = async (
  user: DiscoveryUser,
  listeningSince: number,
): Promise<RefreshResult> => {
  const userId = user.id;
  const namespace = getUserDiscoveryNamespace(userId);
  const { metadata } = dbOps.getDiscoveryRefreshSource(namespace);
  const state = getDiscoveryRefreshState(metadata);
  if (
    user.status !== "active" ||
    state.pending ||
    state.running ||
    (metadata.listeningThrough ?? metadata.lastRunStartedAt) !== listeningSince
  ) {
    return { skipped: true, reason: "superseded" };
  }

  const startedAt = Date.now();
  const existing = dbOps.getDiscoveryCache(namespace);
  const { result, fromTasteMap } = await buildUserRecommendations({
    user,
    existing,
    startedAt,
    listeningSince,
  });
  // The plays stay uncounted, so the next check tries again.
  if (result === HISTORY_UNAVAILABLE) return { skipped: true, reason: "history_unavailable" };
  if (!result.recommendations.length) {
    dbOps.updateDiscoveryCache({ metadata: { listeningThrough: startedAt } }, namespace);
    return { skipped: true, reason: "unchanged" };
  }
  dbOps.updateDiscoveryCache(
    {
      ...result,
      discoveryRunId: randomUUID(),
      metadata: { listeningThrough: startedAt, fromTasteMap },
    },
    namespace,
  );
  if (!hasPersonalSeeds(existing.basedOn) && hasPersonalSeeds(result.basedOn))
    queuePlaylists(userId);
  emitUserDiscoveryUpdate(userId, { isUpdating: false, phase: "personalized" });
  return { refreshed: true, recommendationCount: result.recommendations.length };
};

const refreshPersonalProfile = async (
  user: DiscoveryUser,
  requestedAt?: number,
): Promise<RefreshResult> => {
  const userId = user.id;
  const namespace = getUserDiscoveryNamespace(userId);
  const existing = dbOps.getDiscoveryCache(namespace);
  if (requestedAt && Number(existing.metadata.lastRunStartedAt) >= requestedAt) {
    return { skipped: true, reason: "already_refreshed" };
  }
  const startedAt = Date.now();
  markDiscoveryRefreshStarted(namespace, startedAt);
  // Set before the work, so a refresh that fails isn't started again on every check.
  const { fromTasteMap: previously = false } = existing.metadata;
  dbOps.updateDiscoveryCache({ metadata: { fromTasteMap: previously } }, namespace);
  logger.info("discovery", `[Discovery] Building personal recommendations for user ${userId}...`);
  try {
    const { result, fromTasteMap } = await buildUserRecommendations({ user, existing, startedAt });
    const { recommendations, basedOn } = result;
    dbOps.updateDiscoveryCache(
      {
        ...result,
        recommendationQuality: DISCOVERY_QUALITY_ENRICHED,
        discoveryRunId: randomUUID(),
        metadata: { listeningThrough: startedAt, lastRunStartedAt: startedAt, fromTasteMap },
      },
      namespace,
    );
    markDiscoveryRefreshFinished(namespace);
    logger.info(
      "discovery",
      `[Discovery] User ${userId} refresh complete: ${recommendations.length} recommendations from ${basedOn.length} seeds.`,
    );
    emitUserDiscoveryUpdate(userId, {
      isUpdating: false,
      phase: "completed",
      progress: 100,
      progressMessage: "Discovery refresh completed",
    });
    return { refreshed: true, recommendationCount: recommendations.length };
  } catch (error) {
    const failure = asAppError(error);
    logger.error(
      "discovery",
      `[Discovery] Failed to build recommendations for user ${userId}: ${failure?.message}`,
    );
    markDiscoveryRefreshFinished(namespace, { error: failure?.message });
    emitUserDiscoveryUpdate(userId, {
      isUpdating: false,
      phase: "error",
      progress: 100,
      progressMessage: "Discovery refresh failed",
      error: failure?.message,
    });
    throw error;
  }
};

export const updateUserDiscoveryCache = async (
  userId: number,
  options: { requestedAt?: number; listeningSince?: number; skipLock?: boolean } = {},
): Promise<RefreshResult> => {
  if (options.skipLock !== true) {
    return withLock(
      `discovery-user-refresh:${userId}`,
      () => updateUserDiscoveryCache(userId, { ...options, skipLock: true }),
      {
        ttlMs: 1_800_000,
        waitTimeoutMs: 30 * 60 * 1000,
        retryDelayMs: 500,
      },
    );
  }

  const namespace = getUserDiscoveryNamespace(userId);
  const user = userOps.getUserById(userId);
  if (!user) {
    dbOps.deleteDiscoveryCacheByPrefix(`${namespace}:`);
    return { skipped: true, reason: "user_missing" };
  }
  if (isGlobalDiscoveryRefreshInProgress()) {
    if (options.listeningSince == null) {
      enqueueUserRefreshJob(userId, {
        reason: "global_refresh_in_progress",
        delaySeconds: GLOBAL_REFRESH_RETRY_SECONDS,
      });
    }
    return { skipped: true, reason: "global_refresh_in_progress" };
  }
  if (options.listeningSince != null) return refreshFromListening(user, options.listeningSince);
  const result = await refreshPersonalProfile(user, options.requestedAt);
  if ("refreshed" in result) queuePlaylists(userId);
  return result;
};
