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

const [
  state,
  { db },
  store,
  { getLibraryPage, getLibraryTrackPage, getLibraryTrackQueueIds, LIBRARY_VIEW },
  { setLibraryManagement },
  { pageCountCache },
] = await setupIsolatedBackend(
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

function seedTrackPlaySearchFixture() {
  resetDatabase(db);
  const mainArtist = store.upsertLibraryArtist({
    identityKey: "ps:artist-main",
    mbid: "11111111-1111-4111-8111-111111111111",
    name: "Main Artist",
    metadata: { genres: ["Rock"] },
  });
  const otherArtist = store.upsertLibraryArtist({
    identityKey: "ps:artist-other",
    mbid: "22222222-2222-4222-8222-222222222222",
    name: "Other Artist",
    metadata: { genres: ["Jazz"] },
  });
  const albumA = store.upsertLibraryAlbum({
    identityKey: "ps:album-a",
    artistId: mainArtist.id,
    title: "Pulse Album One",
    metadata: { genres: ["Rock"] },
  });
  const albumB = store.upsertLibraryAlbum({
    identityKey: "ps:album-b",
    artistId: mainArtist.id,
    title: "Pulse Album Two",
    metadata: { genres: ["Rock"] },
  });
  const albumJazz = store.upsertLibraryAlbum({
    identityKey: "ps:album-jazz",
    artistId: otherArtist.id,
    title: "Pulse Jazz Set",
    metadata: { genres: ["Jazz"] },
  });

  // Shared across two albums -> must NOT double-count plays.
  const shared = store.upsertLibraryTrack({
    identityKey: "ps:shared",
    title: "Pulse Shared",
    artistName: "Main Artist",
  });
  // Featured artist name differs from album artist -> plays under BOTH sum cleanly.
  const featured = store.upsertLibraryTrack({
    identityKey: "ps:featured",
    title: "Pulse Featured",
    artistName: "Main Artist feat. Guest",
  });
  // Null track.artist_name -> matched through album artist.name, with diacritics in title.
  const albumArtistOnly = store.upsertLibraryTrack({
    identityKey: "ps:café",
    title: "Pulse Café",
    artistName: null,
  });
  // Tied play count with `tieBeta` to test created_at and title tie-breakers.
  const tieAlpha = store.upsertLibraryTrack({
    identityKey: "ps:tie-alpha",
    title: "Pulse Alpha",
    artistName: "Main Artist",
  });
  const tieBeta = store.upsertLibraryTrack({
    identityKey: "ps:tie-beta",
    title: "Pulse Beta",
    artistName: "Main Artist",
  });
  const readonlyTrack = store.upsertLibraryTrack({
    identityKey: "ps:readonly",
    title: "Pulse Readonly",
    artistName: "Other Artist",
  });
  const unavailable = store.upsertLibraryTrack({
    identityKey: "ps:unavail",
    title: "Pulse Unavailable",
    artistName: "Main Artist",
  });
  const unplayed = store.upsertLibraryTrack({
    identityKey: "ps:unplayed",
    title: "Pulse Unplayed",
    artistName: "Main Artist",
  });
  // Same title as `shared`, different artist -> plays for Main Artist must NOT leak here.
  const sameTitleOtherArtist = store.upsertLibraryTrack({
    identityKey: "ps:same-title-other",
    title: "Pulse Shared",
    artistName: "Other Artist",
  });
  // External performer credit: Main Artist appears on Other Artist's album.
  const guestAppearance = store.upsertLibraryTrack({
    identityKey: "ps:guest",
    title: "Pulse Guest Cut",
    artistName: "Main Artist",
    artistMbid: mainArtist.mbid,
  });
  // Orphan track with no album link -> excluded from played track pages.
  const orphan = store.upsertLibraryTrack({
    identityKey: "ps:orphan",
    title: "Pulse Orphan",
    artistName: "Main Artist",
  });

  store.linkLibraryAlbumTrack({ albumId: albumA.id, trackId: shared.id, trackNumber: 1 });
  store.linkLibraryAlbumTrack({ albumId: albumB.id, trackId: shared.id, trackNumber: 1 });
  store.linkLibraryAlbumTrack({ albumId: albumA.id, trackId: featured.id, trackNumber: 2 });
  store.linkLibraryAlbumTrack({ albumId: albumA.id, trackId: albumArtistOnly.id, trackNumber: 3 });
  store.linkLibraryAlbumTrack({ albumId: albumA.id, trackId: tieAlpha.id, trackNumber: 4 });
  store.linkLibraryAlbumTrack({ albumId: albumA.id, trackId: tieBeta.id, trackNumber: 5 });
  store.linkLibraryAlbumTrack({ albumId: albumJazz.id, trackId: readonlyTrack.id, trackNumber: 1 });
  store.linkLibraryAlbumTrack({ albumId: albumB.id, trackId: unavailable.id, trackNumber: 2 });
  store.linkLibraryAlbumTrack({ albumId: albumA.id, trackId: unplayed.id, trackNumber: 6 });
  store.linkLibraryAlbumTrack({
    albumId: albumJazz.id,
    trackId: sameTitleOtherArtist.id,
    trackNumber: 2,
  });
  store.linkLibraryAlbumTrack({
    albumId: albumJazz.id,
    trackId: guestAppearance.id,
    trackNumber: 3,
  });
  // Mark tieBeta unmonitored on its album link to exercise status filter.
  db.prepare("UPDATE library_album_tracks SET monitored = 0 WHERE track_id = ?").run(tieBeta.id);

  const addMedia = (
    trackId: number,
    albumId: number | null,
    source: string,
    available: boolean,
    createdAt: number,
    name: string,
  ) => {
    store.upsertLibraryMediaFile({
      trackId,
      albumId,
      source,
      available,
      path: `/ps/${name}.flac`,
    });
    db.prepare("UPDATE library_media_files SET created_at = ? WHERE path = ?").run(
      createdAt,
      `/ps/${name}.flac`,
    );
  };
  addMedia(shared.id, albumA.id, "aurral", true, 1000, "shared-a");
  addMedia(shared.id, albumB.id, "aurral", true, 1500, "shared-b");
  addMedia(featured.id, albumA.id, "aurral", true, 2000, "featured");
  addMedia(albumArtistOnly.id, albumA.id, "aurral", true, 3000, "cafe");
  // Same play count (2) and same created_at (4000) -> breaks tie by title ASC (Alpha before Beta).
  addMedia(tieAlpha.id, albumA.id, "aurral", true, 4000, "tie-alpha");
  addMedia(tieBeta.id, albumA.id, "aurral", true, 4000, "tie-beta");
  addMedia(readonlyTrack.id, albumJazz.id, "readonly", true, 5000, "readonly");
  addMedia(unavailable.id, albumB.id, "aurral", false, 6000, "unavail");
  addMedia(unplayed.id, albumA.id, "aurral", true, 7000, "unplayed");
  addMedia(sameTitleOtherArtist.id, albumJazz.id, "aurral", true, 8000, "same-title");
  addMedia(guestAppearance.id, albumJazz.id, "aurral", true, 9000, "guest");
  addMedia(orphan.id, null, "aurral", true, 9500, "orphan");

  db.prepare(
    "INSERT INTO users (id, username, password_hash) VALUES (101, 'alice', 'h'), (102, 'bob', 'h')",
  ).run();
  const play = db.prepare(
    `INSERT INTO play_events (user_id, track_id, title, artist, album, source, played_at, created_at)
     VALUES (?, ?, ?, ?, 'Pulse', 'web', ?, ?)`,
  );
  // Alice's plays:
  // featured: 3 under track.artist_name + 2 under album artist.name = 5 plays (lastPlayed 5000)
  for (let i = 0; i < 3; i++)
    play.run(101, "f1", "pulse featured", "MAIN ARTIST FEAT. GUEST", 1000 + i, 1);
  for (let i = 0; i < 2; i++) play.run(101, "f2", "Pulse Featured", "Main Artist", 4999 + i, 1);
  // shared: 3 plays (shared across 2 albums -> still 3, NOT 6) (lastPlayed 3000)
  for (let i = 0; i < 3; i++) play.run(101, "s", "PULSE SHARED", "main artist", 2998 + i, 1);
  // readonlyTrack: 2 plays, created_at 5000 -> ahead of tieAlpha/tieBeta (created_at 4000) (lastPlayed 9000)
  for (let i = 0; i < 2; i++) play.run(101, "r", "Pulse Readonly", "Other Artist", 8999 + i, 1);
  // tieAlpha & tieBeta: 2 plays each, same created_at 4000 -> Alpha before Beta (lastPlayed 4000, 4100)
  for (let i = 0; i < 2; i++) play.run(101, "a", "Pulse Alpha", "Main Artist", 3999 + i, 1);
  for (let i = 0; i < 2; i++) play.run(101, "b", "Pulse Beta", "Main Artist", 4099 + i, 1);
  // albumArtistOnly: 1 play matched via album artist (lastPlayed 6000)
  play.run(101, "c", "Pulse Café", "Main Artist", 6000, 1);
  // guestAppearance: 1 play, created_at 9000 -> ahead of albumArtistOnly (created_at 3000) (lastPlayed 7000)
  play.run(101, "g", "Pulse Guest Cut", "Main Artist", 7000, 1);
  // unavailable & orphan: 10 plays each (unavailable excluded when availableOnly, orphan always excluded)
  for (let i = 0; i < 10; i++) {
    play.run(101, "u", "Pulse Unavailable", "Main Artist", 9500 + i, 1);
    play.run(101, "o", "Pulse Orphan", "Main Artist", 9600 + i, 1);
  }
  // Unrelated artist with same title as featured -> must not add to featured
  play.run(101, "x", "Pulse Featured", "Someone Else", 9999, 1);

  // Bob's plays: completely different order and subset
  for (let i = 0; i < 4; i++) play.run(102, "bs", "Pulse Shared", "Other Artist", 100 + i, 1);
  play.run(102, "ba", "Pulse Alpha", "Main Artist", 200, 1);

  return {
    mainArtist,
    otherArtist,
    albumA,
    albumB,
    albumJazz,
    shared,
    featured,
    albumArtistOnly,
    tieAlpha,
    tieBeta,
    readonlyTrack,
    unavailable,
    unplayed,
    sameTitleOtherArtist,
    guestAppearance,
    orphan,
  };
}

test("track search sorted by plays keeps order, totals, filters and each user's own counts", () => {
  const f = seedTrackPlaySearchFixture();
  const search = (
    options: Omit<NonNullable<Parameters<typeof getLibraryPage>[0]>, "kind"> = {},
  ) => {
    const { items, total, hasMore } = getLibraryPage({
      kind: "tracks",
      query: "pulse",
      sort: "plays",
      availableOnly: LIBRARY_VIEW,
      userId: 101,
      page: 1,
      pageSize: 20,
      ...options,
    });
    return { ids: items.map((item) => item.id), total, hasMore };
  };
  const onePage = (...tracks: { id: number }[]) => ({
    ids: tracks.map((track) => track.id),
    total: tracks.length,
    hasMore: false,
  });

  // Plays first, then newest file, then title.
  const byPlays = [
    f.featured,
    f.shared,
    f.readonlyTrack,
    f.tieAlpha,
    f.tieBeta,
    f.guestAppearance,
    f.albumArtistOnly,
  ];
  assert.deepEqual(search(), onePage(...byPlays));
  assert.deepEqual(search({ direction: "desc" }), onePage(...byPlays.toReversed()));
  assert.deepEqual(
    search({ sort: "played" }),
    onePage(
      f.readonlyTrack,
      f.guestAppearance,
      f.albumArtistOnly,
      f.featured,
      f.tieBeta,
      f.tieAlpha,
      f.shared,
    ),
  );
  const ids = byPlays.map((track) => track.id);
  for (const page of [1, 2, 3]) {
    assert.deepEqual(search({ page, pageSize: 3 }), {
      ids: ids.slice((page - 1) * 3, page * 3),
      total: ids.length,
      hasMore: page < 3,
    });
  }
  assert.deepEqual(
    getLibraryTrackQueueIds({
      kind: "tracks",
      query: "pulse",
      sort: "plays",
      userId: 101,
      offset: 1,
      limit: 3,
    }),
    { trackIds: ids.slice(1, 4), hasMore: true },
  );

  assert.deepEqual(search({ userId: 102 }), onePage(f.sameTitleOtherArtist, f.tieAlpha));
  assert.deepEqual(search({ userId: null }), onePage());

  assert.deepEqual(search({ source: "readonly", availableOnly: true }), onePage(f.readonlyTrack));
  assert.deepEqual(search({ availableOnly: false }), onePage(f.unavailable, ...byPlays));
  assert.deepEqual(search({ query: "cafe" }), onePage(f.albumArtistOnly));
  assert.deepEqual(search({ query: "fe" }), onePage(f.featured));
  assert.deepEqual(search({ genre: "Jazz" }), onePage(f.readonlyTrack, f.guestAppearance));
  assert.deepEqual(search({ status: "unmonitored" }), onePage(f.tieBeta));
  assert.deepEqual(search({ albumId: f.albumB.id, availableOnly: true }), onePage(f.shared));
  assert.deepEqual(
    search({ artistId: f.mainArtist.id, availableOnly: true }),
    onePage(...byPlays.filter((track) => track !== f.readonlyTrack)),
  );
  assert.deepEqual(
    search({ artistId: f.otherArtist.id, availableOnly: true }),
    onePage(f.readonlyTrack, f.guestAppearance),
  );
  assert.deepEqual(
    search({
      favorites: {
        artist: new Map(),
        album: new Map(),
        song: new Map([
          [f.albumArtistOnly.identity_key, 1000],
          [f.shared.identity_key, 2000],
        ]),
      },
    }),
    onePage(f.shared, f.albumArtistOnly),
  );
});

test("plays under every linked album artist count toward one track in every plays sort", () => {
  resetDatabase(db);
  const [first, second] = ["First Artist", "Second Artist"].map((name) => {
    const artist = store.upsertLibraryArtist({ identityKey: name, name });
    const album = store.upsertLibraryAlbum({
      identityKey: name,
      artistId: artist.id,
      title: `${name} Album`,
    });
    return { artist, album };
  });
  assert.ok(first && second);
  const addTrack = (title: string, albums: (typeof first)["album"][]) => {
    const track = store.upsertLibraryTrack({ identityKey: title, title, artistName: null });
    for (const album of albums)
      store.linkLibraryAlbumTrack({ albumId: album.id, trackId: track.id });
    store.upsertLibraryMediaFile({
      trackId: track.id,
      albumId: albums[0]!.id,
      source: "aurral",
      path: `/multi/${title}.flac`,
    });
    return track;
  };
  const single = addTrack("Pulse Single", [first.album]);
  const shared = addTrack("Pulse Shared", [first.album, second.album]);

  db.prepare("INSERT INTO users (id, username, password_hash) VALUES (101, 'alice', 'h')").run();
  const play = db.prepare(
    `INSERT INTO play_events (user_id, track_id, title, artist, album, source, played_at, created_at)
     VALUES (101, 'x', ?, ?, 'x', 'web', ?, 1)`,
  );
  // Two plays under each artist beat three, but neither artist's plays do alone.
  for (const [title, artist, count] of [
    ["Pulse Shared", "First Artist", 2],
    ["Pulse Shared", "Second Artist", 2],
    ["Pulse Shared", "Someone Else", 5],
    ["Pulse Single", "First Artist", 3],
  ] as const)
    for (let index = 0; index < count; index += 1) play.run(title, artist, 1000 + index);

  const expected = [shared.id, single.id];
  for (const filter of [{}, { query: "pulse" }, { artistId: first.artist.id }]) {
    const page = getLibraryPage({ kind: "tracks", sort: "plays", userId: 101, ...filter });
    assert.equal(page.total, 2);
    assert.deepEqual(
      page.items.map((item) => item.id),
      expected,
    );
  }
  assert.deepEqual(
    getLibraryTrackQueueIds({ kind: "tracks", sort: "plays", userId: 101 }).trackIds,
    expected,
  );
  for (const filter of [{}, { artistId: first.artist.id }]) {
    assert.deepEqual(
      getLibraryTrackPage({ rankByPlaysFor: 101, ...filter }).tracks.map((track) => track.id),
      expected,
    );
  }
});
