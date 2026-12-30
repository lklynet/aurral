import * as v from "valibot";
import { isOwnKey } from "./ownKey.ts";
import { lenient, listOf } from "./storedSchemas.ts";
import { UUID_REGEX } from "./uuid.ts";
import { artistMatchKeys, artistProbeKeys, matchesArtistKeys } from "./artistMatch.ts";

export interface ArtistIdentity {
  id?: string | null;
  mbid?: string | null;
  foreignArtistId?: string | null;
  name?: string | null;
  artistName?: string | null;
}

interface SeedArtistInput extends ArtistIdentity {
  source?: string | null;
  playcount?: number | null;
  affinityWeight?: number | null;
  profileBucket?: string | null;
}

export interface DiscoverySeed {
  mbid: string | null;
  artistName: string;
  source: string;
  identityKeys: string[];
  playcount: number;
  weight: number;
  affinityWeight: number;
  profileBucket: string | null;
}

export interface RecommendationSeed {
  artistName: string;
  source?: string;
  weight?: number;
  affinityWeight?: number;
  profileBucket?: string | null;
  similarityMultiplier?: number;
  tagAffinityMultiplier?: number;
  discoveryDepth?: number;
}

export interface RecommendationCandidate {
  mbid?: string | null;
  name?: string | null;
  image?: string | null;
  match?: number;
  similarityMultiplier?: number;
  tagAffinityMultiplier?: number;
  discoveryDepth?: number;
}

type SupportingSeed = {
  artistName: string;
  source: string;
  weight: number;
  profileBucket: string | null;
};

interface RecommendationAccumulatorEntry {
  id: string | null;
  name: string;
  type: string;
  image: string | null;
  bestMatch: number;
  rawContribution: number;
  scoreSimilarity: number;
  scoreTagAffinity: number;
  tagOverlapCount: number;
  tags: Set<string>;
  seedWeights: number[];
  matchedTagWeights: Map<string, number>;
  discoveryDepth: number;
  sourceTypes: Set<string>;
  supportingSeeds: Map<string, SupportingSeed>;
}

export type RecommendationAccumulator = Map<string, RecommendationAccumulatorEntry>;

const text = lenient(v.string());
const nullableText = lenient(v.nullable(v.string()));
const count = lenient(v.number());
const strings = lenient(listOf(v.string()));

export const discoveryRecommendationSchema = v.looseObject({
  id: nullableText,
  mbid: nullableText,
  foreignArtistId: nullableText,
  name: v.string(),
  artistName: nullableText,
  navigateTo: nullableText,
  type: text,
  image: nullableText,
  imageUrl: nullableText,
  metaText: nullableText,
  tags: strings,
  matchedTags: strings,
  supportingSeeds: lenient(
    listOf(
      v.looseObject({ artistName: text, source: text, weight: count, profileBucket: nullableText }),
    ),
  ),
  seedCount: count,
  score: count,
  scoreTotal: count,
  scoreSimilarity: count,
  scoreTagAffinity: count,
  scoreSeedCoverage: count,
  scoreNovelty: count,
  scoreDiversityPenalty: count,
  scorePopularityPenalty: count,
  scoreFreshnessBoost: count,
  scoreAgingPenalty: count,
  sourceArtist: nullableText,
  sourceArtists: strings,
  sourceType: text,
  sourceTypes: strings,
  sourceMix: strings,
  discoveryDepth: count,
  bestMatch: count,
  reasonCodes: strings,
  discoveryTier: text,
  confidence: count,
  candidateTagsHydrated: lenient(v.boolean()),
  tagSource: text,
  popularityLabel: nullableText,
  popularityRank: lenient(v.nullable(v.number())),
  listeners: count,
  playcount: count,
  firstDiscoveredAt: nullableText,
  discoveredAt: nullableText,
  lastRecommendedAt: nullableText,
  recommendationPoolState: text,
  recommendationPoolRank: count,
  matchPercent: count,
});

export type DiscoveryRecommendation = v.InferOutput<typeof discoveryRecommendationSchema>;

export interface RecommendationFeedback {
  action?: string | null;
  artistId?: string | null;
  artistName?: string | null;
  tagContext?: string[];
  seedContext?: string[];
  expiresAt?: string | number | null;
}

interface DiscoveryModeMultipliers {
  similarity: number;
  tagAffinity: number;
  seedCoverage: number;
  novelty: number;
  popularityPenalty: number;
  diversityPenalty: number;
}

interface RecommendationPoolMetadata {
  firstDiscoveredAt: string | null;
  lastRecommendedAt: string | null;
}

interface MergedRecommendation extends DiscoveryRecommendation {
  tags: string[];
  matchedTags: string[];
  sourceArtists: string[];
  sourceTypes: string[];
  supportingSeeds: Partial<SupportingSeed>[];
  sourceMix: string[];
  reasonCodes: string[];
}

export const STARTER_SEED_SOURCE = "charts";

export const hasPersonalSeeds = (seeds: { source?: string }[] = []) =>
  seeds.some(({ source }) => source && source !== "library" && source !== STARTER_SEED_SOURCE);

export const isChartPick = ({ sourceTypes = [] }: Pick<DiscoveryRecommendation, "sourceTypes">) =>
  sourceTypes.length > 0 && sourceTypes.every((source) => source === STARTER_SEED_SOURCE);

const SOURCE_BASE_WEIGHTS = {
  library: 1,
  local: 1.25,
  listenbrainz: 1.3,
  koito: 1.3,
  spotify: 1.2,
  favorites: 1.4,
  feedback: 1.5,
  [STARTER_SEED_SOURCE]: 0.5,
} satisfies Record<string, number>;

const DISCOVERY_MODE_MULTIPLIERS = {
  safer: {
    similarity: 1.2,
    tagAffinity: 0.9,
    seedCoverage: 1.1,
    novelty: 0.6,
    popularityPenalty: 0.7,
    diversityPenalty: 0.8,
  },
  balanced: {
    similarity: 1,
    tagAffinity: 1,
    seedCoverage: 1,
    novelty: 1,
    popularityPenalty: 1,
    diversityPenalty: 1,
  },
  deeper: {
    similarity: 0.7,
    tagAffinity: 1.15,
    seedCoverage: 0.95,
    novelty: 2,
    popularityPenalty: 1.4,
    diversityPenalty: 1.2,
  },
} satisfies Record<string, DiscoveryModeMultipliers>;

const normalizeText = (value: unknown) =>
  String(value || "")
    .trim()
    .toLowerCase();

const normalizeMbid = (value: unknown) => {
  const normalized = normalizeText(value);
  return UUID_REGEX.test(normalized) ? normalized : null;
};

const buildSeedIdentityKeys = (mbid: string | null, artistName: string) => {
  const keys: string[] = [];
  if (mbid) keys.push(`mbid:${mbid}`);
  const normalizedName = normalizeText(artistName);
  if (normalizedName) keys.push(`name:${normalizedName}`);
  return keys;
};

const clamp = (value: number, min: number, max: number) => Math.min(max, Math.max(min, value));

