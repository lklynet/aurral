import { readArtist, readAlbum, readTrack, readFile } from "./fixtures.ts";
import { test, vi } from "vite-plus/test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { db } from "../../backend/config/db-sqlite.ts";
import { scanMusicRoot } from "../../backend/services/libraryFileScanner.ts";
import {
  getLibraryArtistMbids,
  getLibrary,
  getLibraryForAlbumReferences,
  getLibraryForArtistReferences,
  getLibraryForArtists,
  getLibraryPage,
  getLibraryTrack,
  getLibraryTrackCount,
  getLibraryTrackOwnership,
  getLibraryTrackPath,
  getLibraryTrackSample,
  invalidateLibraryQueryCache,
} from "../../backend/services/libraryQueryService.ts";
import { findLibraryCopies } from "../../backend/services/libraryTrackLookup.ts";
import { toPublicLibrary } from "../../backend/services/publicLibrary.ts";
import {
  buildLibraryReadModel,
  getLibraryReadModelForAlbumReferences,
} from "../../backend/services/libraryReadModel.ts";
import {
  linkLibraryAlbumTrack,
  upsertLibraryArtist,
  upsertLibraryAlbum,
  upsertLibraryMediaFile,
  upsertLibraryTrack,
} from "../../backend/services/libraryMediaStore.ts";
import { requireFixture } from "../playlists/fixtures.ts";
import { userOps } from "../../backend/db/helpers/index.ts";
import { syncLibrarySearchTrack } from "../../backend/services/librarySearchIndex.ts";

const metadata = {
  common: {
    albumArtist: "Query Fixture",
    artist: "Query Fixture",
    album: "Canonical Reads",
    title: "One Source, Two Files",
    trackNumber: 1,
    discNumber: 1,
    mbAlbumArtistId: ["11111111-1111-4111-8111-111111111111"],
    mbReleaseGroupId: "22222222-2222-4222-8222-222222222222",
    mbRecordingId: "33333333-3333-4333-8333-333333333333",
  },
  format: { duration: 123.4, codec: "FLAC" },
};

async function createAudioFile(root: string, relativePath: string) {
  const filePath = path.join(root, relativePath);
  await mkdir(path.dirname(filePath), { recursive: true });
  await writeFile(filePath, "fixture");
  return filePath;
}

test("getLibraryTrackPath keeps shared tracks scoped to the requested album", () => {
  const key = `query-track-path-${process.pid}-${Date.now()}`;
  const artist = upsertLibraryArtist({
    identityKey: `${key}:artist`,
    name: "Query Fixture",
  });
  const firstAlbum = upsertLibraryAlbum({
    identityKey: `${key}:album:first`,
    artistId: artist.id,
    title: "First Album",
  });
  const secondAlbum = upsertLibraryAlbum({
    identityKey: `${key}:album:second`,
    artistId: artist.id,
    title: "Second Album",
  });
  const fallbackAlbum = upsertLibraryAlbum({
    identityKey: `${key}:album:fallback`,
    artistId: artist.id,
    title: "Fallback Album",
  });
  const track = upsertLibraryTrack({
    identityKey: key,
    mbid: `${key}-mbid`,
    title: "Direct Path",
    artistName: "Query Fixture",
  });
  linkLibraryAlbumTrack({ albumId: firstAlbum.id, trackId: track.id });
  linkLibraryAlbumTrack({ albumId: secondAlbum.id, trackId: track.id });
  linkLibraryAlbumTrack({ albumId: fallbackAlbum.id, trackId: track.id });
  const firstPath = `/tmp/${key}-first.flac`;
  const secondPath = `/tmp/${key}-second.flac`;
  const fallbackPath = `/tmp/${key}-fallback.flac`;
  upsertLibraryMediaFile({
    trackId: track.id,
    albumId: firstAlbum.id,
    source: "readonly",
    path: firstPath,
  });
  upsertLibraryMediaFile({
    trackId: track.id,
    albumId: secondAlbum.id,
    source: "readonly",
    path: secondPath,
  });

  try {
    assert.equal(getLibraryTrackPath(String(firstAlbum.id), String(track.id)), firstPath);
    assert.equal(getLibraryTrackPath(secondAlbum.identity_key, track.mbid), secondPath);
    assert.equal(getLibraryTrackPath(String(fallbackAlbum.id), String(track.id)), null);
    upsertLibraryMediaFile({ trackId: track.id, source: "aurral", path: fallbackPath });
    assert.equal(getLibraryTrackPath(String(fallbackAlbum.id), String(track.id)), fallbackPath);
    assert.equal(getLibraryTrackPath(String(firstAlbum.id), String(track.id)), firstPath);
  } finally {
    db.prepare("DELETE FROM library_media_files WHERE track_id = ?").run(track.id);
    db.prepare("DELETE FROM library_album_tracks WHERE track_id = ?").run(track.id);
    db.prepare("DELETE FROM library_tracks WHERE id = ?").run(track.id);
    db.prepare("DELETE FROM library_albums WHERE artist_id = ?").run(artist.id);
    db.prepare("DELETE FROM library_artists WHERE id = ?").run(artist.id);
  }
});

