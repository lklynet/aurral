import { requireFixture } from "../playlists/fixtures.ts";
import assert from "node:assert/strict";
import { test, afterAll, vi } from "vite-plus/test";
import Database from "better-sqlite3";
import * as v from "valibot";
import {
  cleanupIsolatedState,
  resetDatabase,
  setupIsolatedBackend,
} from "../helpers/backendTestHarness.ts";

const [state, { db }, store, { getLibraryPage }, { setLibraryManagement }, { pageCountCache }] =
  await setupIsolatedBackend(
    "library-page-totals",
    () => import("../../backend/config/db-sqlite.ts"),
    () => import("../../backend/services/libraryMediaStore.ts"),
    () => import("../../backend/services/libraryQueryService.ts"),
    () => import("../../backend/services/libraryManagementStore.ts"),
    () => import("../../backend/services/libraryQuery/core.ts"),
  );
afterAll(() => cleanupIsolatedState(state));

test("page totals stay exact after local writes, worker commits, and rollbacks, and other tables' writes keep them", () => {
  const artist = store.upsertLibraryArtist({ identityKey: "totals:artist", name: "Totals Artist" });
  const album = store.upsertLibraryAlbum({
    identityKey: "totals:album",
    artistId: artist.id,
    title: "Totals Album",
  });
  const track = store.upsertLibraryTrack({ identityKey: "totals:track", title: "Totals Track" });
  store.linkLibraryAlbumTrack({ albumId: album.id, trackId: track.id });
  const options = { kind: "tracks", artistId: artist.id, pageSize: 1, availableOnly: true };
  const read = () => getLibraryPage(options);
  assert.equal(read().total, 0);
  assert.equal(read().total, 0);

  store.upsertLibraryMediaFile({
    trackId: track.id,
    albumId: album.id,
    source: "aurral",
    path: "/totals/track.flac",
  });
  assert.equal(read().total, 1);
  assert.equal(read().hasMore, false);
  assert.equal(getLibraryPage({ ...options, source: "readonly" }).total, 0);
  assert.equal(read().total, 1);

  const worker = new Database(state.dbPath);
  try {
    worker.prepare("UPDATE library_media_files SET available = 0 WHERE track_id = ?").run(track.id);
    assert.equal(read().total, 0);
    assert.deepEqual([...read().items], []);
    assert.equal(getLibraryPage({ ...options, availableOnly: false }).total, 1);
    worker.prepare("UPDATE library_media_files SET available = 1 WHERE track_id = ?").run(track.id);
    assert.equal(read().total, 1);

    const counts: string[] = [];
    const prepare: typeof db.prepare = db.prepare.bind(db);
    const spy = vi.spyOn(db, "prepare").mockImplementation((sql) => {
      if (/^SELECT COUNT/.test(sql.trim())) counts.push(sql);
      return prepare(sql);
    });
    try {
      worker
        .prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('pageTotalsProbe', ?)")
        .run(String(Date.now()));
      assert.equal(read().total, 1);
      assert.deepEqual(counts, []);
    } finally {
      spy.mockRestore();
    }

    db.exec("BEGIN");
    db.prepare("UPDATE library_media_files SET available = 0 WHERE track_id = ?").run(track.id);
    assert.equal(read().total, 0);
    db.exec("ROLLBACK");
    assert.equal(read().total, 1);
  } finally {
    if (db.inTransaction) db.exec("ROLLBACK");
    worker.close();
  }
});

test("every table a page total counts clears the totals when it changes", () => {
  const filters = [
    {},
    { query: "totals" },
    { genre: "rock" },
    { status: "missing" },
    { status: "monitored" },
    { sort: "played" },
    { artistId: 1 },
    { source: "aurral", availableOnly: true },
  ] as const;
  const tableAt = db
    .prepare<[number], string>("SELECT tbl_name FROM sqlite_master WHERE rootpage = ?")
    .pluck();
  const read = new Set<string>();
  for (const kind of ["artists", "albums", "tracks"]) {
    for (const filter of filters) {
      pageCountCache.clear();
      getLibraryPage({ kind, availableOnly: "library", ...filter });
      for (const key of pageCountCache.keys()) {
        const [sql, parameters] = v.parse(
          v.tuple([v.string(), v.array(v.unknown())]),
          JSON.parse(key),
        );
        const steps = db
          .prepare<unknown[], { opcode: string; p2: number }>(`EXPLAIN ${sql}`)
          .all(...parameters);
        for (const step of steps.filter((entry) => entry.opcode === "OpenRead")) {
          read.add(tableAt.get(step.p2)!);
        }
      }
    }
  }
  const watched = db
    .prepare(
      `SELECT tbl_name FROM sqlite_master
       WHERE type = 'trigger' AND name LIKE 'library_revision_%'
       GROUP BY tbl_name HAVING COUNT(*) = 3`,
    )
    .pluck()
    .all();
  assert.deepEqual([...read].toSorted(), watched.toSorted());
});

