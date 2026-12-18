import assert from "node:assert/strict";
import { afterAll, beforeEach, test } from "vite-plus/test";
import { VARIOUS_ARTISTS_MBID } from "../../lib/artistCredit.ts";
import {
  cleanupIsolatedState,
  createMockHttpServer,
  resetDatabase,
  setupIsolatedBackend,
} from "../helpers/backendTestHarness.ts";

const [
  state,
  { db },
  { dbOps },
  store,
  query,
  { buildPublicLibrary, toPublicLibraryPage },
  genrePolicy,
  catalogGenres,
  provider,
  { maintenanceTaskQueue },
  { systemTask },
] = await setupIsolatedBackend(
  "library-catalog-genres",
  () => import("../../backend/config/db-sqlite.ts"),
  () => import("../../backend/db/helpers/index.ts"),
  () => import("../../backend/services/libraryMediaStore.ts"),
  () => import("../../backend/services/libraryQueryService.ts"),
  () => import("../../backend/services/publicLibrary.ts"),
  () => import("../../backend/services/genrePolicy.ts"),
  () => import("../../backend/services/libraryCatalogGenres.ts"),
  () => import("../../backend/services/providers/metadataProvider.ts"),
  () => import("../../backend/services/jobs/queues.ts"),
  () => import("../../backend/services/jobs/systemTasks.ts"),
);

beforeEach(() => {
  resetDatabase(db);
  query.invalidateLibraryQueryCache();
  provider.clearMetadataProviderCaches();
});

afterAll(async () => {
  await cleanupIsolatedState(state);
});

