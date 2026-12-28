import assert from "node:assert/strict";
import { rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { beforeEach, test, vi } from "vite-plus/test";
import { signedInAs } from "../helpers/honoApp.ts";
import { testUser } from "../helpers/userFixtures.ts";
import { resetDatabase, setupIsolatedBackend } from "../helpers/backendTestHarness.ts";
import { tasteMapFile } from "../helpers/tasteMap.ts";

const THIRD_EYE_BLIND = {
  name: "Third Eye Blind",
  mbid: "11111111-1111-4111-8111-111111111111",
};
const BUSH = {
  name: "Bush",
  mbid: "22222222-2222-4222-8222-222222222222",
};
const BLIND_MELON = {
  name: "Blind Melon",
  mbid: "33333333-3333-4333-8333-333333333333",
};
const BLOCKED_ARTIST = {
  name: "Blocked Band",
  mbid: "44444444-4444-4444-8444-444444444444",
};
const BLOCKED_TAG_ARTIST = {
  name: "Noise Project",
  mbid: "55555555-5555-4555-8555-555555555555",
};

const ALBUM_MBID = (index: number) => `aaaa0000-0000-4000-8000-${String(index).padStart(12, "0")}`;

const [
  isolatedState,
  { db },
  { dbOps },
  store,
  { getStaticPlaylistRecommendations, clearPlaylistRecommendationsCache },
  { blockTag },
  { addDiscoveryFeedback },
  { getUserDiscoveryNamespace },
  { flowPlaylistConfig },
  { default: staticPlaylists },
  metadata,
  { http },
] = await setupIsolatedBackend(
  "playlist-recommendations",
  () => import("../../backend/config/db-sqlite.ts"),
  () => import("../../backend/db/helpers/index.ts"),
  () => import("../../backend/services/libraryMediaStore.ts"),
  () => import("../../backend/services/playlists/playlistRecommendations.ts"),
  () => import("../../backend/services/discovery/blockedTags.ts"),
  () => import("../../backend/services/discovery/feedback.ts"),
  () => import("../../backend/services/discovery/userRefreshRequests.ts"),
  () => import("../../backend/services/playlists/flowPlaylistConfig.ts"),
  () => import("../../backend/routes/playlists/handlers/staticPlaylists.ts"),
  () => import("../../backend/services/providers/metadataProvider.ts"),
  () => import("../../lib/http.ts"),
);

const ok = (data: unknown) => ({ status: 200, statusText: "OK", headers: {}, data });

const ARTIST_PAYLOADS: Record<
  string,
  {
    id: string;
    name: string;
    genres: string[];
    similar: { id: string; name: string; score: number }[];
    albums: { id: string; title: string; type: string }[];
    topTracks: {
      recordingId: string;
      title: string;
      albumId: string;
      durationMs: number;
      listeners: number;
    }[];
  }
> = {
  [THIRD_EYE_BLIND.mbid]: {
    id: THIRD_EYE_BLIND.mbid,
    name: THIRD_EYE_BLIND.name,
    genres: ["alternative rock"],
    similar: [
      { id: BUSH.mbid, name: BUSH.name, score: 0.92 },
      { id: BLIND_MELON.mbid, name: BLIND_MELON.name, score: 0.85 },
      { id: BLOCKED_ARTIST.mbid, name: BLOCKED_ARTIST.name, score: 0.9 },
      { id: BLOCKED_TAG_ARTIST.mbid, name: BLOCKED_TAG_ARTIST.name, score: 0.8 },
    ],
    albums: [{ id: ALBUM_MBID(1), title: "Third Eye Blind", type: "Album" }],
    topTracks: [
      {
        recordingId: "rec-teb-1",
        title: "Never Let You Go",
        albumId: ALBUM_MBID(1),
        durationMs: 237_000,
        listeners: 1000,
      },
      {
        recordingId: "rec-teb-2",
        title: "Semi-Charmed Life",
        albumId: ALBUM_MBID(1),
        durationMs: 268_000,
        listeners: 950,
      },
      {
        recordingId: "rec-teb-3",
        title: "夜曲",
        albumId: ALBUM_MBID(1),
        durationMs: 210_000,
        listeners: 900,
      },
      {
        recordingId: "rec-teb-4",
        title: "晴天",
        albumId: ALBUM_MBID(1),
        durationMs: 220_000,
        listeners: 890,
      },
    ],
  },
  [BUSH.mbid]: {
    id: BUSH.mbid,
    name: BUSH.name,
    genres: ["post-grunge"],
    similar: [],
    albums: [{ id: ALBUM_MBID(2), title: "Sixteen Stone", type: "Album" }],
    topTracks: [
      {
        recordingId: "rec-bush-1",
        title: "Glycerine",
        albumId: ALBUM_MBID(2),
        durationMs: 267_000,
        listeners: 900,
      },
      {
        recordingId: "rec-bush-2",
        title: "Machinehead",
        albumId: ALBUM_MBID(2),
        durationMs: 256_000,
        listeners: 850,
      },
    ],
  },
  [BLIND_MELON.mbid]: {
    id: BLIND_MELON.mbid,
    name: BLIND_MELON.name,
    genres: ["alternative rock"],
    similar: [],
    albums: [{ id: ALBUM_MBID(3), title: "Blind Melon", type: "Album" }],
    topTracks: [
      {
        recordingId: "rec-bm-1",
        title: "No Rain",
        albumId: ALBUM_MBID(3),
        durationMs: 217_000,
        listeners: 880,
      },
    ],
  },
  [BLOCKED_ARTIST.mbid]: {
    id: BLOCKED_ARTIST.mbid,
    name: BLOCKED_ARTIST.name,
    genres: ["alternative rock"],
    similar: [],
    albums: [{ id: ALBUM_MBID(4), title: "Blocked Album", type: "Album" }],
    topTracks: [
      {
        recordingId: "rec-blocked-1",
        title: "Skip Me",
        albumId: ALBUM_MBID(4),
        durationMs: 200_000,
        listeners: 700,
      },
    ],
  },
  [BLOCKED_TAG_ARTIST.mbid]: {
    id: BLOCKED_TAG_ARTIST.mbid,
    name: BLOCKED_TAG_ARTIST.name,
    genres: ["harsh noise"],
    similar: [],
    albums: [{ id: ALBUM_MBID(5), title: "Static", type: "Album" }],
    topTracks: [
      {
        recordingId: "rec-noise-1",
        title: "Feedback",
        albumId: ALBUM_MBID(5),
        durationMs: 180_000,
        listeners: 600,
      },
    ],
  },
};

function stubMetadata(calls: string[] = [], related: Record<string, unknown[]> = {}) {
  vi.spyOn(http, "get").mockImplementation(async (rawUrl) => {
    const url = new URL(String(rawUrl));
    calls.push(url.pathname);
    const [, recording] = /^\/v1\/recording\/([^/]+)\/similar$/.exec(url.pathname) ?? [];
    if (recording && related[recording]) return ok({ tracks: related[recording] });
    if (url.pathname === "/v1/audio") return ok({ audio: {} });
    if (url.hostname === "data.aurral.org" && url.pathname.startsWith("/v1/artist/")) {
      const mbid = url.pathname.slice("/v1/artist/".length);
      const payload = ARTIST_PAYLOADS[mbid];
      if (payload) return ok(payload);
    }
    throw new Error(`Unexpected request: ${rawUrl}`);
  });
}

function seedOwnedTrack(
  artist: { name: string; mbid: string },
  albumTitle: string,
  trackTitle: string,
) {
  const artistRow = store.upsertLibraryArtist({
    identityKey: `artist:${artist.name}`,
    name: artist.name,
    mbid: artist.mbid,
  });
  const albumRow = store.upsertLibraryAlbum({
    identityKey: `album:${artist.name}:${albumTitle}`,
    artistId: artistRow.id,
    title: albumTitle,
    mbid: ALBUM_MBID(2),
    releaseGroupMbid: ALBUM_MBID(2),
  });
  const trackRow = store.upsertLibraryTrack({
    identityKey: `track:${artist.name}:${trackTitle}`,
    title: trackTitle,
    artistName: artist.name,
  });
  store.linkLibraryAlbumTrack({ albumId: albumRow.id, trackId: trackRow.id, trackNumber: 1 });
  store.upsertLibraryMediaFile({
    trackId: trackRow.id,
    albumId: albumRow.id,
    path: `/music/${artist.name}/${albumTitle}/${trackTitle}.flac`,
    source: "aurral",
    format: "flac",
  });
  return trackRow.id;
}

beforeEach(() => {
  vi.restoreAllMocks();
  resetDatabase(db);
  dbOps.invalidateSettingsCache();
  metadata.clearMetadataProviderCaches();
  clearPlaylistRecommendationsCache();
});

test("recommends similar and same-artist tracks, filters existing and blocked items, and resolves Library ownership", async () => {
  stubMetadata();
  seedOwnedTrack(BUSH, "Sixteen Stone", "Glycerine");
  addDiscoveryFeedback(1, {
    artistId: BLOCKED_ARTIST.mbid,
    artistName: BLOCKED_ARTIST.name,
    action: "block_artist",
  });
  blockTag(1, "harsh noise");

  const result = await getStaticPlaylistRecommendations(1, {
    id: "pl-1",
    tracks: [
      {
        artistName: THIRD_EYE_BLIND.name,
        trackName: "Never Let You Go",
        artistMbid: THIRD_EYE_BLIND.mbid,
        trackMbid: "rec-teb-1",
      },
    ],
  });

  assert.equal(result.source, "playlist");
  const titles = result.tracks.map((track) => track.trackName);
  assert.ok(!titles.includes("Never Let You Go"), "excludes tracks already in the playlist");
  assert.ok(!titles.includes("Skip Me"), "excludes blocked artists");
  assert.ok(!titles.includes("Feedback"), "excludes artists with blocked tags");
  assert.ok(
    titles.includes("Semi-Charmed Life"),
    `includes other tracks by playlist artists (got: ${JSON.stringify(titles)})`,
  );
  assert.ok(titles.includes("Glycerine"), "includes tracks from similar artists");
  assert.ok(titles.includes("No Rain"), "includes tracks from additional similar artists");

  const glycerine = result.tracks.find((track) => track.trackName === "Glycerine");
  assert.ok(glycerine?.owned, "resolves tracks already in the Library as owned");
  assert.ok(glycerine.owned.streamPath.startsWith("/library/stream/"));

  const noRain = result.tracks.find((track) => track.trackName === "No Rain");
  assert.equal(noRain?.owned, null, "keeps unowned tracks as previews");
  assert.ok(noRain?.preview_url, "provides a preview URL for unowned tracks");
});

test("seeds empty playlists from the user's Discover recommendations", async () => {
  stubMetadata();
  dbOps.updateDiscoveryCache(
    {
      lastUpdated: new Date().toISOString(),
      recommendations: [
        { id: BLIND_MELON.mbid, name: BLIND_MELON.name, mbid: BLIND_MELON.mbid, scoreTotal: 10 },
        { id: BUSH.mbid, name: BUSH.name, mbid: BUSH.mbid, scoreTotal: 8 },
      ],
    },
    getUserDiscoveryNamespace(1),
  );

  const result = await getStaticPlaylistRecommendations(1, {
    id: "pl-empty",
    tracks: [],
  });

  assert.equal(result.source, "discover");
  const titles = result.tracks.map((track) => track.trackName);
  assert.ok(titles.includes("No Rain"));
  assert.ok(titles.includes("Glycerine"));
});

test("serves warm reads from cache with zero metadata calls and bypasses cache on refresh", async () => {
  const calls: string[] = [];
  stubMetadata(calls);

  const playlist = {
    id: "pl-cache",
    tracks: [
      {
        artistName: THIRD_EYE_BLIND.name,
        trackName: "Never Let You Go",
        artistMbid: THIRD_EYE_BLIND.mbid,
        trackMbid: "rec-teb-1",
      },
    ],
  };

  await getStaticPlaylistRecommendations(1, playlist);
  const callsAfterFirst = calls.length;
  assert.ok(callsAfterFirst > 0);

  await getStaticPlaylistRecommendations(1, playlist);
  assert.equal(calls.length, callsAfterFirst, "cached read makes zero outbound metadata calls");

  metadata.clearMetadataProviderCaches();
  await getStaticPlaylistRecommendations(1, playlist, { refresh: true });
  assert.ok(calls.length > callsAfterFirst, "refresh bypasses the recommendation cache");

  addDiscoveryFeedback(1, {
    artistId: BUSH.mbid,
    artistName: BUSH.name,
    action: "block_artist",
  });
  const afterBlock = await getStaticPlaylistRecommendations(1, playlist);
  assert.ok(
    !afterBlock.tracks.some((track) => track.artistName === BUSH.name),
    "blocking an artist invalidates the cached recommendations immediately",
  );

  const replaced = await getStaticPlaylistRecommendations(1, {
    id: "pl-cache",
    tracks: [
      {
        artistName: THIRD_EYE_BLIND.name,
        trackName: "夜曲",
        artistMbid: THIRD_EYE_BLIND.mbid,
        trackMbid: "rec-teb-3",
      },
    ],
  });
  const replacedTitles = replaced.tracks.map((track) => track.trackName);
  assert.ok(!replacedTitles.includes("夜曲"), "excludes the current non-Latin track");
  assert.ok(
    replacedTitles.includes("晴天") || replacedTitles.includes("Never Let You Go"),
    "re-computes recommendations when a track is replaced by another track from the same artist",
  );
});

test("route enforces playlist access and returns recommendations for the owner", async () => {
  stubMetadata();
  const owner = testUser(1, {
    username: "owner",
    permissions: { accessPlaylists: true },
  });
  const stranger = testUser(2, {
    username: "stranger",
    permissions: { accessPlaylists: true },
  });
  const created = flowPlaylistConfig.createStaticPlaylist({
    name: "Melancholic",
    ownerUserId: owner.id,
    tracks: [
      {
        artistName: THIRD_EYE_BLIND.name,
        trackName: "Never Let You Go",
        artistMbid: THIRD_EYE_BLIND.mbid,
        trackMbid: "rec-teb-1",
      },
    ],
  });

  const denied = await signedInAs(stranger)
    .route("/", staticPlaylists)
    .request(`/playlists/static-playlists/${encodeURIComponent(created.id)}/recommendations`);
  assert.equal(denied.status, 404);

  const allowed = await signedInAs(owner)
    .route("/", staticPlaylists)
    .request(`/playlists/static-playlists/${encodeURIComponent(created.id)}/recommendations`);
  assert.equal(allowed.status, 200);
  const body = (await allowed.json()) as { source: string; tracks: { trackName: string }[] };
  assert.equal(body.source, "playlist");
  assert.ok(body.tracks.some((track) => track.trackName === "Glycerine"));
});

const recording = (index: number) => `bbbb0000-0000-4000-8000-${String(index).padStart(12, "0")}`;

function relatedSong(index: number, artist: typeof BUSH, title: string) {
  const details = ARTIST_PAYLOADS[artist.mbid]!;
  const album = details.albums[0]!;
  return {
    recordingId: recording(index),
    artistId: artist.mbid,
    artistName: artist.name,
    albumId: album.id,
    albumTitle: album.title,
    title,
    durationMs: 240000,
    cover: null,
    genres: details.genres,
  };
}

test("merges recording ranks across distinct seeds, filters blocked tracks and skips artist lookups when full", async () => {
  const calls: string[] = [];
  const shared = relatedSong(4, BUSH, "Glycerine");
  stubMetadata(calls, {
    [recording(1)]: [
      relatedSong(7, BLOCKED_ARTIST, "Blocked"),
      relatedSong(1, THIRD_EYE_BLIND, "Alternate title"),
      relatedSong(5, BUSH, "Machinehead"),
      shared,
    ],
    [recording(2)]: [
      relatedSong(8, BLOCKED_TAG_ARTIST, "Noise"),
      relatedSong(9, BLIND_MELON, "Existing"),
      relatedSong(6, BLIND_MELON, "No Rain"),
      shared,
    ],
  });
  seedOwnedTrack(BUSH, "Sixteen Stone", "Glycerine");
  blockTag(1, "harsh noise");
  addDiscoveryFeedback(1, {
    artistId: BLOCKED_ARTIST.mbid,
    artistName: BLOCKED_ARTIST.name,
    action: "block_artist",
  });
  const playlist = {
    id: "overlap",
    tracks: [
      {
        artistName: THIRD_EYE_BLIND.name,
        artistMbid: THIRD_EYE_BLIND.mbid,
        trackName: "First",
        trackMbid: recording(1).toUpperCase(),
      },
      {
        artistName: THIRD_EYE_BLIND.name,
        artistMbid: THIRD_EYE_BLIND.mbid,
        trackName: "First",
        trackMbid: recording(1),
      },
      {
        artistName: BLIND_MELON.name,
        artistMbid: BLIND_MELON.mbid,
        trackName: "Existing",
        trackMbid: recording(2),
      },
    ],
  };
  const result = await getStaticPlaylistRecommendations(1, playlist, { limit: 3 });
  assert.equal(result.tracks[0]?.trackName, "Glycerine");
  assert.ok(result.tracks[0]?.owned);
  assert.deepEqual(result.tracks.map((track) => track.trackName).sort(), [
    "Glycerine",
    "Machinehead",
    "No Rain",
  ]);
  assert.deepEqual(calls.sort(), [
    "/v1/audio",
    ...[1, 2].map((i) => `/v1/recording/${recording(i)}/similar`),
  ]);
  clearPlaylistRecommendationsCache();
  await getStaticPlaylistRecommendations(1, playlist, { limit: 3 });
  assert.equal(calls.length, 3);
});

test("fills thin recording lists from artists while sharing the two-song playlist artist cap", async () => {
  const calls: string[] = [];
  stubMetadata(calls, {
    [recording(1)]: [relatedSong(4, BUSH, "Comedown"), relatedSong(5, THIRD_EYE_BLIND, "Jumper")],
    [recording(2)]: [],
  });
  const playlist = {
    id: "thin",
    tracks: [THIRD_EYE_BLIND, BUSH].map((artist, i) => ({
      artistName: artist.name,
      artistMbid: artist.mbid,
      trackName: "Seed",
      trackMbid: recording(i + 1),
    })),
  };
  const result = await getStaticPlaylistRecommendations(1, playlist);
  assert.deepEqual(
    result.tracks.slice(0, 2).map((track) => track.trackName),
    ["Comedown", "Jumper"],
  );
  assert.ok(result.tracks.some((track) => track.trackName === "No Rain"));
  assert.equal(
    result.tracks.filter((track) =>
      playlist.tracks.some((seed) => seed.artistMbid === track.artistMbid),
    ).length,
    2,
  );
});

test("an analyzed playlist suggests playable Library matches alongside catalog picks", async () => {
  stubMetadata();
  const seed = seedOwnedTrack(THIRD_EYE_BLIND, "Third Eye Blind", "Never Let You Go");
  const match = seedOwnedTrack({ name: "Elsewhere", mbid: ALBUM_MBID(8) }, "Sky", "Unrelated");
  seedOwnedTrack(BLOCKED_ARTIST, "Blocked", "Skip Me");
  addDiscoveryFeedback(1, { action: "block_artist", artistName: BLOCKED_ARTIST.name });
  db.exec("UPDATE audio_profiles SET bpm=104,features=zeroblob(192)");
  const result = await getStaticPlaylistRecommendations(1, {
    id: "sound",
    tracks: [
      {
        artistName: THIRD_EYE_BLIND.name,
        artistMbid: THIRD_EYE_BLIND.mbid,
        trackName: "Never Let You Go",
        trackMbid: null,
        libraryTrackId: seed,
      },
    ],
  });
  assert.equal(result.tracks[0]?.owned?.libraryTrackId, match);
  assert.ok(result.tracks.some((track) => track.trackName === "No Rain"));
  assert.ok(
    !result.tracks.some((track) => ["Skip Me", "Never Let You Go"].includes(track.trackName)),
  );
});

test("a stored taste map puts artists that fit the whole playlist first, without downloading one", async (t) => {
  const file = join(isolatedState.dataDir, "taste-map.json");
  t.onTestFinished(() => rm(file, { force: true }));
  const source = { url: "https://data.aurral.org/v1/taste-map", etag: null };
  const map = tasteMapFile([
    { ...BUSH, at: [-60, 60] },
    { ...THIRD_EYE_BLIND, at: [100, 0] },
    { ...BLOCKED_ARTIST, at: [98, 1] },
    { ...BLIND_MELON, at: [90, 10] },
  ]);
  await writeFile(file, `${JSON.stringify(source)}\n${JSON.stringify(map)}`);
  addDiscoveryFeedback(1, { action: "block_artist", artistName: BLOCKED_ARTIST.name });
  const tracks = Array.from({ length: 12 }, (_, index) => ({
    artistName: THIRD_EYE_BLIND.name,
    artistMbid: THIRD_EYE_BLIND.mbid,
    trackName: `Song ${index}`,
    trackMbid: recording(20 + index),
  }));
  const calls: string[] = [];
  stubMetadata(
    calls,
    Object.fromEntries(
      tracks.map(({ trackMbid }) => [trackMbid, [relatedSong(5, BUSH, "Machinehead")]]),
    ),
  );
  const result = await getStaticPlaylistRecommendations(1, { id: "mapped", tracks }, { limit: 2 });
  assert.deepEqual(
    result.tracks.map((track) => track.trackName),
    ["No Rain", "Machinehead"],
  );
  assert.equal(calls.filter((path) => path.endsWith("/similar")).length, 10);
  assert.ok(!calls.includes("/v1/taste-map"));
});
