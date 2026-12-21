import { useFakeClock } from "../helpers/fakeClock.ts";
import { testUser } from "../helpers/userFixtures.ts";
import { signedInAs } from "../helpers/honoApp.ts";
import type { DiscoveryRecommendation } from "../../backend/services/discovery/recommendationPipeline.ts";
import type { ArtistMatchFields } from "../../lib/artistMatch.ts";
import { test, beforeAll, afterAll, vi } from "vite-plus/test";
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
  discovery,
  { getDiscoveryStatus, getUserDiscovery },
  playEvents,
  { sampleLibraryArtistsForDiscovery },
  { api },
  { FlowTrackSource },
] = await setupIsolatedBackend(
  "personal-recommendations",
  () => import("../../backend/config/db-sqlite.ts"),
  () => import("../../backend/db/helpers/index.ts"),
  () => import("../../backend/services/discovery/index.ts"),
  () => import("../../backend/services/discovery/userDiscovery.ts"),
  () => import("../../backend/services/playEventService.ts"),
  () => import("../../backend/services/libraryQueryService.ts"),
  () => import("../../backend/routes/api.ts"),
  () => import("../../backend/services/flows/flowTrackSource.ts"),
);

const mbid = (index: number) => `00000000-0000-4000-8000-${String(index).padStart(12, "0")}`;
const LIKED = { name: "Liked Artist", mbid: mbid(1) };
const BLOCKED = { name: "Blocked Artist", mbid: mbid(2) };
const LIBRARY = { name: "Library One", mbid: mbid(3) };
const FROM_LIKED = { name: "From Liked", mbid: mbid(11) };
const FROM_PLAYED = { name: "From Played", mbid: mbid(12) };
const FROM_LIBRARY = { name: "From Library", mbid: mbid(13) };
const FROM_DISLIKED = { name: "From Disliked", mbid: mbid(14) };
const LIBRARY_NAMESAKE = { name: LIBRARY.name, mbid: mbid(15) };
const SHOEGAZE_TOP_ARTISTS = [
  { name: "Shoegaze Leader", mbid: mbid(21) },
  FROM_PLAYED,
  { name: "Shoegaze Third", mbid: mbid(22) },
];

const similarByMbid = new Map([
  [LIKED.mbid, [FROM_LIKED, BLOCKED, LIBRARY, LIBRARY_NAMESAKE]],
  [LIBRARY.mbid, [FROM_LIBRARY]],
]);
const similarBySeed = new Map([
  ["Played Artist", [FROM_PLAYED]],
  ["Disliked Artist", [FROM_DISLIKED]],
]);
const seedNames = [...similarBySeed.keys()];
const knownArtists = [
  LIKED,
  LIBRARY,
  ...[...similarByMbid.values(), ...similarBySeed.values()].flat(),
  ...SHOEGAZE_TOP_ARTISTS,
];
const TAGS = ["female vocalists", "shoegaze", "seen live", "dream-pop", "indie"];

const originalFetch = globalThis.fetch;
let alice: NonNullable<ReturnType<typeof userOps.createUser>>;
let bob: NonNullable<ReturnType<typeof userOps.createUser>>;

const respond = (url: URL) => {
  const related = /^\/artist\/(\d+)\/related$/.exec(url.pathname);
  if (url.hostname === "api.deezer.com" && url.pathname === "/search/artist") {
    const name = url.searchParams.get("q") ?? "";
    const id = seedNames.indexOf(name) + 1;
    return { data: id ? [{ id, name }] : [] };
  }
  if (url.hostname === "api.deezer.com" && related) {
    const similar = similarBySeed.get(seedNames[Number(related[1]) - 1] ?? "") ?? [];
    return { data: similar.map((artist, index) => ({ id: 100 + index, name: artist.name })) };
  }
  if (url.hostname === "data.aurral.org" && url.pathname === "/v1/search/artist") {
    const artist = knownArtists.find(({ name }) => name === url.searchParams.get("q"));
    return { artists: artist ? [{ id: artist.mbid, name: artist.name }] : [] };
  }
  if (url.hostname === "data.aurral.org" && url.pathname.startsWith("/v1/artist/")) {
    const id = url.pathname.slice("/v1/artist/".length);
    const artist = knownArtists.find((entry) => entry.mbid === id);
    return artist
      ? {
          id: artist.mbid,
          name: artist.name,
          genres: TAGS,
          links: [],
          albums: [],
          similar: (similarByMbid.get(artist.mbid) ?? []).map(({ mbid, name }) => ({
            id: mbid,
            name,
            score: 0.8,
          })),
        }
      : null;
  }
  if (url.hostname === "data.aurral.org") return null;
  if (url.hostname === "musicbrainz.org" && url.pathname === "/ws/2/artist") {
    return {
      count: SHOEGAZE_TOP_ARTISTS.length,
      artists: SHOEGAZE_TOP_ARTISTS.map(({ name, mbid }) => ({ id: mbid, name })),
    };
  }
  return {};
};

