import "../helpers/unpacedMetadata.ts";
import { test, beforeEach, afterAll, vi } from "vite-plus/test";
import assert from "node:assert/strict";
import {
  cleanupIsolatedState,
  resetDatabase,
  setupIsolatedBackend,
} from "../helpers/backendTestHarness.ts";

const [
  isolatedState,
  { db },
  { dbOps },
  { clearMetadataProviderCaches },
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
  () => import("../../backend/services/providers/metadataProvider.ts"),
  () => import("../../backend/services/discovery/trendingCharts.ts"),
  () => import("../../backend/services/libraryMediaStore.ts"),
);

const DAY_MS = 24 * 60 * 60 * 1000;
const DAY_ONE = Date.parse("2026-10-01T12:00:00Z");
const ARTIST_MBID = "00000000-0000-4000-8000-000000000010";
const USER_ID = 1;
const VERSION = "20000000000000001";

const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

const appleSong = (id: number, artistName = `Artist ${id}`, artistId = String(70 + id)) => ({
  id: String(id),
  name: `Song ${id}`,
  artistName,
  artistId,
  artworkUrl100: `https://is1.mzstatic.com/song/${id}/100x100bb.jpg`,
});

const appleAlbum = (
  id: number,
  genre: string,
  artistName = `Band ${id}`,
  artistId = String(200 + id),
) => ({
  id: String(id),
  name: `Record ${id}`,
  artistName,
  artistId,
  artworkUrl100: `https://is1.mzstatic.com/${id}/100x100bb.jpg`,
  releaseDate: "2026-09-01",
  genres: [{ name: genre }, { name: "Music" }],
});

const editorialTrack = (id: number) => ({
  recordingId: uuid(id),
  title: `Song ${id}`,
  artistId: uuid(1000 + id),
  artistName: `Artist ${id}`,
  albumId: uuid(2000 + id),
  albumTitle: `Album ${id}`,
  durationMs: 180000,
  year: 2026,
  cover: `https://img/${id}.jpg`,
  genres: ["pop"],
});

type Source = {
  appleSongs: Record<string, ReturnType<typeof appleSong>[]>;
  appleAlbums: Record<string, ReturnType<typeof appleAlbum>[]>;
  appleFailures: ("timeout" | number)[];
  appleLengths: Record<string, number> | null;
  editorialChannels: { key: string; name: string; tracks: number[] }[];
  editorialFail?: boolean;
  freshReleases: {
    id: string;
    title: string;
    artistId: string;
    artistName: string;
    cover: string;
  }[];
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
    const storefront = url.pathname.split("/")[3] ?? "";
    const isSongs = url.pathname.endsWith("/songs.json");
    const entries = isSongs ? source.appleSongs[storefront] : source.appleAlbums[storefront];
    return entries
      ? json({ feed: { results: entries } })
      : new Response("<html>Internal Server Error</html>", { status: 500 });
  }
  if (url.hostname === "itunes.apple.com") {
    if (!source.appleLengths) return new Response("<html>Forbidden</html>", { status: 403 });
    const ids = url.searchParams.get("id")?.split(",") ?? [];
    return json({
      results: ids.map((id) => ({
        trackId: Number(id),
        trackTimeMillis: source.appleLengths?.[id],
      })),
    });
  }
  if (url.hostname === "data.aurral.org") {
    if (url.pathname === "/v1/ids") {
      const keys = url.searchParams.get("keys")?.split(",") ?? [];
      return json({
        ids: keys.includes("apple-artist:77")
          ? { "apple-artist:77": { artistId: ARTIST_MBID } }
          : {},
      });
    }
    if (url.pathname === `/v1/artist/${ARTIST_MBID}`) {
      return json({
        id: ARTIST_MBID,
        name: "Chart Star",
        listeners: 4200,
        images: [{ kind: "Poster", url: "https://img.aurral.org/artist/chartstar.webp" }],
        albums: [],
        topTracks: [],
        similar: [],
      });
    }
    if (url.pathname === "/v1/editorial") {
      if (source.editorialFail) return json({ error: "down" }, 500);
      return json({
        version: 2,
        channels: source.editorialChannels.map(({ key, name }) => ({ key, name })),
        moods: [],
        moments: [],
        playlists: source.editorialChannels.map(({ key, name, tracks }) => ({
          id: `pulse-fresh-${key}`,
          name: `Fresh ${name}`,
          archetype: "fresh",
          tier: 1,
          channels: [key],
          genres: [key],
          trackCount: Math.max(1, tracks.length),
          image: null,
          version: VERSION,
        })),
      });
    }
    const edMatch = /^\/v1\/editorial\/pulse-fresh-([^/]+)\/\d$/.exec(url.pathname);
    if (edMatch) {
      const channel = source.editorialChannels.find((c) => c.key === edMatch[1]);
      if (!channel) return json({ error: "missing" }, 404);
      return json({ version: VERSION, tracks: channel.tracks.map(editorialTrack) });
    }
    if (url.pathname === "/v1/fresh-releases") {
      return json({
        releases: source.freshReleases.map((r) => ({
          ...r,
          artistIds: [r.artistId],
          type: "Album",
          secondaryTypes: [],
          releaseDate: "2026-09-15",
          genres: ["Pop"],
          listeners: 1000,
        })),
      });
    }
    if (url.pathname === "/v1/search/artist") return json({ artists: [] });
  }
  return json({ error: "unexpected" }, 404);
};