const normalizeDiscoveryMode = (value: unknown): keyof typeof DISCOVERY_MODE_MULTIPLIERS => {
  const mode = normalizeText(value);
  return isOwnKey(DISCOVERY_MODE_MULTIPLIERS, mode) ? mode : "balanced";
};

const sortByValueThenName = (entries: Iterable<[string, number]>) =>
  [...entries].sort((left, right) => {
    if (right[1] !== left[1]) return right[1] - left[1];
    return String(left[0] || "").localeCompare(String(right[0] || ""));
  });

const topKeysFromMap = (map: Map<string, number>, limit = 4) =>
  sortByValueThenName(map.entries())
    .slice(0, limit)
    .map(([key]) => key);

const summarizeSourceArtists = (sourceArtists: Iterable<string>) => {
  const artists = [...sourceArtists].filter(Boolean);
  if (artists.length === 0) return null;
  if (artists.length === 1) return artists[0];
  if (artists.length === 2) return `${artists[0]}, ${artists[1]}`;
  return `${artists[0]}, ${artists[1]} +${artists.length - 2} more`;
};

const mergeTags = (target: Set<string>, sourceTags: string[] = []) => {
  for (const tag of sourceTags) {
    const normalized = normalizeText(tag);
    if (!normalized) continue;
    if (target.size >= 16 && target.has(normalized) === false) continue;
    target.add(normalized);
  }
};

const normalizeTagList = (tags: string[] = []) =>
  (Array.isArray(tags) ? tags : []).map(normalizeText).filter(Boolean);

const normalizeArtistIdentityKeys = (artist: ArtistIdentity) => {
  const keys: string[] = [];
  const mbids = [artist.id, artist.mbid, artist.foreignArtistId].map(normalizeMbid).filter(Boolean);
  for (const mbid of mbids) {
    keys.push(`mbid:${mbid}`);
  }
  const names = [artist.name, artist.artistName].map(normalizeText).filter(Boolean);
  for (const name of names) {
    keys.push(`name:${name}`);
  }
  return [...new Set(keys)];
};

const computeTagAffinity = (
  normalizedTags: string[],
  profileTagWeights: Map<string, number>,
  tagAffinityMultiplier: number,
) => {
  const matchedTagWeights = new Map<string, number>();
  for (const tag of normalizedTags) {
    const weight = profileTagWeights.get(tag);
    if (weight !== undefined) matchedTagWeights.set(tag, Number(weight || 0));
  }
  const matchedTags = topKeysFromMap(matchedTagWeights, 4);
  const tagWeightSum = matchedTags.reduce(
    (sum, tag) => sum + Number(profileTagWeights.get(tag) || 0),
    0,
  );
  const scoreTagAffinity =
    Math.min(45, tagWeightSum * 6 + matchedTags.length * 3) * tagAffinityMultiplier;
  return { matchedTags, scoreTagAffinity };
};

const computeHydratedTagScore = (
  recommendation: DiscoveryRecommendation,
  normalizedTags: string[],
  profileTagWeights: Map<string, number>,
  overrideMultiplier?: number,
) => {
  const defaultMultiplier = Number(recommendation.discoveryDepth || 1) >= 2 ? 0.55 : 1;
  const tagAffinityMultiplier = clamp(Number(overrideMultiplier ?? defaultMultiplier), 0, 1);
  const { matchedTags, scoreTagAffinity } = computeTagAffinity(
    normalizedTags,
    profileTagWeights,
    tagAffinityMultiplier,
  );
  const previousScoreTagAffinity = Number(recommendation.scoreTagAffinity || 0);
  const previousTotal = Number(recommendation.scoreTotal || recommendation.score || 0);
  const scoreTotal = Math.round(previousTotal - previousScoreTagAffinity + scoreTagAffinity);
  return { matchedTags, scoreTagAffinity: Math.round(scoreTagAffinity), scoreTotal };
};

export const applyHydratedCandidateTags = (
  recommendation: DiscoveryRecommendation,
  candidateTags: string[] = [],
  profileTagWeights: Map<string, number> = new Map(),
  options: { source?: string; tagAffinityMultiplier?: number } = {},
) => {
  const normalizedTags = normalizeTagList(candidateTags);
  if (normalizedTags.length === 0) return recommendation;

  const tagSource = options.source || "artist";
  if (!(profileTagWeights instanceof Map) || profileTagWeights.size === 0) {
    return {
      ...recommendation,
      tags: normalizedTags,
      candidateTagsHydrated: true,
      tagSource,
    };
  }

  const { matchedTags, scoreTagAffinity, scoreTotal } = computeHydratedTagScore(
    recommendation,
    normalizedTags,
    profileTagWeights,
    options.tagAffinityMultiplier,
  );
  return {
    ...recommendation,
    tags: normalizedTags,
    matchedTags,
    scoreTagAffinity,
    scoreTotal,
    score: scoreTotal,
    candidateTagsHydrated: true,
    tagSource,
  };
};

const calculateSeedWeight = (
  seed: { source?: string; playcount?: number | null },
  index: number,
) => {
  const source = normalizeText(seed.source) || "library";
  const baseWeight = (isOwnKey(SOURCE_BASE_WEIGHTS, source) ? SOURCE_BASE_WEIGHTS[source] : 0) || 1;

  if (source === "library") {
    const recencyBoost = Math.max(0, 0.5 - Math.max(index, 0) * 0.02);
    return Number((baseWeight + recencyBoost).toFixed(4));
  }

  const playcount = Math.max(0, Number(seed.playcount || 0));
  const playcountBoost = playcount > 0 ? Math.min(1.4, Math.log10(playcount + 1) * 0.4) : 0.15;
  return Number((baseWeight + playcountBoost).toFixed(4));
};

const parseSeedArtist = (artist: SeedArtistInput | undefined, index: number) => {
  if (!artist) return null;
  const artistName = String(artist.artistName || artist.name || "").trim();
  if (!artistName) return null;
  const mbid = normalizeMbid(artist.mbid || artist.id || artist.foreignArtistId);
  const source = normalizeText(artist.source) || "library";
  const playcount = Math.max(0, Number(artist.playcount || 0));
  const weight = calculateSeedWeight({ source, playcount }, source === "library" ? index : 0);
  const affinityInput = Number(artist.affinityWeight || 0);
  return {
    mbid,
    artistName,
    source,
    identityKeys: buildSeedIdentityKeys(mbid, artistName),
    playcount,
    weight,
    affinityInput,
    profileBucket: normalizeText(artist.profileBucket) || null,
  };
};

type ParsedSeedArtist = NonNullable<ReturnType<typeof parseSeedArtist>>;