test("library references prefer the library ID over a provider ID collision", () => {
  const key = `query-reference-collision-${process.pid}-${Date.now()}`;
  const artist = upsertLibraryArtist({
    identityKey: `${key}:artist`,
    name: "Reference Collision Artist",
  });
  const providerAlbum = upsertLibraryAlbum({
    identityKey: `${key}:provider-album`,
    artistId: artist.id,
    title: "Provider Album",
    metadata: { id: 999001 },
  });
  const targetAlbum = upsertLibraryAlbum({
    identityKey: `${key}:target-album`,
    artistId: artist.id,
    title: "Target Album",
  });
  const providerTrack = upsertLibraryTrack({
    identityKey: `${key}:provider-track`,
    title: "Provider Track",
    metadata: { id: 999002 },
  });
  const targetTrack = upsertLibraryTrack({
    identityKey: `${key}:target-track`,
    title: "Target Track",
  });
  const targetPath = `/tmp/${key}.flac`;
  db.prepare("UPDATE library_albums SET metadata_json = ? WHERE id = ?").run(
    JSON.stringify({ id: targetAlbum.id }),
    providerAlbum.id,
  );
  db.prepare("UPDATE library_tracks SET metadata_json = ? WHERE id = ?").run(
    JSON.stringify({ id: targetTrack.id }),
    providerTrack.id,
  );
  linkLibraryAlbumTrack({ albumId: targetAlbum.id, trackId: targetTrack.id });
  upsertLibraryMediaFile({
    trackId: targetTrack.id,
    albumId: targetAlbum.id,
    source: "aurral",
    path: targetPath,
    available: true,
  });

  try {
    assert.equal(getLibraryTrackPath(String(targetAlbum.id), String(targetTrack.id)), targetPath);
    assert.deepEqual(
      getLibraryTrack({ trackId: String(targetTrack.id) }).tracks.map((track) => track.id),
      [targetTrack.id],
    );
    assert.deepEqual(
      getLibraryForAlbumReferences({ references: [targetAlbum.id] }).albums.map(
        (album) => album.id,
      ),
      [targetAlbum.id],
    );
  } finally {
    db.prepare("DELETE FROM library_media_files WHERE path = ?").run(targetPath);
    db.prepare("DELETE FROM library_album_tracks WHERE album_id = ? OR track_id = ?").run(
      targetAlbum.id,
      targetTrack.id,
    );
    db.prepare("DELETE FROM library_tracks WHERE id IN (?, ?)").run(
      providerTrack.id,
      targetTrack.id,
    );
    db.prepare("DELETE FROM library_albums WHERE id IN (?, ?)").run(
      providerAlbum.id,
      targetAlbum.id,
    );
    db.prepare("DELETE FROM library_artists WHERE id = ?").run(artist.id);
    invalidateLibraryQueryCache();
  }
});

test("focused track, ownership, count, and sample queries stay bounded", () => {
  const key = `query-focused-${process.pid}-${Date.now()}`;
  const artist = upsertLibraryArtist({
    identityKey: `${key}:artist`,
    name: "Focused Artist",
  });
  const album = upsertLibraryAlbum({
    identityKey: `${key}:album`,
    artistId: artist.id,
    title: "Focused Album",
  });
  const ownedTrack = upsertLibraryTrack({
    identityKey: `${key}:owned`,
    mbid: `${key}-owned-mbid`,
    title: "Focused Track",
    artistName: artist.name,
  });
  const unavailableTrack = upsertLibraryTrack({
    identityKey: `${key}:unavailable`,
    mbid: `${key}-unavailable-mbid`,
    title: "Unavailable Track",
    artistName: artist.name,
  });
  linkLibraryAlbumTrack({ albumId: album.id, trackId: ownedTrack.id, trackNumber: 1 });
  linkLibraryAlbumTrack({ albumId: album.id, trackId: unavailableTrack.id, trackNumber: 2 });
  const ownedPath = `/tmp/${key}/owned.flac`;
  const unavailablePath = `/tmp/${key}/unavailable.flac`;
  upsertLibraryMediaFile({
    trackId: ownedTrack.id,
    albumId: album.id,
    source: "aurral",
    path: ownedPath,
    available: true,
  });
  upsertLibraryMediaFile({
    trackId: unavailableTrack.id,
    albumId: album.id,
    source: "aurral",
    path: unavailablePath,
    available: false,
  });

  try {
    const focused = getLibraryTrack({
      trackId: ownedTrack.id,
      source: "aurral",
      availableOnly: true,
      albumId: album.id,
    });
    assert.deepEqual(
      focused.tracks.map((track) => track.id),
      [ownedTrack.id],
    );
    assert.deepEqual(
      focused.albums.map((entry) => entry.id),
      [album.id],
    );
    assert.deepEqual(
      focused.tracks[0]?.files.map((file) => file.path),
      [ownedPath],
    );

    const stale = getLibraryTrack({
      trackId: unavailableTrack.id,
      source: "aurral",
      availableOnly: false,
    });
    assert.deepEqual(
      stale.tracks.map((track) => track.id),
      [unavailableTrack.id],
    );
    assert.equal(stale.tracks[0]?.files[0]?.available, false);

    assert.equal(getLibraryTrackOwnership({ trackMbid: ownedTrack.mbid }), true);
    assert.equal(
      getLibraryTrackOwnership({ trackMbid: ownedTrack.mbid, albumMbid: album.release_group_mbid }),
      true,
    );
    assert.equal(
      getLibraryTrackOwnership({ trackMbid: ownedTrack.mbid, albumName: album.title }),
      true,
    );
    assert.equal(
      getLibraryTrackOwnership({
        trackMbid: ownedTrack.mbid,
        albumMbid: "00000000-0000-4000-8000-000000000000",
        albumName: "Other Release",
      }),
      false,
    );
    assert.equal(
      getLibraryTrackOwnership({
        trackMbid: ownedTrack.mbid,
        albumName: "Other Release",
      }),
      false,
    );
    assert.equal(
      getLibraryTrackOwnership({ artistName: artist.name, trackName: ownedTrack.title }),
      true,
    );
    assert.equal(getLibraryTrackOwnership({ trackMbid: unavailableTrack.mbid }), false);

    const countBefore = getLibraryTrackCount({ source: "aurral" });
    const availableCountBefore = getLibraryTrackCount({ source: "aurral", availableOnly: true });
    assert.equal(countBefore >= 2, true);
    assert.equal(availableCountBefore >= 1, true);
    const sample = getLibraryTrackSample({ source: "aurral", availableOnly: true, limit: 1 });
    assert.ok(sample.tracks.length <= 1);
  } finally {
    db.prepare("DELETE FROM library_media_files WHERE path IN (?, ?)").run(
      ownedPath,
      unavailablePath,
    );
    db.prepare("DELETE FROM library_album_tracks WHERE album_id = ?").run(album.id);
    db.prepare("DELETE FROM library_tracks WHERE id IN (?, ?)").run(
      ownedTrack.id,
      unavailableTrack.id,
    );
    db.prepare("DELETE FROM library_albums WHERE id = ?").run(album.id);
    db.prepare("DELETE FROM library_artists WHERE id = ?").run(artist.id);
    invalidateLibraryQueryCache();
  }
});

