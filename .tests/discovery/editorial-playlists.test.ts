import "../helpers/unpacedMetadata.ts";
import * as v from "valibot";
import { test, beforeEach, afterAll, afterEach, vi, type TestContext } from "vite-plus/test";
import assert from "node:assert/strict";
import { seedPlaylistOwner, testUser } from "../helpers/userFixtures.ts";
import { jazzPool, poolIndex, sixties, version } from "../helpers/playlistPools.ts";
import { creditKey } from "../../lib/publicPlaylist.ts";
import { artistProbeKeys } from "../../lib/artistMatch.ts";
import {
  browsePlaylistSource,
  playlistHighlights,
  withCommunityPicks,
} from "../../lib/browsePlaylists.ts";
import { localDownloadWorker } from "../download/fixtures.ts";

import {
  setupIsolatedBackend,
  cleanupIsolatedState,
  resetDatabase,
} from "../helpers/backendTestHarness.ts";

const [
  isolatedState,
  { db },
  { dbOps },
  playlistConfigModule,
  operationsModule,
  operationQueueModule,
  workerModule,
  importSyncModule,
  editorialModule,
  persistenceModule,
  flowTemplatesModule,
  { FlowTrackSource },
  libraryStore,
  {
    getArtistPlaylists,
    getBrowsePlaylist,
    getBrowseCover,
    getCommunityPlaylists,
    saveBrowsePlaylist,
  },
  { getArtistEditions, getCatalogShelf },
  { getExplorePage },
  { clearMetadataProviderCaches, getMetadataBaseUrl },
  { resetCommunityShelf },
  { blockTag },
  { addDiscoveryFeedback },
] = await setupIsolatedBackend(
  "editorial-playlists",
  () => import("../../backend/config/db-sqlite.ts"),
  () => import("../../backend/db/helpers/index.ts"),
  () => import("../../backend/services/playlists/flowPlaylistConfig.ts"),
  () => import("../../backend/services/playlists/playlistOperations.ts"),
  () => import("../../backend/services/playlists/playlistOperationQueue.ts"),
  () => import("../../backend/services/downloadJobs/downloadWorker.ts"),
  () => import("../../backend/services/importLists/importListSync.ts"),
  () => import("../../backend/services/discovery/editorialPlaylists.ts"),
  () => import("../../backend/services/discovery/persistence.ts"),
  () => import("../../backend/services/flows/flowTemplates.ts"),
  () => import("../../backend/services/flows/flowTrackSource.ts"),
  () => import("../../backend/services/libraryMediaStore.ts"),
  () => import("../../backend/services/discovery/browsePlaylists.ts"),
  () => import("../../backend/services/discovery/catalogPlaylists.ts"),
  () => import("../../backend/services/discovery/explore.ts"),
  () => import("../../backend/services/providers/metadataProvider.ts"),
  () => import("../../backend/services/publicPlaylists.ts"),
  () => import("../../backend/services/discovery/blockedTags.ts"),
  () => import("../../backend/services/discovery/feedback.ts"),
);

const { flowPlaylistConfig, invalidateFlowPlaylistConfigCache } = playlistConfigModule;
const { processPlaylistOperation, playlistOperationSchema } = operationsModule;
const { playlistOperationQueue } = operationQueueModule;
const downloadWorker = localDownloadWorker(workerModule.downloadWorker);
const { syncStaticPlaylistImport } = importSyncModule;
const {
  addEditorialPlaylistToLibrary,
  getEditorialPlaylist,
  getEditorialShelf,
  resolveEditorialTrackLinks,
} = editorialModule;

const { synchronizeDiscoveryCacheFromWorker } = persistenceModule;
const { buildFlowFromTemplate, listFlowTemplates } = flowTemplatesModule;

const OWNER = testUser(7, { permissions: { accessPlaylists: true, addAlbum: true } });
const summary = (id: number, title: string, curator: string = "Rod - Deezer Rock Editor") => ({
  id,
  title,
  nb_tracks: 50,
  picture_big: `https://img/${id}-500.jpg`,
  picture_xl: `https://img/${id}.jpg`,
  user: { name: curator },
});

let deezerTrackId = 0;
const deezerTrack = (title: string, artist: string, album = "Album") => ({
  id: ++deezerTrackId,
  title,
  artist: { name: artist },
  album: { title: album },
  duration: 200,
  preview: `https://cdnt-preview.dzcdn.net/${encodeURIComponent(title)}.mp3`,
});

type PlaylistRoute = { status?: number; body: unknown };

function stubPlaylistSources(
  t: TestContext,
  routes: Record<string, PlaylistRoute | ((url: URL) => PlaylistRoute)>,
) {
  const requests: string[] = [];
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
    const url = new URL(String(input));
    requests.push(`${url.pathname}${url.search}`);
    const route = routes[url.pathname];
    if (!route) {
      if (url.pathname.startsWith("/v1/")) {
        return Response.json({ error: "Not found" }, { status: 404 });
      }
      return Response.json({ error: { type: "DataException", code: 800 } });
    }
    const { status = 200, body } = typeof route === "function" ? route(url) : route;
    return Response.json(body, { status });
  });
  return requests;
}

const rockEssentials = (
  tracks: (
    | {
        id: number;
        title: string;
        artist: { name: string };
        album: { title: string };
        duration: number;
        preview: string;
      }
    | { id: number; title: string; artist: { name: string } }
  )[],
) => ({
  "/playlist/1306931615": {
    body: {
      id: 1306931615,
      title: "Rock Essentials",
      description: "The rock songs everyone should know.",
      nb_tracks: tracks.length,
      picture_big: "https://cdn-images.dzcdn.net/rock-500.jpg",
      picture_xl: "https://cdn-images.dzcdn.net/rock.jpg",
      creator: { name: "Rod - Deezer Rock Editor" },
    },
  },
  "/playlist/1306931615/tracks": { body: { data: tracks, total: tracks.length } },
});

const captureEnqueues = () => {
  const payloads: object[] = [];
  vi.spyOn(playlistOperationQueue, "enqueuePayload").mockImplementation(async (payload) => {
    payloads.push(payload);
    return { queued: true, operationId: payloads.length };
  });
  return payloads;
};

beforeEach(() => {
  resetDatabase(db);
  dbOps.updateSettings({
    integrations: {},
    onboardingComplete: true,
    flows: [],
    staticPlaylists: [],
  });
  invalidateFlowPlaylistConfigCache();
});

afterEach(() => {
  downloadWorker.stop();
});

afterAll(async () => {
  await cleanupIsolatedState(isolatedState);
});

