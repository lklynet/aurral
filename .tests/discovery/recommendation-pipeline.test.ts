import { test } from "vite-plus/test";
import assert from "node:assert/strict";

import {
  addRecommendationCandidate,
  buildDiscoverySeedList,
  finalizeRecommendationAccumulator,
  serveRecommendations,
  mergeResolvedRecommendations,
  rerankRecommendations,
  selectDiscoverySeeds,
} from "../../backend/services/discovery/recommendationPipeline.ts";
import { requireFixture } from "../playlists/fixtures.ts";

test("buildDiscoverySeedList prefers listening-history weight when the same artist exists in library and history", () => {
  const seeds = buildDiscoverySeedList({
    libraryArtists: [
      {
        mbid: "11111111-1111-1111-1111-111111111111",
        artistName: "Library Artist",
        source: "library",
      },
    ],
    historyArtists: [
      {
        mbid: "11111111-1111-1111-1111-111111111111",
        artistName: "Library Artist",
        source: "listenbrainz",
        playcount: 42,
      },
      {
        mbid: "22222222-2222-2222-2222-222222222222",
        artistName: "History Only",
        source: "koito",
        playcount: 12,
      },
    ],
  });

  assert.equal(seeds.length, 2);
  assert.equal(seeds[0]?.mbid, "11111111-1111-1111-1111-111111111111");
  assert.equal(seeds[0]?.source, "listenbrainz");
  assert.ok(seeds[0].weight > 1.3);
  assert.equal(seeds[1]?.source, "koito");
});

test("repeated history artists leave room for other personal seeds before chart starters", () => {
  const seeds = selectDiscoverySeeds({
    limit: 3,
    historyArtists: [
      { artistName: "Shared", source: "local", playcount: 20 },
      { artistName: "shared", source: "spotify", playcount: 100 },
      { artistName: "Second", source: "local", playcount: 9 },
      { artistName: "Third", source: "spotify", playcount: 8 },
    ],
    getStarterArtists: () => [{ artistName: "Chart starter" }],
    getLibraryArtists: () => [],
  });

  assert.deepEqual(
    seeds.map((seed) => seed.artistName),
    ["Shared", "Second", "Third"],
  );
  assert.equal(seeds[0]?.playcount, 100);
});

test("recommendation candidates aggregate across multiple seeds", () => {
  const accumulator = new Map();
  const existingArtistKeys = new Set<string>();
  const profileTagWeights = new Map([
    ["dream-pop", 3],
    ["shoegaze", 4],
  ]);

  addRecommendationCandidate(accumulator, {
    candidate: {
      mbid: "33333333-3333-3333-3333-333333333333",
      name: "Candidate Artist",
      match: 0.81,
    },
    seed: {
      artistName: "Seed One",
      source: "library",
      weight: 1.2,
    },
    sourceTags: ["Dream-Pop", "Indie"],
    profileTagWeights,
    existingArtistKeys,
  });

  addRecommendationCandidate(accumulator, {
    candidate: {
      mbid: "33333333-3333-3333-3333-333333333333",
      name: "Candidate Artist",
      match: 0.73,
    },
    seed: {
      artistName: "Seed Two",
      source: "listenbrainz",
      weight: 1.5,
    },
    sourceTags: ["Shoegaze"],
    profileTagWeights,
    existingArtistKeys,
  });

  const [recommendation] = finalizeRecommendationAccumulator(accumulator, 10);
  assert.ok(recommendation);
  assert.equal(recommendation.name, "Candidate Artist");
  assert.equal(recommendation.seedCount, 2);
  assert.equal(recommendation.sourceType, "blended");
  assert.deepEqual(recommendation.sourceArtists, ["Seed Two", "Seed One"]);
  assert.ok(recommendation.scoreTotal > 150);
  assert.ok(recommendation.tags.includes("dream-pop"));
  assert.ok(recommendation.tags.includes("shoegaze"));
  assert.ok(recommendation.matchedTags.includes("dream-pop"));
  assert.ok(recommendation.matchedTags.includes("shoegaze"));
  assert.ok(recommendation.reasonCodes.length > 0);
});

test("mergeResolvedRecommendations collapses name and mbid variants of the same artist, but not a namesake with another MBID", () => {
  const merged = mergeResolvedRecommendations([
    {
      name: "Slowdive",
      score: 140,
      sourceArtist: "Seed One",
      sourceType: "library",
      tags: ["shoegaze"],
    },
    {
      id: "44444444-4444-4444-4444-444444444444",
      navigateTo: "44444444-4444-4444-4444-444444444444",
      name: "Slowdive",
      score: 155,
      sourceArtists: ["Seed Two"],
      sourceTypes: ["listenbrainz"],
      tags: ["dream-pop"],
    },
    ...["5", "6", "5"].map((digit) => ({
      id: `${digit.repeat(8)}-${digit.repeat(4)}-${digit.repeat(4)}-${digit.repeat(4)}-${digit.repeat(12)}`,
      name: "Slowdive",
    })),
    { foreignArtistId: "77777777-7777-7777-7777-777777777777", name: "Slowdive" },
  ]);

  assert.deepEqual(
    merged.map((entry) => entry.id),
    [
      "44444444-4444-4444-4444-444444444444",
      "55555555-5555-5555-5555-555555555555",
      "66666666-6666-6666-6666-666666666666",
      "77777777-7777-7777-7777-777777777777",
    ],
  );
  assert.equal(merged[0]?.sourceType, "blended");
  assert.deepEqual(merged[0]?.tags.sort(), ["dream-pop", "shoegaze"]);
});