const play = (userId: number, artist: string, index: number, playedAt = 1700000000 + index) =>
  playEvents.recordPlayEvent(userId, {
    trackId: `track:${artist}:${index}`,
    title: `Song ${index}`,
    artist,
    playedAt,
    source: "native-player",
  });

beforeAll(() => {
  resetDatabase(db);
  dbOps.invalidateSettingsCache();
  globalThis.fetch = async (url) => {
    const body = respond(new URL(String(url)));
    return new Response(JSON.stringify(body ?? {}), {
      status: body === null ? 404 : 200,
      headers: { "content-type": "application/json" },
    });
  };
  db.prepare(
    `INSERT INTO library_artists (identity_key, mbid, name, created_at, updated_at)
     VALUES ('library-one', ?, ?, 1, 1)`,
  ).run(LIBRARY.mbid, LIBRARY.name);
  const createdalice = userOps.createUser("alice", "hash");
  assert.ok(createdalice);
  alice = createdalice;
  discovery.addDiscoveryFeedback(alice.id, {
    artistId: LIKED.mbid,
    artistName: LIKED.name,
    action: "more_like_this",
  });
  discovery.addDiscoveryFeedback(alice.id, {
    artistName: "Disliked Artist",
    action: "less_like_this",
  });
  discovery.addDiscoveryFeedback(alice.id, {
    artistId: BLOCKED.mbid,
    artistName: BLOCKED.name,
    action: "block_artist",
  });
  play(alice.id, "Played Artist", 1);
  play(alice.id, "Disliked Artist", 2);
});

useFakeClock();

afterAll(async () => {
  globalThis.fetch = originalFetch;
  await cleanupIsolatedState(isolatedState);
});

test("personal refresh uses likes and plays, keeps unplayed Library artists, and excludes blocked or known artists", async () => {
  const result = await discovery.updateUserDiscoveryCache(alice.id);
  assert.equal("refreshed" in result && result.refreshed, true);

  const { body } = await getUserDiscovery(alice.id, 0);
  assert.deepEqual(
    body.basedOn.map((artist) => artist.name).sort(),
    [LIKED.name, "Played Artist"].sort(),
  );
  assert.equal(body.basedOn.find((artist) => artist.name === LIKED.name)!.source, "feedback");
  assert.deepEqual(
    body.recommendations.map((artist) => artist.id).sort(),
    [
      FROM_LIKED.mbid,
      FROM_PLAYED.mbid,
      LIBRARY.mbid,
      LIBRARY_NAMESAKE.mbid,
      FROM_LIBRARY.mbid,
    ].sort(),
  );
  assert.equal(
    body.recommendations.some((artist) => artist.id === BLOCKED.mbid || artist.id === LIKED.mbid),
    false,
  );
  assert.deepEqual([...body.topGenres].sort(), ["dream pop", "indie", "shoegaze"]);
  for (const artist of body.recommendations) {
    assert.ok(artist.tags != null);
    assert.equal(artist.tags.includes("female vocalists"), false);
    assert.ok(artist.tags != null);
    assert.equal(artist.tags.includes("seen live"), false);
  }
  assert.equal(getDiscoveryStatus(alice.id).isUpdating, false);
});