const mergeSeedIntoExisting = (
  existing: DiscoverySeed,
  parsed: ParsedSeedArtist,
  seedsByKey: Map<string, DiscoverySeed>,
) => {
  existing.weight = Math.max(existing.weight, parsed.weight);
  existing.playcount = Math.max(existing.playcount, parsed.playcount);
  existing.affinityWeight = Math.max(existing.affinityWeight, parsed.affinityInput);
  if (existing.source === "library" && parsed.source !== "library") {
    existing.source = parsed.source;
  }
  if (!existing.profileBucket && parsed.profileBucket) {
    existing.profileBucket = parsed.profileBucket;
  }
  if (!existing.mbid && parsed.mbid) {
    existing.mbid = parsed.mbid;
  }
  for (const key of parsed.identityKeys) {
    if (!existing.identityKeys.includes(key)) existing.identityKeys.push(key);
    seedsByKey.set(key, existing);
  }
};

const compareDiscoverySeeds = (left: DiscoverySeed, right: DiscoverySeed) =>
  right.affinityWeight - left.affinityWeight ||
  right.weight - left.weight ||
  right.playcount - left.playcount ||
  left.artistName.localeCompare(right.artistName);

export const buildDiscoverySeedList = ({
  libraryArtists = [],
  historyArtists = [],
}: { libraryArtists?: SeedArtistInput[]; historyArtists?: SeedArtistInput[] } = {}) => {
  const combined = [
    ...(Array.isArray(historyArtists) ? historyArtists : []),
    ...(Array.isArray(libraryArtists) ? libraryArtists : []),
  ];
  const seedsByKey = new Map<string, DiscoverySeed>();
  const seeds: DiscoverySeed[] = [];

  for (let index = 0; index < combined.length; index += 1) {
    const parsed = parseSeedArtist(combined[index], index);
    if (!parsed) continue;

    const existing = parsed.identityKeys.map((key) => seedsByKey.get(key)).find(Boolean);
    if (existing) {
      mergeSeedIntoExisting(existing, parsed, seedsByKey);
      continue;
    }

    const seed: DiscoverySeed = {
      mbid: parsed.mbid,
      artistName: parsed.artistName,
      source: parsed.source,
      identityKeys: parsed.identityKeys,
      playcount: parsed.playcount,
      weight: parsed.weight,
      affinityWeight: Math.max(parsed.weight, parsed.affinityInput || parsed.weight),
      profileBucket: parsed.profileBucket,
    };
    parsed.identityKeys.forEach((key) => seedsByKey.set(key, seed));
    seeds.push(seed);
  }

  return seeds.sort(compareDiscoverySeeds);
};

const LIKED_SEED_SHARE = 0.2;
const LIKED_SEED_AFFINITY = 2.4;
const STARTER_SEED_TARGET = 24;

export const selectDiscoverySeeds = ({
  likedArtists = [],
  historyArtists = [],
  getLibraryArtists,
  getStarterArtists,
  limit = 50,
  excludedKeys = new Set(),
}: {
  likedArtists?: SeedArtistInput[];
  historyArtists?: SeedArtistInput[];
  getLibraryArtists: () => SeedArtistInput[];
  getStarterArtists: () => SeedArtistInput[];
  limit?: number;
  excludedKeys?: Set<string>;
}) => {
  const isAllowed = (artist: SeedArtistInput) => !matchesArtistKeys(artist, excludedKeys);
  const history = historyArtists.filter(isAllowed);
  const liked = likedArtists
    .filter(isAllowed)
    .slice(0, Math.max(1, Math.round(limit * LIKED_SEED_SHARE), limit - history.length))
    .map((artist) => ({
      ...artist,
      source: "feedback",
      profileBucket: "liked",
      affinityWeight: LIKED_SEED_AFFINITY,
    }));
  const personal = buildDiscoverySeedList({
    historyArtists: [...liked, ...history].slice(0, limit),
  });
  if (personal.length) return personal;

  const library = buildDiscoverySeedList({
    libraryArtists: getLibraryArtists().filter(isAllowed).slice(0, limit),
  });
  if (library.length) return library;

  return buildDiscoverySeedList({
    historyArtists: getStarterArtists()
      .filter(isAllowed)
      .slice(0, Math.min(limit, STARTER_SEED_TARGET))
      .map((artist) => ({ ...artist, source: STARTER_SEED_SOURCE, profileBucket: "starter" })),
  });
};

const buildReasonCodes = ({
  tagOverlapCount,
  seedCoverage,
  sourceTypes,
  scoreNovelty,
  scorePopularityPenalty,
  discoveryMode,
  discoveryDepth,
}: {
  tagOverlapCount: number;
  seedCoverage: number;
  sourceTypes: string[];
  scoreNovelty: number;
  scorePopularityPenalty: number;
  discoveryMode: string;
  discoveryDepth: number;
}) => {
  const codes: string[] = [];
  if (tagOverlapCount >= 2) codes.push("tag_affinity_strong");
  else if (tagOverlapCount >= 1) codes.push("tag_affinity");
  if (seedCoverage >= 3) codes.push("multi_seed");
  else if (seedCoverage >= 2) codes.push("seed_consensus");
  if (discoveryDepth >= 2) codes.push("two_hop");
  if (sourceTypes.some((entry) => entry !== "library")) {
    codes.push("history_aligned");
  }
  if (scoreNovelty >= 18) codes.push("deeper_pick");
  if (scorePopularityPenalty >= 8) codes.push("mainstream_overlap");
  if (discoveryMode === "deeper") codes.push("mode_deeper");
  if (discoveryMode === "safer") codes.push("mode_safer");
  return [...new Set(codes)];
};

const scoreCandidateContribution = (
  candidate: RecommendationCandidate,
  seed: RecommendationSeed,
  sourceTags: string[],
  profileTagWeights: Map<string, number>,
) => {
  const seedWeight = Number(seed.weight || 1);
  const affinityWeight = Math.max(seedWeight, Number(seed.affinityWeight || 0));
  const matchScore = clamp(Number(candidate.match || 0), 0, 1);
  const similarityMultiplier = clamp(
    Number(candidate.similarityMultiplier ?? seed.similarityMultiplier ?? 1),
    0,
    1,
  );
  const tagAffinityMultiplier = clamp(
    Number(candidate.tagAffinityMultiplier ?? seed.tagAffinityMultiplier ?? 1),
    0,
    1,
  );
  const discoveryDepth = Math.max(
    1,
    Math.round(Number(candidate.discoveryDepth ?? seed.discoveryDepth ?? 1) || 1),
  );
  const normalizedTags = normalizeTagList(sourceTags);
  const matchedTags = normalizedTags.filter((tag) => profileTagWeights.has(tag));
  const tagWeightSum = matchedTags.reduce(
    (sum, tag) => sum + Number(profileTagWeights.get(tag) || 0),
    0,
  );
  const scoreSimilarity = Math.max(0, matchScore * 100 * seedWeight * similarityMultiplier);
  const scoreTagAffinity =
    Math.min(45, tagWeightSum * 6 + matchedTags.length * 3) * tagAffinityMultiplier;
  return {
    seedWeight,
    matchScore,
    discoveryDepth,
    normalizedTags,
    matchedTags,
    scoreSimilarity,
    scoreTagAffinity,
    perSeedContribution: scoreSimilarity + scoreTagAffinity + affinityWeight * 4,
  };
};

