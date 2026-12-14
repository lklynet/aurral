import { test, beforeEach, afterAll } from "vite-plus/test";
import assert from "node:assert/strict";
import type { hc, InferResponseType } from "hono/client";
import type discoveryApp from "../../backend/routes/discovery/index.ts";
import { testClient } from "hono/testing";
import { signedInAs } from "../helpers/honoApp.ts";
import { testUser } from "../helpers/userFixtures.ts";
import {
  setupIsolatedBackend,
  cleanupIsolatedState,
  resetDatabase,
} from "../helpers/backendTestHarness.ts";

const [
  state,
  { db },
  { dbOps },
  persistedDiscovery,
  { getUserDiscovery },
  discovery,
  libraryStore,
  { api },
] = await setupIsolatedBackend(
  "user-discovery",
  () => import("../../backend/config/db-sqlite.ts"),
  () => import("../../backend/db/helpers/index.ts"),
  () => import("../../backend/services/discovery/persistence.ts"),
  () => import("../../backend/services/discovery/userDiscovery.ts"),
  () => import("../../backend/services/discovery/index.ts"),
  () => import("../../backend/services/libraryMediaStore.ts"),
  () => import("../../backend/routes/api.ts"),
);

type DiscoverBody = InferResponseType<
  ReturnType<typeof hc<typeof discoveryApp>>["discover"]["$get"],
  200
>;

beforeEach(() => {
  resetDatabase(db);
  dbOps.invalidateSettingsCache();
});
afterAll(() => cleanupIsolatedState(state));

test("cached discovery excludes library identities and paginates the remaining recommendations", async () => {
  db.prepare(`INSERT INTO library_artists (id, identity_key, mbid, name, metadata_json, created_at, updated_at)
    VALUES (41, 'provider-key', 'library-mbid', 'Library Artist', ?, 1, 1)`).run(
    JSON.stringify({ foreignArtistId: "provider-id" }),
  );
  dbOps.updateDiscoveryCache({
    recommendations: [
      { id: "41", name: "Canonical Alias" },
      { id: "library-mbid", name: "Mbid Alias" },
      { foreignArtistId: "provider-id", name: "Provider Alias" },
      { name: "library artist" },
      { id: "first", name: "First", scoreTotal: 10 },
      { id: "second", name: "Second", scoreTotal: 1 },
    ],
    globalTop: [{ name: "Library Artist" }, { name: "Global" }],
  });
  persistedDiscovery.reloadDiscoveryPersistedCache();
  const { body } = await getUserDiscovery(7, 1, 1);
  assert.equal(body.recommendationCount, 2);
  assert.deepEqual(
    body.recommendations.map((artist) => artist.name),
    ["Second"],
  );
  assert.deepEqual(
    body.globalTop.map((artist) => artist.name),
    ["Global"],
  );
  db.prepare("DELETE FROM library_artists").run();
  assert.equal((await getUserDiscovery(7, 0)).body.recommendationCount, 6);
});

test("cached discovery applies per-user blocks to recommendations and trending artists", async () => {
  dbOps.updateDiscoveryCache({
    recommendations: [{ name: "Allowed" }, { name: "Blocked" }],
    globalTop: [{ name: "Blocked" }],
  });
  persistedDiscovery.reloadDiscoveryPersistedCache();
  const block = discovery.addDiscoveryFeedback(7, {
    artistName: "Blocked",
    action: "block_artist",
  });
  const { body } = await getUserDiscovery(7, 0);
  assert.deepEqual(
    body.recommendations.map((artist) => artist.name),
    ["Allowed"],
  );
  assert.equal(body.globalTop.length, 0);
  assert.equal((await getUserDiscovery(8, 0)).body.globalTop.length, 1);
  discovery.removeDiscoveryFeedback(7, block.id);
  assert.equal((await getUserDiscovery(7, 0)).body.globalTop.length, 1);
});

test("cached discovery hides an artist once the library learns its MBID", async () => {
  const mbid = "00000000-0000-4000-8000-000000000041";
  libraryStore.upsertLibraryArtist({
    identityKey: libraryStore.buildFallbackIdentityKey("artist", "Artist X"),
    name: "Artist X",
  });
  db.prepare(`INSERT INTO library_artists (identity_key, name, created_at, updated_at)
    VALUES ('newest-write', 'Newest Write', 1, 9000000000000000)`).run();
  dbOps.updateDiscoveryCache({ recommendations: [{ id: mbid, name: "Artist X (alias)" }] });
  persistedDiscovery.reloadDiscoveryPersistedCache();
  assert.equal((await getUserDiscovery(7, 0)).body.recommendationCount, 1);

  libraryStore.upsertLibraryArtist({ identityKey: mbid, mbid, name: "Artist X" });
  assert.equal((await getUserDiscovery(7, 0)).body.recommendationCount, 0);
});

