import { test, afterAll } from "vite-plus/test";
import assert from "node:assert/strict";
import { setupIsolatedBackend, cleanupIsolatedState } from "../helpers/backendTestHarness.ts";
import { createDiscoveryArtistBatcher } from "../helpers/discoveryFixtures.ts";
import { requireFixture } from "../playlists/fixtures.ts";

const [isolatedState, recommendationPipeline, discoveryIndex] = await setupIsolatedBackend(
  "discovery-recommendation-pool",
  () => import("../../backend/services/discovery/recommendationPipeline.ts"),
  () => import("../../backend/services/discovery/index.ts"),
);

const { mergeRetainedRecommendationPool, serveRecommendations } = recommendationPipeline;
const {
  DISCOVERY_RECOMMENDATIONS_PER_REFRESH,
  getDiscoveryRecommendationPoolLimit,
  rerankCachedRecommendations,
} = discoveryIndex;

afterAll(async () => {
  await cleanupIsolatedState(isolatedState);
});

const PER_REFRESH = DISCOVERY_RECOMMENDATIONS_PER_REFRESH;
const POOL_LIMIT = getDiscoveryRecommendationPoolLimit();

const artists = createDiscoveryArtistBatcher();

type RecommendationPool = ReturnType<typeof mergeRetainedRecommendationPool>;

function simulatePhase({
  existingRecommendations = [],
  candidateCount = PER_REFRESH * 2,
  baseScore = 200,
  prefix = "artist",
  runStartedAt = new Date().toISOString(),
}: {
  existingRecommendations?: RecommendationPool;
  candidateCount?: number;
  baseScore?: number;
  prefix?: string;
  runStartedAt?: string;
} = {}) {
  const candidates = artists.makeBatch(candidateCount, baseScore, prefix);
  const freshRecommendations = rerankCachedRecommendations({
    recommendations: candidates,
    discoveryMode: "balanced",
    limit: PER_REFRESH,
  });
  return mergeRetainedRecommendationPool({
    freshRecommendations,
    existingRecommendations,
    limit: POOL_LIMIT,
    runStartedAt,
    discoveryMode: "balanced",
  });
}

test("two-phase refresh grows pool from initial hydration through enrichment", () => {
  artists.reset();
  const runStartedAt = "2026-06-18T00:00:00.000Z";
  const phaseOnePool = simulatePhase({
    existingRecommendations: [],
    candidateCount: PER_REFRESH + 40,
    baseScore: 220,
    prefix: "phase1",
    runStartedAt,
  });
  assert.equal(phaseOnePool.length, PER_REFRESH);
  assert.equal(
    phaseOnePool.every((item) => item.recommendationPoolState === "fresh"),
    true,
  );

  const phaseTwoPool = simulatePhase({
    existingRecommendations: phaseOnePool,
    candidateCount: PER_REFRESH + 40,
    baseScore: 210,
    prefix: "phase2",
    runStartedAt: "2026-06-18T01:00:00.000Z",
  });
  assert.equal(phaseTwoPool.length, PER_REFRESH * 2);
  assert.equal(
    phaseTwoPool.filter((item) => item.recommendationPoolState === "fresh").length,
    PER_REFRESH,
  );
  assert.equal(
    phaseTwoPool.filter((item) => item.recommendationPoolState === "retained").length,
    PER_REFRESH,
  );
  assert.equal(
    phaseTwoPool.some((item) => item.name?.startsWith("phase1-")),
    true,
  );
  assert.equal(
    phaseTwoPool.some((item) => item.name?.startsWith("phase2-")),
    true,
  );
});