test("getLibrary merges sources and preserves normalized hierarchy", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "aurral-library-query-"));
  const source = `query-aurral-${process.pid}`;
  let filePath: string | undefined;
  try {
    filePath = await createAudioFile(
      root,
      "Query Fixture/Canonical Reads/01 One Source, Two Files.flac",
    );
    await scanMusicRoot({ rootPath: root, source, metadataReader: async () => metadata });

    await scanMusicRoot({
      rootPath: root,
      source: "readonly",
      metadataReader: async () => metadata,
    });

    const all = getLibrary();
    assert.strictEqual(getLibrary(), all);
    assert.equal(all.artists.length, 1);
    assert.equal(all.albums.length, 1);
    assert.equal(all.tracks.length, 1);
    assert.deepEqual(all.tracks[0]?.sources, [source, "readonly"]);
    assert.equal(all.tracks[0]?.files.length, 2);
    assert.equal(all.albums[0]?.trackIds[0], all.tracks[0].id);
    assert.equal(all.artists[0]?.albumIds[0], all.albums[0].id);
    assert.equal(all.tracks[0]?.available, true);

    const readOnly = getLibrary({ source: "readonly" });
    assert.equal(readOnly.tracks.length, 1);
    assert.deepEqual(readOnly.tracks[0]?.sources, ["readonly"]);

    db.prepare("UPDATE library_media_files SET available = 0 WHERE source = ? AND path = ?").run(
      "readonly",
      filePath,
    );
    const available = getLibrary({ availableOnly: true });
    assert.equal(available.tracks.length, 1);
    assert.deepEqual(available.tracks[0]?.sources, [source]);
    assert.equal(available.tracks[0]?.files.length, 1);
  } finally {
    await rm(root, { recursive: true, force: true });
    db.prepare("DELETE FROM library_media_files WHERE source IN (?, ?) AND path = ?").run(
      source,
      "readonly",
      filePath,
    );
  }
});

test("getLibrary deduplicates a file shared by multiple album relationships", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "aurral-library-query-duplicate-"));
  let filePath: string | undefined;
  let duplicateAlbumId: number | undefined;
  try {
    filePath = await createAudioFile(root, "Artist/Album/01 Track.flac");
    await scanMusicRoot({ rootPath: root, source: "aurral", metadataReader: async () => metadata });
    const first = getLibrary({ source: "aurral" });
    const track = first.tracks.find((entry) => entry.files.some((file) => file.path === filePath));
    assert.ok(track != null);
    const album = first.albums.find((entry) => entry.trackIds.includes(track.id));
    assert.ok(album != null);
    const duplicateAlbum = upsertLibraryAlbum({
      identityKey: `duplicate-album:${process.pid}`,
      artistId: album.artistId,
      title: "Duplicate Relationship",
    });
    duplicateAlbumId = duplicateAlbum.id;
    linkLibraryAlbumTrack({ albumId: duplicateAlbum.id, trackId: track.id, trackNumber: 1 });

    const result = getLibrary({ source: "aurral" });
    const resultTrack = result.tracks.find((entry) =>
      entry.files.some((file) => file.path === filePath),
    );
    assert.ok(resultTrack != null);
    assert.equal(resultTrack.files.length, 1);
  } finally {
    await rm(root, { recursive: true, force: true });
    if (duplicateAlbumId) {
      db.prepare("DELETE FROM library_album_tracks WHERE album_id = ?").run(duplicateAlbumId);
      db.prepare("DELETE FROM library_albums WHERE id = ?").run(duplicateAlbumId);
    }
    db.prepare("DELETE FROM library_media_files WHERE source = ? AND path = ?").run(
      "aurral",
      filePath,
    );
  }
});

test("getLibrary rejects unknown source filters", () => {
  assert.throws(() => getLibrary({ source: "plex" }), /Unsupported library source/);
});

