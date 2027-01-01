import { stat, writeFile, utimes } from "node:fs/promises";
import { join } from "node:path";
import assert from "node:assert/strict";
import * as v from "valibot";
import { afterAll, beforeEach, test, vi } from "vite-plus/test";
import {
  discoveryWeights,
  parseTasteMap,
  recommendFromTasteMap,
  songFitFromTasteMap,
  tasteWeight,
  type TasteArtist,
} from "../../lib/tasteMap.ts";
import { seededRandom } from "../../lib/shuffle.ts";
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
  { rankSongs },
  { buildDiscoveryPlaylists, getDiscoveryPlaylist },
  { flowTrackSource },
  { enqueueUserDiscoveryRefreshes },
  { discoveryUserRefreshQueue, discoveryPlaylistQueue },
  { discoveryUserRefreshSchema },
] = await setupIsolatedBackend(
  "taste-map",
  () => import("../../backend/config/db-sqlite.ts"),
  () => import("../../backend/db/helpers/index.ts"),
  () => import("../../backend/services/discovery/index.ts"),
  () => import("../../backend/services/discovery/userDiscovery.ts"),
  () => import("../../backend/services/playEventService.ts"),
  () => import("../../backend/services/discovery/tasteMap.ts"),
  () => import("../../backend/services/discovery/songPicks.ts"),
  () => import("../../backend/services/discovery/discoveryPlaylists.ts"),
  () => import("../../backend/services/flows/flowTrackSource.ts"),
  () => import("../../backend/services/discovery/userRefreshRequests.ts"),
  () => import("../../backend/services/jobs/queues.ts"),
  () => import("../../backend/services/discoveryUserRefreshWorker.ts"),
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

test("recent share balances the whole profile and caps the boost for a sparse month", () => {
  const recent = { plays: 1, recent: 1 };
  const old = { plays: 1023, recent: 0 };
  assert.deepEqual(discoveryWeights([]), []);
  assert.deepEqual(discoveryWeights([old, { plays: 0, recent: 0 }]), [Math.log(1024), 0]);
  assert.deepEqual(discoveryWeights([recent]), [tasteWeight(1, 1)]);
  const [first] = discoveryWeights([recent, old]);
  assert.ok(Math.abs((first ?? NaN) - 12 * Math.LN2) < 1e-10);
  const [limited] = discoveryWeights([recent, ...Array.from({ length: 10 }, () => old)]);
  assert.ok(Math.abs((limited ?? NaN) - 97 * Math.LN2) < 1e-10);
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

const song = (index: number, at: number[]) => ({ id: mbid(100 + index), at });
// The crossover artist's biggest song is for jazz listeners and their second is for metal ones.
const CROSSOVER = [mbid(131), mbid(132), mbid(133)];
const SONG_FILE = tasteMapFile([
  { ...artist(1, "Metal Played", [100, 0]), songs: [song(11, [100, 0]), song(12, [90, 0])] },
  { ...artist(2, "Jazz Played", [0, 100]), songs: [song(21, [0, 100])] },
  { ...artist(3, "Crossover", [50, 50]), songs: [song(31, [5, 80]), song(32, [80, 5])] },
]);

test("a song's fit follows the artists someone plays, without knowing which songs they played", () => {
  const songMap = parseTasteMap(SONG_FILE);
  const order = (artists: TasteArtist[]) =>
    rankSongs(
      CROSSOVER,
      (id) => id,
      songFitFromTasteMap(songMap, artists),
      () => 0.5,
    );
  assert.equal(order([played("Metal Played", 2)])[0], CROSSOVER[1]);
  assert.equal(order([played("Jazz Played", 2)])[0], CROSSOVER[0]);
  assert.equal(
    songFitFromTasteMap(songMap, [played("Metal Played", 1)])?.(CROSSOVER[2]),
    undefined,
  );
  assert.equal(songFitFromTasteMap(songMap, [played("Local Band", 1)]), null);
  assert.equal(songFitFromTasteMap(map, [played("Metal Played", 1)]), null);
});

test("without a map an artist's biggest song leads most often and later ones get a turn", () => {
  const songs = Array.from({ length: 12 }, (_, place) => place);
  assert.deepEqual(
    rankSongs(songs, String, null, () => 0.5),
    songs,
  );
  const random = seededRandom("songs");
  const leads = Array.from({ length: 400 }, () => rankSongs(songs, String, null, random)[0]);
  const share = leads.filter((lead) => lead === 0).length / leads.length;
  assert.ok(share > 0.6 && share < 0.9, `the biggest song led ${share}`);
  assert.ok(new Set(leads).size > 3);
});

test("a map with broken songs is rejected", () => {
  const { songs } = SONG_FILE;
  assert.throws(() => parseTasteMap({ ...SONG_FILE, songs: { ...songs, rank: "" } }));
  assert.throws(() => parseTasteMap({ ...FILE, ids: FILE.ids, songs: { ...songs, dims: 3 } }));
});

const originalFetch = globalThis.fetch;
const requests: { etag: string | null }[] = [];
let artistsServed = new Map<string, unknown>();
let respond: () => Response = () => new Response("{}", { status: 404 });
const published = () => new Response(JSON.stringify(FILE), { headers: { etag: '"one"' } });

beforeEach(() => {
  resetDatabase(db);
  dbOps.invalidateSettingsCache();
  requests.length = 0;
  artistsServed = new Map();
  globalThis.fetch = async (input, init) => {
    const { pathname } = new URL(String(input));
    const served = artistsServed.get(pathname.split("/").at(-1) ?? "");
    if (served) return Response.json(served);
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

test("only maps trained for recent share favor a new interest over a familiar artist", async () => {
  const firstPick = async (mirror: string, file: unknown) => {
    useMirror(mirror);
    respond = () => Response.json(file);
    const user = userOps.createUser(mirror, "hash");
    assert.ok(user);
    const now = Date.now();
    const older = now - 60 * 24 * 60 * 60 * 1000;
    db.transaction(() => {
      for (let i = 0; i < 103; i++) {
        playEvents.recordPlayEvent(user.id, {
          trackId: `track:${i}`,
          title: `Song ${i}`,
          artist: i < 101 ? "Metal Played" : "Jazz Played",
          playedAt: i < 100 ? older + i : now - (102 - i),
          source: "native-player",
        });
      }
    })();
    await discovery.updateUserDiscoveryCache(user.id);
    return names(getUserDiscovery(user.id, 0).body.recommendations)?.[0];
  };
  assert.equal(await firstPick("original", FILE), "Metal Close");
  assert.equal(await firstPick("share", { ...FILE, recentShare: true }), "Jazz Close");
});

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

test("New to You and Flows pick the songs that suit what someone plays", async () => {
  const found = Array.from({ length: 12 }, (_, index) => ({
    ...artist(40 + index, `Crossover ${index}`, [50, 50]),
    songs: [song(200 + index, [0, 100]), song(300 + index, [100, 0])],
  }));
  const songMap = tasteMapFile([
    { ...artist(1, "Metal Played", [100, 0]), songs: [song(11, [100, 0])] },
    { ...artist(2, "Jazz Played", [0, 100]), songs: [song(21, [0, 100])] },
    ...found,
  ]);
  respond = () => new Response(JSON.stringify(songMap));
  useMirror("songs");
  await getTasteMap();
  artistsServed = new Map(
    found.map(({ mbid: id, name, songs }) => [
      id,
      {
        id,
        name,
        genres: [],
        links: [],
        albums: [],
        similar: [],
        topTracks: songs.map((entry, place) => ({
          recordingId: entry.id,
          title: place ? "Metal Song" : "Jazz Song",
        })),
      },
    ]),
  );
  const picks = async (favorite: string) => {
    const user = userOps.createUser(`plays ${favorite}`, "hash");
    assert.ok(user);
    playEvents.recordPlayEvent(user.id, {
      trackId: "track:1",
      title: "A song that isn't on the map",
      artist: favorite,
      playedAt: Date.now(),
      source: "native-player",
    });
    dbOps.updateDiscoveryCache(
      {
        basedOn: [{ name: favorite, source: "local" }],
        recommendations: found.map(({ mbid: id, name }) => ({ id, name, sourceTypes: ["local"] })),
      },
      `user:${user.id}`,
    );
    await buildDiscoveryPlaylists(user.id);
    const flow = await flowTrackSource.buildFlowRunPlan({
      ownerUserId: user.id,
      size: 10,
      mix: { discover: 100 },
    });
    return {
      newToYou: new Set(
        getDiscoveryPlaylist(user.id, "new-to-you")?.tracks.map((track) => track.trackName),
      ),
      flow: new Set(flow.primaryTracks.map((track) => track.trackName)),
    };
  };
  const only = (title: string) => ({ newToYou: new Set([title]), flow: new Set([title]) });
  assert.deepEqual(await picks("Metal Played"), only("Metal Song"));
  assert.deepEqual(await picks("Jazz Played"), only("Jazz Song"));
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

test("an update rebuilds older picks and playlists once, then picks follow every few songs", async () => {
  respond = published;
  useMirror("updated");
  const user = userOps.createUser("regular", "hash");
  assert.ok(user);
  const start = Date.now();
  const play = (count: number, playedAt: number) => {
    for (let index = 0; index < count; index += 1) {
      playEvents.recordPlayEvent(user.id, {
        trackId: `track:${playedAt + index}`,
        title: `Song ${playedAt + index}`,
        artist: "Jazz Played",
        playedAt: playedAt + index,
        source: "native-player",
      });
    }
  };
  play(5, start - 10_000);
  dbOps.updateDiscoveryCache(
    {
      recommendations: [{ id: mbid(6), name: "Unrelated" }],
      basedOn: [{ name: "Jazz Played", id: mbid(2), source: "local" }],
      metadata: {
        refreshStartedAt: start - 2000,
        refreshFinishedAt: start - 1000,
        lastRunStartedAt: start - 2000,
        listeningThrough: start - 2000,
      },
    },
    `user:${user.id}`,
  );
  const refresh = async () => {
    enqueueUserDiscoveryRefreshes("scheduled");
    const job = discoveryUserRefreshQueue.list()[0];
    if (!job?.payload) return null;
    discoveryUserRefreshQueue.cancel(job.id);
    const { requestedAt, listeningSince } = v.parse(discoveryUserRefreshSchema, job.payload);
    await discovery.updateUserDiscoveryCache(user.id, { requestedAt, listeningSince });
    return listeningSince == null ? "rebuilt" : "followed listening";
  };

  assert.equal(await refresh(), "rebuilt");
  assert.equal(names(getUserDiscovery(user.id, 0).body.recommendations)?.[0], "Jazz Close");
  assert.ok(discoveryPlaylistQueue.list().some(({ payload }) => payload?.userId === user.id));
  assert.equal(await refresh(), null);

  const heard = Date.now() - 1000;
  dbOps.updateDiscoveryCache({ metadata: { listeningThrough: heard } }, `user:${user.id}`);
  play(2, heard + 1);
  assert.equal(await refresh(), null);
  play(1, heard + 3);
  assert.equal(await refresh(), "followed listening");
  assert.equal(await refresh(), null);
});

const JAZZ_NIGHT = Array.from({ length: 5 }, (_, index) =>
  artist(20 + index, `Jazz Tonight ${index}`, [0, 100 - index], ["Jazz"]),
);
const RECENT_FILE = tasteMapFile([
  artist(1, "Metal Played", [100, 0], ["Heavy-Metal"]),
  artist(3, "Metal Close", [90, 5], ["Heavy-Metal"]),
  artist(4, "Jazz Close", [5, 90], ["Jazz"]),
  ...JAZZ_NIGHT,
]);

test("recent picks follow the last artists played while the main list keeps to the whole history", async () => {
  respond = () => new Response(JSON.stringify(RECENT_FILE), { headers: { ETag: '"recent"' } });
  useMirror("recent");
  const user = userOps.createUser("evening", "hash");
  assert.ok(user);
  let plays = 0;
  const play = (artistName: string, playedAt: number) =>
    playEvents.recordPlayEvent(user.id, {
      trackId: `track:${(plays += 1)}`,
      title: `Song ${plays}`,
      artist: artistName,
      playedAt,
      source: "native-player",
    });
  const picks = () => {
    const { body } = getUserDiscovery(user.id, 0);
    return { main: names(body.recommendations)?.[0], recent: names(body.recentPicks) };
  };
  const lastWeek = Date.now() - 7 * 24 * 60 * 60 * 1000;
  db.transaction(() => {
    for (let index = 0; index < 100; index += 1) play("Metal Played", lastWeek + index);
  })();

  await discovery.updateUserDiscoveryCache(user.id);
  assert.deepEqual(picks(), { main: "Metal Close", recent: [] });

  for (const { name } of JAZZ_NIGHT) play(name, Date.now());
  await discovery.updateUserDiscoveryCache(user.id);
  assert.equal(picks().main, "Metal Close");
  assert.equal(picks().recent?.[0], "Jazz Close");
  assert.equal(picks().recent?.includes("Metal Played"), false);

  discovery.addDiscoveryFeedback(user.id, {
    artistId: mbid(4),
    artistName: "Jazz Close",
    action: "block_artist",
  });
  assert.equal(picks().recent?.includes("Jazz Close"), false);
});

test("new plays update the picks from saved linked history without asking for it again", async () => {
  respond = () => new Response(JSON.stringify(RECENT_FILE), { headers: { ETag: '"outage"' } });
  useMirror("outage");
  const { updateListenHistory } = await import("../../backend/services/listeningHistory.ts");
  const client = await import("../../backend/services/apiClients/listenbrainz.ts");
  const user = userOps.createUser("linked", "hash");
  assert.ok(user);
  updateListenHistory(user.id, { listenbrainz: "listener" });
  const history = {
    payload: {
      artists: [{ artist_name: "Metal Played", artist_mbid: mbid(1), listen_count: 5000 }],
    },
  };
  const request = vi.spyOn(client, "listenbrainzRequest").mockResolvedValue(history);
  const check = async () => {
    enqueueUserDiscoveryRefreshes("scheduled");
    const job = discoveryUserRefreshQueue.list().find(({ payload }) => payload?.userId === user.id);
    if (!job?.payload) return null;
    discoveryUserRefreshQueue.cancel(job.id);
    const { listeningSince } = v.parse(discoveryUserRefreshSchema, job.payload);
    return discovery.updateUserDiscoveryCache(user.id, { listeningSince });
  };
  try {
    await discovery.updateUserDiscoveryCache(user.id);
    const heard = Date.now() - 1000;
    dbOps.updateDiscoveryCache({ metadata: { listeningThrough: heard } }, `user:${user.id}`);
    for (const [index, { name }] of JAZZ_NIGHT.entries()) {
      playEvents.recordPlayEvent(user.id, {
        trackId: `track:${index}`,
        title: `Song ${index}`,
        artist: name,
        playedAt: heard + 1 + index,
        source: "native-player",
      });
    }
    request.mockClear();
    request.mockRejectedValue(new Error("Offline"));
    assert.ok("refreshed" in ((await check()) ?? {}));
    assert.equal(request.mock.calls.length, 0);
    const { body } = getUserDiscovery(user.id, 0);
    assert.equal(names(body.recommendations)?.[0], "Metal Close");
    assert.equal(names(body.recentPicks)?.[0], "Jazz Close");
    assert.equal(await check(), null);
  } finally {
    request.mockRestore();
  }
});
