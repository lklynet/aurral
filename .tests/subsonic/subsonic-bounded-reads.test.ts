import assert from "node:assert/strict";
import { test, beforeAll, afterAll, vi } from "vite-plus/test";
import {
  cleanupIsolatedState,
  resetDatabase,
  setupIsolatedBackend,
} from "../helpers/backendTestHarness.ts";

const [
  isolatedState,
  { db },
  subsonic,
  libraryStore,
  { rebuildLibraryGenreStats },
  { rebuildLibraryGenreIndex },
  { forwardWorkerBroadcast },
  { flowPlaylistConfig },
  { downloadTracker },
  { savePlayerQueue, getPlayQueue },
] = await setupIsolatedBackend(
  "subsonic-bounded-reads",
  () => import("../../backend/config/db-sqlite.ts"),
  () => import("../../backend/services/subsonicLibraryService.ts"),
  () => import("../../backend/services/libraryMediaStore.ts"),
  () => import("../../backend/services/libraryQueryService.ts"),
  () => import("../../backend/config/library-genre-index.ts"),
  () => import("../../backend/services/appRuntime.ts"),
  () => import("../../backend/services/playlists/flowPlaylistConfig.ts"),
  () => import("../../backend/services/downloadJobs/downloadTracker.ts"),
  () => import("../../backend/services/playQueueService.ts"),
);

let album: import("../../backend/db/rows.ts").LibraryAlbumsRow;
let track: import("../../backend/db/rows.ts").LibraryTracksRow;

beforeAll(() => {
  resetDatabase(db);
  const artist = libraryStore.upsertLibraryArtist({
    identityKey: "bounded:artist",
    mbid: "bounded-artist-mbid",
    name: "Bounded Artist",
    metadata: { genres: ["Rock"] },
  });
  album = libraryStore.upsertLibraryAlbum({
    identityKey: "bounded:album",
    mbid: "bounded-album-mbid",
    releaseGroupMbid: "bounded-release-group",
    artistId: artist.id,
    title: "Bounded Album",
    metadata: { genres: ["Rock"] },
  });
  track = libraryStore.upsertLibraryTrack({
    identityKey: "bounded:track",
    title: "Bounded Track",
    artistName: artist.name,
    metadata: { genres: ["Rock"] },
  });
  libraryStore.linkLibraryAlbumTrack({ albumId: album.id, trackId: track.id });
  libraryStore.upsertLibraryMediaFile({
    trackId: track.id,
    albumId: album.id,
    source: "lidarr",
    path: "/tmp/bounded-track.flac",
  });
});

afterAll(async () => {
  await cleanupIsolatedState(isolatedState);
});

test("focused Subsonic requests never execute an unfiltered complete-library query", () => {
  const prepared: string[] = [];
  const prepare = db.prepare.bind(db);
  vi.spyOn(db, "prepare").mockImplementation((sql) => {
    prepared.push(String(sql));
    return prepare(sql);
  });
  db.prepare("UPDATE library_tracks SET metadata_json = '{' WHERE identity_key = ?").run(
    "bounded:track",
  );

  assert.ok(subsonic.listArtists(undefined).length);
  assert.ok(subsonic.getArtist(`artist:${encodeURIComponent("bounded:artist")}`));
  assert.ok(subsonic.getAlbum(`album:${encodeURIComponent("bounded:album")}`));
  assert.ok(subsonic.searchLibrary("Bounded", { songCount: "1" }).song.length);
  assert.ok(subsonic.getAlbumList({ size: "1" }).length);
  assert.ok(subsonic.getSongsByGenre("Rock", { count: "1" }).length);
  assert.deepEqual(subsonic.getGenres(), [{ albumCount: 1, songCount: 1, value: "Rock" }]);

  const completeQueries = prepared.filter(
    (sql) =>
      sql.includes("FROM library_tracks AS track") &&
      sql.includes("LEFT JOIN library_media_files AS media") &&
      !/\bWHERE\b/.test(sql),
  );
  assert.deepEqual([...completeQueries], []);
  const hydration = prepared.filter(
    (sql) => sql.includes("track.id AS track_id") && sql.includes("FROM library_tracks AS track"),
  );
  assert.ok(hydration.length > 0);
  assert.equal(
    hydration.every((sql) => /WHERE (artist|album|track)\.id IN/.test(sql)),
    true,
  );
  const artistIndexQuery = prepared.find(
    (sql) =>
      sql.includes("FROM library_artist_stats") ||
      (sql.includes("COUNT(DISTINCT album.id) AS album_count") &&
        sql.includes("FROM library_artists AS artist")),
  );
  assert.ok(artistIndexQuery);
  assert.match(artistIndexQuery, /available = 1/);
});

test("Subsonic genres come from the last library scan until the library changes", async () => {
  const completeScan = async () => {
    rebuildLibraryGenreStats();
    await forwardWorkerBroadcast({
      type: "websocket-broadcast",
      channel: "library",
      data: { type: "library_scan_completed" },
    });
  };
  const setGenre = (genre: string) => {
    const metadata = JSON.stringify({ genres: [genre] });
    for (const table of ["library_artists", "library_albums", "library_tracks"]) {
      db.prepare(`UPDATE ${table} SET metadata_json = ? WHERE identity_key LIKE 'bounded:%'`).run(
        metadata,
      );
    }
    rebuildLibraryGenreIndex(db);
  };

  await completeScan();
  assert.deepEqual(subsonic.getGenres(), [{ albumCount: 1, songCount: 1, value: "Rock" }]);

  setGenre("Jazz");
  assert.deepEqual(subsonic.getGenres(), [{ albumCount: 1, songCount: 1, value: "Rock" }]);

  await completeScan();
  assert.deepEqual(subsonic.getGenres(), [{ albumCount: 1, songCount: 1, value: "Jazz" }]);

  libraryStore.upsertLibraryMediaFile({
    trackId: track.id,
    albumId: album.id,
    source: "lidarr",
    path: "/tmp/bounded-track.flac",
    available: false,
  });
  assert.deepEqual(subsonic.getGenres(), []);
});

