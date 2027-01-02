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
  { getRecentListeningArtists },
] = await setupIsolatedBackend(
  "user-discovery",
  () => import("../../backend/config/db-sqlite.ts"),
  () => import("../../backend/db/helpers/index.ts"),
  () => import("../../backend/services/discovery/persistence.ts"),
  () => import("../../backend/services/discovery/userDiscovery.ts"),
  () => import("../../backend/services/discovery/index.ts"),
  () => import("../../backend/services/libraryMediaStore.ts"),
  () => import("../../backend/routes/api.ts"),
  () => import("../../backend/services/flows/flowTemplates.ts"),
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

test("Listening History uses the current user's discovery seeds and the same global fallback", () => {
  dbOps.updateDiscoveryCache({
    basedOn: [
      { name: "Starter Artist", source: "charts" },
      { name: "Global Artist", source: "lastfm" },
    ],
  });
  persistedDiscovery.reloadDiscoveryPersistedCache();
  assert.deepEqual(getRecentListeningArtists(7), ["Global Artist"]);
  dbOps.updateDiscoveryCache(
    {
      recommendations: [],
      basedOn: [
        { name: "Starter Artist", source: "charts" },
        { name: "Library Artist", source: "library" },
        { name: "Imported Artist", source: "spotify" },
        { name: "IMPORTED ARTIST", source: "lastfm" },
        { artistName: "Recent Artist", source: "lastfm" },
      ],
    },
    "user:7",
  );
  assert.deepEqual(getRecentListeningArtists(7), ["Imported Artist", "Recent Artist"]);
  assert.deepEqual(getRecentListeningArtists(8), ["Global Artist"]);
});

test("cached discovery keeps library artists, excludes artists the listener already knows, and paginates", async () => {
  const knownMbid = "00000000-0000-4000-8000-000000000041";
  const favMbid = "00000000-0000-4000-8000-000000000042";
  const namesakeMbid = "00000000-0000-4000-8000-000000000043";
  db.prepare(
    `INSERT INTO users (id, username, password_hash) VALUES (7, 'u7', 'h'), (8, 'u8', 'h')`,
  ).run();
  db.prepare(`INSERT INTO library_artists (id, identity_key, mbid, name, metadata_json, created_at, updated_at)
    VALUES (41, 'provider-key', 'library-mbid', 'Library Artist', ?, 1, 1)`).run(
    JSON.stringify({ foreignArtistId: "provider-id" }),
  );
  const insertPlay = db.prepare(
    `INSERT INTO play_events (user_id, track_id, title, artist, artist_mbid, played_at, source, created_at)
     VALUES (?, ?, ?, ?, ?, ?, 'native-player', 1)`,
  );
  for (let i = 0; i < 3; i += 1) {
    insertPlay.run(7, `known:${i}`, `Track ${i}`, "Played Often", knownMbid, 1000 + i);
  }
  insertPlay.run(7, "casual:1", "Track 1", "Casual Play", null, 2000);
  insertPlay.run(7, "casual:2", "Track 2", "Casual Play", null, 2001);
  db.prepare(
    `INSERT INTO subsonic_stars (user_id, entity_kind, entity_key, catalog_json, created_at)
     VALUES (7, 'artist', ?, ?, 1)`,
  ).run(`artist:${favMbid}`, JSON.stringify({ id: favMbid, name: "Starred Artist" }));
  db.prepare(
    `INSERT INTO spotify_import_artists (user_id, artist, plays, score, liked_tracks, followed, imported_at)
     VALUES (7, 'Imported Favorite', 5, 5, 0, 0, 1)`,
  ).run();

  dbOps.updateDiscoveryCache({
    recommendations: [
      { id: knownMbid, name: "Played Often", scoreTotal: 100 },
      { id: favMbid, name: "Starred Artist", scoreTotal: 90 },
      { name: "imported favorite", scoreTotal: 80 },
      { id: namesakeMbid, name: "Played Often", scoreTotal: 70 },
      { id: "library-mbid", name: "Library Artist", scoreTotal: 60 },
      { id: "casual", name: "Casual Play", scoreTotal: 50 },
      { id: "second", name: "Second", scoreTotal: 1 },
    ],
    globalTop: [{ name: "Library Artist" }, { name: "Played Often" }],
  });
  persistedDiscovery.reloadDiscoveryPersistedCache();

  const { body } = await getUserDiscovery(7, 2, 1);
  assert.equal(body.recommendationCount, 4);
  assert.deepEqual(
    body.recommendations.map((artist) => artist.name),
    ["Library Artist", "Casual Play"],
  );
  assert.deepEqual(
    body.globalTop.map((artist) => artist.name),
    ["Library Artist", "Played Often"],
  );

  assert.equal((await getUserDiscovery(8, 0)).body.recommendationCount, 7);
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

test("cached discovery keeps an artist added to the library, and hides it once the user stars it", async () => {
  const mbid = "00000000-0000-4000-8000-000000000041";
  db.prepare(
    `INSERT INTO users (id, username, password_hash) VALUES (7, 'u7', 'h'), (8, 'u8', 'h')`,
  ).run();
  libraryStore.upsertLibraryArtist({
    identityKey: mbid,
    mbid,
    name: "Artist X",
  });
  dbOps.updateDiscoveryCache({ recommendations: [{ id: mbid, name: "Artist X" }] });
  persistedDiscovery.reloadDiscoveryPersistedCache();
  assert.equal((await getUserDiscovery(7, 0)).body.recommendationCount, 1);

  db.prepare(
    `INSERT INTO subsonic_stars (user_id, entity_kind, entity_key, created_at)
     VALUES (7, 'artist', ?, 1)`,
  ).run(mbid);
  assert.equal((await getUserDiscovery(7, 0)).body.recommendationCount, 0);
  assert.equal((await getUserDiscovery(8, 0)).body.recommendationCount, 1);

  db.prepare("DELETE FROM subsonic_stars WHERE user_id = 7").run();
  assert.equal((await getUserDiscovery(7, 0)).body.recommendationCount, 1);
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
  const artist = libraryStore.upsertLibraryArtist({
    identityKey: `mbid:${inLibMbid}`,
    mbid: inLibMbid,
    name: "Owned Artist",
  });
  const album = libraryStore.upsertLibraryAlbum({
    identityKey: "album:owned",
    artistId: artist.id,
    title: "Owned Album",
  });
  const track = libraryStore.upsertLibraryTrack({
    identityKey: "track:owned",
    title: "Owned Track",
    artistName: "Owned Artist",
  });
  libraryStore.linkLibraryAlbumTrack({ albumId: album.id, trackId: track.id, trackNumber: 1 });
  libraryStore.upsertLibraryMediaFile({
    trackId: track.id,
    albumId: album.id,
    source: "aurral",
    path: "/music/owned.flac",
    format: "flac",
  });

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
    assert.deepEqual(body.discover.recommendations.map((artist) => artist.name).sort(), [
      "New Artist",
      "Owned Artist",
    ]);
    assert.deepEqual(body.discover.topGenres, ["Ambient"]);
    assert.equal(typeof body.status.isUpdating, "boolean");
    assert.equal(Array.isArray(body.feedback), true);
    assert.equal(Array.isArray(body.recentlyAdded), true);
    assert.equal(Array.isArray(body.recentReleases), true);
    assert.equal(body.libraryLookup[inLibMbid], true);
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
