import { test, beforeEach, afterAll, vi } from "vite-plus/test";
import assert from "node:assert/strict";
import {
  cleanupIsolatedState,
  resetDatabase,
  setupIsolatedBackend,
} from "../helpers/backendTestHarness.ts";

vi.mock("../../backend/services/apiClients/rateLimiter.ts", async (importOriginal) => {
  const { default: createRateLimiter } =
    await importOriginal<typeof import("../../backend/services/apiClients/rateLimiter.ts")>();
  return {
    default: (_minTime: number, options: Parameters<typeof createRateLimiter>[1]) =>
      createRateLimiter(0, options),
  };
});

const [
  isolatedState,
  { db },
  { dbOps },
  {
    getChartArtists,
    getChartTracks,
    getTrendingCharts,
    getTrendingGenreChart,
    refreshTrendingCharts,
    setTrendingRegion,
  },
  libraryStore,
] = await setupIsolatedBackend(
  "trending-charts",
  () => import("../../backend/config/db-sqlite.ts"),
  () => import("../../backend/db/helpers/index.ts"),
  () => import("../../backend/services/discovery/trendingCharts.ts"),
  () => import("../../backend/services/libraryMediaStore.ts"),
);

const DAY_MS = 24 * 60 * 60 * 1000;
const DAY_ONE = Date.parse("2026-10-01T12:00:00Z");
const ARTIST_MBID = "00000000-0000-4000-8000-000000000010";
const USER_ID = 1;

const track = (id: number, title: string = `Song ${id}`) => ({
  id,
  title,
  duration: 180,
  preview: `https://cdnt-preview.dzcdn.net/${id}.mp3`,
  artist: { name: `Artist ${id}` },
  album: { id: id * 10, title: `Album ${id}`, cover_medium: `https://img/${id}.jpg` },
});

const appleAlbum = (id: number, genre: string) => ({
  id: String(id),
  name: `Record ${id}`,
  artistName: `Band ${id}`,
  artworkUrl100: `https://is1.mzstatic.com/${id}/100x100bb.jpg`,
  releaseDate: "2026-09-01",
  genres: [{ name: genre }, { name: "Music" }],
});

type Source = {
  region: string;
  playlists: { id: number; title: string }[];
  chartTracks: number[];
  appleStorefronts: Record<string, ReturnType<typeof appleAlbum>[]>;
  appleFailures: ("timeout" | number)[];
  genreTracks: Record<string, number[]>;
  chartArtists: string[];
  artistsFail?: boolean;
};

let source: Source;
let requests: URL[] = [];

const json = (body: unknown, status: number = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

const respond = (url: URL) => {
  if (url.hostname === "rss.marketingtools.apple.com") {
    const failure = source.appleFailures.shift();
    if (failure === "timeout") throw new DOMException("The operation timed out", "TimeoutError");
    if (failure) return new Response("<html>Bad Gateway</html>", { status: failure });
    const albums = source.appleStorefronts[url.pathname.split("/")[3] ?? ""];
    return albums
      ? json({ feed: { results: albums } })
      : new Response("<html>Internal Server Error</html>", { status: 500 });
  }
  if (url.hostname === "data.aurral.org" && url.pathname === "/v1/ids") {
    const keys = url.searchParams.get("keys")?.split(",") ?? [];
    return json({
      ids: keys.includes("deezer-artist:77")
        ? { "deezer-artist:77": { artistId: ARTIST_MBID } }
        : {},
    });
  }
  if (url.hostname !== "api.deezer.com") return json({ error: "unexpected" }, 404);
  if (url.pathname === "/infos") return json({ country_iso: source.region });
  if (url.pathname === "/search/playlist") {
    const query = url.searchParams.get("q");
    return json({
      data: source.playlists
        .filter((playlist) => playlist.title === query)
        .flatMap((playlist) => [
          { ...playlist, id: playlist.id + 100, user: { id: 4036701362 } },
          { ...playlist, user: { id: 637006841 } },
        ]),
    });
  }
  if (/^\/playlist\/\d+\/tracks$/.test(url.pathname)) {
    return json({ data: source.chartTracks.map((id) => track(id)) });
  }
  if (url.pathname === "/chart/0/artists") {
    if (source.artistsFail) return json({}, 500);
    return json({
      data: source.chartArtists.map((name, index) => ({
        id: 77 + index,
        name,
        picture_xl: `https://img/${77 + index}.jpg`,
      })),
    });
  }
  if (url.pathname === "/artist/77") return json({ id: 77, nb_fan: 4200 });
  const genreTracks = source.genreTracks[url.pathname.match(/^\/chart\/(\d+)\/tracks$/)?.[1] ?? ""];
  if (genreTracks) return json({ data: genreTracks.map((id) => track(id)) });
  return json({ error: { code: 800 } });
};

const refreshAt = (now: number) => refreshTrendingCharts({ now, force: true });

beforeEach(() => {
  resetDatabase(db);
  dbOps.setMusicbrainzArtistMbidCache("chart star", ARTIST_MBID);
  requests = [];
  source = {
    region: "GB",
    playlists: [
      { id: 1, title: "Top Worldwide" },
      { id: 2, title: "Top UK" },
    ],
    chartTracks: [1, 2, 3],
    appleStorefronts: { gb: [appleAlbum(1, "Pop"), appleAlbum(2, "Pop"), appleAlbum(3, "Rock")] },
    appleFailures: [],
    genreTracks: { 132: [501, 502] },
    chartArtists: ["Chart Star"],
  };
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
    const url = new URL(String(input));
    requests.push(url);
    return respond(url);
  });
});