test("scoped library reads keep ownership lookups off unrelated library records", () => {
  const key = `query-scoped-${process.pid}-${Date.now()}`;
  const artist = upsertLibraryArtist({
    identityKey: `${key}:artist`,
    mbid: `${key}-artist`,
    name: "Scoped Artist",
  });
  const unrelatedArtist = upsertLibraryArtist({
    identityKey: `${key}:unrelated-artist`,
    mbid: `${key}-unrelated-artist`,
    name: "Unrelated Artist",
  });
  const releaseGroupMbid = `${key}-release-group`;
  const album = upsertLibraryAlbum({
    identityKey: `${key}:album`,
    mbid: `${key}-album`,
    releaseGroupMbid,
    artistId: artist.id,
    title: "Scoped Album",
  });
  const unrelatedAlbum = upsertLibraryAlbum({
    identityKey: `${key}:unrelated-album`,
    mbid: `${key}-unrelated-album`,
    artistId: unrelatedArtist.id,
    title: "Unrelated Album",
  });
  const ownedTrack = upsertLibraryTrack({
    identityKey: `${key}:owned-track`,
    mbid: `${key}-owned-track`,
    title: "Owned Track",
    artistName: artist.name,
  });
  const missingTrack = upsertLibraryTrack({
    identityKey: `${key}:missing-track`,
    mbid: `${key}-missing-track`,
    title: "Missing Track",
    artistName: artist.name,
  });
  const unrelatedTrack = upsertLibraryTrack({
    identityKey: `${key}:unrelated-track`,
    mbid: `${key}-unrelated-track`,
    title: "Unrelated Track",
    artistName: unrelatedArtist.name,
  });
  linkLibraryAlbumTrack({ albumId: album.id, trackId: ownedTrack.id, trackNumber: 1 });
  linkLibraryAlbumTrack({ albumId: album.id, trackId: missingTrack.id, trackNumber: 2 });
  linkLibraryAlbumTrack({ albumId: unrelatedAlbum.id, trackId: unrelatedTrack.id, trackNumber: 1 });
  const ownedPath = `/tmp/${key}/owned.flac`;
  upsertLibraryMediaFile({
    trackId: ownedTrack.id,
    albumId: album.id,
    source: "aurral",
    path: ownedPath,
  });
  const unrelatedPath = `/tmp/${key}/unrelated.flac`;
  upsertLibraryMediaFile({
    trackId: unrelatedTrack.id,
    albumId: unrelatedAlbum.id,
    source: "aurral",
    path: unrelatedPath,
  });

  try {
    assert.deepEqual(
      [...getLibraryArtistMbids({ source: "all", mbids: [artist.mbid] })],
      [artist.mbid],
    );

    const artistLibrary = getLibraryForArtists({
      source: "all",
      availableOnly: false,
      mbids: [artist.mbid],
    });
    assert.deepEqual(
      artistLibrary.artists.map((entry) => entry.mbid),
      [artist.mbid],
    );
    assert.deepEqual(
      artistLibrary.albums.map((entry) => entry.mbid),
      [album.mbid],
    );

    const albumLibrary = getLibraryForAlbumReferences({
      source: "all",
      availableOnly: false,
      references: [releaseGroupMbid],
    });
    assert.deepEqual(
      albumLibrary.albums.map((entry) => entry.mbid),
      [album.mbid],
    );
    assert.deepEqual(
      albumLibrary.tracks.map((entry) => entry.mbid),
      [ownedTrack.mbid, missingTrack.mbid],
    );
  } finally {
    db.prepare("DELETE FROM library_media_files WHERE path IN (?, ?)").run(
      ownedPath,
      unrelatedPath,
    );
    db.prepare("DELETE FROM library_album_tracks WHERE album_id IN (?, ?)").run(
      album.id,
      unrelatedAlbum.id,
    );
    db.prepare("DELETE FROM library_tracks WHERE id IN (?, ?, ?)").run(
      ownedTrack.id,
      missingTrack.id,
      unrelatedTrack.id,
    );
    db.prepare("DELETE FROM library_albums WHERE id IN (?, ?)").run(album.id, unrelatedAlbum.id);
    db.prepare("DELETE FROM library_artists WHERE id IN (?, ?)").run(artist.id, unrelatedArtist.id);
    invalidateLibraryQueryCache();
  }
});

test("artist and album reference reads resolve through indexed entity lookups", () => {
  const key = `query-plan-${process.pid}-${Date.now()}`;
  const artist = upsertLibraryArtist({
    identityKey: `${key}:artist`,
    mbid: `${key}:artist-mbid`,
    name: "Query Plan Artist",
    metadata: {
      id: `${key}:provider-id`,
      foreignArtistId: `${key}:foreign-artist-id`,
    },
  });
  const album = upsertLibraryAlbum({
    identityKey: `${key}:album`,
    mbid: `${key}:album-mbid`,
    releaseGroupMbid: `${key}:release-group`,
    artistId: artist.id,
    title: "Query Plan Album",
  });
  const track = upsertLibraryTrack({ identityKey: `${key}:track`, title: "Plan Track" });
  linkLibraryAlbumTrack({ albumId: album.id, trackId: track.id });
  upsertLibraryMediaFile({
    trackId: track.id,
    albumId: album.id,
    source: "readonly",
    path: `/tmp/${key}.flac`,
  });
  const prepared: string[] = [];
  const prepare = db.prepare.bind(db);
  const spy = vi.spyOn(db, "prepare").mockImplementation((sql) => {
    prepared.push(String(sql));
    return prepare(sql);
  });

  try {
    assert.deepEqual(
      getLibraryForArtistReferences({
        references: [
          artist.mbid,
          `${key}:provider-id`,
          `${key}:foreign-artist-id`,
          "QUERY PLAN ARTIST",
        ],
      }).artists.map(({ id }) => id),
      [artist.id],
    );
    assert.deepEqual(
      getLibraryForAlbumReferences({ references: [album.release_group_mbid] }).albums.map(
        ({ id }) => id,
      ),
      [album.id],
    );
    spy.mockRestore();

    const lookups = prepared.filter((sql: string) =>
      /^SELECT id FROM library_(artists|albums)/.test(sql.trim()),
    );
    assert.equal(lookups.length, 2);
    for (const sql of lookups) {
      const parameterCount = (sql.match(/\?/g) || []).length;
      const plan = db
        .prepare<unknown[], { detail: string }>(`EXPLAIN QUERY PLAN ${sql}`)
        .all(...Array.from({ length: parameterCount }, () => `${key}:missing`));
      assert.equal(
        plan.some(({ detail }) => /SCAN library_(artists|albums)/.test(detail)),
        false,
      );
      assert.equal(
        plan.some(({ detail }) => /INDEX/.test(detail)),
        true,
      );
    }
    const hydration = prepared.filter(
      (sql) => sql.includes("track.id AS track_id") && sql.includes("FROM library_tracks AS track"),
    );
    assert.ok(hydration.length > 0);
    assert.equal(
      hydration.every((sql) => /WHERE (artist|album)\.id IN/.test(sql)),
      true,
    );
    for (const sql of hydration) {
      const parameterCount = (sql.match(/\?/g) || []).length;
      const plan = db
        .prepare<unknown[], { detail: string }>(`EXPLAIN QUERY PLAN ${sql}`)
        .all(...Array.from({ length: parameterCount }, () => artist.id));
      assert.equal(
        plan.some(({ detail }) => /SCAN (album|album_track)/.test(detail)),
        false,
      );
    }
  } finally {
    spy.mockRestore();
    db.prepare("DELETE FROM library_media_files WHERE track_id = ?").run(track.id);
    db.prepare("DELETE FROM library_album_tracks WHERE track_id = ?").run(track.id);
    db.prepare("DELETE FROM library_tracks WHERE id = ?").run(track.id);
    db.prepare("DELETE FROM library_albums WHERE id = ?").run(album.id);
    db.prepare("DELETE FROM library_artists WHERE id = ?").run(artist.id);
  }
});