test("native browsing, covers, opening and saving share one index and one published edition", async (t) => {
  seedPlaylistOwner(db, 7);
  clearMetadataProviderCaches();
  t.onTestFinished(clearMetadataProviderCaches);
  dbOps.updateDiscoveryCache(
    { basedOn: [{ name: "Davis", source: "local" }], topGenres: ["Jazz"] },
    "user:7",
  );
  t.onTestFinished(() => dbOps.invalidateDiscoveryCache("user:7"));
  const requests = stubPlaylistSources(t, {
    "/v1/playlists": { body: poolIndex },
    "/v1/playlists/1960s-jazz/0": { body: sixties },
  });
  vi.spyOn(downloadWorker, "start").mockImplementation(async () => {});
  const payloads = captureEnqueues();
  const shelf = await getCatalogShelf(7);
  assert.match(shelf.forYou[0]!.name, /Jazz/);
  assert.ok(shelf.categories.every(({ playlists }) => playlists.length === 1));
  const category = await getCatalogShelf(7, "all", "genre-jazz");
  const jazz = category.categories.find(({ id }) => id === "genre-jazz");
  assert.ok(jazz?.playlists.some(({ id }) => id === "essentials-bebop"));
  const id = "1960s-jazz";
  const card = jazz?.playlists.find((entry) => entry.id === id);
  assert.ok(card);
  assert.equal((await getBrowseCover(OWNER, "discovery", id))?.title, card.name);
  await assert.rejects(getBrowsePlaylist(OWNER, "discovery", "1980s-jazz"), { statusCode: 404 });
  assert.deepEqual(requests, ["/v1/editorial", "/v1/playlists"]);
  const [first, second] = await Promise.all([
    getBrowsePlaylist(OWNER, "discovery", id),
    getBrowsePlaylist(OWNER, "discovery", id),
  ]);
  assert.equal(first.artworkUrl, card.artworkUrl);
  assert.deepEqual(first, second);
  assert.equal(first.tracks.length, 30);
  assert.deepEqual(
    first.tracks.map((track) => track.artistName),
    sixties.tracks.map((track) => track.artistName),
  );
  assert.equal(new Set(first.tracks.map((track) => track.artistName)).size, 30);
  assert.ok(first.tracks.every((track) => track.albumName === "Sixties"));
  assert.deepEqual(flowPlaylistConfig.getStaticPlaylistsOwnedByUser(7), []);
  const added = await saveBrowsePlaylist(OWNER, "discovery", id);
  await processPlaylistOperation(v.parse(playlistOperationSchema, payloads[0]));
  const saved = flowPlaylistConfig.getStaticPlaylist(added.playlistId);
  assert.equal(saved?.importSource?.provider, "aurral-discovery");
  assert.equal(saved?.importSource?.externalId, id);
  assert.equal(saved?.importSource?.artworkUrl, card.artworkUrl);
  assert.deepEqual(
    saved?.tracks.map((track) => track.trackName),
    first.tracks.map((track) => track.trackName),
  );
  assert.ok(saved?.tracks.every((track) => track.trackMbid && track.albumMbid && track.artistMbid));
  addDiscoveryFeedback(7, { action: "block_artist", artistName: first.tracks[0]!.artistName });
  const changed = await getBrowsePlaylist(OWNER, "discovery", id);
  assert.ok(changed.tracks.every((track) => track.artistName !== first.tracks[0]!.artistName));
  const channel = await getExplorePage(7, "decade-60s");
  assert.ok(channel);
  assert.equal(channel.music.length, 29);
  assert.ok(
    channel.music.every(
      (track) => track.albumTitle === "Sixties" && track.artistName !== first.tracks[0]!.artistName,
    ),
  );
  assert.deepEqual(channel.sections[0]?.playlists.map((p) => p.id).sort(), [
    "1960s-bebop",
    "1960s-jazz",
    "1960s-rock",
  ]);
  blockTag(7, "Jazz");
  assert.equal(await getExplorePage(7, "genre-jazz"), null);
  const decades = await getExplorePage(7, "decades");
  assert.deepEqual(
    decades?.sections
      .find((row) => row.id === "decade-60s")
      ?.playlists.map((p) => p.id)
      .sort(),
    ["1960s-bebop", "1960s-rock"],
  );
  const skipped = await syncStaticPlaylistImport({
    playlistId: added.playlistId,
    user: OWNER,
    force: true,
  });
  assert.equal(skipped.reason, "source-empty");
  assert.equal(flowPlaylistConfig.getStaticPlaylist(added.playlistId)?.tracks.length, 30);
  assert.deepEqual(requests, [
    "/v1/editorial",
    "/v1/playlists",
    `/v1/playlists/1960s-jazz/0?v=${version}`,
  ]);
});

test("Playlist picks sample each section before filling from other recommendations", () => {
  const fresh = { id: "fresh" };
  const cuts = { id: "cuts" };
  const other = { id: "other" };
  const rows = [{ playlists: [fresh, { id: "second" }, other] }, { playlists: [cuts] }];
  const picks = playlistHighlights(rows, [fresh, other, { id: "new" }]);
  assert.deepEqual(
    picks.map((p) => p.id),
    ["fresh", "cuts", "second", "new"],
  );
});

test("artist pages use current credits without opening every playlist or guessing from tags", async (t) => {
  clearMetadataProviderCaches();
  t.onTestFinished(clearMetadataProviderCaches);
  const artist = jazzPool.artists[50]!;
  const requests = stubPlaylistSources(t, {
    [`/v1/artist/${artist.id}`]: { body: { ...artist, topTracks: artist.tracks } },
    "/v1/playlists": { body: poolIndex },
    "/v1/playlist-artists/ab": {
      body: {
        artists: {
          [artist.id]: {
            "1960s-jazz": version,
            "1970s-jazz": "11111111111111111",
            retired: version,
          },
        },
      },
    },
  });
  const shelf = await getArtistEditions(7, artist.id);
  assert.deepEqual(
    shelf.map(({ id }) => id),
    [`artist-${artist.id}`, "1960s-jazz"],
  );
  assert.deepEqual(await getArtistEditions(7, artist.id), shelf);
  addDiscoveryFeedback(7, { action: "block_artist", artistId: artist.id });
  assert.deepEqual(await getArtistEditions(7, artist.id), []);
  assert.deepEqual(requests, [
    `/v1/artist/${artist.id}`,
    "/v1/editorial",
    "/v1/playlist-artists/ab",
    "/v1/playlists",
  ]);
});