type CandidateContribution = ReturnType<typeof scoreCandidateContribution>;

const buildSupportingSeed = (seed: RecommendationSeed, seedWeight: number): SupportingSeed => ({
  artistName: seed.artistName,
  source: seed.source || "library",
  weight: seedWeight,
  profileBucket: seed.profileBucket || null,
});

const mergeCandidateIntoExisting = (
  existing: RecommendationAccumulatorEntry,
  candidate: RecommendationCandidate,
  mbid: string | null,
  seed: RecommendationSeed,
  scored: CandidateContribution,
  profileTagWeights: Map<string, number>,
) => {
  const seedSource = seed.source || "library";
  existing.scoreSimilarity += scored.scoreSimilarity;
  existing.scoreTagAffinity += scored.scoreTagAffinity;
  existing.rawContribution += scored.perSeedContribution;
  existing.bestMatch = Math.max(existing.bestMatch, scored.matchScore);
  existing.tagOverlapCount += scored.matchedTags.length;
  existing.seedWeights.push(scored.seedWeight);
  existing.supportingSeeds.set(seed.artistName, buildSupportingSeed(seed, scored.seedWeight));
  existing.sourceTypes.add(seedSource);
  for (const tag of scored.matchedTags) {
    existing.matchedTagWeights.set(
      tag,
      Math.max(
        Number(existing.matchedTagWeights.get(tag) || 0),
        Number(profileTagWeights.get(tag) || 0),
      ),
    );
  }
  if (!existing.image && candidate.image) existing.image = candidate.image;
  mergeTags(existing.tags, scored.normalizedTags);
  if (mbid && !existing.id) existing.id = mbid;
  existing.discoveryDepth = Math.min(
    Number(existing.discoveryDepth || scored.discoveryDepth),
    scored.discoveryDepth,
  );
};

const createCandidateAccumulatorEntry = (
  candidate: RecommendationCandidate,
  mbid: string | null,
  name: string,
  seed: RecommendationSeed,
  scored: CandidateContribution,
  profileTagWeights: Map<string, number>,
): RecommendationAccumulatorEntry => {
  const tags = new Set<string>();
  mergeTags(tags, scored.normalizedTags);
  const matchedTagWeights = new Map<string, number>();
  for (const tag of scored.matchedTags) {
    matchedTagWeights.set(tag, Number(profileTagWeights.get(tag) || 0));
  }
  return {
    id: mbid,
    name,
    type: "Artist",
    image: candidate.image || null,
    bestMatch: scored.matchScore,
    rawContribution: scored.perSeedContribution,
    scoreSimilarity: scored.scoreSimilarity,
    scoreTagAffinity: scored.scoreTagAffinity,
    tagOverlapCount: scored.matchedTags.length,
    tags,
    seedWeights: [scored.seedWeight],
    matchedTagWeights,
    discoveryDepth: scored.discoveryDepth,
    sourceTypes: new Set([seed.source || "library"]),
    supportingSeeds: new Map([[seed.artistName, buildSupportingSeed(seed, scored.seedWeight)]]),
  };
};

const resolveCandidateIdentity = (
  candidate: RecommendationCandidate,
  existingArtistKeys: Set<string>,
) => {
  const name = String(candidate.name || "").trim();
  const mbid = normalizeMbid(candidate.mbid);
  if (!name && !mbid) return null;
  if (matchesArtistKeys({ mbid, name }, existingArtistKeys)) return null;
  return { name, mbid, candidateKey: mbid || `name:${normalizeText(name)}` };
};

export const addRecommendationCandidate = (
  accumulator: RecommendationAccumulator,
  {
    candidate,
    seed,
    sourceTags = [],
    profileTagWeights = new Map(),
    existingArtistKeys = new Set(),
  }: {
    candidate?: RecommendationCandidate;
    seed?: RecommendationSeed;
    sourceTags?: string[];
    profileTagWeights?: Map<string, number>;
    existingArtistKeys?: Set<string>;
  } = {},
) => {
  if (!candidate || !seed) return;

  const identity = resolveCandidateIdentity(candidate, existingArtistKeys);
  if (!identity) return;

  const { name, mbid, candidateKey } = identity;
  const scored = scoreCandidateContribution(candidate, seed, sourceTags, profileTagWeights);
  const existing = accumulator.get(candidateKey);
  if (existing) {
    mergeCandidateIntoExisting(existing, candidate, mbid, seed, scored, profileTagWeights);
    return;
  }

  accumulator.set(
    candidateKey,
    createCandidateAccumulatorEntry(candidate, mbid, name, seed, scored, profileTagWeights),
  );
};

const resolveDiscoveryTier = (scoreNovelty: number, bestMatch: number) => {
  if (scoreNovelty >= 18) return "deeper";
  return bestMatch >= 0.72 ? "safer" : "balanced";
};

const finalizeRecommendationEntry = (
  entry: RecommendationAccumulatorEntry,
  discoveryMode = "balanced",
) => {
  const supportCount = entry.supportingSeeds.size;
  const matchedTags = topKeysFromMap(entry.matchedTagWeights, 4);
  const averageSeedWeight =
    entry.seedWeights.length > 0
      ? entry.seedWeights.reduce((sum, value) => sum + value, 0) / entry.seedWeights.length
      : 0;
  const scoreSeedCoverage = Math.min(
    28,
    Math.max(0, (supportCount - 1) * 8 + averageSeedWeight * 4),
  );
  const scoreNovelty = clamp(
    28 - supportCount * 3 - entry.bestMatch * 10 + matchedTags.length * 2,
    0,
    30,
  );
  const scorePopularityPenalty = clamp(
    supportCount * 2 + entry.bestMatch * 8 - scoreNovelty * 0.15,
    0,
    18,
  );
  const scoreDiversityPenalty = 0;
  const reasonCodes = buildReasonCodes({
    tagOverlapCount: entry.tagOverlapCount,
    seedCoverage: supportCount,
    sourceTypes: [...entry.sourceTypes],
    scoreNovelty,
    scorePopularityPenalty,
    discoveryMode,
    discoveryDepth: Number(entry.discoveryDepth || 1),
  });
  const confidence = clamp(
    Math.round(
      35 +
        Math.min(25, entry.bestMatch * 28) +
        Math.min(18, supportCount * 5) +
        Math.min(12, matchedTags.length * 3),
    ),
    20,
    98,
  );
  const discoveryTier = resolveDiscoveryTier(scoreNovelty, entry.bestMatch);

  const baseTotal =
    entry.scoreSimilarity +
    entry.scoreTagAffinity +
    scoreSeedCoverage +
    scoreNovelty -
    scorePopularityPenalty;

  const supportingSeeds = [...entry.supportingSeeds.values()].sort(
    (left, right) => right.weight - left.weight,
  );
  const sourceArtists = supportingSeeds.map(({ artistName }) => artistName);

  return {
    id: entry.id || null,
    name: entry.name,
    type: "Artist",
    image: entry.image || null,
    tags: [...entry.tags],
    matchedTags,
    supportingSeeds: supportingSeeds.slice(0, 4),
    seedCount: supportCount,
    score: Math.round(baseTotal),
    scoreTotal: Math.round(baseTotal),
    scoreSimilarity: Math.round(entry.scoreSimilarity),
    scoreTagAffinity: Math.round(entry.scoreTagAffinity),
    scoreSeedCoverage: Math.round(scoreSeedCoverage),
    scoreNovelty: Math.round(scoreNovelty),
    scoreDiversityPenalty,
    scorePopularityPenalty: Math.round(scorePopularityPenalty),
    sourceArtist: summarizeSourceArtists(sourceArtists),
    sourceArtists,
    sourceType: entry.sourceTypes.size === 1 ? [...entry.sourceTypes][0] : "blended",
    sourceTypes: [...entry.sourceTypes],
    sourceMix: [...entry.sourceTypes],
    discoveryDepth: Number(entry.discoveryDepth || 1),
    bestMatch: entry.bestMatch,
    reasonCodes,
    discoveryTier,
    confidence,
  };
};