test("a Library copy is looked up by recording and by title without scanning the Library", () => {
  const prepare = db.prepare.bind(db);
  const prepared: string[] = [];
  const spy = vi.spyOn(db, "prepare").mockImplementation((sql) => {
    prepared.push(sql);
    return prepare(sql);
  });
  findLibraryCopies({ artistName: "Artist", trackName: "Song", trackMbid: "recording" });
  const firstLookup = prepared.length;
  findLibraryCopies({ artistName: "Artist", trackName: "Next", trackMbid: "other" });
  spy.mockRestore();
  assert.equal(prepared.length, firstLookup, "reuse the recording and title statements");

  const plans = prepared.flatMap((sql) =>
    db
      .prepare<unknown[], { detail: string }>(`EXPLAIN QUERY PLAN ${sql}`)
      .all(...Array.from({ length: (sql.match(/\?/g) || []).length }, () => "missing")),
  );
  assert.deepEqual(
    ["idx_library_tracks_mbid", "idx_library_tracks_title"].filter(
      (index) => !plans.some(({ detail }) => detail.includes(index)),
    ),
    [],
  );
  assert.deepEqual(
    plans.filter(({ detail }) => /^SCAN/.test(detail)),
    [],
  );
});

test("album-reference reads preserve identity keys and album-specific ownership", () => {
  const key = `query-album-ownership-${process.pid}-${Date.now()}`;
  const artist = upsertLibraryArtist({ identityKey: `${key}:artist`, name: "Shared Artist" });
  const ownedAlbum = upsertLibraryAlbum({
    identityKey: `${key}:owned-album`,
    artistId: artist.id,
    title: "Owned Album",
  });
  const missingAlbum = upsertLibraryAlbum({
    identityKey: `${key}:missing-album`,
    artistId: artist.id,
    title: "Missing Album",
  });
  const track = upsertLibraryTrack({
    identityKey: `${key}:track`,
    mbid: `${key}-track`,
    title: "Shared Track",
    artistName: artist.name,
  });
  const missingAlbumTrack = upsertLibraryTrack({
    identityKey: `${key}:missing-album-track`,
    mbid: `${key}-missing-album-track`,
    title: "Owned Only By Missing Album",
    artistName: artist.name,
  });
  linkLibraryAlbumTrack({ albumId: ownedAlbum.id, trackId: track.id, trackNumber: 1 });
  linkLibraryAlbumTrack({ albumId: missingAlbum.id, trackId: track.id, trackNumber: 1 });
  linkLibraryAlbumTrack({
    albumId: missingAlbum.id,
    trackId: missingAlbumTrack.id,
    trackNumber: 2,
  });
  const ownedPath = `/tmp/${key}/owned.flac`;
  const missingAlbumPath = `/tmp/${key}/missing-album.flac`;
  upsertLibraryMediaFile({
    trackId: track.id,
    albumId: ownedAlbum.id,
    source: "aurral",
    path: ownedPath,
  });
  upsertLibraryMediaFile({
    trackId: missingAlbumTrack.id,
    albumId: missingAlbum.id,
    source: "aurral",
    path: missingAlbumPath,
  });

  try {
    const readModel = getLibraryReadModelForAlbumReferences({
      source: "aurral",
      availableOnly: false,
      references: [ownedAlbum.identity_key, missingAlbum.identity_key],
    });
    const owned = readModel.albums.find((album) => album.id === ownedAlbum.id);
    const missing = readModel.albums.find((album) => album.id === missingAlbum.id);
    assert.equal(owned?.identityKey, ownedAlbum.identity_key);
    assert.equal(missing?.identityKey, missingAlbum.identity_key);
    assert.equal(owned?.statistics.trackFileCount, 1);
    assert.equal(missing?.statistics.trackFileCount, 1);
    assert.deepEqual(
      readModel.tracks
        .filter((entry) => entry.albumId === missingAlbum.id)
        .map((entry) => entry.title),
      ["Owned Only By Missing Album"],
    );
    db.prepare("UPDATE library_media_files SET available = 0 WHERE path = ?").run(missingAlbumPath);
    const available = getLibraryReadModelForAlbumReferences({
      source: "aurral",
      availableOnly: true,
      references: [missingAlbum.identity_key],
    });
    assert.deepEqual([...available.albums], []);
    assert.deepEqual([...available.tracks], []);
  } finally {
    db.prepare("DELETE FROM library_media_files WHERE path IN (?, ?)").run(
      ownedPath,
      missingAlbumPath,
    );
    db.prepare("DELETE FROM library_album_tracks WHERE album_id IN (?, ?)").run(
      ownedAlbum.id,
      missingAlbum.id,
    );
    db.prepare("DELETE FROM library_tracks WHERE id IN (?, ?)").run(track.id, missingAlbumTrack.id);
    db.prepare("DELETE FROM library_albums WHERE id IN (?, ?)").run(ownedAlbum.id, missingAlbum.id);
    db.prepare("DELETE FROM library_artists WHERE id = ?").run(artist.id);
    invalidateLibraryQueryCache();
  }
});