test("Discover rebuilds playlists on the first personal picks, then batches new listening", async () => {
  const { enqueueUserDiscoveryRefreshes } =
    await import("../../backend/services/discovery/userRefreshRequests.ts");
  const { discoveryUserRefreshQueue, discoveryPlaylistQueue } =
    await import("../../backend/services/jobs/queues.ts");
  const listener = userOps.createUser("listener", "hash");
  assert.ok(listener);
  const userId = listener.id;
  const picks = () => getUserDiscovery(userId, 0).body.recommendations.map(({ name }) => name);
  const refresh = async () => {
    const job = discoveryUserRefreshQueue.claim("listening");
    assert.ok(job?.payload);
    assert.equal(job.payload.userId, userId);
    const { listeningSince } = job.payload;
    assert.ok(typeof listeningSince === "number");
    const result = await discovery.updateUserDiscoveryCache(userId, { listeningSince });
    job.ack();
    return result;
  };

  await discovery.updateUserDiscoveryCache(userId);
  assert.deepEqual(picks(), [FROM_LIBRARY.name]);
  const playlist = discoveryPlaylistQueue.list().find(({ payload }) => payload?.userId === userId);
  assert.ok(playlist);
  discoveryPlaylistQueue.cancel(playlist.id);

  await discovery.updateDiscoveryCache({ refreshUsers: false });
  assert.equal(getDiscoveryStatus(userId).isUpdating, false);
  vi.setSystemTime(Date.now() + 1000);
  play(userId, "Played Artist", 1, Date.now());
  enqueueUserDiscoveryRefreshes("scheduled");
  enqueueUserDiscoveryRefreshes("scheduled");
  assert.equal(discoveryUserRefreshQueue.list().length, 1);
  await refresh();
  assert.deepEqual(picks(), [FROM_PLAYED.name]);
  const first = discoveryPlaylistQueue.list().find(({ payload }) => payload?.userId === userId);
  assert.ok(first);
  discoveryPlaylistQueue.cancel(first.id);
  assert.equal(getDiscoveryStatus(userId).isUpdating, false);

  vi.setSystemTime(Date.now() + 1000);
  for (let index = 0; index < 8; index++) play(userId, LIKED.name, index, Date.now());
  enqueueUserDiscoveryRefreshes("scheduled");
  assert.equal(discoveryUserRefreshQueue.list().length, 0);
  vi.setSystemTime(Date.now() + 6 * 60 * 60 * 1000);
  enqueueUserDiscoveryRefreshes("scheduled");
  await refresh();
  assert.ok(picks().includes(FROM_LIKED.name));
  assert.ok(picks().includes(FROM_PLAYED.name));
  assert.deepEqual(
    getUserDiscovery(userId, 0).body.basedOn.map(({ name }) => name),
    [LIKED.name, "Played Artist"],
  );
  assert.ok(!discoveryPlaylistQueue.list().some(({ payload }) => payload?.userId === userId));

  vi.setSystemTime(Date.now() + 6 * 60 * 60 * 1000);
  for (let index = 8; index < 15; index++) play(userId, LIKED.name, index, Date.now());
  enqueueUserDiscoveryRefreshes("scheduled");
  assert.equal(discoveryUserRefreshQueue.list().length, 0);
  play(userId, LIKED.name, 15, Date.now());
  enqueueUserDiscoveryRefreshes("scheduled");
  const before = getDiscoveryStatus(userId).lastUpdated;
  assert.deepEqual(await refresh(), { skipped: true, reason: "unchanged" });
  assert.equal(getDiscoveryStatus(userId).lastUpdated, before);
  vi.setSystemTime(Date.now() + 6 * 60 * 60 * 1000);
  enqueueUserDiscoveryRefreshes("scheduled");
  assert.equal(discoveryUserRefreshQueue.list().length, 0);
});

test("new feedback softens and hides served picks before the next refresh", async () => {
  const scoreOf = (recommendations: DiscoveryRecommendation[]) => {
    const artist = recommendations.find((artist) => artist.name === FROM_PLAYED.name);
    assert.ok(artist?.scoreTotal != null);
    return artist.scoreTotal;
  };
  const before = (await getUserDiscovery(alice.id, 0)).body.recommendations;
  const lessLike = discovery.addDiscoveryFeedback(alice.id, {
    artistId: FROM_PLAYED.mbid,
    artistName: FROM_PLAYED.name,
    action: "less_like_this",
  });
  const softened = (await getUserDiscovery(alice.id, 0)).body.recommendations;
  assert.equal(softened.length, before.length);
  assert.ok(scoreOf(softened) < scoreOf(before));

  discovery.addDiscoveryFeedback(alice.id, {
    artistId: LIBRARY_NAMESAKE.mbid,
    artistName: LIBRARY_NAMESAKE.name,
    action: "block_artist",
  });
  const blocked = (await getUserDiscovery(alice.id, 0)).body.recommendations.map(
    (artist) => artist.id,
  );
  assert.equal(blocked.includes(LIBRARY_NAMESAKE.mbid), false);
  assert.equal(blocked.includes(LIBRARY.mbid), true);
  discovery.removeDiscoveryFeedback(alice.id, lessLike.id);
});

