import assert from "node:assert/strict";
import { setImmediate } from "node:timers/promises";
import { test, beforeAll, afterAll, vi, type TestContext } from "vite-plus/test";
import type { hc, InferResponseType } from "hono/client";
import type libraryIndex from "../../backend/routes/library/handlers/libraryIndex.ts";
import type { RequestUser } from "../../backend/middleware/requestUser.ts";
import { signedInAs } from "../helpers/honoApp.ts";
type LibraryRoutes = ReturnType<typeof hc<typeof libraryIndex>>["library"];
type LibraryPage = InferResponseType<LibraryRoutes["$get"], 200>;
type Page<Kind extends LibraryPage["kind"]> = Extract<LibraryPage, { kind: Kind; items: unknown }>;
type Favorites = InferResponseType<LibraryRoutes["favorites"]["$get"], 200>;
type FavoritesUpdate = InferResponseType<LibraryRoutes["favorites"]["$post"], 200>;

import {
  cleanupIsolatedState,
  resetDatabase,
  setupIsolatedBackend,
} from "../helpers/backendTestHarness.ts";
import { requireFixture } from "../playlists/fixtures.ts";

const [
  isolatedState,
  { db },
  { userOps },
  libraryService,
  libraryStore,
  { api },
  { scrobbleConnectionStore },
  { logger },
  { getTopFavoriteArtists },
] = await setupIsolatedBackend(
  "canonical-favorites-route",
  () => import("../../backend/config/db-sqlite.ts"),
  () => import("../../backend/db/helpers/index.ts"),
  () => import("../../backend/services/subsonicLibraryService.ts"),
  () => import("../../backend/services/libraryMediaStore.ts"),
  () => import("../../backend/routes/api.ts"),
  () => import("../../backend/services/scrobbleConnectionStore.ts"),
  () => import("../../backend/services/logger.ts"),
  () => import("../../backend/services/discovery/favoriteArtists.ts"),
);

const {
  linkLibraryAlbumTrack,
  upsertLibraryAlbum,
  upsertLibraryArtist,
  upsertLibraryMediaFile,
  upsertLibraryTrack,
} = libraryStore;

let user: NonNullable<ReturnType<typeof userOps.getUserById>>;
let track: ReturnType<typeof upsertLibraryTrack>;
let otherTrack: ReturnType<typeof upsertLibraryTrack>;
let artist: import("../../backend/db/rows.ts").LibraryArtistsRow;

beforeAll(() => {
  resetDatabase(db);
  const created = userOps.getUserById(userOps.createUser("native", "hash")!.id);
  assert.ok(created);
  user = created;
  artist = upsertLibraryArtist({
    identityKey: "favorite-artist",
    mbid: "11111111-1111-4111-8111-111111111111",
    name: "Favorite Artist",
    metadata: { genres: ["Indie Rock"] },
  });
  const album = upsertLibraryAlbum({
    identityKey: "favorite-album",
    mbid: "22222222-2222-4222-8222-222222222222",
    artistId: artist.id,
    title: "Favorite Album",
    albumArtist: artist.name,
    metadata: {
      trackList: { release: "55555555-5555-4555-8555-555555555555", recordings: [] },
      tags: {
        genre: ["Indie Rock"],
        releasetype: "ep",
        barcode: "0123456789",
        mbReleaseId: "55555555-5555-4555-8555-555555555555",
      },
    },
  });
  track = upsertLibraryTrack({
    identityKey: "favorite-track",
    mbid: "33333333-3333-4333-8333-333333333333",
    title: "Favorite Track",
    artistName: artist.name,
  });
  linkLibraryAlbumTrack({ albumId: album.id, trackId: track.id, trackNumber: 1 });
  upsertLibraryMediaFile({
    trackId: track.id,
    source: "aurral",
    path: "/library/Favorite Artist/Favorite Album/01 Favorite Track.flac",
    format: "flac",
    releaseTagged: true,
    available: true,
  });
  const secondTrack = upsertLibraryTrack({
    identityKey: "favorite-track-two",
    mbid: "44444444-4444-4444-8444-444444444444",
    title: "Favorite Track Two",
    artistName: artist.name,
  });
  linkLibraryAlbumTrack({ albumId: album.id, trackId: secondTrack.id, trackNumber: 2 });
  upsertLibraryMediaFile({
    trackId: secondTrack.id,
    source: "aurral",
    path: "/library/Favorite Artist/Favorite Album/02 Favorite Track Two.flac",
    format: "flac",
    available: false,
  });
  const otherArtist = upsertLibraryArtist({
    identityKey: "other-artist",
    name: "Other Artist",
    metadata: { genres: ["Jazz"] },
  });
  const otherAlbum = upsertLibraryAlbum({
    identityKey: "other-album",
    artistId: otherArtist.id,
    title: "Other Album",
    albumArtist: otherArtist.name,
  });
  otherTrack = upsertLibraryTrack({
    identityKey: "other-track",
    title: "Other Track",
    artistName: otherArtist.name,
  });
  linkLibraryAlbumTrack({ albumId: otherAlbum.id, trackId: otherTrack.id, trackNumber: 1 });
  upsertLibraryMediaFile({
    trackId: otherTrack.id,
    source: "aurral",
    path: "/library/Other Artist/Other Album/01 Other Track.flac",
    format: "flac",
    available: true,
  });
});

