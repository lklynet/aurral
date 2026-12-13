import "../helpers/unpacedMetadata.ts";
import { test, beforeAll, afterAll } from "vite-plus/test";
import assert from "node:assert/strict";
import {
  cleanupIsolatedState,
  resetDatabase,
  setupIsolatedBackend,
} from "../helpers/backendTestHarness.ts";

const [
  isolatedState,
  { db },
  { dbOps, userOps },
  { selectDiscoverySeeds, STARTER_SEED_SOURCE },
  discovery,
  { getUserDiscovery },
] = await setupIsolatedBackend(
  "starter-seeds",
  () => import("../../backend/config/db-sqlite.ts"),
  () => import("../../backend/db/helpers/index.ts"),
  () => import("../../backend/services/discovery/recommendationPipeline.ts"),
  () => import("../../backend/services/discovery/index.ts"),
  () => import("../../backend/services/discovery/userDiscovery.ts"),
);

const artists = (prefix: string, count: number) =>
  Array.from({ length: count }, (_, index) => ({ artistName: `${prefix} ${index}` }));

const starterNames = (seeds: ReturnType<typeof selectDiscoverySeeds>) =>
  seeds.filter((seed) => seed.source === STARTER_SEED_SOURCE).map((seed) => seed.artistName);

test("charts are only used when neither personal artists nor the Library can seed Discover", () => {
  const getStarterArtists = () => artists("Chart", 40);
  const excludedKeys = new Set(["name:chart 0", "name:blocked"]);
  const blocked = { artistName: "Blocked" };
  const starters = selectDiscoverySeeds({
    historyArtists: [blocked],
    getLibraryArtists: () => [blocked],
    getStarterArtists,
    excludedKeys,
  });
  assert.equal(starterNames(starters).length, 24);
  assert.ok(!starterNames(starters).includes("Chart 0"));

  const getLibraryArtists = () => artists("Library", 2);
  const library = selectDiscoverySeeds({ getLibraryArtists, getStarterArtists });
  assert.deepEqual(
    library.map((seed) => seed.artistName),
    ["Library 0", "Library 1"],
  );

  const likedArtists = artists("Picked", 12);
  const picked = selectDiscoverySeeds({ likedArtists, getLibraryArtists, getStarterArtists });
  assert.equal(picked.length, likedArtists.length);

  const historyArtists = [{ artistName: "Played", source: "local" }];
  const personal = selectDiscoverySeeds({ historyArtists, getLibraryArtists, getStarterArtists });
  assert.deepEqual(
    personal.map((seed) => seed.artistName),
    ["Played"],
  );
});

const similarMbids = new Map(
  ["Chart Star", "Jazz Lead", "Jazz Second"].map((name, index) => [
    name,
    `00000000-0000-4000-8000-00000000000${index + 1}`,
  ]),
);
const originalFetch = globalThis.fetch;

beforeAll(() => {
  resetDatabase(db);
  dbOps.invalidateSettingsCache();
  const seedNames = [...similarMbids.keys()];
  globalThis.fetch = async (input) => {
    const url = new URL(String(input));
    const related = /^\/artist\/(\d+)\/related$/.exec(url.pathname);
    const seed = seedNames[Number(related?.[1]) - 1];
    const query = url.searchParams.get("q") ?? "";
    const body =
      url.hostname === "api.deezer.com" && url.pathname === "/search/artist"
        ? {
            data: [
              {
                id: seedNames.indexOf(url.searchParams.get("q") ?? "") + 1,
                name: url.searchParams.get("q"),
              },
            ],
          }
        : url.hostname === "api.deezer.com" && seed
          ? { data: [{ id: 100, name: `Like ${seed}` }] }
          : url.hostname === "data.aurral.org" &&
              url.pathname === "/v1/search/artist" &&
              query.startsWith("Like ")
            ? { artists: [{ id: similarMbids.get(query.slice(5)), name: query }] }
            : url.hostname === "data.aurral.org"
              ? null
              : {};
    return new Response(JSON.stringify(body ?? {}), {
      status: body === null ? 404 : 200,
      headers: { "content-type": "application/json" },
    });
  };
  const saveChart = db.prepare(
    "INSERT INTO trending_charts (chart, region, updated_at, data) VALUES (?, 'US', 1, ?)",
  );
  saveChart.run(
    "artists",
    JSON.stringify({
      items: [{ key: "1", name: "Chart Star", imageUrl: null, fans: null, mbid: null }],
    }),
  );
  saveChart.run(
    "genre:129",
    JSON.stringify({
      name: "Jazz",
      items: ["Jazz Lead", "Jazz Lead", "Jazz Second"].map((artistName, index) => ({
        key: String(index),
        trackName: `Song ${index}`,
        artistName,
        albumName: null,
        deezerAlbumId: null,
        durationMs: null,
        artworkUrl: null,
        largeArtworkUrl: null,
        preview_url: null,
      })),
    }),
  );
});

afterAll(async () => {
  globalThis.fetch = originalFetch;
  await cleanupIsolatedState(isolatedState);
});

test("a new user with no music or history gets recommendations from current charts", async () => {
  const user = userOps.createUser("newcomer", "hash");
  assert.ok(user);

  await discovery.updateUserDiscoveryCache(user.id);

  const { body } = getUserDiscovery(user.id, 0);
  assert.deepEqual(body.recommendations.map((artist) => artist.name).sort(), [
    "Like Chart Star",
    "Like Jazz Lead",
    "Like Jazz Second",
  ]);
  assert.deepEqual(body.basedOn, []);
});