afterAll(async () => {
  vi.restoreAllMocks();
  await cleanupIsolatedState(isolatedState);
});

test("a refresh stores every chart for the server's region", async () => {
  dbOps.setMusicbrainzArtistMbidCache("chart star", "00000000-0000-4000-8000-000000000012");
  const fallbackMbid = "00000000-0000-4000-8000-000000000013";
  source.chartArtists.push("Unmapped Artist");
  dbOps.setMusicbrainzArtistMbidCache("unmapped artist", fallbackMbid);
  assert.equal(await refreshAt(DAY_ONE), true);

  const charts = getTrendingCharts(USER_ID);
  assert.equal(charts.region, "GB");
  assert.equal(charts.songs?.playlistId, "2");
  assert.equal(charts.songs?.playlistName, "Top UK");
  assert.deepEqual(
    charts.songs?.items.map((item) => [item.position, item.trackName, item.movement]),
    [
      [1, "Song 1", null],
      [2, "Song 2", null],
      [3, "Song 3", null],
    ],
  );
  assert.equal(charts.songs?.spotlight, null);
  assert.deepEqual(
    charts.albums?.map((album) => [album.position, album.name, album.genre, album.artworkUrl]),
    [
      [1, "Record 1", "Pop", "https://is1.mzstatic.com/1/500x500bb.jpg"],
      [2, "Record 2", "Pop", "https://is1.mzstatic.com/2/500x500bb.jpg"],
      [3, "Record 3", "Rock", "https://is1.mzstatic.com/3/500x500bb.jpg"],
    ],
  );
  assert.deepEqual(charts.genreShare, {
    total: 3,
    other: 0,
    genres: [
      { name: "Pop", count: 2 },
      { name: "Rock", count: 1 },
    ],
  });
  assert.deepEqual(
    charts.artists?.map((artist) => [artist.name, artist.fans, artist.mbid]),
    [
      ["Chart Star", 4200, ARTIST_MBID],
      ["Unmapped Artist", null, fallbackMbid],
    ],
  );
  assert.deepEqual(
    charts.genres.map((genre) => [genre.id, genre.name, genre.artists]),
    [[132, "Pop", ["Artist 501", "Artist 502"]]],
  );
  assert.deepEqual(
    getTrendingGenreChart(132)?.items.map((item) => item.trackName),
    ["Song 501", "Song 502"],
  );
  assert.equal(getTrendingGenreChart(152), null);
  assert.deepEqual(
    requests.filter((url) => url.pathname === "/v1/ids").map((url) => url.searchParams.get("keys")),
    ["deezer-artist:77,deezer-artist:78"],
  );
});

