import "../helpers/unpacedMetadata.ts";
import assert from "node:assert/strict";
import { beforeEach, test, vi } from "vite-plus/test";
import { resetDatabase, setupIsolatedBackend } from "../helpers/backendTestHarness.ts";
import { testUser } from "../helpers/userFixtures.ts";

const ARTISTS = [
  { name: "Mogwai", mbid: "11111111-1111-4111-8111-111111111111" },
  { name: "Slowdive", mbid: "22222222-2222-4222-8222-222222222222" },
  { name: "Low", mbid: "33333333-3333-4333-8333-333333333333" },
  { name: "Lush", mbid: "44444444-4444-4444-8444-444444444444" },
] as const;
const ALBUM_MBID = (index: number) => `aaaa0000-0000-4000-8000-${String(index).padStart(12, "0")}`;

type Release = {
  index: number;
  artist: (typeof ARTISTS)[number];
  name: string;
  date: string;
};
const fresh = vi.hoisted(() => ({ releases: null as Release[] | null, earlier: [] as Release[] }));

vi.mock("../../backend/services/discovery/freshReleases.ts", () => ({
  refreshFreshReleases: async () => {},
  fetchFreshReleases: async () =>
    fresh.earlier.map(({ artist, name }) => ({
      type: "Single",
      title: name,
      artistMbids: [artist.mbid],
    })),
  getFreshReleasesByArtists: () =>
    fresh.releases?.map(({ index, artist, name, date }) => ({
      releaseGroupMbid: ALBUM_MBID(index),
      artistMbid: artist.mbid,
      artistName: artist.name,
      albumName: name,
      albumType: "Album",
      releaseDate: date,
    })) ??
    Array.from({ length: 12 }, (_, index) => ({
      releaseGroupMbid: ALBUM_MBID(index),
      artistMbid: ARTISTS[0].mbid,
      artistName: ARTISTS[0].name,
      albumName: `Record ${index}`,
      albumType: "Album",
      releaseDate: "2026-10-01",
    })),
}));

const [
  ,
  { db },
  store,
  { buildDiscoveryPlaylists, getDiscoveryPlaylist },
  { hasStaleDiscoveryPlaylists },
  metadata,
  { http },
  browse,
] = await setupIsolatedBackend(
  "discovery-playlists",
  () => import("../../backend/config/db-sqlite.ts"),
  () => import("../../backend/services/libraryMediaStore.ts"),
  () => import("../../backend/services/discovery/discoveryPlaylists.ts"),
  () => import("../../backend/services/discovery/userRefreshRequests.ts"),
  () => import("../../backend/services/providers/metadataProvider.ts"),
  () => import("../../lib/http.ts"),
  () => import("../../backend/services/discovery/browsePlaylists.ts"),
);

const EXTRA_TRACKS = new Map<string, { title: string; popular?: boolean }[]>();
const NOW = Date.UTC(2026, 10, 5, 12);

const ok = (data: unknown) => ({ status: 200, statusText: "OK", headers: {}, data });