test("album reads prefer an album-specific file over an earlier unscoped file", () => {
  const readModel = buildLibraryReadModel({
    artists: [readArtist({ id: 1, name: "Artist", sources: ["aurral"] })],
    albums: [readAlbum({ id: 2, artistId: 1, title: "Album", trackIds: [3], sources: ["aurral"] })],
    tracks: [
      readTrack({
        id: 3,
        title: "Track",
        albums: [{ albumId: 2, discNumber: 1, trackNumber: 1 }],
        files: [
          readFile({ albumId: null, path: "/music/00-unscoped.flac", available: true }),
          readFile({ albumId: 2, path: "/music/01-album.flac", available: true }),
        ],
        sources: ["aurral"],
      }),
    ],
  });

  assert.equal(readModel.tracks[0]?.path, "/music/01-album.flac");
});

test("library sorts follow arrival, plays, release date, and favorites", () => {
  const key = `query-newest-${process.pid}-${Date.now()}`;
  const artist = upsertLibraryArtist({ identityKey: `${key}:artist`, name: "Newest Fixture" });
  const oldAlbum = upsertLibraryAlbum({
    identityKey: `${key}:old-album`,
    artistId: artist.id,
    title: "Old Album",
    releaseDate: "2020-01-01",
  });
  const newArtist = upsertLibraryArtist({
    identityKey: `${key}:new-artist`,
    name: "Zed Newest Fixture",
  });
  const newAlbum = upsertLibraryAlbum({
    identityKey: `${key}:new-album`,
    artistId: newArtist.id,
    title: "Recently Added",
    releaseDate: "1990-01-01",
  });
  const undatedAlbum = upsertLibraryAlbum({
    identityKey: `${key}:undated-album`,
    artistId: newArtist.id,
    title: "Undated Album",
    releaseDate: "Unknown",
  });
  const listener = requireFixture(userOps.createUser(`${key}-listener`, "unused-hash", "user"));
  const otherListener = requireFixture(userOps.createUser(`${key}-other`, "unused-hash", "user"));
  const oldTrack = upsertLibraryTrack({
    identityKey: `${key}:old-track`,
    title: "Old Track",
    artistName: "Newest Fixture",
  });
  const newTrack = upsertLibraryTrack({
    identityKey: `${key}:new-track`,
    title: "New Track",
    artistName: "Newest Fixture",
  });
  linkLibraryAlbumTrack({ albumId: oldAlbum.id, trackId: oldTrack.id, trackNumber: 1 });
  const undatedTrack = upsertLibraryTrack({
    identityKey: `${key}:undated-track`,
    title: "Undated Track",
    artistName: "Zed Newest Fixture",
  });
  linkLibraryAlbumTrack({ albumId: newAlbum.id, trackId: newTrack.id, trackNumber: 1 });
  linkLibraryAlbumTrack({ albumId: undatedAlbum.id, trackId: undatedTrack.id, trackNumber: 1 });
  upsertLibraryMediaFile({
    trackId: undatedTrack.id,
    albumId: undatedAlbum.id,
    source: "aurral",
    path: `/tmp/${key}/undated.flac`,
  });
  upsertLibraryMediaFile({
    trackId: oldTrack.id,
    albumId: oldAlbum.id,
    source: "aurral",
    path: `/tmp/${key}/old.flac`,
  });
  upsertLibraryMediaFile({
    trackId: newTrack.id,
    albumId: newAlbum.id,
    source: "aurral",
    path: `/tmp/${key}/new.flac`,
  });
  const now = Date.now();
  db.prepare("UPDATE library_media_files SET created_at = ? WHERE path = ?").run(
    now - 60_000,
    `/tmp/${key}/old.flac`,
  );
  db.prepare("UPDATE library_media_files SET created_at = ? WHERE path = ?").run(
    now,
    `/tmp/${key}/new.flac`,
  );
  db.prepare("UPDATE library_media_files SET created_at = ? WHERE path = ?").run(
    now - 120_000,
    `/tmp/${key}/undated.flac`,
  );

  try {
    const page = getLibraryPage({
      source: "aurral",
      kind: "albums",
      page: 1,
      pageSize: 2,
      sort: "newest",
    });
    assert.deepEqual(
      page.items.map((item) => item.title),
      ["Recently Added", "Old Album"],
    );
    const artists = getLibraryPage({
      source: "aurral",
      kind: "artists",
      page: 1,
      pageSize: 2,
      sort: "newest",
    });
    assert.deepEqual(
      artists.items.map((item) => item.name),
      ["Zed Newest Fixture", "Newest Fixture"],
    );

    const albumTitles = (sort: string, userId: number | null = listener.id) =>
      getLibraryPage({
        source: "aurral",
        kind: "albums",
        page: 1,
        pageSize: 5,
        sort,
        userId,
      }).items.map((item) => item.title);
    const recordPlays = db.prepare(
      "INSERT INTO play_album_stats (user_id, album_key, play_count, last_played_at) VALUES (?, ?, ?, ?)",
    );
    recordPlays.run(listener.id, oldAlbum.identity_key, 9, now - 60_000);
    recordPlays.run(listener.id, newAlbum.identity_key, 2, now);
    recordPlays.run(otherListener.id, oldAlbum.identity_key, 1, now + 60_000);
    assert.deepEqual(albumTitles("played"), ["Recently Added", "Old Album"]);
    assert.deepEqual(albumTitles("plays"), ["Old Album", "Recently Added"]);
    assert.deepEqual(albumTitles("played", otherListener.id), ["Old Album"]);
    assert.deepEqual(albumTitles("played", null), []);
    assert.deepEqual(albumTitles("released"), ["Old Album", "Recently Added", "Undated Album"]);

    const artistNames = (sort: string) =>
      getLibraryPage({
        source: "aurral",
        kind: "artists",
        page: 1,
        pageSize: 5,
        sort,
        userId: listener.id,
      }).items.map((item) => item.name);
    assert.deepEqual(artistNames("played"), ["Zed Newest Fixture", "Newest Fixture"]);
    assert.deepEqual(artistNames("plays"), ["Newest Fixture", "Zed Newest Fixture"]);
    assert.deepEqual(artistNames("released"), ["Newest Fixture", "Zed Newest Fixture"]);

    const trackTitles = (userId: number | null, sort = "plays") =>
      getLibraryPage({
        source: "aurral",
        kind: "tracks",
        page: 1,
        pageSize: 5,
        sort,
        userId,
      }).items.map((item) => item.title);
    assert.deepEqual(trackTitles(listener.id, "released"), [
      "Old Track",
      "New Track",
      "Undated Track",
    ]);
    const recordPlay = db.prepare(
      "INSERT INTO play_events (user_id, track_id, title, artist, played_at, source, created_at) VALUES (?, ?, ?, ?, ?, 'test', ?)",
    );
    recordPlay.run(listener.id, "a", "old track", "NEWEST FIXTURE", now, now);
    recordPlay.run(listener.id, "navidrome:b", "Old Track", "Newest Fixture", now, now);
    recordPlay.run(listener.id, "c", "New Track", "Zed Newest Fixture", now, now);
    recordPlay.run(listener.id, "d", "New Track", "Someone Else", now, now);
    recordPlay.run(otherListener.id, "e", "New Track", "Newest Fixture", now, now);
    assert.deepEqual(trackTitles(listener.id), ["Old Track", "New Track"]);
    assert.deepEqual(trackTitles(otherListener.id), ["New Track"]);
    assert.deepEqual(trackTitles(null), []);
    recordPlay.run(listener.id, "f", "New Track", "Newest Fixture", now + 1000, now + 1000);
    assert.deepEqual(trackTitles(listener.id, "played"), ["New Track", "Old Track"]);
    assert.deepEqual(trackTitles(null, "played"), []);

    const favorites = {
      artist: new Map(),
      album: new Map([
        [oldAlbum.identity_key, 1000],
        [newAlbum.identity_key, 2000],
      ]),
      song: new Map([[oldTrack.identity_key, 1000]]),
    };
    const favoriteTitles = (kind: "albums" | "tracks", sort: string) =>
      getLibraryPage({ source: "aurral", kind, page: 1, pageSize: 5, sort, favorites }).items.map(
        (item) => item.title,
      );
    assert.deepEqual(favoriteTitles("albums", "favorited"), ["Recently Added", "Old Album"]);
    assert.deepEqual(favoriteTitles("albums", "name"), ["Old Album", "Recently Added"]);
    assert.deepEqual(favoriteTitles("tracks", "favorited"), ["Old Track"]);

    const libraryTracks = db
      .prepare<[], { total: number }>("SELECT COUNT(*) AS total FROM library_tracks")
      .get()!.total;
    const broadFavorites = Array.from({ length: libraryTracks + 1 }, (_, index) => {
      const track = upsertLibraryTrack({
        identityKey: `${key}:broad-${index}`,
        title: `Broad Favorite ${index}`,
        artistName: "Newest Fixture",
      });
      linkLibraryAlbumTrack({ albumId: oldAlbum.id, trackId: track.id, trackNumber: index + 2 });
      upsertLibraryMediaFile({
        trackId: track.id,
        albumId: oldAlbum.id,
        source: "aurral",
        path: `/tmp/${key}/broad-${index}.flac`,
      });
      syncLibrarySearchTrack(track.id);
      return track.identity_key;
    });
    const broadSearch = getLibraryPage({
      source: "aurral",
      kind: "tracks",
      page: 1,
      pageSize: 5,
      sort: "name",
      query: "broad favorite",
      favorites: {
        ...favorites,
        song: new Map(broadFavorites.map((identityKey) => [identityKey, 1])),
      },
    });
    assert.equal(broadSearch.total, broadFavorites.length);
  } finally {
    db.prepare("DELETE FROM users WHERE id IN (?, ?)").run(listener.id, otherListener.id);
    db.prepare("DELETE FROM library_media_files WHERE path LIKE ?").run(`/tmp/${key}/%`);
    db.prepare("DELETE FROM library_album_tracks WHERE album_id IN (?, ?, ?)").run(
      oldAlbum.id,
      newAlbum.id,
      undatedAlbum.id,
    );
    db.prepare("DELETE FROM library_tracks WHERE id IN (?, ?, ?) OR identity_key LIKE ?").run(
      oldTrack.id,
      newTrack.id,
      undatedTrack.id,
      `${key}:broad-%`,
    );
    db.prepare("DELETE FROM library_albums WHERE id IN (?, ?, ?)").run(
      oldAlbum.id,
      newAlbum.id,
      undatedAlbum.id,
    );
    db.prepare("DELETE FROM library_artists WHERE id IN (?, ?)").run(artist.id, newArtist.id);
  }
});

