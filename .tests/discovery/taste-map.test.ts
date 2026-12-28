import { stat, writeFile, utimes } from "node:fs/promises";
import { join } from "node:path";
import assert from "node:assert/strict";
import { afterAll, beforeEach, test } from "vite-plus/test";
import {
  parseTasteMap,
  recommendFromTasteMap,
  tasteWeight,
  type TasteArtist,
} from "../../lib/tasteMap.ts";
import { buildArtistMatchKeySet } from "../../lib/artistMatch.ts";
import {
  cleanupIsolatedState,
  resetDatabase,
  setupIsolatedBackend,
} from "../helpers/backendTestHarness.ts";
import { tasteMapFile } from "../helpers/tasteMap.ts";

const [
  isolatedState,
  { db },
  { dbOps, userOps },
  discovery,
  { getUserDiscovery },
  playEvents,
  { getTasteMap },
] = await setupIsolatedBackend(
  "taste-map",
  () => import("../../backend/config/db-sqlite.ts"),
  () => import("../../backend/db/helpers/index.ts"),
  () => import("../../backend/services/discovery/index.ts"),
  () => import("../../backend/services/discovery/userDiscovery.ts"),
  () => import("../../backend/services/playEventService.ts"),
  () => import("../../backend/services/discovery/tasteMap.ts"),
);

const mbid = (index: number) => `00000000-0000-4000-8000-${String(index).padStart(12, "0")}`;
const artist = (index: number, name: string, at: number[], genres: string[] = []) => ({
  mbid: mbid(index),
  name,
  at,
  genres,
});
const FILE = tasteMapFile([
  artist(1, "Metal Played", [100, 0], ["Heavy-Metal"]),
  artist(2, "Jazz Played", [0, 100], ["Jazz"]),
  artist(3, "Metal Close", [90, 5], ["Heavy-Metal"]),
  artist(4, "Jazz Close", [5, 90], ["Jazz"]),
  artist(5, "Metal Further", [60, 0], ["Heavy-Metal"]),
  artist(6, "Unrelated", [-50, -50]),
]);
const map = parseTasteMap(FILE);
const played = (name: string, weight: number, id: string | null = null): TasteArtist => ({
  artistName: name,
  mbid: id,
  source: "local",
  weight,
});
const recommend = (artists: TasteArtist[], excluded = artists) =>
  recommendFromTasteMap(map, artists, {
    excludedKeys: buildArtistMatchKeySet(excluded),
    topGenres: ["jazz"],
    limit: 10,
  });
const names = (picks: { name?: string }[] | null) => picks?.map(({ name }) => name);

test("picks sit closest to what someone plays most and say which artists led there", () => {
  const picks = recommend([played("Metal Played", 1), played("jazz played", 3)]);
  assert.deepEqual(names(picks), ["Jazz Close", "Metal Close", "Metal Further"]);
  const [jazz, metal] = picks ?? [];
  assert.deepEqual(jazz?.sourceArtists, ["jazz played", "Metal Played"]);
  assert.deepEqual(jazz?.matchedTags, ["jazz"]);
  assert.deepEqual(metal?.sourceArtists?.[0], "Metal Played");
  assert.deepEqual(metal?.tags, ["heavy metal"]);
});

test("recent plays outweigh older ones", () => {
  assert.ok(tasteWeight(20, 20) > tasteWeight(2000));
});

test("an artist played once isn't suggested for being closest to themselves", () => {
  const picks = recommend(
    [played("Metal Played", 2), played("Metal Further", 1)],
    [played("Metal Played", 2)],
  );
  assert.deepEqual(names(picks)?.[0], "Metal Close");
});

test("an artist already tried makes room for a close match nobody has played", () => {
  const picks = recommend(
    [played("Metal Played", 9), played("Metal Close", 0.1)],
    [played("Metal Played", 9)],
  );
  assert.deepEqual(names(picks), ["Metal Further", "Metal Close", "Jazz Close", "Jazz Played"]);
});

test("a map that knows too little of someone's listening makes no picks", () => {
  assert.equal(recommend([played("Local Band", 5), played("Metal Played", 1)]), null);
  assert.equal(recommend([played("Metal Played", 1, mbid(99))]), null);
  assert.equal(recommend([]), null);
});