test("saving a long playlist queue looks up the Library once, not once per track", () => {
  db.prepare("INSERT INTO users (id, username, password_hash) VALUES (?, ?, ?)").run(
    41,
    "queue-owner",
    "test",
  );
  const user = { id: 41, username: "queue-owner", role: "admin", permissions: {} };
  const tracks = Array.from({ length: 60 }, (_, index) => ({
    artistName: "Queue Artist",
    trackName: `Queue Track ${index}`,
  }));
  const playlist = flowPlaylistConfig.createStaticPlaylist({ name: "Long Queue", tracks });
  const jobIds = tracks.map((track) => {
    const jobId = downloadTracker.addJob(track, playlist.id);
    assert.ok(jobId != null);
    downloadTracker.setDone(jobId, `/tmp/${track.trackName}.mp3`);
    return jobId;
  });
  const statement = Object.getPrototypeOf(db.prepare("SELECT 1"));
  const reads = ["all", "get", "iterate"].map((method) => vi.spyOn(statement, method));
  const save = (ids: string[]) => {
    for (const read of reads) read.mockClear();
    savePlayerQueue(user, {
      entries: ids.map((jobId) => ({ jobId })),
      current: 0,
      positionMs: 0,
      device: "test",
    });
    return reads
      .flatMap((read) => read.mock.contexts)
      .filter((query) => /\blibrary_tracks\b/.test(query.source)).length;
  };

  const lookups = save(jobIds);
  assert.ok(lookups > 0);
  assert.equal(lookups, save(jobIds.slice(0, 2)));
  assert.deepEqual(
    getPlayQueue(user).entry.map((song) => song.title),
    tracks.slice(0, 2).map((track) => track.trackName),
  );
  vi.restoreAllMocks();
});

test("Subsonic newest album summaries break created_at ties by title before album id and match getAlbum fields", () => {
  const artist = libraryStore.upsertLibraryArtist({
    identityKey: "summary-tie:artist",
    name: "Tie Artist",
    metadata: { genres: ["Ambient"] },
  });
  const albumLaterTitle = libraryStore.upsertLibraryAlbum({
    identityKey: "summary-tie:z",
    artistId: artist.id,
    title: "Tie Z",
    releaseDate: "2022-05-01",
    metadata: { genres: ["Synth"], albumType: "EP" },
  });
  const albumEarlierTitle = libraryStore.upsertLibraryAlbum({
    identityKey: "summary-tie:a",
    artistId: artist.id,
    title: "Tie A",
    releaseDate: "2023-05-01",
    metadata: { genres: ["Electronic"], albumType: "Album" },
  });
  const trackZ = libraryStore.upsertLibraryTrack({
    identityKey: "summary-tie:track-z",
    title: "Track Z",
    artistName: artist.name,
  });
  const trackA = libraryStore.upsertLibraryTrack({
    identityKey: "summary-tie:track-a",
    title: "Track A",
    artistName: artist.name,
    metadata: { genres: ["Drone"] },
  });
  libraryStore.linkLibraryAlbumTrack({ albumId: albumLaterTitle.id, trackId: trackZ.id });
  libraryStore.linkLibraryAlbumTrack({ albumId: albumEarlierTitle.id, trackId: trackA.id });
  libraryStore.upsertLibraryMediaFile({
    trackId: trackZ.id,
    albumId: albumLaterTitle.id,
    source: "aurral",
    path: "/tmp/tie-z.flac",
    durationMs: 90_600,
  });
  libraryStore.upsertLibraryMediaFile({
    trackId: trackA.id,
    albumId: albumEarlierTitle.id,
    source: "aurral",
    path: "/tmp/tie-a.flac",
    durationMs: 123_400,
  });
  const tiedCreatedAt = 9_999_999_999_000;
  db.prepare("UPDATE library_media_files SET created_at = ? WHERE path IN (?, ?)").run(
    tiedCreatedAt,
    "/tmp/tie-z.flac",
    "/tmp/tie-a.flac",
  );

  const page1 = subsonic.getAlbumList({ type: "newest", offset: "0", size: "1" });
  const page2 = subsonic.getAlbumList({ type: "newest", offset: "1", size: "1" });
  assert.deepEqual(
    [...page1, ...page2].map((entry) => entry.name),
    ["Tie A", "Tie Z"],
  );
  const fullA = subsonic.getAlbum(`album:${encodeURIComponent("summary-tie:a")}`);
  assert.ok(fullA);
  assert.equal(page1[0]!.songCount, fullA.songCount);
  assert.equal(page1[0]!.duration, fullA.duration);
  assert.equal(page1[0]!.year, fullA.year);
  assert.deepEqual(page1[0]!.genres, fullA.genres);
  assert.deepEqual(page1[0]!.releaseTypes, fullA.releaseTypes);
});