test("library album track pages keep the selected album relationship", () => {
  const key = `query-album-scope-${process.pid}-${Date.now()}`;
  const artist = upsertLibraryArtist({ identityKey: `${key}:artist`, name: "Eve 6" });
  const firstAlbum = upsertLibraryAlbum({
    identityKey: `${key}:first-album`,
    artistId: artist.id,
    title: "Eve 6",
    releaseDate: "1998",
  });
  const selectedAlbum = upsertLibraryAlbum({
    identityKey: `${key}:selected-album`,
    artistId: artist.id,
    title: "Inside Out",
    releaseDate: "1998",
  });
  const track = upsertLibraryTrack({
    identityKey: `${key}:track`,
    title: "Showerhead",
    artistName: "Eve 6",
  });
  linkLibraryAlbumTrack({ albumId: firstAlbum.id, trackId: track.id, trackNumber: 1 });
  linkLibraryAlbumTrack({ albumId: selectedAlbum.id, trackId: track.id, trackNumber: 1 });
  upsertLibraryMediaFile({
    trackId: track.id,
    albumId: selectedAlbum.id,
    source: "aurral",
    path: `/tmp/${key}/track.flac`,
  });

  try {
    const page = getLibraryPage({
      source: "aurral",
      kind: "tracks",
      albumId: selectedAlbum.id,
      page: 1,
      pageSize: 10,
    });
    assert.deepEqual(
      page.items[0]?.albums.map((entry) => entry.albumId),
      [selectedAlbum.id],
    );
    assert.deepEqual(
      page.albums.map((album) => album.title),
      ["Inside Out"],
    );
  } finally {
    db.prepare("DELETE FROM library_media_files WHERE path = ?").run(`/tmp/${key}/track.flac`);
    db.prepare("DELETE FROM library_album_tracks WHERE album_id IN (?, ?)").run(
      firstAlbum.id,
      selectedAlbum.id,
    );
    db.prepare("DELETE FROM library_tracks WHERE id = ?").run(track.id);
    db.prepare("DELETE FROM library_albums WHERE id IN (?, ?)").run(
      firstAlbum.id,
      selectedAlbum.id,
    );
    db.prepare("DELETE FROM library_artists WHERE id = ?").run(artist.id);
  }
});