afterAll(async () => {
  await cleanupIsolatedState(isolatedState);
});

const library = (signedIn: RequestUser | undefined) => signedInAs(signedIn).route("/", api);

const pagePath = (query: Record<string, string>) => `/library?${new URLSearchParams(query)}`;

const getFavorites = async () => {
  const favorites: Favorites = await (await library(user).request("/library/favorites")).json();
  return favorites;
};

const getPage = (query: Record<string, string>) => library(user).request(pagePath(query));

const postLibrary = (path: string, body: unknown, signedIn: RequestUser = user) =>
  library(signedIn).request(`/library${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });

function setupFeedback(t: TestContext, provider: "listenbrainz" | "koito" = "listenbrainz") {
  const created = userOps.createUser(`feedback-${crypto.randomUUID()}`, "hash");
  assert.ok(created);
  const listener = userOps.getUserById(created.id);
  assert.ok(listener);
  scrobbleConnectionStore.saveConnection(listener.id, provider, {
    token: "favorite-token",
    baseUrl: "https://listenbrainz.invalid/1/",
  });
  const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async () => Response.json({}));
  t.onTestFinished(() => {
    fetch.mockRestore();
    scrobbleConnectionStore.deleteConnection(listener.id, provider);
  });
  return {
    fetch,
    listener,
    post: (starred: boolean, ids = ["song:favorite-track"]) =>
      postLibrary("/favorites", { ids, starred }, listener),
  };
}

test("starring a song sends love to ListenBrainz", async (t) => {
  const { fetch, post } = setupFeedback(t);
  const response = await post(true);
  assert.equal(response.status, 200);
  await vi.waitFor(() => expectFeedback(fetch.mock.calls[0], 1));
});

function expectFeedback(call: Parameters<typeof fetch> | undefined, score: 0 | 1) {
  assert.ok(call, "Expected a recording feedback request");
  const [url, options] = call;
  assert.equal(String(url), "https://listenbrainz.invalid/1/feedback/recording-feedback");
  assert.equal(options?.method, "POST");
  assert.equal(new Headers(options?.headers).get("authorization"), "Token favorite-token");
  const body: unknown = JSON.parse(String(options?.body));
  assert.deepEqual(body, { recording_mbid: track.mbid, score });
}

test("unstarring a song clears its ListenBrainz feedback", async (t) => {
  const { fetch, post } = setupFeedback(t);
  assert.equal((await post(true)).status, 200);
  await vi.waitFor(() => expectFeedback(fetch.mock.calls[0], 1));

  const response = await post(false);
  assert.equal(response.status, 200);
  await vi.waitFor(() => expectFeedback(fetch.mock.calls[1], 0));
});

async function flushFeedback() {
  await setImmediate();
  await setImmediate();
}

test("a no-op removal sends nothing to ListenBrainz", async (t) => {
  const { fetch, post } = setupFeedback(t);

  assert.equal((await post(false)).status, 200);
  await flushFeedback();
  assert.equal(fetch.mock.calls.length, 0);
});

test("a no-op favorite sends nothing to ListenBrainz", async (t) => {
  const { fetch, post } = setupFeedback(t);
  assert.equal((await post(true)).status, 200);
  await vi.waitFor(() => expectFeedback(fetch.mock.calls[0], 1));

  assert.equal((await post(true)).status, 200);
  await flushFeedback();
  assert.equal(fetch.mock.calls.length, 1);
});

test("undoing an unfavorite restores ListenBrainz feedback", async (t) => {
  const { fetch, listener, post } = setupFeedback(t);
  assert.equal((await post(true)).status, 200);
  await vi.waitFor(() => expectFeedback(fetch.mock.calls[0], 1));
  const unstarred = await post(false);
  assert.equal(unstarred.status, 200);
  await vi.waitFor(() => expectFeedback(fetch.mock.calls[1], 0));
  const update: FavoritesUpdate = await unstarred.json();
  assert.ok(update.removed?.length);
  fetch.mockClear();

  const restored = await postLibrary("/favorites/restore", { favorites: update.removed }, listener);
  assert.equal(restored.status, 200);
  await vi.waitFor(() => expectFeedback(fetch.mock.calls[0], 1));
});

test("Subsonic star and unstar send ListenBrainz feedback", async (t) => {
  const { fetch, listener } = setupFeedback(t);
  const target = "song:favorite-track";

  assert.equal(await libraryService.starMany(listener, [target]), true);
  await vi.waitFor(() => expectFeedback(fetch.mock.calls[0], 1));
  assert.notEqual(libraryService.unstarMany(listener, [target]), false);
  await vi.waitFor(() => expectFeedback(fetch.mock.calls[1], 0));
});

test.for([
  { label: "a song without a recording MBID", ids: ["song:other-track"], provider: "listenbrainz" },
  {
    label: "an album or artist",
    ids: ["album:favorite-album", "artist:favorite-artist"],
    provider: "listenbrainz",
  },
  { label: "a Koito-only listener", ids: ["song:favorite-track"], provider: "koito" },
] as const)("skips feedback silently for $label", async ({ ids, provider }, t) => {
  const { fetch, post } = setupFeedback(t, provider);
  const warn = vi.spyOn(logger, "warn");
  t.onTestFinished(() => warn.mockRestore());
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });

  assert.equal((await post(true, [...ids])).status, 200);
  await setImmediate();
  await vi.runAllTimersAsync();
  assert.equal(fetch.mock.calls.length, 0);
  assert.equal(warn.mock.calls.length, 0);
});

test("favorites still succeed when ListenBrainz rejects the feedback", async (t) => {
  const { fetch, listener, post } = setupFeedback(t);
  fetch.mockImplementation(async () =>
    Response.json({ error: "invalid feedback" }, { status: 400 }),
  );
  const warn = vi.spyOn(logger, "warn");
  t.onTestFinished(() => warn.mockRestore());

  assert.equal((await post(true)).status, 200);
  await vi.waitFor(() =>
    assert.deepEqual(warn.mock.calls, [
      [
        "scrobbling",
        "ListenBrainz did not take recording feedback",
        { userId: listener.id, status: 400 },
      ],
    ]),
  );
});

test("the favorite response does not wait for ListenBrainz", async (t) => {
  const { fetch, post } = setupFeedback(t);
  const pending = Promise.withResolvers<Response>();
  fetch.mockImplementation(() => pending.promise);
  let status: number | undefined;
  const posted = Promise.resolve(post(true)).then((response) => {
    status = response.status;
  });
  try {
    await vi.waitFor(() => expectFeedback(fetch.mock.calls[0], 1));
    await vi.waitFor(() => assert.equal(status, 200));
  } finally {
    pending.resolve(Response.json({}));
    await posted;
  }
});

test("native favorites return changed identities and reuse Subsonic star identity", async () => {
  const target = `artist:${encodeURIComponent(artist.identity_key)}`;
  const postResponse = await postLibrary("/favorites", { ids: [target], starred: true });

  assert.equal(postResponse.status, 200);
  const posted: FavoritesUpdate = await postResponse.json();
  assert.deepEqual(posted.changedIds, [target]);
  assert.equal("library" in posted, false);

  assert.deepEqual((await getFavorites()).artistIds, [target]);
});

test("native favorites include only the favorited library entities", async () => {
  const titles = (favorites: Favorites) => [
    favorites.library.artists.map((entry) => entry.name),
    favorites.library.albums.map((entry) => entry.title),
    favorites.library.tracks.map((entry) => entry.title),
  ];
  assert.deepEqual(titles(await getFavorites()), [["Favorite Artist"], [], []]);

  const albumId = "album:favorite-album";
  assert.equal((await postLibrary("/favorites", { ids: [albumId], starred: true })).status, 200);
  const album = requireFixture((await getFavorites()).library.albums[0]);
  assert.deepEqual([album.trackCount, album.availableTrackCount], [2, 1]);
  assert.equal((await postLibrary("/favorites", { ids: [albumId], starred: false })).status, 200);

  const song = "song:favorite-track";
  assert.equal((await postLibrary("/favorites", { ids: [song], starred: true })).status, 200);
  const favorites = await getFavorites();
  assert.deepEqual(titles(favorites), [
    ["Favorite Artist"],
    ["Favorite Album"],
    ["Favorite Track"],
  ]);
  assert.deepEqual(favorites.songIds, [song]);
  const lookup = await library(user).request(
    `/library/favorites/tracks?ids=${track.id},${otherTrack.id},${track.id},999999`,
  );
  assert.equal(lookup.status, 200);
  assert.deepEqual(await lookup.json(), {
    [track.id]: { id: song, active: true },
    [otherTrack.id]: { id: "song:other-track", active: false },
  });
  assert.equal(
    "path" in requireFixture(requireFixture(favorites.library.tracks[0]).files[0]),
    false,
  );
});

test("library pages return bounded collection responses", async () => {
  const response = await getPage({
    kind: "tracks",
    page: "1",
    pageSize: "1",
    availableOnly: "false",
  });

  assert.equal(response.status, 200);
  const tracks: Page<"tracks"> = await response.json();
  assert.equal(tracks.kind, "tracks");
  assert.equal(tracks.page, 1);
  assert.equal(tracks.pageSize, 1);
  assert.equal(tracks.total, 3);
  assert.equal(tracks.items.length, 1);
  assert.equal(tracks.items[0]?.artistName, "Favorite Artist");
  assert.equal(tracks.items[0]?.source, "aurral");
  assert.equal(tracks.items[0]?.available, true);
  assert.equal(tracks.items[0].managed, false);
  assert.equal(tracks.items[0].monitorMode, null);
  assert.equal(tracks.albums[0]?.trackCount, 2);
  assert.equal(tracks.albums[0]?.availableTrackCount, 1);
  assert.equal(tracks.hasMore, true);
  assert.equal("path" in requireFixture(tracks.items[0].files[0]), false);

  const available: Page<"albums"> = await (
    await getPage({ kind: "albums", page: "1", pageSize: "1", availableOnly: "true" })
  ).json();
  assert.equal(available.items[0]?.trackCount, 2);
  assert.equal(available.items[0]?.availableTrackCount, 1);
  assert.equal(available.items[0]?.source, "aurral");
  assert.equal(available.items[0]?.available, true);
  assert.equal("trackList" in (available.items[0]?.metadata ?? {}), false);
  assert.deepEqual(available.items[0]?.metadata?.genres, ["Indie Rock"]);
  assert.deepEqual(available.items[0]?.metadata?.tags, {
    releasetype: "ep",
  });
  assert.equal(available.items[0]?.releaseTagged, true);

  const compact: LibraryPage = await (
    await getPage({ kind: "albums", page: "1", pageSize: "1", compact: "true" })
  ).json();
  assert.equal("items" in compact, false);
  assert.equal("genres" in compact, false);
  assert.equal(compact.albums[0]?.title, "Favorite Album");
  const compactGenres: Page<"genres"> = await (
    await getPage({ kind: "genres", page: "1", pageSize: "1", compact: "true" })
  ).json();
  assert.equal(compactGenres.items.length, 1);
  assert.equal(compactGenres.genres.length, 2);

  const artists: Page<"artists"> = await (
    await getPage({ kind: "artists", page: "1", pageSize: "1" })
  ).json();
  assert.equal(artists.items[0]?.userFavorite, true);
});

test("library rejects unbounded requests", async () => {
  const response = await getPage({ kind: "tracks" });

  assert.equal(response.status, 400);
  assert.equal((await response.json()).error, "kind and pageSize (1-100) are required");
});

test("native favorites rejects unknown targets without changing stars", async () => {
  const response = await postLibrary("/favorites", { ids: ["album:missing"], starred: true });

  assert.equal(response.status, 400);
  assert.equal((await response.json()).error, "Invalid favorite target");
  for (const ids of ["1e1", "1,2.1", "1,0", "9007199254740993", Array(251).fill("1").join(",")]) {
    const lookup = await library(user).request(`/library/favorites/tracks?ids=${ids}`);
    assert.equal(lookup.status, 400, ids);
  }
  assert.equal(libraryService.getStarred(user).artist.length, 1);
});

test("library pages filter, count, and paginate in the read query", async () => {
  const response = await library(undefined).request(
    pagePath({ kind: "albums", query: "Favorite", genre: "indie rock", page: "1", pageSize: "1" }),
  );

  assert.equal(response.status, 200);
  const albums: Page<"albums"> = await response.json();
  assert.equal(albums.total, 1);
  assert.equal(albums.hasMore, false);
  assert.equal(albums.items[0]?.title, "Favorite Album");
});

test("unfavoriting returns the removed stars so restoring keeps their original time", async () => {
  const first = `song:${encodeURIComponent("favorite-track")}`;
  const second = `song:${encodeURIComponent("favorite-track-two")}`;
  const starResponse = await postLibrary("/favorites", { ids: [first, second], starred: true });
  assert.equal(starResponse.status, 200);
  db.prepare(
    "UPDATE subsonic_stars SET created_at = 1000 WHERE user_id = ? AND entity_key = ?",
  ).run(user.id, "favorite-track");
  db.prepare(
    "UPDATE subsonic_stars SET created_at = 2000 WHERE user_id = ? AND entity_key = ?",
  ).run(user.id, "favorite-track-two");
  const storedSongs = () =>
    db
      .prepare<unknown[], { entity_key: string; created_at: number }>(
        "SELECT entity_key, created_at FROM subsonic_stars WHERE user_id = ? AND entity_kind = 'song' ORDER BY created_at",
      )
      .all(user.id);

  const unstarResponse = await postLibrary("/favorites", { ids: [first], starred: false });
  assert.equal(unstarResponse.status, 200);
  const unstarred: FavoritesUpdate = await unstarResponse.json();
  assert.deepEqual(unstarred.removed, [{ id: first, starredAt: 1000 }]);
  assert.deepEqual(storedSongs(), [{ entity_key: "favorite-track-two", created_at: 2000 }]);

  const rejected = await postLibrary("/favorites/restore", {
    favorites: [{ id: first, starredAt: "soon" }],
  });
  assert.equal(rejected.status, 400);
  assert.deepEqual(storedSongs(), [{ entity_key: "favorite-track-two", created_at: 2000 }]);

  const restoreResponse = await postLibrary("/favorites/restore", {
    favorites: unstarred.removed,
  });
  assert.equal(restoreResponse.status, 200);
  assert.deepEqual(storedSongs(), [
    { entity_key: "favorite-track", created_at: 1000 },
    { entity_key: "favorite-track-two", created_at: 2000 },
  ]);

  await postLibrary("/favorites", { ids: [first, second], starred: false });
  assert.deepEqual(storedSongs(), []);
});

test("Favorites pages interleave saves with playable music before paging and isolate each listener", async () => {
  const listener = userOps.getUserById(userOps.createUser("mixed", "hash")!.id)!;
  const app = library(listener);
  const playlist = { kind: "playlist", provider: "deezer", id: "123", name: "Saved mix" } as const;
  const save = async (starred: boolean, starredAt?: number) => {
    const response = await app.request("/discover/favorites", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ item: playlist, starred, starredAt }),
    });
    assert.equal(response.status, 200);
    const result: { starredAt?: number } = await response.json();
    return result.starredAt;
  };
  await save(true);
  await app.request("/library/favorites", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      ids: [
        "artist:favorite-artist",
        "song:favorite-track",
        "song:favorite-track-two",
        "album:favorite-album",
      ],
      starred: true,
    }),
  });
  db.prepare(
    "UPDATE subsonic_stars SET created_at=CASE entity_kind WHEN 'artist' THEN 1 WHEN 'playlist' THEN 3 WHEN 'song' THEN 4 ELSE 2 END WHERE user_id=?",
  ).run(listener.id);
  async function page(query: string, client = app) {
    const response = await client.request("/library/favorites/page?" + query);
    assert.equal(response.status, 200);
    const data: InferResponseType<LibraryRoutes["favorites"]["page"]["$get"], 200> =
      await response.json();
    return data;
  }
  const first = await page("pageSize=2");
  assert.equal(first.total, 4);
  assert.equal(first.trackTotal, 1);
  assert.deepEqual(
    first.entries.map((row) => row.kind),
    ["tracks", "catalog"],
  );
  assert.deepEqual(first.entries[1], {
    kind: "catalog",
    item: { ...playlist, artworkUrl: "https://api.deezer.com/playlist/123/image?size=big" },
  });
  assert.equal(first.pages.flatMap((p) => p.tracks).length, 1);
  assert.deepEqual(
    (await page("pageSize=2&page=2")).entries.map((row) => row.kind),
    ["albums", "artists"],
  );
  assert.deepEqual(
    (await page("type=tracks")).entries.map((row) => row.kind),
    ["tracks"],
  );
  assert.deepEqual(
    (await page("direction=desc&type=all&pageSize=1")).entries.map((row) => row.kind),
    ["artists"],
  );
  const originalTime = await save(false);
  await save(true, originalTime);
  assert.deepEqual((await page("pageSize=2")).entries, first.entries);
  assert.equal(libraryService.getStarred(listener).song.length, 1);
  assert.equal((await page("type=playlists", library(user))).total, 0);
});

test("a song outside the Library stays a favorite without downloading and carries over once added", async () => {
  const listener = userOps.getUserById(userOps.createUser("bookmarks", "hash")!.id)!;
  const app = library(listener);
  const song = {
    kind: "song",
    id: "66666666-6666-4666-8666-666666666666",
    name: "Heard Once",
    artistName: "New Artist",
    artistId: "77777777-7777-4777-8777-777777777777",
    albumName: "New Album",
    albumId: "88888888-8888-4888-8888-888888888888",
    durationMs: 180000,
  } as const;
  const save = (starred: boolean) =>
    app.request("/discover/favorites", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ item: song, starred }),
    });
  const entries = async (query: string) => {
    const response = await app.request("/library/favorites/page?" + query);
    const data: InferResponseType<LibraryRoutes["favorites"]["page"]["$get"], 200> =
      await response.json();
    return data.entries;
  };
  const saved = async () => (await app.request("/discover/favorites")).json();

  assert.equal((await save(true)).status, 200);
  assert.deepEqual(await saved(), { keys: [`song:recording:${song.id}`], favorites: [] });
  for (const type of ["all", "tracks"])
    assert.deepEqual(await entries(`songs=1&type=${type}`), [{ kind: "catalog", item: song }]);
  assert.deepEqual(await entries("songs=1&type=albums"), []);
  assert.deepEqual(await entries("type=all"), [], "apps that never ask for songs don't get them");
  assert.deepEqual(getTopFavoriteArtists(listener.id, 5), [
    { artistName: song.artistName, mbid: song.artistId, playcount: 1 },
  ]);
  assert.equal(db.prepare("SELECT count(*) FROM download_jobs").pluck().get(), 0);
  assert.equal(libraryService.getStarred(listener).song.length, 0);

  const added = upsertLibraryTrack({
    identityKey: `recording:${song.id}`,
    mbid: song.id,
    title: song.name,
    artistName: song.artistName,
  });
  const album = db
    .prepare<[], number>("SELECT id FROM library_albums WHERE identity_key = 'favorite-album'")
    .pluck()
    .get()!;
  linkLibraryAlbumTrack({ albumId: album, trackId: added.id, trackNumber: 9 });
  upsertLibraryMediaFile({
    trackId: added.id,
    source: "aurral",
    path: "/library/New Artist/New Album/09 Heard Once.flac",
    format: "flac",
    available: true,
  });
  assert.deepEqual(await entries("songs=1"), [{ kind: "tracks", id: added.id }]);
  assert.equal(libraryService.getStarred(listener).song.length, 1);

  assert.equal((await save(false)).status, 200);
  assert.deepEqual(await entries("songs=1"), []);
});