test("broad search keeps stable ordering, page boundaries, and playable source filters", () => {
  const artist = store.upsertLibraryArtist({ identityKey: "broad:artist", name: "Broad Artist" });
  const album = store.upsertLibraryAlbum({
    identityKey: "broad:album",
    artistId: artist.id,
    title: "Broad Album",
  });
  const tracks: { id: number; title: string; source: string; available: boolean }[] = [];
  db.transaction(() => {
    for (let index = 0; index < 1105; index += 1) {
      const title = `${index % 2 ? "match" : "Match"} ${String(Math.floor(index / 3)).padStart(4, "0")}`;
      const track = store.upsertLibraryTrack({ identityKey: `broad:${index}`, title });
      store.linkLibraryAlbumTrack({ albumId: album.id, trackId: track.id });
      const source = index % 4 === 0 ? "readonly" : "aurral";
      const available = index % 11 !== 0;
      store.upsertLibraryMediaFile({
        trackId: track.id,
        albumId: album.id,
        source,
        available,
        path: `/broad/${index}.flac`,
      });
      tracks.push({ id: track.id, title, source, available });
    }
  })();
  const ordered = tracks.sort(
    (left, right) =>
      left.title.toLowerCase().localeCompare(right.title.toLowerCase()) || left.id - right.id,
  );
  for (const direction of ["asc", "desc"]) {
    for (const filters of [{}, { source: "aurral", availableOnly: true }]) {
      const eligible = ordered.filter(
        (track) => !filters.source || (track.source === filters.source && track.available),
      );
      if (direction === "desc") eligible.reverse();
      for (const page of [1, 6, 11, 12]) {
        const result = getLibraryPage({
          kind: "tracks",
          query: "match",
          direction,
          page,
          pageSize: 100,
          ...filters,
        });
        assert.equal(result.total, eligible.length);
        assert.equal(result.hasMore, page * 100 < eligible.length);
        assert.deepEqual(
          result.items.map((item) => item.id),
          eligible.slice((page - 1) * 100, page * 100).map((track) => track.id),
        );
      }
    }
  }
});

test("an album track page carries the album's provider id and monitored state", () => {
  const artist = store.upsertLibraryArtist({
    identityKey: "summary:artist",
    name: "Summary Artist",
    metadata: { id: 41, monitored: true },
  });
  const album = store.upsertLibraryAlbum({
    identityKey: "summary:album",
    artistId: artist.id,
    title: "Summary Album",
    metadata: { id: 512, monitored: true, monitor: "all" },
  });
  setLibraryManagement({ entityKind: "album", entityId: album.id, monitorMode: "monitored" });
  const track = store.upsertLibraryTrack({ identityKey: "summary:track", title: "Summary Track" });
  store.linkLibraryAlbumTrack({ albumId: album.id, trackId: track.id });

  const page = getLibraryPage({ kind: "tracks", albumId: album.id, availableOnly: false });
  const summaryAlbum = requireFixture(page.albums[0]);
  assert.equal(summaryAlbum.id, album.id);
  assert.equal(summaryAlbum.monitored, true);
  const summaryArtist = requireFixture(page.artists[0]);
  assert.equal("monitored" in summaryArtist && summaryArtist.monitored, true);
});

test("an album track page opens by its release-group MBID, and an unknown MBID finds nothing", () => {
  const releaseGroupMbid = "c3333333-3333-4333-8333-333333333301";
  const artist = store.upsertLibraryArtist({ identityKey: "rg:artist", name: "RG Artist" });
  const album = store.upsertLibraryAlbum({
    identityKey: `release-group:${releaseGroupMbid}`,
    artistId: artist.id,
    title: "RG Album",
    releaseGroupMbid,
  });
  const track = store.upsertLibraryTrack({ identityKey: "rg:track", title: "RG Track" });
  store.linkLibraryAlbumTrack({ albumId: album.id, trackId: track.id });

  const page = getLibraryPage({ kind: "tracks", albumId: releaseGroupMbid, availableOnly: false });
  assert.deepEqual(
    page.albums.map((entry) => entry.id),
    [album.id],
  );
  assert.deepEqual(
    page.tracks.map((entry) => entry.title),
    ["RG Track"],
  );
  const missing = getLibraryPage({
    kind: "tracks",
    albumId: "c3333333-3333-4333-8333-333333333399",
    availableOnly: false,
  });
  assert.equal(missing.albums.length, 0);
  assert.equal(missing.tracks.length, 0);
});