type ApiBody = {
  favorites: { id: string }[];
  recommendations: DiscoveryRecommendation[];
  items: ArtistMatchFields[];
  hasMore: boolean;
  isUpdating: boolean;
  updatePhase: string | null;
  lastUpdated: string | null;
  error?: string;
  globalTop: DiscoveryRecommendation[];
};

const requestApi = async (userId: number, path: string, init: RequestInit = {}) => {
  const response = await signedInAs(testUser(userId))
    .route("/", api)
    .request(path, { ...init, headers: { "content-type": "application/json" } });
  const body: ApiBody = await response.json();
  return {
    status: response.status,
    cacheControl: response.headers.get("cache-control") || "",
    body,
  };
};

const requestDiscoveryApi = (userId: number, path: string, init: RequestInit = {}) =>
  requestApi(userId, `/discover${path}`, init);

test("tag search and flow plans read the user's own pool", async () => {
  const tagged = await requestDiscoveryApi(alice.id, "/by-tag?tag=shoegaze");
  assert.equal(tagged.status, 200);
  assert.ok(tagged.body.recommendations.some((artist) => artist.name === FROM_LIKED.name));

  const source = new FlowTrackSource();
  let harvested: (string | null | undefined)[] = [];
  source._harvestArtists = async (artists) => {
    harvested = artists.map((artist) => artist.name);
    return [];
  };
  await source.buildFlowRunPlan({
    ownerUserId: alice.id,
    size: 2,
    mix: { discover: 100 },
  });
  assert.ok(harvested.includes(FROM_LIKED.name));
});

test("flows without an owner read the first admin's pool", async () => {
  userOps.updateUser(alice.id, { role: "admin" });
  try {
    const source = new FlowTrackSource();
    let harvested: (string | null | undefined)[] = [];
    source._harvestArtists = async (artists) => {
      harvested = artists.map((artist) => artist.name);
      return [];
    };
    await source.buildFlowRunPlan({
      ownerUserId: null,
      size: 2,
      mix: { discover: 100 },
    });
    assert.ok(harvested.includes(FROM_LIKED.name));
  } finally {
    userOps.updateUser(alice.id, { role: "user" });
  }
});

test("tag search lists the tag's artists in MusicBrainz order without the user's recommendations", async () => {
  const { status, body } = await requestApi(alice.id, "/search?scope=tag&q=%23shoegaze");
  assert.equal(status, 200);
  assert.deepEqual(
    body.items.map((artist) => artist.name),
    SHOEGAZE_TOP_ARTISTS.map((artist) => artist.name),
  );
  assert.equal(body.hasMore, false);
});

test("discover API shows a match percent that follows the user's ranking, not on trending", async () => {
  discovery.getDiscoveryCache().globalTop = [
    { id: mbid(90), navigateTo: mbid(90), name: "Trending Artist" },
  ];
  try {
    const { status, body } = await requestDiscoveryApi(alice.id, "");
    assert.equal(status, 200);
    const percents = body.recommendations.map((artist) => artist.matchPercent);
    assert.ok(percents.length >= 2);
    assert.equal(percents[0], 99);
    assert.equal(percents.at(-1), 55);
    assert.deepEqual(
      [...percents].sort((left, right) => right! - left!),
      percents,
    );
    assert.equal(body.globalTop[0]?.name, "Trending Artist");
    assert.equal(body.globalTop[0].matchPercent, null);
  } finally {
    discovery.getDiscoveryCache().globalTop = [];
  }
});

test("feedback through the API waits for the next scheduled rebuild", async () => {
  const response = await requestDiscoveryApi(alice.id, "/feedback", {
    method: "POST",
    body: JSON.stringify({ artistName: "Another Favorite", action: "more_like_this" }),
  });
  assert.equal(response.status, 200);

  const queuedForAlice = db
    .prepare<unknown[], { payload: import("../../backend/db/rows.ts").JobsRow["payload"] }>(
      "SELECT payload FROM jobs WHERE queue = 'discovery-user-refresh' AND state IN ('pending', 'running')",
    )
    .all()
    .filter((row) => JSON.parse(row.payload).userId === alice.id);
  assert.equal(queuedForAlice.length, 0);
  assert.ok(
    discovery
      .getDiscoveryFeedback(alice.id)
      .some((entry) => entry.artistName === "Another Favorite"),
  );
});