test("repeated refreshes build the pool to the 500 cap", () => {
  artists.reset();
  let pool: RecommendationPool = [];
  for (let cycle = 0; cycle < 4; cycle += 1) {
    pool = simulatePhase({
      existingRecommendations: pool,
      candidateCount: PER_REFRESH + 20,
      baseScore: 300 - cycle * 10,
      prefix: `cycle-${cycle}`,
      runStartedAt: `2026-06-${10 + cycle}T00:00:00.000Z`,
    });
  }

  const oldestRemaining = pool.filter((item) => item.name?.startsWith("cycle-0-")).length;
  const newestRemaining = pool.filter((item) => item.name?.startsWith("cycle-3-")).length;

  assert.equal(pool.length, POOL_LIMIT);
  assert.ok(oldestRemaining > 0);
  assert.ok(oldestRemaining < PER_REFRESH);
  assert.ok(newestRemaining > 0);
});

test("a refreshed artist keeps its discovery date and uses only current taste evidence", () => {
  const identity = "721e433a-92ba-4f29-b998-58aed8a5ae54";
  const firstDiscoveredAt = "2026-06-10T00:00:00.000Z";
  const runStartedAt = "2026-06-18T00:00:00.000Z";
  const [artist] = createDiscoveryArtistBatcher().makeBatch(1, 200, "artist");
  const candidate = { ...requireFixture(artist), id: identity, name: "Candidate" };
  const existing = {
    ...candidate,
    firstDiscoveredAt,
    score: 400,
    scoreTotal: 400,
    scoreSimilarity: 378,
    sourceArtists: ["Old favorite"],
    supportingSeeds: [{ artistName: "Old favorite", weight: 4 }],
  };
  const refreshed = {
    ...candidate,
    score: 110,
    scoreTotal: 110,
    scoreSimilarity: 70,
    sourceArtists: ["Current favorite"],
    supportingSeeds: [{ artistName: "Current favorite", weight: 1 }],
  };
  const [result] = mergeRetainedRecommendationPool({
    existingRecommendations: [existing],
    freshRecommendations: [refreshed],
    runStartedAt,
  });
  assert.equal(result?.firstDiscoveredAt, firstDiscoveredAt);
  assert.equal(result?.lastRecommendedAt, runStartedAt);
  const [unretained] = mergeRetainedRecommendationPool({
    freshRecommendations: [refreshed],
    runStartedAt,
  });
  assert.equal(result?.scoreTotal, requireFixture(unretained).scoreTotal);
  assert.equal(result?.scoreSimilarity, 70);
  assert.deepEqual(result?.sourceArtists, ["Current favorite"]);
  assert.deepEqual(
    result?.supportingSeeds.map((seed) => seed.artistName),
    ["Current favorite"],
  );
});

test("rotation drops lowest retained artists when fresh batch arrives", () => {
  artists.reset();
  const weakRetained = artists.makeBatch(POOL_LIMIT, 40, "weak");
  const freshBatch = artists.makeBatch(PER_REFRESH, 250, "fresh");
  const freshRecommendations = rerankCachedRecommendations({
    recommendations: freshBatch,
    discoveryMode: "balanced",
    limit: PER_REFRESH,
  });

  const rotated = mergeRetainedRecommendationPool({
    freshRecommendations,
    existingRecommendations: weakRetained,
    limit: POOL_LIMIT,
    runStartedAt: "2026-06-18T12:00:00.000Z",
    discoveryMode: "balanced",
  });

  assert.equal(rotated.length, POOL_LIMIT);
  assert.equal(rotated.filter((item) => item.name?.startsWith("fresh-")).length, PER_REFRESH);
  assert.equal(
    rotated.filter((item) => item.name?.startsWith("weak-")).length,
    POOL_LIMIT - PER_REFRESH,
  );
  assert.equal(
    rotated.some((item) => item.name === `weak-${POOL_LIMIT - 1}`),
    false,
  );
  assert.equal(
    rotated.some((item) => item.name === "weak-0"),
    true,
  );
});