export const finalizeRecommendationAccumulator = (
  accumulator: RecommendationAccumulator,
  limit = 100,
  options: { discoveryMode?: string } = {},
) => {
  const discoveryMode = normalizeDiscoveryMode(options.discoveryMode);
  return [...accumulator.values()]
    .map((entry) => finalizeRecommendationEntry(entry, discoveryMode))
    .filter((entry) => entry.name)
    .sort((left, right) => {
      if (right.scoreTotal !== left.scoreTotal) {
        return right.scoreTotal - left.scoreTotal;
      }
      if (right.seedCount !== left.seedCount) {
        return right.seedCount - left.seedCount;
      }
      if (right.bestMatch !== left.bestMatch) {
        return right.bestMatch - left.bestMatch;
      }
      return left.name.localeCompare(right.name);
    })
    .slice(0, Math.max(1, Number(limit) || 100));
};

const FEEDBACK_ACTIONS = new Set<string | null | undefined>([
  "more_like_this",
  "less_like_this",
  "block_artist",
]);

const isActiveFeedback = (entry: RecommendationFeedback, now: number) => {
  if (!FEEDBACK_ACTIONS.has(entry.action)) return false;
  if (!entry.expiresAt) return true;
  const time = new Date(entry.expiresAt).getTime();
  return Number.isFinite(time) ? time > now : true;
};

const buildFeedbackSignals = (feedbackList: RecommendationFeedback[] = []) => {
  const now = Date.now();
  return (Array.isArray(feedbackList) ? feedbackList : [])
    .filter((entry) => isActiveFeedback(entry, now))
    .map((entry) => ({
      action: entry.action,
      keys: new Set(artistMatchKeys({ id: entry.artistId, name: entry.artistName })),
      tags: new Set(normalizeTagList(entry.tagContext)),
      seeds: new Set(normalizeTagList(entry.seedContext)),
    }));
};

const countMatches = (values: string[], lookup: Set<string>) => {
  let count = 0;
  for (const value of values) {
    if (lookup.has(value)) count += 1;
  }
  return count;
};

const feedbackAdjustmentForCandidate = (
  candidate: RerankEntry,
  signals: ReturnType<typeof buildFeedbackSignals>,
) => {
  if (signals.length === 0) return { adjustment: 0, hidden: false };
  const candidateKeys = artistProbeKeys(candidate);
  const candidateTags = [...new Set(normalizeTagList(candidate.matchedTags))];
  const candidateSeeds = candidate.supportingSeeds
    .map((seed) => normalizeText(seed.artistName))
    .filter(Boolean);
  let adjustment = 0;

  for (const signal of signals) {
    const exactMatch = candidateKeys.some((key) => signal.keys.has(key));
    if (signal.action === "block_artist") {
      if (exactMatch) return { adjustment: adjustment - 100000, hidden: true };
      continue;
    }
    const direction = signal.action === "more_like_this" ? 1 : -1;
    if (exactMatch) {
      adjustment += 16 * direction;
      continue;
    }
    const tagOverlap = countMatches(candidateTags, signal.tags);
    if (tagOverlap > 0 || countMatches(candidateSeeds, signal.seeds) > 0) {
      adjustment += (10 + tagOverlap * 2) * direction;
    }
  }

  return { adjustment, hidden: false };
};

const resolveMatchedTags = (entry: DiscoveryRecommendation) => {
  if (Array.isArray(entry.matchedTags)) return [...entry.matchedTags];
  return Array.isArray(entry.tags) ? entry.tags.slice(0, 4) : [];
};

const resolveSupportingSeeds = (entry: DiscoveryRecommendation) => {
  if (Array.isArray(entry.supportingSeeds)) return [...entry.supportingSeeds];
  if (!Array.isArray(entry.sourceArtists)) return [];
  const source = entry.sourceType || "library";
  return entry.sourceArtists.map((artistName) => ({ artistName, source, weight: 1 }));
};

const resolveStringArrayWithFallback = (
  primary: string[] | undefined,
  fallback: string | null | undefined,
) => {
  if (Array.isArray(primary)) return [...primary];
  return fallback ? [fallback] : [];
};

const normalizeRerankEntry = (entry: DiscoveryRecommendation, mode: string) => {
  const sourceTypes = resolveStringArrayWithFallback(entry.sourceTypes, entry.sourceType);
  return {
    ...entry,
    matchedTags: resolveMatchedTags(entry),
    supportingSeeds: resolveSupportingSeeds(entry),
    sourceTypes,
    sourceMix: Array.isArray(entry.sourceMix) ? [...entry.sourceMix] : sourceTypes,
    reasonCodes: Array.isArray(entry.reasonCodes) ? [...entry.reasonCodes] : [],
    discoveryTier: entry.discoveryTier || mode,
    discoveryDepth: Number(entry.discoveryDepth || 1) || 1,
    confidence: Number(entry.confidence || 0) || 0,
  };
};

type RerankEntry = ReturnType<typeof normalizeRerankEntry>;

const storedEntryScore = (entry: RerankEntry) => Number(entry.scoreTotal || entry.score || 0);

const compareByStoredScore = (left: RerankEntry, right: RerankEntry) => {
  const scoreDiff = storedEntryScore(right) - storedEntryScore(left);
  if (scoreDiff !== 0) return scoreDiff;
  const seedDiff = (right.seedCount || 0) - (left.seedCount || 0);
  if (seedDiff !== 0) return seedDiff;
  return String(left.name || "").localeCompare(String(right.name || ""));
};

const computeRerankBaseScore = (entry: RerankEntry, multipliers: DiscoveryModeMultipliers) =>
  Number(entry.scoreSimilarity || 0) * multipliers.similarity +
  Number(entry.scoreTagAffinity || 0) * multipliers.tagAffinity +
  Number(entry.scoreSeedCoverage || 0) * multipliers.seedCoverage +
  Number(entry.scoreNovelty || 0) * multipliers.novelty -
  Number(entry.scorePopularityPenalty || 0) * multipliers.popularityPenalty +
  Number(entry.scoreFreshnessBoost || 0) -
  Number(entry.scoreAgingPenalty || 0);