test("each user gets their own pool and a missing pool queues one refresh", async () => {
  const created = userOps.createUser("bob", "hash");
  assert.ok(created);
  bob = created;
  const { body } = await getUserDiscovery(bob.id, 0);
  assert.equal(
    body.recommendations.some((artist) => artist.name === FROM_LIKED.name),
    false,
  );
  assert.equal(getDiscoveryStatus(bob.id).isUpdating, true);
  assert.equal(getDiscoveryStatus(bob.id).updatePhase, "queued");

  assert.deepEqual(discovery.requestUserDiscoveryRefresh(bob.id), {
    enqueued: false,
    reason: "queued",
  });
  const queued = db
    .prepare<unknown[], { payload: import("../../backend/db/rows.ts").JobsRow["payload"] }>(
      "SELECT payload FROM jobs WHERE queue = 'discovery-user-refresh' AND state IN ('pending', 'running')",
    )
    .all()
    .map((row) => JSON.parse(row.payload));
  assert.deepEqual(
    queued.map((payload) => payload.userId),
    [bob.id],
  );
});

test("a global refresh keeps each user updating until their own recommendations are rebuilt", async () => {
  const before = getDiscoveryStatus(alice.id);
  assert.equal(before.isUpdating, false);

  await discovery.updateDiscoveryCache();

  const afterGlobal = await requestDiscoveryApi(alice.id, "/status");
  assert.equal(afterGlobal.body.isUpdating, true);
  assert.equal(afterGlobal.body.updatePhase, "queued");
  assert.equal(afterGlobal.body.lastUpdated, before.lastUpdated);

  assert.equal("refreshed" in (await discovery.updateUserDiscoveryCache(alice.id)), true);

  const done = await requestDiscoveryApi(alice.id, "/status");
  assert.equal(done.body.isUpdating, false);
  assert.equal(done.body.error, null);
  assert.ok(before.lastUpdated != null);
  assert.ok(Date.parse(done.body.lastUpdated!) > Date.parse(before.lastUpdated));
  assert.equal(getDiscoveryStatus(bob.id).isUpdating, true);
});

test("the discover payload is never served from the browser cache", async () => {
  const { status, cacheControl } = await requestDiscoveryApi(alice.id, "");
  assert.equal(status, 200);
  assert.doesNotMatch(cacheControl, /max-age=[1-9]/);
});

test("library seeds sample recent additions and the whole library, not the alphabetical head", () => {
  const insert = db.prepare(
    `INSERT INTO library_artists (identity_key, name, sort_name, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?)`,
  );
  for (let index = 0; index < 100; index += 1) {
    const name = `Artist ${String(index).padStart(3, "0")}`;
    insert.run(`sample-${index}`, name, name, 10 + index, 10 + index);
  }
  insert.run("sample-newest", "Zed Newest", "Zed Newest", 1000, 1000);

  const alphabeticalHead = new Set(
    db
      .prepare<unknown[], { name: import("../../backend/db/rows.ts").LibraryArtistsRow["name"] }>(
        "SELECT name FROM library_artists ORDER BY sort_name COLLATE NOCASE LIMIT 40",
      )
      .all()
      .map((row) => row.name),
  );
  const samples = Array.from({ length: 5 }, () =>
    sampleLibraryArtistsForDiscovery({ recentLimit: 5, randomLimit: 20 }),
  );

  for (const { recent, random } of samples) {
    assert.equal(recent[0]?.artistName, "Zed Newest");
    const recentNames = new Set(recent.map((artist) => artist.artistName));
    assert.equal(
      random.some((artist) => recentNames.has(artist.artistName)),
      false,
    );
  }
  assert.ok(
    samples.some(({ random }) => random.some((artist) => !alphabeticalHead.has(artist.artistName))),
  );
});