test("track released and played sorts break ties and avoid multi-album play double counting", () => {
  resetDatabase(db);
  const artist = store.upsertLibraryArtist({ identityKey: "sort:artist", name: "Sort Artist" });
  const albumOld = store.upsertLibraryAlbum({
    identityKey: "sort:album-old",
    artistId: artist.id,
    title: "Old",
    releaseDate: "2020-01-01",
  });
  const albumNew = store.upsertLibraryAlbum({
    identityKey: "sort:album-new",
    artistId: artist.id,
    title: "New",
    releaseDate: "2024-06-01",
  });
  const albumTied = store.upsertLibraryAlbum({
    identityKey: "sort:album-tied",
    artistId: artist.id,
    title: "Tied",
    releaseDate: "2024-06-01",
  });
  const trackShared = store.upsertLibraryTrack({
    identityKey: "sort:shared",
    title: "Shared Track",
    artistName: artist.name,
  });
  const trackTied = store.upsertLibraryTrack({
    identityKey: "sort:tied",
    title: "Tied Track",
    artistName: artist.name,
  });
  const trackOlder = store.upsertLibraryTrack({
    identityKey: "sort:older",
    title: "Older Track",
    artistName: artist.name,
  });
  store.linkLibraryAlbumTrack({ albumId: albumOld.id, trackId: trackShared.id });
  store.linkLibraryAlbumTrack({ albumId: albumNew.id, trackId: trackShared.id });
  store.linkLibraryAlbumTrack({ albumId: albumTied.id, trackId: trackTied.id });
  store.linkLibraryAlbumTrack({ albumId: albumOld.id, trackId: trackOlder.id });
  for (const [albumId, trackId, name] of [
    [albumOld.id, trackShared.id, "/music/shared-old.flac"],
    [albumNew.id, trackShared.id, "/music/shared-new.flac"],
    [albumTied.id, trackTied.id, "/music/tied.flac"],
    [albumOld.id, trackOlder.id, "/music/older.flac"],
  ] as const) {
    store.upsertLibraryMediaFile({ trackId, albumId, source: "aurral", path: name });
  }

  const releasedPage1 = getLibraryPage({
    kind: "tracks",
    sort: "released",
    availableOnly: true,
    page: 1,
    pageSize: 1,
  });
  const releasedPage2 = getLibraryPage({
    kind: "tracks",
    sort: "released",
    availableOnly: true,
    page: 2,
    pageSize: 1,
  });
  const releasedPage3 = getLibraryPage({
    kind: "tracks",
    sort: "released",
    availableOnly: true,
    page: 3,
    pageSize: 1,
  });
  assert.deepEqual(
    [...releasedPage1.items, ...releasedPage2.items, ...releasedPage3.items].map((item) => item.id),
    [trackShared.id, trackTied.id, trackOlder.id],
  );

  db.prepare(
    "INSERT INTO users (id, username, password_hash) VALUES (77, 'sort-user', 'hash')",
  ).run();
  const insertPlay = db.prepare(
    "INSERT INTO play_events (user_id, track_id, title, artist, album, source, played_at, created_at) VALUES (77, ?, ?, ?, ?, 'aurral', ?, 1)",
  );
  insertPlay.run(String(trackShared.id), "Shared Track", "Sort Artist", "New", 2000);
  insertPlay.run(String(trackOlder.id), "Older Track", "Sort Artist", "Old", 1000);
  insertPlay.run(String(trackOlder.id), "Older Track", "Sort Artist", "Old", 1500);

  const byPlayed = getLibraryPage({
    kind: "tracks",
    sort: "played",
    availableOnly: true,
    userId: 77,
    page: 1,
    pageSize: 10,
  });
  assert.deepEqual(
    byPlayed.items.map((item) => item.id),
    [trackShared.id, trackOlder.id],
  );
  const byPlays = getLibraryPage({
    kind: "tracks",
    sort: "plays",
    availableOnly: true,
    userId: 77,
    page: 1,
    pageSize: 10,
  });
  assert.deepEqual(
    byPlays.items.map((item) => item.id),
    [trackOlder.id, trackShared.id],
  );
});