test("trending follows the main charts, then each genre chart in turn", async () => {
  source.genreTracks = { 132: [2, 501], 152: [601] };
  source.chartArtists = ["Chart Star", "Artist 501"];
  await refreshAt(DAY_ONE);

  assert.deepEqual(
    getChartArtists(10).map((artist) => [artist.artistName, artist.mbid, artist.imageUrl]),
    [
      ["Chart Star", ARTIST_MBID, "https://img/77.jpg"],
      ["Artist 501", null, "https://img/78.jpg"],
      ["Artist 2", null, null],
      ["Artist 601", null, null],
    ],
  );
  assert.deepEqual(
    getChartTracks(10).map((item) => item.trackName),
    ["Song 1", "Song 2", "Song 3", "Song 601", "Song 501"],
  );
  assert.equal(getChartTracks(4).length, 4);
  assert.equal(getChartTracks(1)[0]?.durationMs, 180000);
});

test("a region without its own charts falls back to worldwide songs and US albums", async () => {
  source.region = "NZ";
  source.appleStorefronts = { us: [appleAlbum(9, "Country")] };

  await refreshAt(DAY_ONE);

  const charts = getTrendingCharts(USER_ID);
  assert.equal(charts.region, "NZ");
  assert.equal(charts.songs?.playlistName, "Top Worldwide");
  assert.deepEqual(
    charts.albums?.map((album) => album.name),
    ["Record 9"],
  );
  assert.deepEqual(
    requests
      .filter((url) => url.hostname === "rss.marketingtools.apple.com")
      .map((url) => url.pathname.split("/")[3]),
    ["nz", "us"],
  );
});