test("Discover promotes timely picks while archived years and themed lists stay browsable", async (t) => {
  clearMetadataProviderCaches();
  t.onTestFinished(clearMetadataProviderCaches);
  const base = { version, genres: ["jazz"], image: null };
  const genres = Array.from({ length: 80 }, (_, i) => ({
    key: "style-" + i,
    name: "Style " + i,
    artists: 80,
    related: [],
  }));
  const extras = [
    ...genres.map(({ key, name }) => ({
      ...base,
      kind: "essentials",
      id: "essentials-" + key,
      name,
      genres: [key],
    })),
    ...["fresh", "now", "rising"].map((kind) => ({
      ...base,
      kind,
      id: "chart-" + kind,
      name: kind,
      genres: [],
    })),
    { ...base, kind: "fresh", id: "fresh-jazz", name: "Fresh Jazz" },
    { ...base, kind: "year", id: "best-2002", year: 2002, genres: [], name: "Best of 2002" },
    { ...base, kind: "seasonal", id: "season-summer-jazz", name: "Jazz Summer Days" },
    {
      ...base,
      kind: "seasonal",
      id: "season-christmas-jazz",
      name: "Christmas Jazz",
      spotlight: true,
    },
    {
      ...base,
      kind: "blend",
      id: "blend-test",
      genres: ["jazz", "bebop", "rock"],
      name: "In the Blue",
    },
  ];
  stubPlaylistSources(t, {
    "/v1/playlists": {
      body: {
        genres: [...poolIndex.genres, ...genres],
        playlists: [...poolIndex.playlists, ...extras],
      },
    },
  });
  const explore = await getExplorePage(7);
  assert.ok(explore);
  const featured = explore.sections.flatMap((section) => section.playlists.map((p) => p.id));
  assert.ok(featured.includes("season-christmas-jazz"));
  assert.ok(!featured.includes("season-summer-jazz"));
  assert.ok(!featured.includes("best-2002"));
  assert.equal(new Set(featured).size, featured.length);
  const decades = await getExplorePage(7, "decades");
  assert.deepEqual(
    decades?.sections
      .filter((row) => row.playlists.some((p) => p.id === "best-2002"))
      .map((row) => row.id),
    ["decade-2000s"],
  );
  const archive = await getExplorePage(7, "decade-2000s", "years");
  assert.equal(archive?.sections[0]?.playlists[0]?.id, "best-2002");
  const home = (await getCatalogShelf(7, "featured")).forYou.map(({ id }) => id);
  assert.equal(home.length, new Set(home).size);
  assert.ok(home.includes("season-christmas-jazz"));
  assert.ok(home.includes("fresh-jazz"));
  assert.ok(!home.includes("season-summer-jazz"));
  assert.ok(!home.includes("best-2002"));
  const full = (await getCatalogShelf(7, "featured", "for-you")).forYou.map(({ id }) => id);
  assert.deepEqual(full.slice(0, home.length), home);
  assert.equal(full.length, 60);
  assert.equal(new Set(full).size, 60);
  for (const id of ["chart-fresh", "chart-now", "chart-rising"]) assert.ok(full.includes(id), id);
  assert.ok(full.filter((id) => id.endsWith("-jazz")).length >= 3);
  const archived = await getCatalogShelf(7, "all", "decade-2000s");
  assert.ok(archived.categories[0]?.playlists.some(({ id }) => id === "best-2002"));
  blockTag(7, "Rock");
  const jazz = await getCatalogShelf(7, "all", "genre-jazz");
  const ids = jazz.categories[0]!.playlists.map(({ id }) => id);
  assert.ok(ids.includes("season-summer-jazz"));
  assert.ok(!ids.includes("blend-test"));
});

test("Explore ranks fresh, deep cuts, blends and eras by listener taste instead of alphabetical order", async (t) => {
  clearMetadataProviderCaches();
  t.onTestFinished(clearMetadataProviderCaches);
  dbOps.updateDiscoveryCache(
    { basedOn: [{ name: "Davis", source: "local" }], topGenres: ["Jazz"] },
    "user:7",
  );
  t.onTestFinished(() => dbOps.invalidateDiscoveryCache("user:7"));
  const base = { version, image: null };
  const alphaGenres = [
    { key: "abstract-hip-hop", name: "Abstract Hip Hop", artists: 80, related: [] },
    { key: "aggrotech", name: "Aggrotech", artists: 80, related: [] },
    { key: "jazz", name: "Jazz", artists: 80, related: ["bebop"] },
    { key: "bebop", name: "Bebop", artists: 80, related: ["jazz"] },
    { key: "rock", name: "Rock", artists: 80, related: [] },
  ];
  const playlists = [
    {
      ...base,
      kind: "fresh",
      id: "fresh-abstract-hip-hop",
      name: "Fresh Abstract Hip Hop",
      genres: ["abstract-hip-hop"],
    },
    {
      ...base,
      kind: "fresh",
      id: "fresh-aggrotech",
      name: "Fresh Aggrotech",
      genres: ["aggrotech"],
    },
    { ...base, kind: "fresh", id: "fresh-jazz", name: "Fresh Jazz", genres: ["jazz"] },
    { ...base, kind: "fresh", id: "chart-fresh", name: "Radar Weekly", genres: [] },
    {
      ...base,
      kind: "deep-cuts",
      id: "deep-cuts-abstract-hip-hop",
      name: "Abstract Hip Hop Deep Cuts",
      genres: ["abstract-hip-hop"],
    },
    {
      ...base,
      kind: "deep-cuts",
      id: "deep-cuts-aggrotech",
      name: "Aggrotech Deep Cuts",
      genres: ["aggrotech"],
    },
    { ...base, kind: "deep-cuts", id: "deep-cuts-jazz", name: "Jazz Deep Cuts", genres: ["jazz"] },
    {
      ...base,
      kind: "blend",
      id: "blend-0000",
      name: "Abstract Hip Hop + Aggrotech + Rock",
      genres: ["abstract-hip-hop", "aggrotech", "rock"],
    },
    { ...base, kind: "blend", id: "blend-ffff", name: "Slow Burn", genres: ["jazz", "bebop"] },
    {
      ...base,
      kind: "essentials",
      id: "essentials-jazz",
      name: "Jazz Essentials",
      genres: ["jazz"],
    },
    {
      ...base,
      kind: "essentials",
      id: "essentials-aggrotech",
      name: "Aggrotech Essentials",
      genres: ["aggrotech"],
    },
  ];
  stubPlaylistSources(t, {
    "/v1/playlists": { body: { genres: alphaGenres, playlists } },
  });
  const explore = await getExplorePage(7);
  assert.ok(explore);
  const sectionIds = (id: string) =>
    explore.sections.find((s) => s.id === id)?.playlists.map((p) => p.id) ?? [];
  assert.deepEqual(sectionIds("fresh").slice(0, 2), ["chart-fresh", "fresh-jazz"]);
  assert.equal(sectionIds("cuts")[0], "deep-cuts-jazz");
  assert.equal(sectionIds("blends")[0], "blend-ffff");
});