const OPENING_PICKS = 10;
const EXPLORE_AFTER = 36;
const CLOSE_MATCH_INTERVAL = 6;

function feedMix(position: number) {
  if (position < OPENING_PICKS) return position / OPENING_PICKS - 1;
  if ((position + 1) % CLOSE_MATCH_INTERVAL === 0) return -1;
  return Math.min(1, (position - OPENING_PICKS) / (EXPLORE_AFTER - OPENING_PICKS));
}

const buildRerankPool = (
  recommendations: DiscoveryRecommendation[],
  mode: string,
  multipliers: DiscoveryModeMultipliers,
  feedbackSignals: ReturnType<typeof buildFeedbackSignals>,
  progressive: boolean,
) => {
  const pool = [];
  for (const recommendation of Array.isArray(recommendations) ? recommendations : []) {
    const entry = normalizeRerankEntry(recommendation, mode);
    const { adjustment, hidden } = feedbackAdjustmentForCandidate(entry, feedbackSignals);
    if (hidden) continue;
    const baseScore = computeRerankBaseScore(entry, multipliers);
    pool.push({
      entry,
      feedbackAdjustment: adjustment,
      baseScore,
      closer: progressive
        ? computeRerankBaseScore(entry, DISCOVERY_MODE_MULTIPLIERS.safer) - baseScore
        : 0,
      further: progressive
        ? computeRerankBaseScore(entry, DISCOVERY_MODE_MULTIPLIERS.deeper) - baseScore
        : 0,
      tags: [...new Set(normalizeTagList(entry.matchedTags))],
      seeds: [
        ...new Set(
          entry.supportingSeeds.map((seed) => normalizeText(seed.artistName)).filter(Boolean),
        ),
      ],
    });
  }
  return pool.sort((left, right) => compareByStoredScore(left.entry, right.entry));
};

type RerankPoolCandidate = ReturnType<typeof buildRerankPool>[number];

const pickNextRerankCandidate = (
  pool: RerankPoolCandidate[],
  diversityPenalty: number,
  mix: number,
  selectedTagCounts: Map<string, number>,
  selectedSeedCounts: Map<string, number>,
) => {
  let bestIndex = -1;
  let bestScore = 0;
  let bestPenalty = 0;
  for (const [index, candidate] of pool.entries()) {
    let penalty = 0;
    for (const tag of candidate.tags) penalty += (selectedTagCounts.get(tag) || 0) * 1.8;
    for (const seed of candidate.seeds) penalty += (selectedSeedCounts.get(seed) || 0) * 2.6;
    const score = Math.round(
      candidate.baseScore +
        Math.abs(mix) * (mix < 0 ? candidate.closer : candidate.further) -
        penalty * diversityPenalty +
        candidate.feedbackAdjustment,
    );
    if (bestIndex === -1 || score > bestScore) {
      bestIndex = index;
      bestScore = score;
      bestPenalty = penalty;
    }
  }
  return { bestIndex, bestScore, bestPenalty };
};

type RankingOptions = {
  discoveryMode?: string;
  feedback?: RecommendationFeedback[];
  feedPosition?: number;
};

function countSelection(counts: Map<string, number>, keys: string[]) {
  for (const key of keys) counts.set(key, (counts.get(key) ?? 0) + 1);
}

export const rerankRecommendations = (
  recommendations: DiscoveryRecommendation[] = [],
  limit = 100,
  options: RankingOptions = {},
) => {
  const { feedPosition } = options;
  const mode =
    feedPosition === undefined ? normalizeDiscoveryMode(options.discoveryMode) : "balanced";
  const multipliers = DISCOVERY_MODE_MULTIPLIERS[mode];
  const pool = buildRerankPool(
    recommendations,
    mode,
    multipliers,
    buildFeedbackSignals(options.feedback),
    feedPosition !== undefined,
  );
  const maxSelected = Math.max(1, Number(limit) || 100);
  const selectedTagCounts = new Map<string, number>();
  const selectedSeedCounts = new Map<string, number>();
  const selected = [];

  while (pool.length > 0 && selected.length < maxSelected) {
    const mix = feedPosition === undefined ? 0 : feedMix(feedPosition + selected.length);
    const target = mix < 0 ? DISCOVERY_MODE_MULTIPLIERS.safer : DISCOVERY_MODE_MULTIPLIERS.deeper;
    const { bestIndex, bestScore, bestPenalty } = pickNextRerankCandidate(
      pool,
      multipliers.diversityPenalty +
        Math.abs(mix) * (target.diversityPenalty - multipliers.diversityPenalty),
      mix,
      selectedTagCounts,
      selectedSeedCounts,
    );
    const [best] = pool.splice(bestIndex, 1);
    if (!best) break;
    countSelection(selectedTagCounts, best.tags);
    countSelection(selectedSeedCounts, best.seeds);
    selected.push({
      ...best.entry,
      scoreDiversityPenalty: Math.round(bestPenalty),
      scoreTotal: bestScore,
      score: bestScore,
    });
  }

  return selected;
};

export const withArtistRouteId = (recommendation: DiscoveryRecommendation) => {
  const mbid = normalizeMbid(recommendation.id) || normalizeMbid(recommendation.navigateTo);
  return recommendation.id === mbid && recommendation.navigateTo === mbid
    ? recommendation
    : { ...recommendation, id: mbid, navigateTo: mbid };
};

const TOP_MATCH_PERCENT = 99;
const LOWEST_MATCH_PERCENT = 55;

const matchPercentForRank = (index: number, count: number) =>
  count <= 1
    ? TOP_MATCH_PERCENT
    : Math.round(
        TOP_MATCH_PERCENT - ((TOP_MATCH_PERCENT - LOWEST_MATCH_PERCENT) * index) / (count - 1),
      );

export const serveRecommendations = (
  recommendations: DiscoveryRecommendation[] = [],
  options: RankingOptions = {},
) => {
  const ranked = rerankRecommendations(recommendations, recommendations.length, options);
  return ranked.map((recommendation, index) => ({
    ...withArtistRouteId(recommendation),
    matchPercent: matchPercentForRank(index, ranked.length),
  }));
};

const DAY_MS = 24 * 60 * 60 * 1000;

const parseTimeMs = (value: string | null | undefined, fallback = Date.now()) => {
  const time = new Date(value || "").getTime();
  return Number.isFinite(time) ? time : fallback;
};

const getRecommendationPoolKeys = (recommendation: DiscoveryRecommendation) => {
  const keys = normalizeArtistIdentityKeys(recommendation);
  if (keys.length > 0) return keys;
  const name = normalizeText(recommendation.name);
  return name ? [`name:${name}`] : [];
};