test("a map with missing rows is rejected", () => {
  assert.throws(() => parseTasteMap({ ...FILE, names: FILE.names.slice(1) }));
  assert.throws(() => parseTasteMap({ ...FILE, version: 2 }));
});

const originalFetch = globalThis.fetch;
const requests: { etag: string | null }[] = [];
let respond: () => Response = () => new Response("{}", { status: 404 });
const published = () => new Response(JSON.stringify(FILE), { headers: { etag: '"one"' } });

beforeEach(() => {
  resetDatabase(db);
  dbOps.invalidateSettingsCache();
  requests.length = 0;
  globalThis.fetch = async (input, init) => {
    const { pathname } = new URL(String(input));
    if (!pathname.endsWith("/v1/taste-map")) return new Response("{}", { status: 404 });
    requests.push({ etag: new Headers(init?.headers).get("if-none-match") });
    return respond();
  };
});

afterAll(async () => {
  globalThis.fetch = originalFetch;
  await cleanupIsolatedState(isolatedState);
});

const useMirror = (name: string) => {
  process.env.METADATA_BASE_URL = `https://${name}.example`;
};
const storedMap = join(isolatedState.dataDir, "taste-map.json");

test("the map downloads once, then only checks for a newer one after a week", async () => {
  respond = published;
  useMirror("first");
  assert.equal((await getTasteMap())?.names.length, 6);
  useMirror("elsewhere");
  respond = () => new Response("{}", { status: 503 });
  assert.equal(await getTasteMap(), null);
  requests.length = 0;

  useMirror("first");
  assert.equal((await getTasteMap())?.names.length, 6);
  assert.deepEqual(requests, []);

  const old = new Date(Date.now() - 8 * 24 * 60 * 60 * 1000);
  await utimes(storedMap, old, old);
  useMirror("elsewhere");
  await getTasteMap();
  useMirror("first");
  respond = () => new Response(null, { status: 304 });
  assert.equal((await getTasteMap())?.names.length, 6);
  assert.deepEqual(requests, [{ etag: '"one"' }]);
  assert.ok((await stat(storedMap)).mtimeMs > old.getTime());
});

test("a damaged map is dropped", async () => {
  useMirror("damaged");
  await writeFile(
    storedMap,
    `${JSON.stringify({ url: "https://damaged.example/v1/taste-map", etag: null })}\n{"version":1}`,
  );
  assert.equal(await getTasteMap(), null);
  await assert.rejects(stat(storedMap));
});

test("a refresh recommends from the map without asking for similar artists", async () => {
  respond = published;
  useMirror("refresh");
  const user = userOps.createUser("listener", "hash");
  assert.ok(user);
  for (let index = 0; index < 5; index += 1) {
    playEvents.recordPlayEvent(user.id, {
      trackId: `track:${index}`,
      title: `Song ${index}`,
      artist: "Metal Played",
      playedAt: Date.now() - index * 1000,
      source: "native-player",
    });
  }
  discovery.addDiscoveryFeedback(user.id, {
    artistId: mbid(5),
    artistName: "Metal Further",
    action: "block_artist",
  });
  await discovery.updateUserDiscoveryCache(user.id);
  const { body } = getUserDiscovery(user.id, 0);
  assert.deepEqual(names(body.recommendations), ["Metal Close", "Jazz Close"]);
  assert.deepEqual(names(body.basedOn), ["Metal Played"]);
});

test("without any plays, the whole Library shapes the picks and stays out of them", async () => {
  respond = published;
  useMirror("library");
  const insert = db.prepare(
    "INSERT INTO library_artists (identity_key, mbid, name, created_at, updated_at) VALUES (?, ?, ?, 1, 1)",
  );
  for (const owned of [
    { name: "Jazz Played", mbid: mbid(2) },
    { name: "Metal Further", mbid: mbid(5) },
  ])
    insert.run(owned.name, owned.mbid, owned.name);
  const user = userOps.createUser("collector", "hash");
  assert.ok(user);
  await discovery.updateUserDiscoveryCache(user.id);
  const picks = names(getUserDiscovery(user.id, 0).body.recommendations);
  assert.deepEqual(picks, ["Jazz Close", "Metal Played", "Metal Close"]);
});