test("a stale or incomplete edition cannot become the source of a saved playlist", async (t) => {
  clearMetadataProviderCaches();
  t.onTestFinished(clearMetadataProviderCaches);
  const editions = [
    { ...sixties, version: "1123456789abcdef0" },
    { ...sixties, tracks: sixties.tracks.slice(1) },
    sixties,
  ];
  stubPlaylistSources(t, {
    "/v1/playlists": { body: poolIndex },
    "/v1/playlists/1960s-jazz/0": () => ({ body: editions.shift() }),
  });
  const open = () => getBrowsePlaylist(OWNER, "discovery", "1960s-jazz");
  await assert.rejects(open);
  await assert.rejects(open);
  assert.equal((await open()).tracks.length, 30);
});

test("More Like draws related artists from one pool for a listener who plays the seed", async (t) => {
  clearMetadataProviderCaches();
  t.onTestFinished(clearMetadataProviderCaches);
  const seed = jazzPool.artists[0]!;
  const related = jazzPool.artists[76]!;
  const seedSong = "55555555-5555-4555-8555-000000000001";
  const requests = stubPlaylistSources(t, {
    "/v1/playlists": { body: poolIndex },
    "/v1/playlist-pools/jazz": { body: jazzPool },
    [`/v1/recording/${seedSong}/similar`]: {
      body: {
        tracks: [1, 2].map((n) => ({
          ...related.tracks[0],
          recordingId: `66666666-6666-4666-8666-00000000000${n}`,
          title: `Related ${n}`,
          artistId: related.id,
          artistName: related.name,
          genres: ["Jazz"],
        })),
      },
    },
  });
  const now = Date.now();
  await dbOps.setMetadataResponseAsync(`${getMetadataBaseUrl()}/v1/artist/${seed.id}:{}`, {
    value: {
      id: seed.id,
      name: seed.name,
      genres: ["Jazz"],
      topTracks: [{ recordingId: seedSong, title: "Seed song" }],
      similar: [{ id: related.id, name: related.name, score: 1 }],
    },
    freshUntil: now + 86400000,
    staleUntil: now + 172800000,
  });
  db.prepare("INSERT INTO users (id, username, password_hash) VALUES (7,'listener','x')").run();
  const artist = libraryStore.upsertLibraryArtist({
    identityKey: seed.id,
    name: seed.name,
    mbid: seed.id,
    metadata: { genres: ["Jazz"] },
  });
  const record = libraryStore.upsertLibraryAlbum({
    identityKey: "jazz",
    artistId: artist.id,
    title: "LP",
    releaseDate: "1964-05",
  });
  const track = libraryStore.upsertLibraryTrack({
    identityKey: "track:jazz",
    artistName: seed.name,
    title: seed.tracks[0]!.title,
  });
  libraryStore.linkLibraryAlbumTrack({ albumId: record.id, trackId: track.id, trackNumber: 1 });
  const insert = db.prepare(
    "INSERT INTO play_events(user_id, track_id, artist, artist_mbid, title, album_key, played_at, source, created_at) VALUES(7,?,?,?,?,?,?,'test',0)",
  );
  for (const [index, song] of seed.tracks.entries())
    insert.run(
      index ? String(index + 1) : "song:track%3Ajazz",
      seed.name,
      seed.id,
      song.title,
      record.identity_key,
      now - index,
    );
  const id = `more-like-${seed.id}`;
  assert.ok((await getCatalogShelf(7)).forYou.some((entry) => entry.id === id));
  assert.ok(!(await getCatalogShelf(8)).forYou.some((entry) => entry.id === id));
  assert.deepEqual((await getExplorePage(7))?.songs, []);
  libraryStore.upsertLibraryMediaFile({
    trackId: track.id,
    albumId: record.id,
    source: "aurral",
    path: "/music/jazz.flac",
    format: "flac",
  });
  const songs = (await getExplorePage(7))?.songs;
  assert.equal(songs?.[0]?.track.streamPath, `/library/stream/${record.id}/${track.id}`);
  assert.deepEqual(
    songs?.map((song) => [song.artist, song.topic.id, song.editionId]),
    [[seed.name, "genre-jazz", "1960s-jazz"]],
  );
  assert.deepEqual((await getExplorePage(8))?.songs, []);
  assert.deepEqual(requests, ["/v1/editorial", "/v1/playlists"]);
  const playlist = await getBrowsePlaylist(OWNER, "discovery", id);
  assert.ok(playlist.tracks.slice(0, 2).some((track) => track.artistName === related.name));
  assert.ok(playlist.tracks.every((track) => track.artistName !== seed.name));
  assert.equal(playlist.tracks.length, 30);
  assert.equal(playlist.tracks.filter((track) => track.artistName === related.name).length, 2);
  assert.deepEqual(requests, [
    "/v1/editorial",
    "/v1/playlists",
    `/v1/recording/${seedSong}/similar`,
    "/v1/playlist-pools/jazz",
  ]);
  addDiscoveryFeedback(7, { action: "block_artist", artistId: seed.id });
  assert.deepEqual((await getExplorePage(7))?.songs, []);
  await assert.rejects(getBrowsePlaylist(OWNER, "discovery", id), { statusCode: 404 });
});

test("a delisted edition behaves like a missing playlist even when the index still lists it", async (t) => {
  clearMetadataProviderCaches();
  t.onTestFinished(clearMetadataProviderCaches);
  const requests = stubPlaylistSources(t, {
    "/v1/playlists": { body: poolIndex },
    "/v1/playlists/essentials-bebop/0": { status: 404, body: {} },
  });
  await assert.rejects(getBrowsePlaylist(OWNER, "discovery", "essentials-bebop"), {
    statusCode: 404,
    code: "PLAYLIST_NOT_FOUND",
  });
  assert.deepEqual(requests, [
    "/v1/editorial",
    "/v1/playlists",
    `/v1/playlists/essentials-bebop/0?v=${version}`,
  ]);
});

test("public recommendations use the listener's artists, keep credits and vary creators", async (t) => {
  resetCommunityShelf();
  t.onTestFinished(resetCommunityShelf);
  const lists = [
    { id: "new", handle: "lee", artists: ["Unrelated"] },
    { id: "old", handle: "rob", artists: ["Band", "Davis"] },
    { id: "repeat", handle: "rob", artists: ["Davis"] },
    { id: "legacy", handle: "liv", artist: "Davis" },
    { id: "title", handle: "will", title: "Hip-Hop Essentials", artist: "New band" },
    { id: "partial", handle: "pete", title: "Trap Classics", artist: "New band" },
  ];
  stubPlaylistSources(t, {
    "/v1/playlists": {
      body: {
        playlists: lists.map((list) => ({
          title: "Evening",
          trackCount: 20,
          publishedAt: 1,
          ...list,
        })),
      },
    },
  });
  db.prepare("INSERT INTO users (id, username, password_hash) VALUES (7,'listener','x')").run();
  db.prepare(
    "INSERT INTO play_events (user_id, track_id, artist, title, played_at, source, created_at) VALUES (7,'1','Davis','Blue',?,'test',0)",
  ).run(Date.now());
  const { playlists, recommended } = await getCommunityPlaylists(7);
  assert.deepEqual(recommended, ["old", "legacy"]);
  const mixed = withCommunityPicks(["a", "b", "c"], playlists, recommended ?? []);
  assert.deepEqual(
    mixed.map((item) => (typeof item === "string" ? item : item.curator)),
    ["a", "b", "@rob", "c", "@liv"],
  );
  assert.deepEqual((await getCommunityPlaylists(8)).recommended, ["new"]);
  t.onTestFinished(() => dbOps.invalidateDiscoveryCache("user:8"));
  for (const source of ["charts", "library"]) {
    dbOps.updateDiscoveryCache(
      { basedOn: [{ name: "Davis", source }], topGenres: ["Hip Hop"] },
      "user:8",
    );
    assert.deepEqual((await getCommunityPlaylists(8)).recommended, ["new"]);
  }
  dbOps.updateDiscoveryCache(
    { basedOn: [{ name: "Nas", source: "favorites" }], topGenres: ["Hip Hop", "Rap"] },
    "user:8",
  );
  assert.deepEqual((await getCommunityPlaylists(8)).recommended, ["title"]);
});