const buildRecommendationPoolMetadataMap = (recommendations: DiscoveryRecommendation[] = []) => {
  const metadata = new Map<string, RecommendationPoolMetadata>();
  for (const recommendation of Array.isArray(recommendations) ? recommendations : []) {
    const keys = getRecommendationPoolKeys(recommendation);
    if (keys.length === 0) continue;
    const entry: RecommendationPoolMetadata = {
      firstDiscoveredAt:
        recommendation.firstDiscoveredAt ||
        recommendation.discoveredAt ||
        recommendation.lastRecommendedAt ||
        null,
      lastRecommendedAt:
        recommendation.lastRecommendedAt ||
        recommendation.discoveredAt ||
        recommendation.firstDiscoveredAt ||
        null,
    };
    for (const key of keys) {
      metadata.set(key, entry);
    }
  }
  return metadata;
};

const findRecommendationPoolMetadata = (
  recommendation: DiscoveryRecommendation,
  metadataMap: Map<string, RecommendationPoolMetadata>,
) => {
  for (const key of getRecommendationPoolKeys(recommendation)) {
    const metadata = metadataMap.get(key);
    if (metadata) return metadata;
  }
  return null;
};

const resolvePoolTimestamps = (
  recommendation: DiscoveryRecommendation,
  metadata: RecommendationPoolMetadata | null,
  runStartedAt: string,
  fresh: boolean,
) => {
  const firstDiscoveredAt =
    metadata?.firstDiscoveredAt ||
    recommendation.firstDiscoveredAt ||
    recommendation.discoveredAt ||
    runStartedAt;
  const lastRecommendedAt = fresh
    ? runStartedAt
    : metadata?.lastRecommendedAt || recommendation.lastRecommendedAt || firstDiscoveredAt;
  return { firstDiscoveredAt, lastRecommendedAt };
};

const applyRecommendationPoolMetadata = (
  recommendation: DiscoveryRecommendation,
  {
    fresh = false,
    index = 0,
    metadata = null,
    runStartedAt,
    runStartedMs,
  }: {
    fresh?: boolean;
    index?: number;
    metadata?: RecommendationPoolMetadata | null;
    runStartedAt: string;
    runStartedMs: number;
  },
) => {
  const { firstDiscoveredAt, lastRecommendedAt } = resolvePoolTimestamps(
    recommendation,
    metadata,
    runStartedAt,
    fresh,
  );
  const firstDiscoveredMs = parseTimeMs(firstDiscoveredAt, runStartedMs);
  const ageDays = Math.max(0, (runStartedMs - firstDiscoveredMs) / DAY_MS);
  const agingPenalty = fresh ? 0 : Math.min(80, Math.round(ageDays * 0.45));
  const freshnessBoost = fresh ? Math.max(8, 18 - index * 0.04) : 0;

  return {
    ...recommendation,
    firstDiscoveredAt,
    discoveredAt: recommendation.discoveredAt || firstDiscoveredAt,
    lastRecommendedAt,
    recommendationPoolState: fresh ? "fresh" : "retained",
    scoreFreshnessBoost: Number(freshnessBoost.toFixed(2)),
    scoreAgingPenalty: Number(agingPenalty.toFixed(2)),
  };
};

export const canRetainRecommendations = (
  previous: { source?: string }[],
  current: { source: string }[],
) => {
  const origin = (source?: string) =>
    source === "library" || source === STARTER_SEED_SOURCE ? source : "personal";
  const next = origin(current[0]?.source);
  return (
    current.length > 0 &&
    previous.length > 0 &&
    next !== STARTER_SEED_SOURCE &&
    previous.every(({ source }) => source && origin(source) === next)
  );
};

export const mergeRetainedRecommendationPool = ({
  freshRecommendations = [],
  existingRecommendations = [],
  existingArtistKeys = new Set(),
  limit = 500,
  runStartedAt = new Date().toISOString(),
  discoveryMode = "balanced",
  feedback = [],
}: {
  freshRecommendations?: DiscoveryRecommendation[];
  existingRecommendations?: DiscoveryRecommendation[];
  existingArtistKeys?: Set<string>;
  limit?: number;
  runStartedAt?: string;
  discoveryMode?: string;
  feedback?: RecommendationFeedback[];
} = {}) => {
  const normalizedLimit = Math.max(1, Number(limit) || 500);
  const runStartedMs = parseTimeMs(runStartedAt);
  const existingMetadata = buildRecommendationPoolMetadataMap(existingRecommendations);
  const fresh = (Array.isArray(freshRecommendations) ? freshRecommendations : []).map(
    (recommendation, index) =>
      applyRecommendationPoolMetadata(recommendation, {
        fresh: true,
        index,
        metadata: findRecommendationPoolMetadata(recommendation, existingMetadata),
        runStartedAt,
        runStartedMs,
      }),
  );
  const retained = existingRecommendations.map((recommendation, index) =>
    applyRecommendationPoolMetadata(recommendation, {
      fresh: false,
      index,
      runStartedAt,
      runStartedMs,
    }),
  );
  const merged = mergeResolvedRecommendations([...fresh, ...retained], existingArtistKeys);

  return rerankRecommendations(merged, normalizedLimit, {
    discoveryMode,
    feedback,
  }).map((recommendation, index) => ({
    ...recommendation,
    recommendationPoolRank: index + 1,
  }));
};

const recommendationMbidOf = (recommendation: DiscoveryRecommendation) =>
  normalizeMbid(recommendation.id) ||
  normalizeMbid(recommendation.navigateTo) ||
  normalizeMbid(recommendation.mbid) ||
  normalizeMbid(recommendation.foreignArtistId);

const copyArray = <T>(value: T[] | undefined) => (Array.isArray(value) ? [...value] : []);

const maxNumber = (left: number | null | undefined, right: number | null | undefined) =>
  Math.max(Number(left || 0), Number(right || 0));

const mergeUniqueStrings = (existing: string[], incoming: string[]) => [
  ...new Set([...existing, ...incoming]),
];

const createMergedEntry = (
  recommendation: DiscoveryRecommendation,
  recommendationMbid: string | null,
): MergedRecommendation => ({
  ...recommendation,
  id: recommendationMbid,
  navigateTo: recommendationMbid,
  tags: copyArray(recommendation.tags),
  matchedTags: copyArray(recommendation.matchedTags),
  sourceArtists: copyArray(recommendation.sourceArtists),
  sourceTypes: resolveStringArrayWithFallback(
    recommendation.sourceTypes,
    recommendation.sourceType,
  ),
  supportingSeeds: copyArray(recommendation.supportingSeeds),
  sourceMix: copyArray(recommendation.sourceMix),
  reasonCodes: copyArray(recommendation.reasonCodes),
  popularityLabel: recommendation.popularityLabel || null,
  popularityRank: recommendation.popularityRank || null,
  listeners: Number(recommendation.listeners || 0) || 0,
  playcount: Number(recommendation.playcount || 0) || 0,
  discoveryDepth: Number(recommendation.discoveryDepth || 1) || 1,
});