function stubMetadata(hosts: string[] = []) {
  vi.spyOn(http, "get").mockImplementation(async (rawUrl, config) => {
    const url = new URL(String(rawUrl));
    hosts.push(url.hostname);
    if (url.hostname === "data.aurral.org" && url.pathname === "/v1/search/artist") {
      const q = String(config?.query?.q || "");
      const artist = ARTISTS.find((entry) => entry.name === q);
      return ok({
        artists: artist ? [{ id: artist.mbid, name: artist.name }] : [],
        total: artist ? 1 : 0,
      });
    }
    if (url.hostname === "data.aurral.org" && url.pathname.startsWith("/v1/artist/")) {
      const mbid = url.pathname.slice("/v1/artist/".length);
      const artist = ARTISTS.find((entry) => entry.mbid === mbid);
      if (mbid.startsWith("aaaa0000")) {
        return ok({
          id: mbid,
          name: "Artist " + mbid,
          topTracks: [{ recordingId: mbid, title: "Song " + mbid }],
        });
      }
      if (mbid.startsWith("bbbb0000")) {
        return ok({
          id: mbid,
          name: "Artist " + mbid,
          topTracks: Array.from({ length: 5 }, (_, index) => ({
            recordingId: `${mbid}-${index}`,
            title: `Song ${mbid.slice(-3)} #${index}`,
          })),
        });
      }
      if (artist) {
        const albumId = ALBUM_MBID(100 + ARTISTS.indexOf(artist));
        return ok({
          id: artist.mbid,
          name: artist.name,
          albums: [{ id: albumId, title: "Album", type: "Album" }],
          topTracks: Array.from({ length: 20 }, (_, index) => ({
            recordingId: `rec-${artist.name.toLowerCase()}-${index}`,
            title: `${artist.name} ${index}`,
            albumId,
            durationMs: 200_000,
            listeners: 1000 - index,
          })),
        });
      }
    }
    if (url.hostname === "data.aurral.org" && url.pathname.startsWith("/v1/album/")) {
      const albumMbid = url.pathname.slice("/v1/album/".length);
      return ok({
        id: albumMbid,
        title: `Record ${albumMbid}`,
        artistId: ARTISTS[0].mbid,
        artists: [{ id: ARTISTS[0].mbid, name: ARTISTS[0].name }],
        releases: [
          {
            id: `rel-${albumMbid}`,
            title: `Record ${albumMbid}`,
            status: "Official",
            tracks: [
              {
                id: `trk-intro-${albumMbid}`,
                recordingId: `rec-intro-${albumMbid}`,
                title: "Intro",
                trackNumber: 1,
                durationMs: 25_000,
              },
              {
                id: `trk-lead-${albumMbid}`,
                recordingId: `rec-lead-${albumMbid}`,
                title: `Single ${albumMbid.slice(-2)}`,
                trackNumber: 2,
                durationMs: 215_000,
              },
              ...(EXTRA_TRACKS.get(albumMbid) ?? []).map((track, index) => ({
                recordingId: `rec-extra-${index}-${albumMbid}`,
                trackNumber: index + 3,
                durationMs: 200_000,
                ...track,
              })),
            ],
          },
        ],
      });
    }
    throw new Error(`Unexpected request: ${rawUrl}`);
  });
}

function own(artistName: string, title: string) {
  const artist = store.upsertLibraryArtist({
    identityKey: `artist:${artistName}`,
    name: artistName,
  });
  const album = store.upsertLibraryAlbum({
    identityKey: `album:${artistName}`,
    artistId: artist.id,
    title: "Album",
  });
  const track = store.upsertLibraryTrack({ identityKey: `track:${title}`, title, artistName });
  store.linkLibraryAlbumTrack({ albumId: album.id, trackId: track.id, trackNumber: 1 });
  store.upsertLibraryMediaFile({
    trackId: track.id,
    albumId: album.id,
    source: "aurral",
    path: `/music/${title}.flac`,
    format: "flac",
  });
}

let userId = 0;

beforeEach(() => {
  fresh.releases = null;
  fresh.earlier = [];
  resetDatabase(db);
  metadata.clearMetadataProviderCaches();
  store.upsertLibraryArtist({
    identityKey: "artist:releases",
    name: ARTISTS[0].name,
    mbid: ARTISTS[0].mbid,
  });
  userId = db
    .prepare<[], { id: number }>(
      "INSERT INTO users (username, password_hash) VALUES ('listener', 'x') RETURNING id",
    )
    .get()!.id;
  const insertPlay = db.prepare<[number, string, string, number]>(`
    INSERT INTO play_events (user_id, track_id, title, artist, played_at, source, created_at)
    VALUES (?, 'history:1', ?, ?, ?, 'test', 0)
  `);
  for (const artist of ARTISTS) insertPlay.run(userId, "Song", artist.name, NOW);
});

test("New to You waits for the listener’s recommendations and ignores chart picks", async () => {
  const { dbOps } = await import("../../backend/db/helpers/index.ts");
  stubMetadata();
  const namespace = "user:" + userId;
  for (const source of ["charts", "library", "local"]) {
    const recommendations = Array.from({ length: 12 }, (_, i) => ({
      name: "Artist " + ALBUM_MBID(i),
      mbid: ALBUM_MBID(i),
      sourceTypes: [i === 0 ? "charts" : source],
    }));
    dbOps.updateDiscoveryCache({ basedOn: [{ name: "Seed", source }], recommendations }, namespace);
    await buildDiscoveryPlaylists(userId, NOW);
    const tracks = getDiscoveryPlaylist(userId, "new-to-you")?.tracks;
    if (source !== "local") assert.equal(tracks, undefined);
    else {
      assert.equal(tracks?.length, 11);
      assert.ok(tracks.every((track) => track.artistMbid !== ALBUM_MBID(0)));
    }
  }
});