test("a starred song seeds its performer as a favorite, even on a compilation", async () => {
  const carol = userOps.createUser("carol", "hash");
  assert.ok(carol);
  const artistId = db
    .prepare(
      `INSERT INTO library_artists (identity_key, mbid, name, created_at, updated_at)
       VALUES ('starred-artist', ?, 'Starred Artist', 1, 1)`,
    )
    .run(mbid(31)).lastInsertRowid;
  const albumId = db
    .prepare(
      `INSERT INTO library_albums (identity_key, artist_id, title, created_at, updated_at)
       VALUES ('starred-album', ?, 'Starred Album', 1, 1)`,
    )
    .run(artistId).lastInsertRowid;
  const trackId = db
    .prepare(
      `INSERT INTO library_tracks (identity_key, title, artist_name, created_at, updated_at)
       VALUES ('starred-track', 'Starred Song', 'Starred Artist', 1, 1)`,
    )
    .run().lastInsertRowid;
  db.prepare(
    `INSERT INTO library_album_tracks (album_id, track_id, disc_number, track_number, created_at)
     VALUES (?, ?, 1, 1, 1)`,
  ).run(albumId, trackId);
  const variousId = db
    .prepare(
      `INSERT INTO library_artists (identity_key, name, created_at, updated_at)
       VALUES ('various-artists', 'Various Artists', 1, 1)`,
    )
    .run().lastInsertRowid;
  const compilationId = db
    .prepare(
      `INSERT INTO library_albums (identity_key, artist_id, title, created_at, updated_at)
       VALUES ('compilation', ?, 'Compilation', 1, 1)`,
    )
    .run(variousId).lastInsertRowid;
  const compilationTrackId = db
    .prepare(
      `INSERT INTO library_tracks (identity_key, title, artist_name, created_at, updated_at)
       VALUES ('compilation-track', 'Guest Spot', 'Compilation Performer feat. Guest', 1, 1)`,
    )
    .run().lastInsertRowid;
  db.prepare(
    `INSERT INTO library_album_tracks (album_id, track_id, disc_number, track_number, created_at)
     VALUES (?, ?, 1, 1, 1)`,
  ).run(compilationId, compilationTrackId);
  const star = db.prepare(
    `INSERT INTO subsonic_stars (user_id, entity_kind, entity_key, created_at) VALUES (?, 'song', ?, 1)`,
  );
  star.run(carol.id, "starred-track");
  star.run(carol.id, "compilation-track");

  await discovery.updateUserDiscoveryCache(carol.id);

  const { body } = await getUserDiscovery(carol.id, 0);
  const sourceOf = (name: string) => body.basedOn.find((artist) => artist.name === name)?.source;
  assert.equal(sourceOf("Starred Artist"), "favorites");
  assert.equal(sourceOf("Compilation Performer"), "favorites");
  assert.notEqual(sourceOf("Various Artists"), "favorites");
});

test("welcome picks seed the listener's first recommendations with one refresh", async () => {
  const { discoveryUserRefreshQueue } = await import("../../backend/services/jobs/queues.ts");
  const listener = userOps.createUser("new-listener", "hash");
  assert.ok(listener);
  const save = (artists: { id: string; name: string }[]) =>
    requestDiscoveryApi(listener.id, "/feedback/artists", {
      method: "POST",
      body: JSON.stringify({ artists }),
    });
  const pick = { id: LIKED.mbid, name: LIKED.name };
  const second = { id: FROM_PLAYED.mbid, name: FROM_PLAYED.name };
  assert.equal((await save([pick, { id: "invalid", name: "Other" }])).status, 400);
  assert.deepEqual(discovery.getDiscoveryFeedback(listener.id), []);
  assert.equal((await save([pick, second, pick])).status, 200);
  assert.equal((await save([pick, second])).status, 200);
  const favorites = async (id: number) =>
    (await requestDiscoveryApi(id, "/favorites")).body.favorites;
  assert.deepEqual((await favorites(listener.id)).map((row) => row.id).sort(), [
    pick.id,
    second.id,
  ]);
  assert.deepEqual(await favorites(alice.id), []);
  assert.equal(
    discovery
      .getDiscoveryFeedback(alice.id)
      .some((entry) => entry.artistId === second.id && entry.action === "more_like_this"),
    false,
  );
  const jobs = discoveryUserRefreshQueue
    .list()
    .filter((job) => job.payload?.userId === listener.id);
  assert.equal(jobs.length, 1);
  assert.ok(jobs[0] && jobs[0].run_at <= Date.now());
  await discovery.updateUserDiscoveryCache(listener.id);
  const { body } = getUserDiscovery(listener.id, 0);
  assert.deepEqual(
    body.basedOn.map(({ name }) => name).sort(),
    [LIKED.name, FROM_PLAYED.name].sort(),
  );
  assert.ok(body.recommendations.some(({ name }) => name === FROM_LIKED.name));
  const removed = await requestDiscoveryApi(listener.id, "/favorites", {
    method: "PUT",
    body: JSON.stringify({ item: { kind: "artist", ...pick }, starred: false }),
  });
  assert.equal(removed.status, 200);
  assert.deepEqual(
    (await favorites(listener.id)).map((row) => row.id),
    [second.id],
  );
  await discovery.updateUserDiscoveryCache(listener.id);
  assert.ok(!getUserDiscovery(listener.id, 0).body.basedOn.some((seed) => seed.name === pick.name));
});

