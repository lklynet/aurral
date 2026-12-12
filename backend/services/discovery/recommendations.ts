import {
  getDiscoveryCandidateLimit,
  getDiscoveryNetworkConcurrency,
  getSourceFailureRatio,
  getSimilarArtistSampling,
  getSecondHopArtistSampling,
  getSecondHopRecommendationLimit,
  getCandidateTagHydrationLimit,
  normalizeSeedTagList,
  getSeedTagMapKey,
  mapWithConcurrency,
} from "./helpers.ts";
import { getSimilarArtists } from "../musicDataSource/index.ts";
import {
  addRecommendationCandidate,
  finalizeRecommendationAccumulator,
  isChartPick,
  mergeResolvedRecommendations,
  rerankRecommendations,
  type DiscoveryRecommendation,
  type DiscoverySeed,
  type RecommendationAccumulator,
  type RecommendationCandidate,
  type RecommendationSeed,
  STARTER_SEED_SOURCE,
} from "./recommendationPipeline.ts";
import {
  fetchArtistGenreTags,
  hydrateRecommendationCandidateTags,
  type SourceHealth,
} from "./tasteProfile.ts";
import { matchesArtistKeys, type ArtistMatchFields } from "../../../lib/artistMatch.ts";

const getSeedTags = async (
  seed: ArtistMatchFields,
  seedTagMap: Map<string, string[]>,
  sourceHealth: SourceHealth,
) => {
  const key = getSeedTagMapKey(seed);
  if (seedTagMap.has(key)) return normalizeSeedTagList(seedTagMap.get(key));
  const [tags = []] = await fetchArtistGenreTags([seed], sourceHealth);
  return normalizeSeedTagList(tags.map((tag) => tag.name));
};

const collectSimilarCandidates = async <Seed extends RecommendationSeed & { mbid: string | null }>({
  seeds,
  similarLimit,
  maxPerSeed,
  candidateOverrides = {},
  getSourceTags,
  accumulator,
  sourceHealth,
  profileTagWeights,
  existingArtistKeys,
}: {
  seeds: Seed[];
  similarLimit: number;
  maxPerSeed: number;
  candidateOverrides?: RecommendationCandidate;
  getSourceTags: (seed: Seed) => string[] | Promise<string[]>;
  accumulator: RecommendationAccumulator;
  sourceHealth: SourceHealth;
  profileTagWeights: Map<string, number>;
  existingArtistKeys: Set<string>;
}) => {
  await mapWithConcurrency(seeds, getDiscoveryNetworkConcurrency(), async (seed: Seed) => {
    const sourceTags = await getSourceTags(seed);
    const artists = await getSimilarArtists(
      { mbid: seed.mbid, name: seed.artistName },
      { limit: similarLimit, health: sourceHealth },
    );
    for (const artist of artists.slice(0, maxPerSeed)) {
      addRecommendationCandidate(accumulator, {
        candidate: {
          mbid: artist.mbid,
          name: artist.name,
          image: artist.image,
          match: artist.match,
          ...candidateOverrides,
        },
        seed,
        sourceTags,
        profileTagWeights,
        existingArtistKeys,
      });
    }
  });
};

const toBridgeSeed = (bridge: DiscoveryRecommendation) => {
  const weight = Math.min(
    0.78,
    Math.max(
      0.45,
      0.42 +
        Number(bridge.bestMatch || 0) * 0.25 +
        Math.min(Number(bridge.seedCount || 0), 3) * 0.04,
    ),
  );
  return {
    mbid: bridge.id || bridge.mbid || null,
    artistName: bridge.name,
    source: isChartPick(bridge) ? STARTER_SEED_SOURCE : "similar",
    profileBucket: "two_hop_bridge",
    weight,
    affinityWeight: weight,
    discoveryDepth: 2,
    similarityMultiplier: 0.55,
    tagAffinityMultiplier: 0.55,
    bridgeTags: normalizeSeedTagList(bridge.matchedTags?.length ? bridge.matchedTags : bridge.tags),
  };
};