const mergeNumericFields = (
  existing: MergedRecommendation,
  recommendation: DiscoveryRecommendation,
) => {
  existing.listeners = maxNumber(existing.listeners, recommendation.listeners);
  existing.playcount = maxNumber(existing.playcount, recommendation.playcount);
  existing.score = maxNumber(existing.score, recommendation.score);
  existing.scoreTotal = maxNumber(
    existing.scoreTotal,
    recommendation.scoreTotal || recommendation.score,
  );
  existing.scoreSimilarity = maxNumber(existing.scoreSimilarity, recommendation.scoreSimilarity);
  existing.scoreTagAffinity = maxNumber(existing.scoreTagAffinity, recommendation.scoreTagAffinity);
  existing.scoreSeedCoverage = maxNumber(
    existing.scoreSeedCoverage,
    recommendation.scoreSeedCoverage,
  );
  existing.scoreNovelty = maxNumber(existing.scoreNovelty, recommendation.scoreNovelty);
  existing.scorePopularityPenalty = maxNumber(
    existing.scorePopularityPenalty,
    recommendation.scorePopularityPenalty,
  );
  existing.seedCount = maxNumber(existing.seedCount, recommendation.seedCount);
  existing.confidence = maxNumber(existing.confidence, recommendation.confidence);
  existing.discoveryDepth = Math.min(
    Number(existing.discoveryDepth || recommendation.discoveryDepth || 1) || 1,
    Number(recommendation.discoveryDepth || 1) || 1,
  );
};

const mergeListFields = (
  existing: MergedRecommendation,
  recommendation: DiscoveryRecommendation,
) => {
  existing.sourceArtists = mergeUniqueStrings(
    existing.sourceArtists,
    resolveStringArrayWithFallback(recommendation.sourceArtists, recommendation.sourceArtist),
  );
  existing.sourceTypes = mergeUniqueStrings(
    existing.sourceTypes,
    resolveStringArrayWithFallback(recommendation.sourceTypes, recommendation.sourceType),
  );
  existing.sourceMix = mergeUniqueStrings(existing.sourceMix, copyArray(recommendation.sourceMix));
  existing.reasonCodes = mergeUniqueStrings(
    existing.reasonCodes,
    copyArray(recommendation.reasonCodes),
  );
  existing.tags = mergeUniqueStrings(existing.tags, copyArray(recommendation.tags));
  existing.matchedTags = mergeUniqueStrings(
    existing.matchedTags,
    copyArray(recommendation.matchedTags),
  );
  existing.supportingSeeds = [
    ...new Map(
      [...existing.supportingSeeds, ...copyArray(recommendation.supportingSeeds)]
        .filter((seed) => seed.artistName)
        .map((seed) => [normalizeText(seed.artistName), seed]),
    ).values(),
  ];
};

const mergeTasteEvidence = (
  existing: MergedRecommendation,
  recommendation: DiscoveryRecommendation,
) => {
  // The pool merges fresh results first. Keep identity and display metadata from
  // a retained copy, but use the current refresh's scores and supporting artists.
  if (
    existing.recommendationPoolState === "fresh" &&
    recommendation.recommendationPoolState === "retained"
  )
    return;
  existing.discoveryTier = existing.discoveryTier || recommendation.discoveryTier || "balanced";
  mergeNumericFields(existing, recommendation);
  mergeListFields(existing, recommendation);
};

const mergeIntoExistingRecommendation = (
  existing: MergedRecommendation,
  recommendation: DiscoveryRecommendation,
  recommendationMbid: string | null,
) => {
  existing.id = existing.id || recommendationMbid;
  existing.navigateTo = existing.navigateTo || recommendationMbid;
  existing.image = existing.image || recommendation.image || null;
  existing.popularityLabel = existing.popularityLabel || recommendation.popularityLabel || null;
  existing.popularityRank = existing.popularityRank || recommendation.popularityRank || null;
  mergeTasteEvidence(existing, recommendation);
};

const resolveMergeIdentity = (
  recommendationMbid: string | null,
  nameKey: string,
  state: {
    merged: Map<string, MergedRecommendation>;
    byMbid: Map<string, string>;
    byName: Map<string, string>;
    unidentifiedByName: Map<string, string>;
  },
) => {
  const identity = recommendationMbid
    ? (state.byMbid.get(recommendationMbid) ??
      state.unidentifiedByName.get(nameKey) ??
      recommendationMbid)
    : (state.byName.get(nameKey) ?? nameKey);
  if (recommendationMbid) {
    state.byMbid.set(recommendationMbid, identity);
    if (state.unidentifiedByName.get(nameKey) === identity) {
      state.unidentifiedByName.delete(nameKey);
    }
  } else if (!state.merged.has(identity)) {
    state.unidentifiedByName.set(nameKey, identity);
  }
  if (!state.byName.has(nameKey)) state.byName.set(nameKey, identity);
  return identity;
};

const finalizeMergedRecommendation = (entry: MergedRecommendation) => {
  const sourceMix = entry.sourceMix.length > 0 ? entry.sourceMix : entry.sourceTypes;
  const matchedTags =
    entry.matchedTags.length > 0 ? entry.matchedTags.slice(0, 4) : entry.tags.slice(0, 4);
  return {
    ...entry,
    sourceArtist: summarizeSourceArtists(entry.sourceArtists),
    sourceType: entry.sourceTypes.length === 1 ? entry.sourceTypes[0] : "blended",
    sourceMix,
    matchedTags,
    supportingSeeds: entry.supportingSeeds
      .sort((left, right) => Number(right.weight || 0) - Number(left.weight || 0))
      .slice(0, 4),
  };
};

export const mergeResolvedRecommendations = (
  recommendations: DiscoveryRecommendation[] = [],
  existingArtistKeys: Set<string> = new Set(),
) => {
  const state = {
    merged: new Map<string, MergedRecommendation>(),
    byMbid: new Map<string, string>(),
    byName: new Map<string, string>(),
    unidentifiedByName: new Map<string, string>(),
  };

  for (const recommendation of Array.isArray(recommendations) ? recommendations : []) {
    if (matchesArtistKeys(recommendation, existingArtistKeys)) continue;
    const recommendationMbid = recommendationMbidOf(recommendation);
    const nameKey = `name:${normalizeText(recommendation.name)}`;
    const identity = resolveMergeIdentity(recommendationMbid, nameKey, state);
    const existing = state.merged.get(identity);
    if (!existing) {
      state.merged.set(identity, createMergedEntry(recommendation, recommendationMbid));
      continue;
    }
    mergeIntoExistingRecommendation(existing, recommendation, recommendationMbid);
  }

  return [...state.merged.values()].map(finalizeMergedRecommendation);
};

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

export const discoveryArtist = (artist: DiscoveryRecommendation) => ({
  id: artist.id ?? null,
  navigateTo: artist.navigateTo ?? null,
  name: artist.name,
  type: artist.type || "Artist",
  image: artist.image || null,
  tags: artist.tags || [],
  matchedTags: artist.matchedTags || [],
  sourceArtist: artist.sourceArtist || null,
  sourceArtists: artist.sourceArtists || [],
  sourceType: artist.sourceType || null,
  supportingSeeds: (artist.supportingSeeds || []).map((seed) => ({ artistName: seed.artistName })),
  ...toDiscoveryArtistScores(artist),
});