test("Deep Cuts and New Releases build from data.aurral.org with MBIDs and lazy previews", async () => {
  const hosts: string[] = [];
  stubMetadata(hosts);
  own("Mogwai", "Mogwai 7");

  await buildDiscoveryPlaylists(userId, NOW);

  assert.deepEqual([...new Set(hosts)], ["data.aurral.org"]);

  const deepCuts = getDiscoveryPlaylist(userId, "deep-cuts")?.tracks ?? [];
  assert.equal(deepCuts.length, 12);
  for (const artist of ARTISTS) {
    assert.equal(deepCuts.filter((track) => track.artistName === artist.name).length, 3);
  }
  const titles = deepCuts.map((track) => track.trackName);
  assert.ok(!titles.includes("Mogwai 7"));
  assert.ok(titles.every((title) => Number(title.split(" ").at(-1)) >= 5));
  assert.ok(deepCuts.every((track) => track.artistMbid && track.albumMbid && track.trackMbid));
  assert.ok(deepCuts.every((track) => track.preview_url?.startsWith("/api/deezer/preview?")));

  const newReleases = getDiscoveryPlaylist(userId, "new-releases")?.tracks ?? [];
  assert.equal(newReleases.length, 12);
  assert.ok(newReleases.every((track) => track.trackName.startsWith("Single ")));
  assert.equal(newReleases[0]?.artistMbid, ARTISTS[0].mbid);
  assert.equal(newReleases[0]?.albumMbid, ALBUM_MBID(0));
  assert.equal(newReleases[0]?.trackMbid, `rec-lead-${ALBUM_MBID(0)}`);
});

test("New Releases starts with the artists you play and shares out the rest", async () => {
  stubMetadata();
  const [mogwai, slowdive, low, lush] = ARTISTS;
  const insertPlay = db.prepare<[number, string, string, number]>(`
    INSERT INTO play_events (user_id, track_id, title, artist, played_at, source, created_at)
    VALUES (?, ?, ?, 'Low', ?, 'test', 0)
  `);
  for (let i = 0; i < 20; i += 1) insertPlay.run(userId, `history:low-${i}`, `Low ${i}`, NOW - i);
  const { addDiscoveryFeedback } = await import("../../backend/services/discovery/feedback.ts");
  addDiscoveryFeedback(userId, { action: "block_artist", artistId: lush.mbid });
  const strangers = Array.from({ length: 8 }, (_, i) => ({
    name: `Stranger ${i}`,
    mbid: ALBUM_MBID(500 + i),
  })) as unknown as Release["artist"][];
  fresh.releases = [
    ...[0, 1, 2, 3].map((index) => ({
      index,
      artist: mogwai,
      name: `M${index}`,
      date: "2026-11-05",
    })),
    { index: 10, artist: slowdive, name: "S", date: "2026-11-04" },
    { index: 11, artist: low, name: "L", date: "2026-10-20" },
    { index: 12, artist: lush, name: "Blocked", date: "2026-11-05" },
    ...strangers.map((artist, i) => ({ index: 20 + i, artist, name: `X${i}`, date: "2026-11-05" })),
  ];

  await buildDiscoveryPlaylists(userId, NOW);

  const artists = getDiscoveryPlaylist(userId, "new-releases")!.tracks.map((t) => t.artistName);
  assert.equal(artists[0], "Low");
  assert.equal(artists.filter((name) => name === "Mogwai").length, 4);
  assert.deepEqual(artists.slice(-2), ["Mogwai", "Mogwai"]);
  assert.ok(!artists.includes("Lush"));
});

test("New Releases picks the song an album is known for", async (t) => {
  stubMetadata();
  t.onTestFinished(() => EXTRA_TRACKS.clear());
  const [mogwai, slowdive, low] = ARTISTS;
  const names = new Map([
    [30, [{ title: "Hit" }, { title: "Out Now", popular: true }]],
    [31, [{ title: "Title Song" }, { title: "Known", popular: true }]],
    [32, [{ title: "Other" }, { title: "Title Song" }]],
    [33, [{ title: "Hit" }]],
  ]);
  for (const [index, tracks] of names) EXTRA_TRACKS.set(ALBUM_MBID(index), tracks);
  fresh.earlier = [{ index: 34, artist: mogwai, name: "Hit", date: "2026-09-01" }];
  fresh.releases = [
    { index: 30, artist: mogwai, name: "Album", date: "2026-11-01" },
    { index: 33, artist: mogwai, name: "Hit", date: "2026-10-20" },
    { index: 31, artist: slowdive, name: "Title Song", date: "2026-11-01" },
    { index: 32, artist: low, name: "Title Song", date: "2026-11-01" },
    ...Array.from({ length: 10 }, (_, i) => ({
      index: 40 + i,
      artist: { name: `Stranger ${i}`, mbid: ALBUM_MBID(500 + i) } as unknown as Release["artist"],
      name: `X${i}`,
      date: "2026-11-01",
    })),
  ];

  await buildDiscoveryPlaylists(userId, NOW);

  const tracks = getDiscoveryPlaylist(userId, "new-releases")!.tracks;
  const songsBy = (name: string) =>
    tracks.filter((track) => track.artistName === name).map((track) => track.trackName);
  assert.deepEqual(songsBy("Mogwai"), ["Hit"]);
  assert.deepEqual(songsBy("Slowdive"), ["Known"]);
  assert.deepEqual(songsBy("Low"), ["Title Song"]);
});