export const buildRecommendationsFromSeeds = async ({
  seeds,
  existingArtistKeys,
  bridgeExclusionKeys = new Set(),
  recentOnly = false,
  sourceHealth,
  profileTagWeights,
  seedTagMap = new Map(),
  discoveryMode,
}: {
  seeds: DiscoverySeed[];
  existingArtistKeys: Set<string>;
  bridgeExclusionKeys?: Set<string>;
  recentOnly?: boolean;
  sourceHealth: SourceHealth;
  profileTagWeights: Map<string, number>;
  seedTagMap?: Map<string, string[]>;
  discoveryMode: string;
}) => {
  const candidateLimit = getDiscoveryCandidateLimit();
  const directRecommendations: RecommendationAccumulator = new Map();
  await collectSimilarCandidates({
    seeds,
    ...(recentOnly
      ? { similarLimit: 6, maxPerSeed: 6 }
      : getSimilarArtistSampling(getSourceFailureRatio(sourceHealth))),
    candidateOverrides: { discoveryDepth: 1 },
    getSourceTags: (seed) => getSeedTags(seed, seedTagMap, sourceHealth),
    accumulator: directRecommendations,
    sourceHealth,
    profileTagWeights,
    existingArtistKeys,
  });

  let directList: DiscoveryRecommendation[] = finalizeRecommendationAccumulator(
    directRecommendations,
    candidateLimit,
    {
      discoveryMode,
    },
  );
  directList = await hydrateRecommendationCandidateTags({
    recommendations: directList,
    sourceHealth,
    profileTagWeights,
    limit: getCandidateTagHydrationLimit(directList.length, getSourceFailureRatio(sourceHealth), 1),
    depth: 1,
  });
  directList = rerankRecommendations(directList, candidateLimit, { discoveryMode });

  if (recentOnly) return directList;
  const secondHopSampling = getSecondHopArtistSampling(getSourceFailureRatio(sourceHealth));
  if (secondHopSampling.seedLimit <= 0 || directList.length === 0) {
    return directList;
  }

  const bridgeSeeds = directList
    .filter((candidate) => candidate.name)
    .filter(
      (candidate) =>
        (Array.isArray(candidate.matchedTags) ? candidate.matchedTags : candidate.tags || [])
          .length > 0,
    )
    .filter((candidate) => !matchesArtistKeys(candidate, bridgeExclusionKeys))
    .map(toBridgeSeed)
    .filter((bridge) => bridge.bridgeTags.length > 0)
    .slice(0, secondHopSampling.seedLimit);

  const secondHopRecommendations: RecommendationAccumulator = new Map();
  await collectSimilarCandidates({
    seeds: bridgeSeeds,
    similarLimit: secondHopSampling.similarLimit,
    maxPerSeed: secondHopSampling.maxPerSeed,
    candidateOverrides: {
      discoveryDepth: 2,
      similarityMultiplier: 0.55,
      tagAffinityMultiplier: 0.55,
    },
    getSourceTags: (bridge) => bridge.bridgeTags,
    accumulator: secondHopRecommendations,
    sourceHealth,
    profileTagWeights,
    existingArtistKeys,
  });

  const secondHopLimit = getSecondHopRecommendationLimit();
  let secondHopList: DiscoveryRecommendation[] = finalizeRecommendationAccumulator(
    secondHopRecommendations,
    secondHopLimit,
    {
      discoveryMode,
    },
  );
  secondHopList = await hydrateRecommendationCandidateTags({
    recommendations: secondHopList,
    sourceHealth,
    profileTagWeights,
    limit: getCandidateTagHydrationLimit(
      secondHopList.length,
      getSourceFailureRatio(sourceHealth),
      2,
    ),
    depth: 2,
  });
  secondHopList = rerankRecommendations(secondHopList, secondHopLimit, { discoveryMode });
  if (secondHopList.length === 0) {
    return directList;
  }

  return rerankRecommendations(
    mergeResolvedRecommendations([...directList, ...secondHopList], existingArtistKeys),
    candidateLimit,
    { discoveryMode },
  );
};