test("only recommendations from the same personal or Library pool carry over", () => {
  const { canRetainRecommendations } = recommendationPipeline;
  const plays = [{ source: "local" }];
  const library = [{ source: "library" }];
  const charts = [{ source: "charts" }];

  assert.ok(canRetainRecommendations([{ source: "spotify" }, { source: "favorites" }], plays));
  assert.ok(canRetainRecommendations(library, library));
  assert.ok(!canRetainRecommendations(plays, library));
  assert.ok(!canRetainRecommendations(charts, charts));
  assert.ok(!canRetainRecommendations([...plays, ...charts], plays));
  assert.ok(!canRetainRecommendations([...plays, ...library], plays));
});

test("serveRecommendations ranks less-like artists lower and hides only exact blocks", () => {
  const storedPool = artists.makeBatch(5, 180, "stored");
  const hidden = requireFixture(storedPool[2]);
  const unchanged = serveRecommendations(storedPool);
  const lessLike = serveRecommendations(storedPool, {
    feedback: [{ artistId: hidden.id, action: "less_like_this" }],
  });

  assert.deepEqual(
    lessLike.map((item) => item.name).sort(),
    storedPool.map((item) => item.name).sort(),
  );
  assert.ok(
    lessLike.findIndex((item) => item.id === hidden.id) >
      unchanged.findIndex((item) => item.id === hidden.id),
  );

  const filtered = serveRecommendations(storedPool, {
    feedback: [{ artistId: hidden.id, action: "block_artist" }],
  });

  assert.equal(filtered.length, 4);
  assert.deepEqual(
    filtered.map((item) => item.name),
    storedPool.filter((item) => item.id !== hidden.id).map((item) => item.name),
  );
});

test("rerankCachedRecommendations still trims refresh batches to the per-refresh limit", () => {
  artists.reset();
  const storedPool = artists.makeBatch(350, 180, "stored");
  const servedWithRefreshLimit = rerankCachedRecommendations({
    recommendations: storedPool,
    discoveryMode: "balanced",
  });
  const servedWithPoolLimit = rerankCachedRecommendations({
    recommendations: storedPool,
    discoveryMode: "balanced",
    limit: POOL_LIMIT,
  });

  assert.equal(servedWithRefreshLimit.length, PER_REFRESH);
  assert.equal(servedWithPoolLimit.length, 350);
});

test("enrichment marks returning artists as fresh while preserving firstDiscoveredAt", () => {
  artists.reset();
  const runStartedAt = "2026-06-18T00:00:00.000Z";
  const initialPool = simulatePhase({
    existingRecommendations: [],
    candidateCount: PER_REFRESH,
    baseScore: 200,
    prefix: "seed",
    runStartedAt,
  });
  const returningArtist = requireFixture(initialPool[0]);
  const enrichedCandidate = {
    ...returningArtist,
    scoreTotal: returningArtist.scoreTotal + 25,
    scoreSimilarity: (returningArtist.scoreSimilarity ?? 0) + 25,
    matchedTags: ["indie", "shoegaze"],
  };
  const enrichmentFresh = rerankCachedRecommendations({
    recommendations: [enrichedCandidate, ...artists.makeBatch(PER_REFRESH - 1, 190, "enriched")],
    discoveryMode: "balanced",
    limit: PER_REFRESH,
  });
  const enrichedPool = mergeRetainedRecommendationPool({
    freshRecommendations: enrichmentFresh,
    existingRecommendations: initialPool,
    limit: POOL_LIMIT,
    runStartedAt: "2026-06-18T01:00:00.000Z",
    discoveryMode: "balanced",
  });
  const updatedReturning = enrichedPool.find((item) => item.id === returningArtist.id);

  assert.ok(updatedReturning);
  assert.equal(
    updatedReturning.firstDiscoveredAt,
    returningArtist.firstDiscoveredAt || runStartedAt,
  );
  assert.equal(updatedReturning.lastRecommendedAt, "2026-06-18T01:00:00.000Z");
  assert.equal(updatedReturning.recommendationPoolState, "fresh");
});