test("mergeResolvedRecommendations does not expose provider IDs as artist routes", () => {
  const [recommendation] = mergeResolvedRecommendations([
    { id: 2278254, navigateTo: 2278254, name: "Discovery Artist" } as unknown as NonNullable<
      Parameters<typeof mergeResolvedRecommendations>[0]
    >[number],
  ]);
  assert.ok(recommendation);

  assert.equal(recommendation.id, null);
  assert.equal(recommendation.navigateTo, null);

  const [cachedRecommendation] = serveRecommendations([
    { id: 2278254, navigateTo: 2278254, name: "Cached Discovery Artist" } as unknown as NonNullable<
      Parameters<typeof serveRecommendations>[0]
    >[number],
  ]);
  assert.ok(cachedRecommendation);
  assert.equal(cachedRecommendation.id, null);
  assert.equal(cachedRecommendation.navigateTo, null);
});

test("rerankRecommendations softens less-like feedback, hard-blocks exact artists, and favors deeper mode diversification", () => {
  const recommendations = [
    {
      id: "55555555-5555-5555-5555-555555555555",
      name: "Safe Pick",
      matchedTags: ["shoegaze", "dream-pop"],
      supportingSeeds: [{ artistName: "Slowdive", weight: 2 }],
      scoreSimilarity: 110,
      scoreTagAffinity: 30,
      scoreSeedCoverage: 20,
      scoreNovelty: 8,
      scorePopularityPenalty: 12,
      scoreTotal: 156,
      seedCount: 3,
      sourceType: "listenbrainz",
    },
    {
      id: "66666666-6666-6666-6666-666666666666",
      name: "Deeper Pick",
      matchedTags: ["shoegaze", "ethereal"],
      supportingSeeds: [{ artistName: "Curve", weight: 1.4 }],
      scoreSimilarity: 80,
      scoreTagAffinity: 26,
      scoreSeedCoverage: 14,
      scoreNovelty: 26,
      scorePopularityPenalty: 4,
      scoreTotal: 142,
      seedCount: 1,
      sourceType: "listenbrainz",
    },
  ];

  const deprioritized = rerankRecommendations(recommendations, 10, {
    discoveryMode: "balanced",
    feedback: [
      {
        artistId: "55555555-5555-5555-5555-555555555555",
        action: "less_like_this",
      },
    ],
  });
  assert.equal(deprioritized.length, 2);
  assert.equal(deprioritized[0]?.name, "Deeper Pick");
  assert.equal(
    deprioritized.some((item) => item.name === "Safe Pick"),
    true,
  );

  const blocked = rerankRecommendations(recommendations, 10, {
    discoveryMode: "balanced",
    feedback: [
      {
        artistId: "55555555-5555-5555-5555-555555555555",
        action: "block_artist",
      },
    ],
  });
  assert.equal(blocked.length, 1);
  assert.equal(blocked[0]?.name, "Deeper Pick");

  const deeper = rerankRecommendations(recommendations, 2, {
    discoveryMode: "deeper",
  });
  assert.equal(deeper[0]?.name, "Deeper Pick");
});

test("unknown discovery modes and seed sources that name object properties use the defaults", () => {
  const recommendations = [
    {
      id: "77777777-7777-7777-7777-777777777777",
      name: "Any Pick",
      matchedTags: ["shoegaze"],
      supportingSeeds: [{ artistName: "Slowdive", weight: 2 }],
      scoreSimilarity: 90,
      scoreTagAffinity: 20,
      scoreSeedCoverage: 10,
      scoreNovelty: 12,
      scorePopularityPenalty: 6,
      scoreTotal: 126,
      seedCount: 1,
      sourceType: "listenbrainz",
    },
  ];
  assert.deepEqual(
    rerankRecommendations(recommendations, 10, { discoveryMode: "constructor" }),
    rerankRecommendations(recommendations, 10, { discoveryMode: "balanced" }),
  );

  const seedWeight = (source: string) =>
    requireFixture(
      buildDiscoverySeedList({
        historyArtists: [{ artistName: "History Artist", source, playcount: 12 }],
      })[0],
    ).weight;
  assert.equal(seedWeight("constructor"), seedWeight("unknown-source"));
});

test("Discover widens the mix by feed position and returns to close matches between discoveries", () => {
  const picks = [
    { name: "Close", scoreSimilarity: 98, scoreNovelty: 4 },
    { name: "Adjacent", scoreSimilarity: 87, scoreNovelty: 18 },
    { name: "Unexpected", scoreSimilarity: 78, scoreNovelty: 26 },
  ];
  const firstAt = (position: number) =>
    serveRecommendations(picks, { feedPosition: position })[0]?.name;

  assert.equal(firstAt(0), "Close");
  assert.equal(firstAt(10), "Adjacent");
  assert.equal(firstAt(36), "Unexpected");
  assert.equal(firstAt(41), "Close");
  assert.equal(firstAt(42), "Unexpected");
  assert.equal(firstAt(500), "Unexpected");

  const pool = Array.from({ length: 45 }, (_, i) =>
    picks.map((pick) => ({ ...pick, name: pick.name + i })),
  ).flat();
  const feed = serveRecommendations(pool, { feedPosition: 0 });
  assert.equal(new Set(feed.map((artist) => artist.name)).size, pool.length);
  assert.match(requireFixture(feed[0]).name, /^Close/);
  assert.match(requireFixture(feed[10]).name, /^Adjacent/);
  assert.match(requireFixture(feed[36]).name, /^Unexpected/);
  assert.match(requireFixture(feed[41]).name, /^Close/);
});