test("Community recognizes a matching era and late credits without sending the listener's history", async (t) => {
  resetCommunityShelf();
  t.onTestFinished(resetCommunityShelf);
  const jazz = { genres: ["jazz"], decades: [1960], eras: [{ genre: "jazz", decade: 1960 }] };
  const keys = (name: string, id?: string) => artistProbeKeys({ name, id }).map(creditKey);
  const candidates = [
    {
      id: "familiar",
      artistKeys: keys("Alias", jazzPool.artists[1]!.id),
      artistCount: 10,
      artists: ["Another"],
    },
    { id: "namesake", artistKeys: keys("Player 1", jazzPool.artists[45]!.id) },
    { id: "genre", style: { ...jazz, decades: [1990], eras: [{ genre: "jazz", decade: 1990 }] } },
    { id: "era", style: { ...jazz, eras: [...jazz.eras, { genre: "folk", decade: 1990 }] } },
    { id: "blocked", style: jazz, artistKeys: [...keys("Player 2"), ...keys("Excluded")] },
    {
      id: "different",
      style: { genres: ["reggae"], decades: [1960], eras: [] },
      title: "Jazz in the title",
    },
  ];
  const requests = stubPlaylistSources(t, {
    "/v1/playlists": {
      body: {
        playlists: candidates.map((item) => ({
          title: "Saturday",
          handle: item.id,
          trackCount: 30,
          publishedAt: 1,
          ...item,
        })),
      },
    },
  });
  db.prepare("INSERT INTO users (id, username, password_hash) VALUES (7,'listener','x')").run();
  const play = db.prepare(
    "INSERT INTO play_events(user_id, track_id, artist, title, album_key, played_at, source, created_at) VALUES(7,'1',?,?,?,?,'test',0)",
  );
  for (let i = 0; i < 5; i++) {
    const name = "Player " + i;
    const artist = libraryStore.upsertLibraryArtist({
      identityKey: name,
      name,
      mbid: jazzPool.artists[i]!.id,
      metadata: { genres: ["Jazz"] },
    });
    const album = libraryStore.upsertLibraryAlbum({
      identityKey: name,
      artistId: artist.id,
      title: "LP",
      releaseDate: "1965-03",
    });
    play.run(name, "Song", album.identity_key, Date.now());
  }
  addDiscoveryFeedback(7, { action: "block_artist", artistName: "Excluded" });
  const community = await getCommunityPlaylists(7);
  assert.deepEqual(community.recommended, ["era", "genre", "familiar"]);
  assert.ok(community.styles);
  assert.deepEqual(Object.keys(community.styles).sort(), ["different", "era", "genre"]);
  blockTag(7, "Folk");
  assert.deepEqual((await getCommunityPlaylists(7)).recommended, ["genre", "familiar"]);
  blockTag(7, "Jazz");
  assert.deepEqual((await getCommunityPlaylists(7)).recommended, ["familiar"]);
  assert.deepEqual(requests, ["/v1/playlists"]);
});

test("adding a Deezer playlist creates one synced library playlist with its tracks", async (t: import("vite-plus/test").TestContext) => {
  vi.spyOn(downloadWorker, "start").mockImplementation(async () => {});
  stubPlaylistSources(
    t,
    rockEssentials([
      deezerTrack("Back In Black", "AC/DC"),
      deezerTrack("Back In Black", "AC/DC"),
      deezerTrack("Paranoid", "Black Sabbath"),
      { id: 99, title: "", artist: { name: "Nobody" } },
    ]),
  );
  const payloads = captureEnqueues();

  const added = await addEditorialPlaylistToLibrary(OWNER, "1306931615");
  assert.equal(payloads.length, 1);
  await processPlaylistOperation(v.parse(playlistOperationSchema, payloads[0]));

  const playlist = flowPlaylistConfig.getStaticPlaylist(added.playlistId);
  assert.ok(playlist != null);
  assert.equal(playlist.name, "Rock Essentials");
  assert.equal(playlist.ownerUserId, 7);
  assert.equal(playlist.description, "The rock songs everyone should know.");
  assert.deepEqual(
    playlist.tracks.map((track) => `${track.artistName} - ${track.trackName} (${track.albumName})`),
    ["AC/DC - Back In Black (Album)", "Black Sabbath - Paranoid (Album)"],
  );
  assert.equal(playlist.importSource?.provider, "deezer-playlist");
  assert.equal(playlist.importSource?.externalId, "1306931615");
  assert.equal(playlist.importSource?.syncEnabled, true);
  const source = { provider: "deezer", id: "1306931615" };
  assert.deepEqual(browsePlaylistSource(playlist.importSource), source);
  assert.equal(browsePlaylistSource({ ...playlist.importSource, syncEnabled: false }), null);
  assert.deepEqual(
    browsePlaylistSource({
      provider: "plugin:deezer",
      externalId: "https://www.deezer.com/playlist/1306931615",
      syncEnabled: true,
    }),
    source,
  );
  assert.equal(playlist.importSource?.keepRemovedTracks, true);
  assert.equal(playlist.importSource?.artworkUrl, "https://cdn-images.dzcdn.net/rock.jpg");

  const again = await addEditorialPlaylistToLibrary(OWNER, "1306931615");
  assert.equal(again.alreadyAdded, true);
  assert.equal(again.playlistId, added.playlistId);
  assert.equal(payloads.length, 1);
  assert.equal(
    (await getEditorialPlaylist(OWNER, "1306931615")).libraryPlaylistId,
    added.playlistId,
  );
  assert.equal((await getEditorialPlaylist(testUser(8), "1306931615")).libraryPlaylistId, null);
});