test("served picks say whether they came through another pick and when they were first seen", async () => {
  dbOps.updateDiscoveryCache({
    recommendations: [
      {
        id: "direct",
        name: "Direct",
        discoveryDepth: 1,
        firstDiscoveredAt: "2026-10-01T00:00:00.000Z",
      },
      { id: "bridged", name: "Bridged", discoveryDepth: 2 },
    ],
  });
  persistedDiscovery.reloadDiscoveryPersistedCache();
  const response = await signedInAs(testUser(7)).route("/", api).request("/discover");
  const body: DiscoverBody = await response.json();
  assert.deepEqual(
    Object.fromEntries(
      body.recommendations.map((artist) => [
        artist.name,
        [artist.discoveryDepth, artist.firstDiscoveredAt],
      ]),
    ),
    { Direct: [1, "2026-10-01T00:00:00.000Z"], Bridged: [2, null] },
  );
});

test("discovery for the API key, which has no user account, queues no listening history refresh", () => {
  const refreshJobs = () =>
    db
      .prepare<[], { queue: string }>(
        "SELECT queue FROM jobs WHERE queue = 'discovery-user-refresh'",
      )
      .all();
  getUserDiscovery(8, 0);
  assert.equal(refreshJobs().length, 1);
  db.prepare("DELETE FROM jobs").run();
  getUserDiscovery(-1, 0);
  assert.deepEqual(refreshJobs(), []);
});

test("each user keeps their own discovery mode", async () => {
  const preferencesOf = (id: number) =>
    testClient(signedInAs(testUser(id)).route("/", api)).discover.preferences;

  const saved = await preferencesOf(1).$post({ json: { discoveryMode: "deeper" } });
  assert.equal(saved.status, 200);

  assert.deepEqual(await (await preferencesOf(1).$get()).json(), { discoveryMode: "deeper" });
  assert.equal((await (await preferencesOf(2).$get()).json()).discoveryMode, "balanced");
  assert.equal(discovery.getDiscoveryMode(1), "deeper");
});

test("GET /api/discover/home bundles discovery, status, feedback, layout, library rails, and lookup", async () => {
  const userId = 9;
  const inLibMbid = "91111111-1111-4111-8111-111111111111";
  const missingMbid = "92222222-2222-4222-8222-222222222222";
  dbOps.updateDiscoveryCache({
    recommendations: [
      { id: inLibMbid, name: "Owned Artist", discoveryDepth: 1 },
      { id: missingMbid, name: "New Artist", discoveryDepth: 1 },
    ],
    topGenres: ["Ambient"],
  });
  persistedDiscovery.reloadDiscoveryPersistedCache();
  db.prepare(
    "INSERT OR REPLACE INTO library_artists (identity_key, mbid, name, created_at, updated_at) VALUES (?, ?, ?, 1, 1)",
  ).run(`mbid:${inLibMbid}`, inLibMbid, "Owned Artist");

  try {
    const unauthed = await api.request("/discover/home");
    assert.equal(unauthed.status, 401);

    const response = await signedInAs(testUser(userId)).route("/", api).request("/discover/home");
    assert.equal(response.status, 200);
    const body = (await response.json()) as {
      discover: { recommendations: { id: string; name: string }[]; topGenres: string[] };
      status: { isUpdating: boolean };
      feedback: unknown[];
      layout: unknown;
      recentlyAdded: unknown[];
      recentReleases: unknown[];
      libraryLookup: Record<string, boolean>;
    };
    assert.deepEqual(
      body.discover.recommendations.map((artist) => artist.name),
      ["New Artist"],
    );
    assert.deepEqual(body.discover.topGenres, ["Ambient"]);
    assert.equal(typeof body.status.isUpdating, "boolean");
    assert.equal(Array.isArray(body.feedback), true);
    assert.equal(Array.isArray(body.recentlyAdded), true);
    assert.equal(Array.isArray(body.recentReleases), true);
    assert.equal(body.libraryLookup[missingMbid], false);
  } finally {
    db.prepare("DELETE FROM library_artists WHERE mbid = ?").run(inLibMbid);
  }
});

test("Discover pages share one progression even with a saved legacy mode", async () => {
  const recommendations = Array.from({ length: 45 }, (_, i) => [
    { name: "Close " + i, scoreSimilarity: 98, scoreNovelty: 4 },
    { name: "Unexpected " + i, scoreSimilarity: 78, scoreNovelty: 26 },
  ]).flat();
  dbOps.updateDiscoveryCache({ recommendations });
  persistedDiscovery.reloadDiscoveryPersistedCache();
  const read = async (id: number, query = "") => {
    const result = await signedInAs(testUser(id))
      .route("/", api)
      .request("/discover" + query);
    const payload: DiscoverBody = await result.json();
    return payload.recommendations.map((entry) => entry.name);
  };
  discovery.setDiscoveryMode(16, "deeper");
  discovery.setDiscoveryMode(17, "safer");
  const feed = await read(16);
  assert.match(feed[0] ?? "", /^Close/);
  assert.match(feed[36] ?? "", /^Unexpected/);
  assert.deepEqual(await read(17), feed);
  assert.deepEqual(await read(16, "?offset=36&limit=6"), feed.slice(36, 42));
  assert.match(getUserDiscovery(16, 1).body.recommendations[0]?.name ?? "", /^Unexpected/);
});