test("library album track pages include indexed tracks without media", () => {
  const key = `query-album-missing-${process.pid}-${Date.now()}`;
  const artist = upsertLibraryArtist({ identityKey: `${key}:artist`, name: "Partial Fixture" });
  const album = upsertLibraryAlbum({
    identityKey: `${key}:album`,
    artistId: artist.id,
    title: "Partial Album",
  });
  const ownedTrack = upsertLibraryTrack({
    identityKey: `${key}:owned-track`,
    mbid: `${key}-owned`,
    title: "Owned Track",
    artistName: "Partial Fixture",
  });
  const missingTrack = upsertLibraryTrack({
    identityKey: `${key}:missing-track`,
    mbid: `${key}-missing`,
    title: "Missing Track",
    artistName: "Partial Fixture",
    metadata: { genres: ["Electronic"] },
  });
  linkLibraryAlbumTrack({ albumId: album.id, trackId: ownedTrack.id, trackNumber: 1 });
  linkLibraryAlbumTrack({ albumId: album.id, trackId: missingTrack.id, trackNumber: 2 });
  const ownedPath = `/tmp/${key}/owned.flac`;
  upsertLibraryMediaFile({
    trackId: ownedTrack.id,
    albumId: album.id,
    source: "aurral",
    path: ownedPath,
  });

  try {
    const page = getLibraryPage({
      source: "aurral",
      kind: "tracks",
      albumId: album.id,
      page: 1,
      pageSize: 10,
    });
    assert.deepEqual(
      page.items.map((track) => track.title),
      ["Owned Track", "Missing Track"],
    );
    assert.equal(page.items[0]?.files.length, 1);
    assert.deepEqual([...requireFixture(page.items[1]).files], []);
    assert.equal(page.albums[0]?.trackCount, 2);
    assert.equal(page.albums[0]?.availableTrackCount, 1);

    const filtered = getLibraryPage({
      kind: "tracks",
      albumId: album.id,
      page: 1,
      pageSize: 10,
      query: "missing",
      genre: "electronic",
      sort: "name",
      direction: "desc",
    });
    assert.deepEqual(
      filtered.items.map((track) => track.title),
      ["Missing Track"],
    );

    const artistScoped = getLibraryPage({
      kind: "tracks",
      albumId: album.id,
      artistId: artist.id,
      page: 1,
      pageSize: 10,
      sort: "name",
      direction: "desc",
    });
    assert.deepEqual(
      artistScoped.items.map((track) => track.title),
      ["Owned Track", "Missing Track"],
    );
  } finally {
    db.prepare("DELETE FROM library_media_files WHERE path = ?").run(ownedPath);
    db.prepare("DELETE FROM library_album_tracks WHERE album_id = ?").run(album.id);
    db.prepare("DELETE FROM library_tracks WHERE id IN (?, ?)").run(ownedTrack.id, missingTrack.id);
    db.prepare("DELETE FROM library_albums WHERE id = ?").run(album.id);
    db.prepare("DELETE FROM library_artists WHERE id = ?").run(artist.id);
  }
});

test("library responses do not expose filesystem paths", () => {
  const response = toPublicLibrary({
    artists: [
      {
        ...readArtist({
          metadata: { path: "/music/private", tags: { genre: "rock" } },
        }),
        managed: false,
        monitorMode: null,
        monitored: false,
        albumIds: [],
      },
    ],
    albums: [
      readAlbum({
        metadata: { rootFolderPath: "/music/private" },
      }),
    ],
    tracks: [
      {
        ...readTrack(),
        id: 1,
        metadata: { nested: { filePath: "/music/private.flac" } },
        files: [readFile({ id: 2, path: "/music/private.flac", source: "aurral" })],
      },
    ],
  });

  assert.deepEqual(response.artists[0]?.metadata, { tags: { genre: ["Rock"] } });
  assert.deepEqual(response.albums[0]?.metadata, {});
  assert.deepEqual(response.tracks[0]?.metadata, { nested: {} });
  assert.deepEqual(response.tracks[0]?.files, [
    {
      id: 2,
      albumId: null,
      source: "aurral",
      format: null,
      size: 0,
      mtimeMs: null,
      durationMs: null,
      quality: null,
      available: false,
      createdAt: 0,
    },
  ]);
});