test("a rebuild that can't reach metadata keeps last week's playlist", async () => {
  stubMetadata();
  await buildDiscoveryPlaylists(userId, NOW);
  const before = ["deep-cuts", "new-releases"].map((id) => getDiscoveryPlaylist(userId, id));
  assert.ok(before.every(Boolean));

  vi.restoreAllMocks();
  metadata.clearMetadataProviderCaches();
  vi.spyOn(http, "get").mockRejectedValue(new Error("offline"));
  await buildDiscoveryPlaylists(userId, NOW + 7 * 24 * 60 * 60 * 1000);

  assert.deepEqual(
    ["deep-cuts", "new-releases"].map((id) => getDiscoveryPlaylist(userId, id)),
    before,
  );
});

test("New to You rotates artists and tracks across weekly rebuilds instead of locking to the top 30", async () => {
  const { dbOps } = await import("../../backend/db/helpers/index.ts");
  stubMetadata();
  const poolMbid = (index: number) => `bbbb0000-0000-4000-8000-${String(index).padStart(12, "0")}`;
  const recommendations = Array.from({ length: 90 }, (_, index) => ({
    name: "Artist " + poolMbid(index),
    mbid: poolMbid(index),
    sourceTypes: ["local"],
  }));
  dbOps.updateDiscoveryCache(
    { basedOn: [{ name: "Seed", source: "local" }], recommendations },
    "user:" + userId,
  );

  await buildDiscoveryPlaylists(userId, NOW);
  const weekOne = getDiscoveryPlaylist(userId, "new-to-you");
  assert.equal(weekOne?.tracks.length, 30);
  const topSongs = weekOne.tracks.filter((track) => track.trackMbid?.endsWith("-0")).length;
  assert.ok(topSongs >= 12 && topSongs < 30, `expected mostly top songs, got ${topSongs}/30`);
  assert.equal(hasStaleDiscoveryPlaylists(userId, NOW + 6 * 24 * 60 * 60 * 1000), false);
  assert.equal(hasStaleDiscoveryPlaylists(userId, NOW + 7 * 24 * 60 * 60 * 1000), true);

  const browsed = await browse.getBrowsePlaylist(testUser(userId), "discovery", "new-to-you");
  assert.equal(browsed.updatedAt, new Date(NOW).toISOString());
  assert.equal(browsed.updateCadence, "weekly");

  await buildDiscoveryPlaylists(userId, NOW + 7 * 24 * 60 * 60 * 1000);
  const weekTwo = getDiscoveryPlaylist(userId, "new-to-you");
  assert.equal(weekTwo?.tracks.length, 30);

  const weekOneArtists = new Set(weekOne.tracks.map((track) => track.artistMbid));
  const weekTwoArtists = new Set(weekTwo.tracks.map((track) => track.artistMbid));
  const sharedArtists = [...weekTwoArtists].filter((mbid) => weekOneArtists.has(mbid));
  assert.ok(
    sharedArtists.length <= 15,
    `expected New to You to rotate artists week to week, got ${sharedArtists.length}/30 repeated`,
  );

  const weekOneSongs = new Set(
    weekOne.tracks.map((track) => `${track.artistMbid}:${track.trackMbid}`),
  );
  const sharedSongs = weekTwo.tracks.filter((track) =>
    weekOneSongs.has(`${track.artistMbid}:${track.trackMbid}`),
  );
  assert.equal(
    sharedSongs.length,
    0,
    `expected repeated artists to pick a fresh track, got ${sharedSongs.length} identical songs`,
  );
});