const refreshAt = (now: number) => refreshTrendingCharts({ now, force: true });

beforeEach(() => {
  resetDatabase(db);
  clearMetadataProviderCaches();
  dbOps.setMusicbrainzArtistMbidCache("chart star", ARTIST_MBID);
  requests = [];
  source = {
    appleSongs: {
      us: [
        appleSong(1, "Chart Star", "77"),
        appleSong(2, "Artist 2", "72"),
        appleSong(3, "Artist 3", "73"),
      ],
    },
    appleAlbums: {
      us: [appleAlbum(1, "Pop"), appleAlbum(2, "Pop"), appleAlbum(3, "Rock")],
    },
    appleFailures: [],
    appleLengths: { 1: 201000, 2: 182500 },
    editorialChannels: [{ key: "pop", name: "Pop", tracks: [501, 502] }],
    freshReleases: [],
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

test("a refresh stores songs, albums, artists, and AurralBrainz genres without calling Deezer", async () => {
  assert.equal(await refreshAt(DAY_ONE), true);

  const charts = getTrendingCharts(USER_ID);
  assert.equal(charts.region, "US");
  assert.equal(charts.songs?.playlistId, "apple-songs:us");
  assert.equal(charts.songs?.playlistName, "Top USA");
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
  assert.equal(charts.artists?.[0]?.name, "Chart Star");
  assert.equal(charts.artists?.[0]?.mbid, ARTIST_MBID);
  assert.equal(charts.artists?.[0]?.fans, 4200);
  assert.equal(charts.artists?.[0]?.imageUrl, "https://img.aurral.org/artist/chartstar.webp");
  assert.deepEqual(
    charts.genres.map((genre) => [genre.id, genre.name, genre.artists]),
    [[1, "Pop", ["Artist 501", "Artist 502"]]],
  );
  assert.deepEqual(
    getTrendingGenreChart(1)?.items.map((item) => item.trackName),
    ["Song 501", "Song 502"],
  );
  assert.equal(getTrendingGenreChart(99), null);
  assert.equal(
    requests.some((url) => url.hostname === "api.deezer.com"),
    false,
  );
});

test("trending follows the main charts, then each genre chart in turn", async () => {
  source.editorialChannels = [
    { key: "pop", name: "Pop", tracks: [2, 501] },
    { key: "rock", name: "Rock", tracks: [601] },
  ];
  await refreshAt(DAY_ONE);

  const artists = getChartArtists(20).map((artist) => artist.artistName);
  assert.equal(artists[0], "Chart Star");
  assert.ok(artists.includes("Artist 501"));
  assert.ok(artists.includes("Artist 601"));
  assert.deepEqual(
    getChartTracks(10).map((item) => item.trackName),
    ["Song 1", "Song 2", "Song 3", "Song 2", "Song 601", "Song 501"],
  );
  assert.equal(getChartTracks(4).length, 4);
});

test("a chosen region switches Apple storefronts and falls back to US when unavailable", async () => {
  await refreshAt(DAY_ONE);
  source.appleSongs.jp = [appleSong(5, "JP Star", "55")];
  source.appleAlbums.jp = [appleAlbum(5, "J-Pop", "JP Band", "56")];
  requests = [];

  await setTrendingRegion("JP", DAY_ONE + 60 * 1000);
  const japan = getTrendingCharts(USER_ID);
  assert.equal(japan.region, "JP");
  assert.equal(japan.regionChoice, "JP");
  assert.equal(japan.songs?.playlistName, "Top Japan");
  assert.deepEqual(
    japan.albums?.map((album) => album.name),
    ["Record 5"],
  );

  requests = [];
  await setTrendingRegion("GB", DAY_ONE + 2 * 60 * 1000);
  const gb = getTrendingCharts(USER_ID);
  assert.equal(gb.region, "GB");
  assert.deepEqual(
    gb.albums?.map((album) => album.name),
    ["Record 1", "Record 2", "Record 3"],
  );
  assert.deepEqual(
    requests
      .filter(
        (url) =>
          url.hostname === "rss.marketingtools.apple.com" && url.pathname.endsWith("/albums.json"),
      )
      .map((url) => url.pathname.split("/")[3]),
    ["gb", "us"],
  );
});

test("Apple Music timeouts and gateway errors are retried before falling back to AurralBrainz", async () => {
  source.appleFailures = ["timeout", 502];
  await refreshAt(DAY_ONE);

  assert.equal(getTrendingCharts(USER_ID).songs?.items.length, 3);
  assert.equal(getTrendingCharts(USER_ID).albums?.length, 3);

  resetDatabase(db);
  clearMetadataProviderCaches();
  requests = [];
  source.appleFailures = [504, 504, 504, 504, 504, 504];
  source.freshReleases = [
    {
      id: uuid(901),
      title: "Fresh Album",
      artistId: uuid(902),
      artistName: "Fresh Band",
      cover: "https://img/901.jpg",
    },
  ];

  await refreshAt(DAY_ONE);

  assert.deepEqual(
    getTrendingCharts(USER_ID).songs?.items.map((item) => item.trackName),
    ["Song 501", "Song 502"],
  );
  assert.deepEqual(
    getTrendingCharts(USER_ID).albums?.map((album) => album.name),
    ["Fresh Album"],
  );
});

test("stored days drive song movement and the No. 1 spotlight", async () => {
  await refreshAt(DAY_ONE);
  source.appleSongs.us = [appleSong(1, "Chart Star", "77"), appleSong(3), appleSong(4)];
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

  source.appleSongs.us = [appleSong(1, "Chart Star", "77"), appleSong(4), appleSong(3)];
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

test("chart songs carry their iTunes length, and a failed lookup keeps the chart without lengths", async () => {
  await refreshAt(DAY_ONE);

  assert.deepEqual(
    getTrendingCharts(USER_ID).songs?.items.map((item) => [item.durationMs, item.preview_url]),
    [
      [201000, "/api/deezer/preview?artist=Chart+Star&track=Song+1&durationMs=201000"],
      [182500, "/api/deezer/preview?artist=Artist+2&track=Song+2&durationMs=182500"],
      [null, "/api/deezer/preview?artist=Artist+3&track=Song+3"],
    ],
  );
  assert.deepEqual(
    requests.filter((url) => url.hostname === "itunes.apple.com").map((url) => url.search),
    ["?id=1%2C2%2C3&country=us"],
  );

  source.appleLengths = null;
  await refreshAt(DAY_ONE + DAY_MS);
  assert.deepEqual(
    getTrendingCharts(USER_ID).songs?.items.map((item) => [item.trackName, item.durationMs]),
    [
      ["Song 1", null],
      ["Song 2", null],
      ["Song 3", null],
    ],
  );
});

test("a failing source keeps its last chart while the others update", async () => {
  await refreshAt(DAY_ONE);
  source.appleSongs.us = [appleSong(2), appleSong(1, "Chart Star", "77")];
  source.appleAlbums = {};
  source.editorialFail = true;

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
    charts.genres.map((genre) => [genre.name, genre.artists]),
    [["Pop", ["Artist 501", "Artist 502"]]],
  );
});

test("a scheduled refresh skips charts that are still fresh", async () => {
  assert.equal(await refreshTrendingCharts({ now: DAY_ONE }), true);
  requests = [];

  assert.equal(await refreshTrendingCharts({ now: DAY_ONE + 60 * 60 * 1000 }), false);
  assert.deepEqual(requests, []);

  assert.equal(await refreshTrendingCharts({ now: DAY_ONE + 6 * 60 * 60 * 1000 }), true);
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
  const seedTrack = (id: number, artistName = `Artist ${id}`) => {
    const artist = libraryStore.upsertLibraryArtist({
      identityKey: `artist:${id}`,
      name: artistName,
    });
    const album = libraryStore.upsertLibraryAlbum({
      identityKey: `album:${id}`,
      artistId: artist.id,
      title: `Album ${id}`,
    });
    const track = libraryStore.upsertLibraryTrack({
      identityKey: `track:${id}`,
      title: `Song ${id}`,
      artistName,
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
  const ownedTopSongId = seedTrack(1, "Chart Star");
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

  const genre = getTrendingGenreChart(1);
  assert.deepEqual(
    genre?.items.map((item) => [item.trackName, item.owned?.libraryTrackId ?? null]),
    [
      ["Song 501", ownedGenreSongId],
      ["Song 502", null],
    ],
  );
});