const mbid = (n: number) => `a0000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

async function withMockOrigin(
  handler: Parameters<typeof createMockHttpServer>[0],
  run: (url: string) => Promise<void>,
) {
  const server = await createMockHttpServer(handler);
  const previous = dbOps.getSettings();
  dbOps.updateSettings({
    integrations: {
      ...previous.integrations,
      metadata: { baseUrl: server.url },
    },
  });
  provider.clearMetadataProviderCaches();
  try {
    await run(server.url);
  } finally {
    dbOps.updateSettings(previous);
    provider.clearMetadataProviderCaches();
    await server.close();
  }
}

test("genrePolicy formats acronyms/diacritics, preserves future MB genres, and filters raw junk", () => {
  assert.equal(genrePolicy.formatGenreName("children's music"), "Children's Music");
  assert.equal(genrePolicy.formatGenreName("Children'S Music"), "Children's Music");
  assert.equal(genrePolicy.formatGenreName("KayōKyoku"), "Kayōkyoku");
  assert.equal(genrePolicy.formatGenreName("aor"), "AOR");
  assert.equal(genrePolicy.formatGenreName("edm"), "EDM");
  assert.equal(genrePolicy.formatGenreName("r&b"), "R&B");
  assert.equal(genrePolicy.formatGenreName("dnb"), "DnB");
  assert.equal(genrePolicy.formatGenreName("drum and bass"), "Drum and Bass");

  assert.deepEqual(
    genrePolicy.normalizeCatalogGenres([
      "french house",
      "French-House",
      "house",
      "disco",
      "future brand new genre",
    ]),
    ["French House", "House", "Disco"],
  );
  assert.deepEqual(genrePolicy.normalizeCatalogGenres(["future brand new genre"]), [
    "Future Brand New Genre",
  ]);

  assert.deepEqual(genrePolicy.normalizeRawGenres(["Drum and Bass"]), ["Drum and Bass"]);
  assert.deepEqual(genrePolicy.normalizeRawGenres(["Contemporary R&B"]), ["Contemporary R&B"]);
  assert.deepEqual(genrePolicy.normalizeRawGenres(["Alternatif et Indé"]), [
    "Alternative Rock",
    "Indie Rock",
  ]);
  assert.deepEqual(genrePolicy.normalizeRawGenres(["[Dz] Pop/Rock; [Sp] Unknown; 2024"]), [
    "Pop Rock",
  ]);
  assert.deepEqual(genrePolicy.normalizeRawGenres(["House\u0000Techno\u0000Weird Label"]), [
    "House",
    "Techno",
  ]);
  assert.deepEqual(
    genrePolicy.normalizeRawGenres(["Unknown", "Unclassifiable", "Other", "Misc", "Music"]),
    [],
  );
});

test("effective precedence resolves catalog album -> artist -> compilation performer -> file and isolates shared recordings", () => {
  const daftMbid = mbid(1);
  const milesMbid = mbid(2);
  const discoveryMbid = mbid(10);
  const epMbid = mbid(11);
  const compWithMbid = mbid(12);
  const compEmptyMbid = mbid(13);

  const daft = store.upsertLibraryArtist({
    identityKey: `mbid:${daftMbid}`,
    mbid: daftMbid,
    name: "Daft Punk",
    metadata: { tags: { genre: ["[Dz] Junk Artist Tag"] } },
  });
  const va = store.upsertLibraryArtist({
    identityKey: `mbid:${VARIOUS_ARTISTS_MBID}`,
    mbid: VARIOUS_ARTISTS_MBID,
    name: "Various Artists",
    metadata: { genres: ["Pop"] },
  });
  const discovery = store.upsertLibraryAlbum({
    identityKey: `release-group:${discoveryMbid}`,
    releaseGroupMbid: discoveryMbid,
    artistId: daft.id,
    title: "Discovery",
    metadata: { tags: { genre: ["[Dz] Dirty Album Tag"], releaseType: "album" } },
  });
  const ep = store.upsertLibraryAlbum({
    identityKey: `release-group:${epMbid}`,
    releaseGroupMbid: epMbid,
    artistId: daft.id,
    title: "Obscure EP",
  });
  const compWith = store.upsertLibraryAlbum({
    identityKey: `release-group:${compWithMbid}`,
    releaseGroupMbid: compWithMbid,
    artistId: va.id,
    title: "90s Dance Hits",
  });
  const compEmpty = store.upsertLibraryAlbum({
    identityKey: `release-group:${compEmptyMbid}`,
    releaseGroupMbid: compEmptyMbid,
    artistId: va.id,
    title: "Mixed Crate",
  });

  const sharedTrack = store.upsertLibraryTrack({
    identityKey: "recording:shared-1",
    title: "One More Time",
    artistName: "Daft Punk",
    artistMbid: daftMbid,
    metadata: { tags: { genres: ["Unknown", "Metal"] } },
  });
  const epTrack = store.upsertLibraryTrack({
    identityKey: "recording:ep-1",
    title: "EP Cut",
    artistName: "Daft Punk",
    artistMbid: daftMbid,
    metadata: { tags: { genres: ["Punk Rock"] } },
  });
  const jazzCompTrack = store.upsertLibraryTrack({
    identityKey: "recording:comp-jazz",
    title: "So What",
    artistName: "Miles Davis",
    artistMbid: milesMbid,
    metadata: { tags: { genres: ["Country"] } },
  });
  const rawCompTrack = store.upsertLibraryTrack({
    identityKey: "recording:comp-raw",
    title: "Bandcamp Gem",
    artistName: "Unknown Indie",
    metadata: { tags: { genres: ["Alt/Indie", "Unknown"] } },
  });

  for (const [albumId, trackId, filePath] of [
    [discovery.id, sharedTrack.id, "/music/discovery.flac"],
    [ep.id, epTrack.id, "/music/ep.flac"],
    [compWith.id, sharedTrack.id, "/music/comp-with.flac"],
    [compEmpty.id, jazzCompTrack.id, "/music/comp-jazz.flac"],
    [compEmpty.id, rawCompTrack.id, "/music/comp-raw.flac"],
  ] as const) {
    store.linkLibraryAlbumTrack({ albumId, trackId });
    store.upsertLibraryMediaFile({ trackId, albumId, source: "aurral", path: filePath });
  }

  catalogGenres.recordCatalogGenresBatch([
    {
      kind: "album",
      mbid: discoveryMbid,
      genres: ["French House", "House", "Disco", "Electronic"],
    },
    { kind: "album", mbid: epMbid, genres: [], status: "empty" },
    { kind: "album", mbid: compWithMbid, genres: ["Eurodance"] },
    { kind: "album", mbid: compEmptyMbid, genres: [], status: "empty" },
    { kind: "artist", mbid: daftMbid, genres: ["Electronic", "House"] },
    { kind: "artist", mbid: milesMbid, genres: ["Jazz"] },
    { kind: "artist", mbid: VARIOUS_ARTISTS_MBID, genres: ["Pop"] },
  ]);

  const stats = query.getLibraryPage({ kind: "genres", pageSize: 100 }).items;
  const byName = new Map(stats.map((item) => [item.name, item]));
  assert.deepEqual([...byName.keys()].sort(), [
    "Alternative Rock",
    "Disco",
    "Electronic",
    "Eurodance",
    "French House",
    "House",
    "Indie Rock",
    "Jazz",
  ]);
  assert.equal(byName.has("Pop"), false);
  assert.equal(byName.has("Metal"), false);
  assert.equal(byName.has("Punk Rock"), false);
  assert.equal(byName.has("Country"), false);

  for (const stat of stats) {
    assert.ok(stat.tracks > 0, `zero-track ghost genre: ${stat.name}`);
    const artistsPage = query.getLibraryPage({ kind: "artists", genre: stat.name, pageSize: 100 });
    const albumsPage = query.getLibraryPage({ kind: "albums", genre: stat.name, pageSize: 100 });
    const tracksPage = query.getLibraryPage({ kind: "tracks", genre: stat.name, pageSize: 100 });
    assert.equal(artistsPage.total, stat.artists, `artist count mismatch for ${stat.name}`);
    assert.equal(albumsPage.total, stat.albums, `album count mismatch for ${stat.name}`);
    assert.equal(tracksPage.total, stat.tracks, `track count mismatch for ${stat.name}`);
  }

  assert.deepEqual(
    query
      .getLibraryPage({ kind: "albums", genre: "French House", pageSize: 100 })
      .items.map((a) => a.id),
    [discovery.id],
  );
  assert.deepEqual(
    query
      .getLibraryPage({ kind: "albums", genre: "Eurodance", pageSize: 100 })
      .items.map((a) => a.id),
    [compWith.id],
  );
  assert.deepEqual(
    query
      .getLibraryPage({ kind: "albums", genre: "Electronic", pageSize: 100 })
      .items.map((a) => a.id),
    [ep.id],
  );

  const pub = buildPublicLibrary(query.getLibrary());
  const pubDiscovery = pub.albums.find((a) => a.id === discovery.id);
  assert.deepEqual(pubDiscovery?.metadata?.genres, ["French House", "House", "Disco"]);
  assert.deepEqual(pubDiscovery?.metadata?.tags, { releasetype: "album" });

  const eurodanceTracks = toPublicLibraryPage(
    query.getLibraryPage({ kind: "tracks", genre: "Eurodance", pageSize: 100 }),
  );
  assert.equal(eurodanceTracks.tracks.length, 1);
  assert.deepEqual(eurodanceTracks.tracks[0]?.metadata?.genres, ["Eurodance"]);

  const frenchHouseTracks = toPublicLibraryPage(
    query.getLibraryPage({ kind: "tracks", genre: "French House", pageSize: 100 }),
  );
  assert.equal(frenchHouseTracks.tracks.length, 1);
  assert.deepEqual(frenchHouseTracks.tracks[0]?.metadata?.genres, [
    "French House",
    "House",
    "Disco",
  ]);
});

test("syncLibraryCatalogGenres hydrates cache first, batches /v1/genre-lookup, skips friends, and handles 404/503 cleanly", async () => {
  const localArtistMbid = mbid(101);
  const localAlbumMbid = mbid(102);
  const emptyAlbumMbid = mbid(103);
  const missingAlbumMbid = mbid(104);
  const friendArtistMbid = mbid(201);
  const friendAlbumMbid = mbid(202);

  const localArtist = store.upsertLibraryArtist({
    identityKey: `mbid:${localArtistMbid}`,
    mbid: localArtistMbid,
    name: "Local Artist",
  });
  const localAlbum = store.upsertLibraryAlbum({
    identityKey: `release-group:${localAlbumMbid}`,
    releaseGroupMbid: localAlbumMbid,
    artistId: localArtist.id,
    title: "Local Album",
  });
  const emptyAlbum = store.upsertLibraryAlbum({
    identityKey: `release-group:${emptyAlbumMbid}`,
    releaseGroupMbid: emptyAlbumMbid,
    artistId: localArtist.id,
    title: "Empty Album",
  });
  const missingAlbum = store.upsertLibraryAlbum({
    identityKey: `release-group:${missingAlbumMbid}`,
    releaseGroupMbid: missingAlbumMbid,
    artistId: localArtist.id,
    title: "Missing Album",
  });
  const friendArtist = store.upsertLibraryArtist({
    identityKey: `mbid:${friendArtistMbid}`,
    mbid: friendArtistMbid,
    name: "Friend Only Artist",
  });
  const friendAlbum = store.upsertLibraryAlbum({
    identityKey: `release-group:${friendAlbumMbid}`,
    releaseGroupMbid: friendAlbumMbid,
    artistId: friendArtist.id,
    title: "Friend Only Album",
  });

  db.prepare(
    `INSERT INTO connected_friend_libraries (id, handle, instance_id, color_slot, created_at, updated_at)
     VALUES ('g1', 'friend', 'inst-1', 0, 1, 1)`,
  ).run();
  for (const [key, albumId, source, filePath] of [
    ["t1", localAlbum.id, "aurral", "/local/1.flac"],
    ["t2", emptyAlbum.id, "readonly", "/ro/2.flac"],
    ["t3", missingAlbum.id, "aurral", "/local/3.flac"],
    ["t4", friendAlbum.id, "friend", "friend://g1/4"],
  ] as const) {
    const track = store.upsertLibraryTrack({ identityKey: `track:${key}`, title: key });
    store.linkLibraryAlbumTrack({ albumId, trackId: track.id });
    store.upsertLibraryMediaFile({
      trackId: track.id,
      albumId,
      source,
      path: filePath,
      friendLibraryId: source === "friend" ? "g1" : null,
    });
  }

  const seenRequests: string[] = [];
  await withMockOrigin(
    (req, res) => {
      seenRequests.push(req.url || "");
      res.statusCode = 404;
      res.end(JSON.stringify({ error: "Not found" }));
    },
    async () => {
      const oldOrigin = await catalogGenres.syncLibraryCatalogGenres();
      assert.equal(oldOrigin.unsupported, true);
      assert.equal(oldOrigin.fetched, 0);
      assert.equal(seenRequests.length, 1);
      assert.equal(catalogGenres.getStoredCatalogGenres("album", localAlbumMbid), null);
    },
  );

  seenRequests.length = 0;
  await withMockOrigin(
    (req, res) => {
      seenRequests.push(req.url || "");
      res.statusCode = 503;
      res.setHeader("retry-after", "12");
      res.end();
    },
    async () => {
      const outage = await catalogGenres.syncLibraryCatalogGenres();
      assert.equal(outage.unsupported, false);
      assert.equal(outage.fetched, 0);
      assert.equal(outage.remaining, true);
      assert.equal(outage.retryAfterMs, 12_000);
      assert.equal(catalogGenres.getStoredCatalogGenres("album", localAlbumMbid), null);
    },
  );

  seenRequests.length = 0;
  await withMockOrigin(
    (req, res) => {
      seenRequests.push(req.url || "");
      res.setHeader("content-type", "application/json");
      res.end(
        JSON.stringify({
          albums: {
            [localAlbumMbid]: ["synth-pop", "new wave", "pop", "electronic"],
            [emptyAlbumMbid]: [],
          },
          artists: {
            [localArtistMbid]: ["electronic"],
          },
        }),
      );
    },
    async () => {
      const synced = await catalogGenres.syncLibraryCatalogGenres();
      assert.equal(synced.unsupported, false);
      assert.equal(synced.fetched, 4);
      assert.equal(synced.remaining, false);
      assert.equal(seenRequests.length, 1);
      assert.ok(!seenRequests[0]!.includes(friendArtistMbid));
      assert.ok(!seenRequests[0]!.includes(friendAlbumMbid));

      assert.deepEqual(catalogGenres.getStoredCatalogGenres("album", localAlbumMbid), {
        status: "ok",
        genres: ["Synth-Pop", "New Wave", "Pop"],
      });
      assert.deepEqual(catalogGenres.getStoredCatalogGenres("album", emptyAlbumMbid), {
        status: "empty",
        genres: [],
      });
      assert.deepEqual(catalogGenres.getStoredCatalogGenres("album", missingAlbumMbid), {
        status: "not_found",
        genres: [],
      });
      assert.deepEqual(catalogGenres.getStoredCatalogGenres("artist", localArtistMbid), {
        status: "ok",
        genres: ["Electronic"],
      });

      const second = await catalogGenres.syncLibraryCatalogGenres();
      assert.equal(second.fetched, 0);
      assert.equal(second.hydrated, 0);
      assert.equal(seenRequests.length, 1);
    },
  );

  const genreNames = query
    .getLibraryPage({ kind: "genres", pageSize: 100 })
    .items.map((item) => item.name);
  assert.deepEqual(genreNames, ["Electronic", "New Wave", "Pop", "Synth-Pop"]);
});

test("follow-up sync job schedules after ack, malformed MBIDs do not starve sync, and MBID index queries avoid table scans", async () => {
  const artist = store.upsertLibraryArtist({
    identityKey: `artist:mbid:${mbid(901)}`,
    mbid: mbid(901),
    name: "Queue Artist",
  });
  const badAlbum = store.upsertLibraryAlbum({
    identityKey: "album:bad",
    releaseGroupMbid: "0000-not-a-uuid",
    artistId: artist.id,
    title: "Malformed MBID Album",
  });
  const goodAlbum = store.upsertLibraryAlbum({
    identityKey: `album:rg:${mbid(902)}`,
    releaseGroupMbid: mbid(902),
    artistId: artist.id,
    title: "Valid MBID Album",
  });
  for (const [albumId, slug] of [
    [badAlbum.id, "bad"],
    [goodAlbum.id, "good"],
  ] as const) {
    const track = store.upsertLibraryTrack({
      identityKey: `recording:${slug}`,
      title: slug,
      artistMbid: mbid(901),
    });
    store.linkLibraryAlbumTrack({ albumId, trackId: track.id });
    store.upsertLibraryMediaFile({
      trackId: track.id,
      albumId,
      source: "aurral",
      path: `/music/${slug}.flac`,
    });
  }

  assert.equal(catalogGenres.hasPendingCatalogGenres(), true);
  assert.deepEqual(catalogGenres.findPendingCatalogGenreMbids(10).albums, [mbid(902)]);

  const mixedArtistMbid = "00000000-0000-4000-8000-0000000009Aa";
  const mixedAlbumMbid = "00000000-0000-4000-8000-0000000009Bb";
  const mixedArtist = store.upsertLibraryArtist({
    identityKey: "artist:mixed-case",
    name: "Mixed Case Artist",
    mbid: mixedArtistMbid,
  });
  const mixedAlbum = store.upsertLibraryAlbum({
    identityKey: "album:mixed-case",
    releaseGroupMbid: mixedAlbumMbid,
    artistId: mixedArtist.id,
    title: "Mixed Case Album",
  });
  assert.equal(catalogGenres.recordCatalogGenres("artist", mixedArtistMbid, ["Dream Pop"]), true);
  assert.equal(catalogGenres.recordCatalogGenres("album", mixedAlbumMbid, ["Shoegaze"]), true);
  assert.deepEqual(
    db
      .prepare<[string, number], { name: string }>(
        "SELECT name FROM library_entity_genres WHERE entity_kind = ? AND entity_id = ? AND source = 'catalog'",
      )
      .all("artists", mixedArtist.id)
      .map((row) => row.name),
    ["Dream Pop"],
  );
  assert.deepEqual(
    db
      .prepare<[string, number], { name: string }>(
        "SELECT name FROM library_entity_genres WHERE entity_kind = ? AND entity_id = ? AND source = 'catalog'",
      )
      .all("albums", mixedAlbum.id)
      .map((row) => row.name),
    ["Shoegaze"],
  );

  for (const sql of [
    "EXPLAIN QUERY PLAN SELECT id, release_group_mbid, metadata_json FROM library_albums WHERE release_group_mbid IS NOT NULL AND lower(release_group_mbid) = ?",
    "EXPLAIN QUERY PLAN SELECT id, name, mbid, metadata_json FROM library_artists WHERE mbid IS NOT NULL AND lower(mbid) = ?",
    "EXPLAIN QUERY PLAN SELECT id, artist_mbid, metadata_json FROM library_tracks WHERE artist_mbid IS NOT NULL AND lower(artist_mbid) = ?",
  ]) {
    const plan = db
      .prepare<[string], { detail: string }>(sql)
      .all(mbid(901))
      .map((row) => row.detail);
    assert.ok(
      plan.every((line) => !/^SCAN\b/.test(line)),
      `Unexpected table scan in plan: ${plan.join("; ")}`,
    );
  }

  db.prepare(
    `INSERT INTO connected_friend_libraries
      (id, handle, instance_id, server_name, color_slot, tunnel_url, last_revision, status, track_count, created_at, updated_at)
     VALUES ('friend-1', 'friend', 'inst-1', 'Friend One', 0, NULL, 1, 'ok', 1, 1, 1)`,
  ).run();
  const rockArtist = store.upsertLibraryArtist({
    identityKey: "artist:source-rock",
    name: "Local Rockers",
    mbid: mbid(950),
  });
  const localRockAlbum = store.upsertLibraryAlbum({
    identityKey: "album:source-local-rock",
    releaseGroupMbid: mbid(951),
    artistId: rockArtist.id,
    title: "Local Rock LP",
  });
  const friendJazzAlbum = store.upsertLibraryAlbum({
    identityKey: "album:source-friend-jazz",
    releaseGroupMbid: mbid(952),
    artistId: rockArtist.id,
    title: "Friend Jazz Comp",
  });
  const crossSourceTrack = store.upsertLibraryTrack({
    identityKey: "recording:cross-source-1",
    title: "Shared Cut",
    artistName: "Local Rockers",
    artistMbid: mbid(950),
  });
  store.linkLibraryAlbumTrack({ albumId: localRockAlbum.id, trackId: crossSourceTrack.id });
  store.linkLibraryAlbumTrack({ albumId: friendJazzAlbum.id, trackId: crossSourceTrack.id });
  store.upsertLibraryMediaFile({
    trackId: crossSourceTrack.id,
    albumId: localRockAlbum.id,
    source: "aurral",
    path: "/music/local-rock.flac",
  });
  store.upsertLibraryMediaFile({
    trackId: crossSourceTrack.id,
    albumId: friendJazzAlbum.id,
    source: "friend",
    friendLibraryId: "friend-1",
    path: "friend://friend-1/jazz.flac",
  });
  catalogGenres.recordCatalogGenresBatch([
    { kind: "album", mbid: mbid(951), genres: ["Rock"] },
    { kind: "album", mbid: mbid(952), genres: ["Jazz"] },
  ]);
  assert.equal(
    query.getLibraryPage({ kind: "tracks", source: "aurral", genre: "Jazz", pageSize: 50 }).total,
    0,
  );
  assert.equal(
    query.getLibraryPage({ kind: "tracks", source: "friend:friend-1", genre: "Rock", pageSize: 50 })
      .total,
    0,
  );
  const localRockPage = query.getLibraryPage({
    kind: "tracks",
    source: "aurral",
    genre: "Rock",
    pageSize: 50,
  });
  assert.equal(localRockPage.total, 1);
  assert.equal(localRockPage.items[0]?.albums[0]?.albumId, localRockAlbum.id);

  const jobId = maintenanceTaskQueue.enqueue(
    { kind: "library-genre-sync", retryAttempt: 0 },
    { delayMs: 0, priority: -5, dedupeKey: "library-genre-sync" },
  );
  assert.ok(jobId != null);
  const claimed = maintenanceTaskQueue.claim();
  assert.ok(claimed != null);
  assert.equal(
    maintenanceTaskQueue.enqueue(
      { kind: "library-genre-sync", retryAttempt: 0 },
      { delayMs: 0, priority: -5, dedupeKey: "library-genre-sync" },
    ),
    jobId,
  );
  const task = systemTask("library-genre-sync");
  assert.equal(claimed.ack(), true);
  assert.ok(claimed.payload != null);
  task.afterComplete?.(claimed.payload, {
    hydrated: 0,
    fetched: 100,
    updated: 100,
    remaining: true,
    unsupported: false,
    retryAfterMs: 2000,
  });
  const pendingRows = db
    .prepare<[string], { state: string; payload: string }>(
      "SELECT state, payload FROM jobs WHERE queue = ? AND dedupe_key = 'library-genre-sync' AND state = 'pending'",
    )
    .all(maintenanceTaskQueue.name);
  assert.equal(pendingRows.length, 1);
  assert.equal(JSON.parse(pendingRows[0]!.payload).retryAttempt, 0);

  db.prepare("DELETE FROM jobs WHERE queue = ?").run(maintenanceTaskQueue.name);
  maintenanceTaskQueue.enqueue(
    { kind: "library-genre-sync", retryAttempt: 1 },
    { delayMs: 0, priority: -5, dedupeKey: "library-genre-sync" },
  );
  const outageClaim = maintenanceTaskQueue.claim();
  assert.ok(outageClaim != null);
  assert.equal(outageClaim.ack(), true);
  assert.ok(outageClaim.payload != null);
  task.afterComplete?.(outageClaim.payload, {
    hydrated: 0,
    fetched: 0,
    updated: 0,
    remaining: true,
    unsupported: false,
    retryAfterMs: 30_000,
  });
  const retryRows = db
    .prepare<[string], { payload: string }>(
      "SELECT payload FROM jobs WHERE queue = ? AND dedupe_key = 'library-genre-sync' AND state = 'pending'",
    )
    .all(maintenanceTaskQueue.name);
  assert.equal(retryRows.length, 1);
  assert.equal(JSON.parse(retryRows[0]!.payload).retryAttempt, 2);
});