test("exploring related artists keeps unplayed Library artists and excludes known, blocked and hidden recommendations", async () => {
  const viewer = userOps.createUser("explorer", "hash");
  assert.ok(viewer);
  discovery.addDiscoveryFeedback(viewer.id, { artistId: BLOCKED.mbid, action: "block_artist" });
  const next = (query = "") =>
    requestDiscoveryApi(viewer.id, "/explore?seeds=" + LIKED.mbid + query);
  assert.equal((await next("&position=-1")).status, 400);
  const page = await next();
  assert.equal(page.status, 200);
  assert.deepEqual(page.body.recommendations.map((a) => a.id).sort(), [
    LIBRARY.mbid,
    FROM_LIKED.mbid,
    LIBRARY_NAMESAKE.mbid,
  ]);
  db.prepare(
    `INSERT INTO subsonic_stars (user_id, entity_kind, entity_key, created_at)
     VALUES (?, 'artist', 'library-one', 1)`,
  ).run(viewer.id);
  const hide = discovery.addDiscoveryFeedback(viewer.id, {
    artistId: FROM_LIKED.mbid,
    action: "less_like_this",
    sourceContext: "dont_recommend",
  });
  try {
    assert.deepEqual(
      (await next("&position=42")).body.recommendations.map((a) => a.id),
      [LIBRARY_NAMESAKE.mbid],
    );
    assert.equal(discovery.isArtistBlockedForUser(viewer.id, { id: FROM_LIKED.mbid }), false);
  } finally {
    discovery.removeDiscoveryFeedback(viewer.id, hide.id);
    db.prepare("DELETE FROM subsonic_stars WHERE user_id = ?").run(viewer.id);
  }
});

test("a catalog heart becomes the same Library star when the album arrives", async () => {
  const { getLibraryStars, unstar, idFor } =
    await import("../../backend/services/subsonicLibraryService.ts");
  const { getTopFavoriteArtists } =
    await import("../../backend/services/discovery/favoriteArtists.ts");
  const owner = userOps.createUser("collector", "hash");
  assert.ok(owner);
  const user = testUser(owner.id);
  const item = {
    kind: "album",
    id: mbid(98),
    name: "Saved album",
    artistId: mbid(97),
    artistName: "Saved artist",
  };
  const key = "release-group:" + item.id;
  const read = async () => (await requestDiscoveryApi(owner.id, "/favorites")).body.favorites;
  const result = await requestDiscoveryApi(owner.id, "/favorites", {
    method: "PUT",
    body: JSON.stringify({ item, starred: true }),
  });
  assert.equal(result.status, 200);
  assert.deepEqual(await read(), [item]);
  const album = db.prepare("SELECT id FROM library_albums WHERE identity_key=?");
  assert.equal(album.get(key), undefined);
  const id = db
    .prepare(
      "INSERT INTO library_artists (identity_key,mbid,name,created_at,updated_at) VALUES (?,?,?,1,1)",
    )
    .run("mbid:" + item.artistId, item.artistId, item.artistName).lastInsertRowid;
  db.prepare(
    "INSERT INTO library_albums (identity_key,mbid,title,artist_id,created_at,updated_at) VALUES (?,?,?,?,1,1)",
  ).run(key, item.id, item.name, id);
  assert.deepEqual(await read(), []);
  assert.equal(getLibraryStars(user).favorites.album.size, 1);
  assert.deepEqual(getTopFavoriteArtists(owner.id, 10), [
    { artistName: item.artistName, mbid: item.artistId, playcount: 1 },
  ]);
  unstar(user, idFor("album", key));
  assert.equal(getLibraryStars(user).favorites.album.size, 0);
  assert.ok(album.get(key));
});