test("a Deezer playlist skips a track Aurral can't read and still pages by what Deezer sent", async (t) => {
  const routes = rockEssentials([]);
  const requests = stubPlaylistSources(t, {
    ...routes,
    "/playlist/1306931615/tracks": (url) =>
      url.searchParams.get("index") === "0"
        ? {
            body: {
              data: [
                { id: 1, title: { text: "Broken" }, artist: { name: "Nobody" } },
                deezerTrack("Back In Black", "AC/DC"),
              ],
              next: "https://api.deezer.com/playlist/1306931615/tracks?index=2",
            },
          }
        : { body: { data: [deezerTrack("Paranoid", "Black Sabbath")] } },
  });

  const playlist = await getEditorialPlaylist(OWNER, "1306931615");

  assert.deepEqual(
    playlist.tracks.map((track) => `${track.artistName} - ${track.trackName}`),
    ["AC/DC - Back In Black", "Black Sabbath - Paranoid"],
  );
  assert.deepEqual(
    requests
      .filter((request) => request.startsWith("/playlist/1306931615/tracks"))
      .map((request) => new URLSearchParams(request.split("?")[1]).get("index")),
    ["0", "2"],
  );
});

test("a Deezer playlist keeps tracks whose album has no cover", async (t) => {
  stubPlaylistSources(t, {
    ...rockEssentials([]),
    "/playlist/1306931615": {
      body: { id: 1306931615, title: "Rock Essentials", picture_xl: null, picture_big: null },
    },
    "/playlist/1306931615/tracks": {
      body: {
        data: [
          {
            ...deezerTrack("No Refunds", "Los Bitchos"),
            album: { id: 1, title: "No Refunds", cover_medium: null, cover_xl: null },
          },
        ],
      },
    },
  });

  const playlist = await getEditorialPlaylist(OWNER, "1306931615");

  assert.deepEqual(
    playlist.tracks.map((track) => [`${track.artistName} - ${track.trackName}`, track.artworkUrl]),
    [["Los Bitchos - No Refunds", null]],
  );
});