test("a chosen region replaces the server's location until Automatic is picked again", async () => {
  await refreshAt(DAY_ONE);
  source.playlists.push({ id: 3, title: "Top Japan" });
  source.appleStorefronts.jp = [appleAlbum(5, "J-Pop")];
  source.appleStorefronts.us = [appleAlbum(9, "Country")];
  requests = [];

  await setTrendingRegion("JP", DAY_ONE + 60 * 1000);
  await refreshTrendingCharts({ now: DAY_ONE + 6 * 60 * 60 * 1000 });

  const japan = getTrendingCharts(USER_ID);
  assert.equal(japan.region, "JP");
  assert.equal(japan.regionChoice, "JP");
  assert.equal(japan.songs?.playlistName, "Top Japan");
  assert.deepEqual(
    japan.albums?.map((album) => album.name),
    ["Record 5"],
  );
  assert.equal(
    requests.some((url) => url.pathname === "/infos"),
    false,
  );

  requests = [];
  await setTrendingRegion("001", DAY_ONE + 7 * 60 * 60 * 1000);

  const worldwide = getTrendingCharts(USER_ID);
  assert.equal(worldwide.region, "001");
  assert.equal(worldwide.songs?.playlistName, "Top Worldwide");
  assert.deepEqual(
    worldwide.albums?.map((album) => album.name),
    ["Record 9"],
  );
  assert.deepEqual(requests.map((url) => url.pathname.replace(/\/\d+\//, "/:id/")).sort(), [
    "/api/v2/us/music/most-played/:id/albums.json",
    "/playlist/:id/tracks",
    "/search/playlist",
  ]);

  await setTrendingRegion("auto", DAY_ONE + 8 * 60 * 60 * 1000);

  const automatic = getTrendingCharts(USER_ID);
  assert.equal(automatic.region, "GB");
  assert.equal(automatic.regionChoice, "auto");
  assert.equal(automatic.songs?.playlistName, "Top UK");
});

test("Apple Music timeouts and gateway errors are retried before giving up", async () => {
  const appleStorefronts = () =>
    requests
      .filter((url) => url.hostname === "rss.marketingtools.apple.com")
      .map((url) => url.pathname.split("/")[3]);
  source.appleFailures = ["timeout", 502];

  await refreshAt(DAY_ONE);

  assert.deepEqual(
    getTrendingCharts(USER_ID).albums?.map((album) => album.name),
    ["Record 1", "Record 2", "Record 3"],
  );
  assert.deepEqual(appleStorefronts(), ["gb", "gb", "gb"]);

  resetDatabase(db);
  requests = [];
  source.appleFailures = [504, 504, 504, 504, 504, 504];

  await refreshAt(DAY_ONE);

  assert.equal(getTrendingCharts(USER_ID).albums, null);
  assert.deepEqual(appleStorefronts(), ["gb", "gb", "gb", "us", "us", "us"]);
});

test("stored days drive song movement and the No. 1 spotlight", async () => {
  await refreshAt(DAY_ONE);
  source.chartTracks = [1, 3, 4];
  await refreshAt(DAY_ONE + DAY_MS);

  const second = getTrendingCharts(USER_ID).songs;
  assert.deepEqual(
    second?.items.map((item) => [item.key, item.movement]),
    [
      ["1", 0],
      ["3", 1],
      ["4", "new"],
    ],
  );
  assert.equal(second?.spotlight?.daysAtTop, 2);
  assert.deepEqual(second?.spotlight?.ranks.slice(-3), [null, 1, 1]);

  source.chartTracks = [1, 4, 3];
  await refreshAt(DAY_ONE + 3 * DAY_MS);

  const afterGap = getTrendingCharts(USER_ID).songs;
  assert.equal(afterGap?.spotlight?.daysAtTop, 1);
  assert.deepEqual(afterGap?.spotlight?.ranks.slice(-4), [1, 1, null, 1]);
});

test("a No. 1 streak keeps counting past the 14 days the rank line shows", async () => {
  for (let day = 0; day < 20; day += 1) await refreshAt(DAY_ONE + day * DAY_MS);

  const spotlight = getTrendingCharts(USER_ID).songs?.spotlight;
  assert.equal(spotlight?.daysAtTop, 20);
  assert.equal(spotlight?.ranks.length, 14);
});

test("a failing source keeps its last chart while the others update", async () => {
  source.genreTracks = { 132: [501], 152: [601] };
  await refreshAt(DAY_ONE);
  source.chartTracks = [2, 1];
  source.appleStorefronts = {};
  source.artistsFail = true;
  source.genreTracks = { 152: [602] };

  assert.equal(await refreshAt(DAY_ONE + DAY_MS), true);

  const charts = getTrendingCharts(USER_ID);
  assert.deepEqual(
    charts.songs?.items.map((item) => item.trackName),
    ["Song 2", "Song 1"],
  );
  assert.deepEqual(
    charts.albums?.map((album) => album.name),
    ["Record 1", "Record 2", "Record 3"],
  );
  assert.deepEqual(
    charts.artists?.map((artist) => artist.name),
    ["Chart Star"],
  );
  assert.deepEqual(
    charts.genres.map((genre) => [genre.name, genre.artists]),
    [
      ["Pop", ["Artist 501"]],
      ["Rock", ["Artist 602"]],
    ],
  );
});

test("a stored chart with a broken entry still shows the rest", async () => {
  await refreshAt(DAY_ONE);
  const stored = (chart: string) =>
    db
      .prepare<[string], { data: string }>("SELECT data FROM trending_charts WHERE chart = ?")
      .get(chart)!;
  const songs = JSON.parse(stored("songs").data);
  db.prepare("UPDATE trending_charts SET data = ? WHERE chart = ?").run(
    JSON.stringify({
      ...songs,
      items: [null, { ...songs.items[1], trackName: 7 }, songs.items[2]],
    }),
    "songs",
  );
  db.prepare("UPDATE trending_charts SET data = ? WHERE chart = ?").run("[]", "albums");

  const charts = getTrendingCharts(USER_ID);
  assert.deepEqual(
    charts.songs?.items.map((item) => [item.position, item.trackName]),
    [[1, "Song 3"]],
  );
  assert.equal(charts.albums, null);
  assert.deepEqual(
    charts.artists?.map((artist) => artist.name),
    ["Chart Star"],
  );
});

test("a scheduled refresh skips charts that are still fresh", async () => {
  assert.equal(await refreshTrendingCharts({ now: DAY_ONE }), true);
  requests = [];

  assert.equal(await refreshTrendingCharts({ now: DAY_ONE + 60 * 60 * 1000 }), false);
  assert.deepEqual(requests, []);

  assert.equal(await refreshTrendingCharts({ now: DAY_ONE + 6 * 60 * 60 * 1000 }), true);
});

test("a scheduled refresh retries right away when a chart is missing", async () => {
  source.appleStorefronts = {};
  assert.equal(await refreshTrendingCharts({ now: DAY_ONE }), true);
  assert.equal(getTrendingCharts(USER_ID).albums, null);

  source.appleStorefronts = { gb: [appleAlbum(1, "Pop")] };
  assert.equal(await refreshTrendingCharts({ now: DAY_ONE + 60 * 1000 }), true);
  assert.deepEqual(
    getTrendingCharts(USER_ID).albums?.map((album) => album.name),
    ["Record 1"],
  );
});

test("trending matches Library songs and only identifies unambiguous chart albums", async () => {
  const albumMbid = "80000000-0000-4000-8000-000000000011";
  const band = libraryStore.upsertLibraryArtist({
    identityKey: `mbid:${ARTIST_MBID}`,
    mbid: ARTIST_MBID,
    name: "Band 1",
  });
  const addRecord = (id: string) =>
    libraryStore.upsertLibraryAlbum({
      identityKey: `release-group:${id}`,
      releaseGroupMbid: id,
      artistId: band.id,
      title: "RECORD 1",
    });
  await refreshAt(DAY_ONE);
  addRecord(albumMbid);
  const seedTrack = (id: number) => {
    const artist = libraryStore.upsertLibraryArtist({
      identityKey: `artist:${id}`,
      name: `Artist ${id}`,
    });
    const album = libraryStore.upsertLibraryAlbum({
      identityKey: `album:${id}`,
      artistId: artist.id,
      title: `Album ${id}`,
    });
    const track = libraryStore.upsertLibraryTrack({
      identityKey: `track:${id}`,
      title: `Song ${id}`,
      artistName: `Artist ${id}`,
    });
    libraryStore.linkLibraryAlbumTrack({ albumId: album.id, trackId: track.id, trackNumber: 1 });
    libraryStore.upsertLibraryMediaFile({
      trackId: track.id,
      albumId: album.id,
      source: "aurral",
      path: `/music/song-${id}.flac`,
      format: "flac",
    });
    return track.id;
  };
  const ownedTopSongId = seedTrack(1);
  libraryStore.upsertLibraryMediaFile({
    trackId: ownedTopSongId,
    source: "flow",
    path: "/a-flow/song-1.mp3",
    format: "mp3",
  });
  const flowOnlyArtist = libraryStore.upsertLibraryArtist({
    identityKey: "artist:2",
    name: "Artist 2",
  });
  const flowOnlyAlbum = libraryStore.upsertLibraryAlbum({
    identityKey: "album:2",
    artistId: flowOnlyArtist.id,
    title: "Album 2",
  });
  const flowOnlyTrack = libraryStore.upsertLibraryTrack({
    identityKey: "track:2",
    title: "Song 2",
    artistName: "Artist 2",
  });
  libraryStore.linkLibraryAlbumTrack({
    albumId: flowOnlyAlbum.id,
    trackId: flowOnlyTrack.id,
    trackNumber: 1,
  });
  libraryStore.upsertLibraryMediaFile({
    trackId: flowOnlyTrack.id,
    albumId: flowOnlyAlbum.id,
    source: "flow",
    path: "/a-flow/song-2.mp3",
    format: "mp3",
  });
  const ownedGenreSongId = seedTrack(501);

  const charts = getTrendingCharts(USER_ID);
  assert.deepEqual(
    charts.albums?.map(({ mbid, artistMbid }) => [mbid, artistMbid]),
    [
      [albumMbid, ARTIST_MBID],
      [null, null],
      [null, null],
    ],
  );
  addRecord("80000000-0000-4000-8000-000000000012");
  assert.equal(getTrendingCharts(USER_ID).albums?.[0]?.mbid, null);
  assert.deepEqual(
    charts.songs?.items.map((item) => [item.trackName, item.owned?.libraryTrackId ?? null]),
    [
      ["Song 1", ownedTopSongId],
      ["Song 2", null],
      ["Song 3", null],
    ],
  );
  assert.match(charts.songs?.items[0]?.owned?.streamPath ?? "", /^\/library\/stream\//);

  const genre = getTrendingGenreChart(132);
  assert.deepEqual(
    genre?.items.map((item) => [item.trackName, item.owned?.libraryTrackId ?? null]),
    [
      ["Song 501", ownedGenreSongId],
      ["Song 502", null],
    ],
  );
  assert.match(genre?.items[0]?.owned?.streamPath ?? "", /^\/library\/stream\//);
});