test("songs already in the Library play in full and the rest stay previews", async (t) => {
  const recording = "da41a13a-6736-40a7-a94b-e4e97014cd24";
  resetCommunityShelf();
  t.onTestFinished(resetCommunityShelf);
  stubPlaylistSources(t, {
    ...rockEssentials([
      deezerTrack("Owned Song", "Owned Band"),
      deezerTrack("New Song", "Someone"),
    ]),
    "/v1/playlists": { body: { playlists: [] } },
    "/v1/playlists/public": {
      body: {
        id: "public",
        handle: "lee",
        manifest: {
          kind: "playlist",
          title: "Live",
          tracks: [{ artistName: "Owned Band", title: "Earlier title", trackMbid: recording }],
        },
      },
    },
  });
  const artist = libraryStore.upsertLibraryArtist({
    identityKey: "artist:owned",
    name: "Owned Band",
  });
  const album = libraryStore.upsertLibraryAlbum({
    identityKey: "album:owned",
    artistId: artist.id,
    title: "Album",
  });
  const track = libraryStore.upsertLibraryTrack({
    identityKey: "track:owned",
    mbid: recording,
    title: "Owned Song",
    artistName: "Owned Band",
  });
  libraryStore.linkLibraryAlbumTrack({ albumId: album.id, trackId: track.id, trackNumber: 1 });
  libraryStore.upsertLibraryMediaFile({
    trackId: track.id,
    albumId: album.id,
    source: "aurral",
    path: "/music/owned.flac",
    format: "flac",
  });

  const { tracks } = await getBrowsePlaylist(OWNER, "deezer", "1306931615");

  assert.deepEqual(
    tracks.map((entry) => [entry.trackName, entry.owned?.libraryTrackId ?? null]),
    [
      ["Owned Song", track.id],
      ["New Song", null],
    ],
  );
  assert.match(tracks[0]?.owned?.streamPath ?? "", /^\/library\/stream\//);
  const publicList = await getBrowsePlaylist(OWNER, "community", "public");
  assert.equal(publicList.tracks[0]?.owned?.libraryTrackId, track.id);
});

test("adding the same Deezer playlist twice at once queues it only once", async (t: import("vite-plus/test").TestContext) => {
  stubPlaylistSources(t, rockEssentials([deezerTrack("Paranoid", "Black Sabbath")]));
  const payloads = captureEnqueues();

  const [first, second] = await Promise.all([
    addEditorialPlaylistToLibrary(OWNER, "1306931615"),
    addEditorialPlaylistToLibrary(OWNER, "1306931615"),
  ]);

  assert.equal(payloads.length, 1);
  assert.equal(second.playlistId, first.playlistId);
});

test("duplicate Deezer tracks keep the preview and artwork of the first entry", async (t: import("vite-plus/test").TestContext) => {
  const first = {
    ...deezerTrack("Paranoid", "Black Sabbath"),
    id: 101,
    preview: "https://p/first.mp3",
    album: { id: 1, title: "Paranoid", cover_medium: "https://c/first.jpg" },
  };
  const later = {
    ...deezerTrack("Paranoid", "Black Sabbath"),
    id: 102,
    preview: "https://p/later.mp3",
    album: { id: 2, title: "Paranoid", cover_medium: "https://c/later.jpg" },
  };
  stubPlaylistSources(t, rockEssentials([first, later]));

  const { tracks } = await getEditorialPlaylist(OWNER, "1306931615");

  const [track] = tracks;
  assert.equal(tracks.length, 1);
  assert.equal(track?.preview_url, "/api/deezer/preview/101.mp3");
  assert.equal(track?.artworkUrl, "https://c/first.jpg");
  assert.equal(track?.deezerAlbumId, "1");
});

test("a Deezer playlist whose name is taken gets a distinct library name", async (t: import("vite-plus/test").TestContext) => {
  vi.spyOn(downloadWorker, "start").mockImplementation(async () => {});
  stubPlaylistSources(t, rockEssentials([deezerTrack("Paranoid", "Black Sabbath")]));
  const payloads = captureEnqueues();
  flowPlaylistConfig.createStaticPlaylist({ name: "rock essentials", ownerUserId: 7 });

  const added = await addEditorialPlaylistToLibrary(OWNER, "1306931615");
  await processPlaylistOperation(v.parse(playlistOperationSchema, payloads[0]));

  assert.equal(
    flowPlaylistConfig.getStaticPlaylist(added.playlistId)?.name,
    "Rock Essentials (Deezer)",
  );
});

test("adding fails without creating anything when Deezer is unavailable", async (t: import("vite-plus/test").TestContext) => {
  stubPlaylistSources(t, { "/playlist/1306931615": { status: 503, body: {} } });
  const payloads = captureEnqueues();

  await assert.rejects(addEditorialPlaylistToLibrary(OWNER, "1306931615"), { statusCode: 502 });
  await assert.rejects(addEditorialPlaylistToLibrary(OWNER, "../admin"), { statusCode: 400 });
  assert.equal(payloads.length, 0);
  assert.deepEqual(flowPlaylistConfig.getStaticPlaylistsOwnedByUser(7), []);
});

test("syncing a Deezer library playlist follows the editor's changes", async (t: import("vite-plus/test").TestContext) => {
  seedPlaylistOwner(db, 7);
  vi.spyOn(downloadWorker, "start").mockImplementation(async () => {});
  const catalogue = rockEssentials([deezerTrack("Thunderstruck", "AC/DC")]);
  stubPlaylistSources(t, catalogue);
  const playlist = flowPlaylistConfig.createStaticPlaylist({
    name: "Rock Essentials",
    ownerUserId: 7,
    tracks: [{ artistName: "AC/DC", trackName: "Back In Black" }],
    importSource: {
      provider: "deezer-playlist",
      externalId: "1306931615",
      syncEnabled: true,
      syncIntervalHours: 24,
      keepRemovedTracks: false,
    },
  });

  const result = await syncStaticPlaylistImport({
    playlistId: playlist.id,
    user: OWNER,
    force: true,
  });

  assert.equal(result.trackCount, 1);
  assert.deepEqual(
    flowPlaylistConfig.getStaticPlaylist(playlist.id)!.tracks.map((track) => track.trackName),
    ["Thunderstruck"],
  );
  const description = () => flowPlaylistConfig.getStaticPlaylist(playlist.id)?.description;
  assert.equal(description(), "The rock songs everyone should know.");
  catalogue["/playlist/1306931615"].body.description = "New picks";
  const sync = () =>
    syncStaticPlaylistImport({ playlistId: playlist.id, user: OWNER, force: true });
  await sync();
  assert.equal(description(), "New picks");
  for (const edited of ["My picks", null]) {
    flowPlaylistConfig.updateStaticPlaylist(playlist.id, { description: edited });
    await sync();
    assert.equal(description(), edited);
  }
});

test("the shelf keeps categories that loaded, lists each playlist once, and drops thin ones", async (t: import("vite-plus/test").TestContext) => {
  const moods = "Rudy - Deezer Moods Editor";
  const requests = stubPlaylistSources(t, {
    "/chart/0/playlists": {
      body: {
        data: [summary(1, "80s Hits"), summary(2, "Today's Hits"), summary(4, "Viral Hits")],
      },
    },
    "/chart/152/playlists": {
      body: {
        data: [
          summary(1, "80s Hits"),
          summary(3, "Rock Essentials"),
          summary(5, "Rock Ballads"),
          summary(6, "Classic Rock"),
          summary(7, "Rap Bangers"),
        ],
      },
    },
    "/chart/116/playlists": { body: { data: [summary(7, "Rap Bangers")] } },
    "/chart/132/playlists": { status: 500, body: {} },
    "/search/playlist": (url: URL) => ({
      body: {
        data:
          url.searchParams.get("q") === "chill"
            ? [
                summary(8, "Chill Vibes", moods),
                summary(9, "Evening Chill", moods),
                summary(10, "my chill mix", "someone"),
                summary(11, "Chill Lofi", moods),
              ]
            : [],
      },
    }),
  });

  const { categories, forYou } = await getEditorialShelf(OWNER);

  assert.deepEqual(
    categories.map((category) => [
      category.group,
      category.name,
      category.playlists.map((playlist) => playlist.name),
    ]),
    [
      ["genre", "Popular", ["80s Hits", "Today's Hits", "Viral Hits"]],
      ["genre", "Rock", ["Rock Essentials", "Rock Ballads", "Classic Rock", "Rap Bangers"]],
      ["mood", "Chill", ["Chill Vibes", "Evening Chill", "Chill Lofi"]],
    ],
  );
  assert.deepEqual([...forYou], []);

  const loaded = requests.length;
  const featured = await getEditorialShelf(OWNER, "featured");
  assert.deepEqual(
    featured.categories.map((category) => category.name),
    ["Popular"],
  );
  assert.equal(requests.length, loaded);

  vi.resetModules();
  const restarted = await import("../../backend/services/discovery/editorialPlaylists.ts");
  assert.deepEqual((await restarted.getEditorialShelf(OWNER)).categories, categories);
  const answered = ["/chart/0/playlists", "/chart/152/playlists", "/chart/116/playlists"];
  assert.deepEqual(
    requests.slice(loaded).filter((request) => answered.includes(request.split("?")[0]!)),
    [],
  );
  assert.ok(!requests.slice(loaded).some((request) => request.startsWith("/search/playlist")));
  const restartedAt = requests.length;

  const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 25 * 60 * 60 * 1000);
  const stale = await restarted.getEditorialShelf(OWNER, "featured");
  clock.mockRestore();
  assert.deepEqual(stale.categories, featured.categories);
  assert.deepEqual(requests.slice(restartedAt), ["/chart/0/playlists?limit=24"]);
});

test("For you matches Deezer editor playlists to the user's top genres and tags", async (t: import("vite-plus/test").TestContext) => {
  synchronizeDiscoveryCacheFromWorker({
    topGenres: ["Shoegaze"],
    topTags: ["shoegaze", "Post-Punk"],
  });
  t.onTestFinished(() => synchronizeDiscoveryCacheFromWorker({ topGenres: [], topTags: [] }));
  const searches: (string | null)[] = [];
  stubPlaylistSources(t, {
    "/search/playlist": (url: URL) => {
      const query = url.searchParams.get("q");
      searches.push(query);
      if (query === "post-punk") return { status: 500, body: {} };
      return {
        body: {
          data: [
            summary(10, "Shoegaze Essentials", "Georges - Deezer Alternative Editor"),
            summary(11, "my shoegaze mix", "someone"),
            summary(12, "Dream Pop & Shoegaze", "Georges - Deezer Alternative Editor"),
            summary(13, "Nu Gaze", "Georges - Deezer Alternative Editor"),
          ],
        },
      };
    },
  });

  const { forYou, categories } = await getEditorialShelf(OWNER);

  assert.deepEqual(searches.sort(), ["post-punk", "shoegaze"]);
  assert.deepEqual(
    forYou.map((playlist) => [playlist.name, playlist.artworkUrl]),
    [
      ["Shoegaze Essentials", "https://img/10-500.jpg"],
      ["Dream Pop & Shoegaze", "https://img/12-500.jpg"],
    ],
  );
  assert.ok(categories.length > 0);
  db.prepare("INSERT INTO users (id,username,password_hash) VALUES (7,'listener','')").run();
  db.prepare(
    "INSERT INTO subsonic_stars (user_id,entity_kind,entity_key,created_at) VALUES (7,'playlist','deezer:10',1)",
  ).run();
  const next = await getEditorialShelf(OWNER);
  assert.deepEqual(
    next.forYou.map((playlist) => playlist.id),
    ["12", "13"],
  );
});

test("an artist's playlists put the artist's own first, then Deezer editors, then everyone else", async (t: import("vite-plus/test").TestContext) => {
  const requests = stubPlaylistSources(t, {
    "/artist/399/playlists": {
      body: {
        data: [
          summary(20, "my radiohead mix", "someone"),
          summary(21, "90s Alternative", "Georges - Deezer Alternative Editor"),
          summary(22, "100% Radiohead", "Deezer Artist Editor"),
          summary(23, "Rock Essentials"),
        ],
      },
    },
  });

  const playlists = await getArtistPlaylists("399");

  assert.deepEqual(
    playlists.map((playlist) => [playlist.provider, playlist.name]),
    [
      ["deezer", "100% Radiohead"],
      ["deezer", "90s Alternative"],
      ["deezer", "Rock Essentials"],
      ["deezer", "my radiohead mix"],
    ],
  );
  await getArtistPlaylists("399");
  assert.deepEqual(requests, ["/artist/399/playlists?limit=20"]);
  assert.deepEqual(await getArtistPlaylists("400"), []);
});

test("an album link without a Deezer album ID still finds the album", async () => {
  const artistMbid = "00000000-0000-4000-8000-000000000001";
  const albumMbid = "00000000-0000-4000-8000-000000000002";
  dbOps.setMusicbrainzArtistMbidCache("chart artist", artistMbid);
  dbOps.setDeezerMbidCache("aa:chart artist\0chart record", albumMbid);

  assert.deepEqual(
    await resolveEditorialTrackLinks({
      artistName: "Chart Artist",
      albumName: "Chart Record",
      deezerAlbumId: undefined,
    }),
    { artistMbid, albumMbid },
  );
});

test("a song on another artist's soundtrack opens the soundtrack", async () => {
  const artistMbid = "00000000-0000-4000-8000-000000000001";
  const soundtrack = "00000000-0000-4000-8000-000000000003";
  const ownSingle = "00000000-0000-4000-8000-000000000004";
  const release = (id: string, title: string, credit: string) => ({
    id: `${id}-release`,
    date: "2026-11-20",
    "artist-credit": [{ name: credit, artist: { id: credit === "Tove Lo" ? artistMbid : id } }],
    "release-group": { id, title },
  });
  const searches: string[] = [];
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
    const url = new URL(String(input));
    if (url.pathname === "/v1/search/artist") {
      return Response.json({ artists: [{ id: artistMbid, name: "Tove Lo", genres: [] }] });
    }
    if (url.pathname === "/v1/search/track" && url.searchParams.get("q") === "Indexed Song") {
      assert.equal(url.searchParams.get("artist"), "Tove Lo");
      return Response.json({
        tracks: [ownSingle, soundtrack].map((albumId) => ({
          recordingId: "00000000-0000-4000-8000-000000000005",
          title: "Indexed Song",
          artistId: artistMbid,
          artistName: "Tove Lo",
          albumId,
          albumTitle: albumId === soundtrack ? "Grand Theft Auto VI: The Album" : "Indexed Song",
        })),
      });
    }
    if (url.pathname !== "/ws/2/recording") return Response.json([]);
    searches.push(url.searchParams.get("query") ?? "");
    return Response.json({
      recordings: [
        {
          title: "Blood In Your Eyes",
          releases: [
            release(ownSingle, "Blood In Your Eyes", "Tove Lo"),
            release(soundtrack, "Grand Theft Auto VI: The Album", "Grand Theft Auto VI"),
          ],
        },
      ],
    });
  });

  assert.deepEqual(
    await resolveEditorialTrackLinks({
      artistName: "Tove Lo",
      albumName: "Grand Theft Auto VI: The Album",
      deezerAlbumId: "1119883012",
      trackName: "Blood In Your Eyes",
    }),
    { artistMbid, albumMbid: soundtrack },
  );
  assert.deepEqual(searches, [`recording:"Blood In Your Eyes" AND arid:${artistMbid}`]);

  assert.deepEqual(
    await resolveEditorialTrackLinks({
      artistName: "Tove Lo",
      albumName: "Grand Theft Auto VI: The Album",
      deezerAlbumId: "1119883012",
      trackName: "Indexed Song",
    }),
    { artistMbid, albumMbid: soundtrack },
  );
  assert.equal(searches.length, 1);
});

test("flow templates keep their recipe and need history for Listening History", () => {
  synchronizeDiscoveryCacheFromWorker({ basedOn: [] });
  const available = Object.fromEntries(
    listFlowTemplates(OWNER).map((template) => [template.id, template.available]),
  );
  assert.equal(available["release-radar"], true);
  assert.equal(available["focus-listening-history"], false);
  assert.throws(() => buildFlowFromTemplate(OWNER, "focus-listening-history"), {
    statusCode: 400,
  });
  assert.throws(() => buildFlowFromTemplate(OWNER, "nope"), { statusCode: 400 });

  const radar = buildFlowFromTemplate(OWNER, "release-radar");
  const created = flowPlaylistConfig.createFlow({ ...radar, ownerUserId: 7 });
  assert.equal(flowPlaylistConfig.getFlow(created.id)!.discoverPresetId, "release-radar");
  assert.equal(flowPlaylistConfig.getFlow(created.id)!.mix.newReleases, 100);

  synchronizeDiscoveryCacheFromWorker({
    basedOn: [{ name: "Slowdive", source: "listenbrainz" }],
  });
  const history = buildFlowFromTemplate(OWNER, "focus-listening-history");
  assert.equal(history.recentListening, true);
  assert.deepEqual(history.relatedArtists, []);
  synchronizeDiscoveryCacheFromWorker({ basedOn: [] });
});

test("Listening History flows follow recent listening each time they run", async () => {
  const source = new FlowTrackSource();
  const seeds: string[] = [];
  source._getSimilarArtists = async (artist) => {
    seeds.push(artist);
    return [];
  };
  source._pickTrack = async (name) => ({ trackName: `${name} Song` });
  const flow = { ownerUserId: OWNER.id, recentListening: true, relatedArtists: ["Pinned"] };
  const context = { ownerUserId: OWNER.id };

  synchronizeDiscoveryCacheFromWorker({ basedOn: [{ name: "Slowdive", source: "listenbrainz" }] });
  const tracks = await source.getFocusTracks(4, flow, context);
  assert.deepEqual(
    tracks.map((track) => track.artistName),
    ["Pinned"],
  );
  synchronizeDiscoveryCacheFromWorker({ basedOn: [{ name: "Ride", source: "listenbrainz" }] });
  await source.getFocusTracks(4, flow, context);
  synchronizeDiscoveryCacheFromWorker({ basedOn: [] });

  assert.deepEqual(seeds, ["Pinned", "Slowdive", "Pinned", "Ride"]);
});
