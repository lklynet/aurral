import { requireFixture } from "../playlists/fixtures.ts";
import { resumePausedServices } from "../../backend/services/apiClients/outagePause.ts";
import { stubMissingMusicbrainz } from "../helpers/stubFetch.ts";
import type * as Rows from "../../backend/db/rows.ts";
import { test, vi } from "vite-plus/test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, mkdir, rm, stat, symlink, utimes, writeFile } from "node:fs/promises";
import { execFile } from "node:child_process";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";

import Database from "better-sqlite3";
import { db } from "../../backend/config/db-sqlite.ts";
import {
  getLibrary,
  getLibraryIndexLastModified,
  getLibraryPage,
  getLibrarySearchPage,
  invalidateLibraryQueryCache,
} from "../../backend/services/libraryQueryService.ts";
import {
  buildFallbackIdentityKey,
  linkLibraryAlbumTrack,
  reconcileLibraryAlbums,
  removeLibraryTrackIfNoAvailableMedia,
  storeLibraryAlbumTrackList,
  upsertLibraryAlbum,
  upsertLibraryArtist,
  upsertLibraryMediaFile,
  upsertLibraryTrack,
  withLibraryScan,
} from "../../backend/services/libraryMediaStore.ts";
import {
  applyMetadataEnrichment,
  buildMetadataRecord,
  createPathScopeMatcher,
  scanMusicRoot,
  scanMusicRoots,
} from "../../backend/services/libraryFileScanner.ts";
import { scanConfiguredLibrary } from "../../backend/services/libraryIndexService.ts";
import { classifyLibraryFileQuality } from "../../backend/services/qualityProfile.ts";
import { writeAudioCover } from "../../backend/services/audioTags.ts";
import { getQualityState } from "../../backend/services/qualityProfileModel.ts";
import { libraryManager } from "../../backend/services/libraryManager.ts";
import { downloadTracker } from "../../backend/services/downloadJobs/downloadTracker.ts";
import { setLibraryManagement } from "../../backend/services/libraryManagementStore.ts";
import { dbOps } from "../../backend/db/helpers/index.ts";
import {
  clearMetadataProviderCaches,
  getMetadataBaseUrl,
} from "../../backend/services/providers/metadataProvider.ts";
import { createMockHttpServer } from "../helpers/backendTestHarness.ts";
import { writeFlacFixture as makeTrack } from "../helpers/flacFixture.ts";

vi.mock("../../backend/services/apiClients/rateLimiter.ts", async (importOriginal) => {
  const { default: createRateLimiter } =
    await importOriginal<typeof import("../../backend/services/apiClients/rateLimiter.ts")>();
  return {
    default: (_minTime: number, options: Parameters<typeof createRateLimiter>[1]) =>
      createRateLimiter(0, options),
  };
});
vi.mock("../../backend/services/metadataProviderBudget.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../backend/services/metadataProviderBudget.ts")>()),
  reserveMetadataProviderRequest: () => 0,
}));

const getLibrarySnapshot = () => ({
  artists: db
    .prepare<unknown[], Rows.LibraryArtistsRow>("SELECT * FROM library_artists ORDER BY name")
    .all(),
  albums: db
    .prepare<unknown[], Rows.LibraryAlbumsRow>("SELECT * FROM library_albums ORDER BY title")
    .all(),
  tracks: db
    .prepare<unknown[], Rows.LibraryTracksRow>("SELECT * FROM library_tracks ORDER BY title")
    .all(),
  files: db
    .prepare<unknown[], Rows.LibraryMediaFilesRow>(
      "SELECT * FROM library_media_files ORDER BY path",
    )
    .all(),
});

test("scan change tracking ignores unrelated database writes", async () => {
  const settingKey = `unrelated-scan-write-${process.pid}`;
  try {
    const result = await withLibraryScan("test-unrelated-write", null, async () => {
      db.prepare("INSERT INTO settings (key, value) VALUES (?, ?)").run(settingKey, "value");
      return { filesSeen: 0, filesIndexed: 0, filesFailed: 0 };
    });

    assert.equal(result.changed, false);
  } finally {
    db.prepare("DELETE FROM settings WHERE key = ?").run(settingKey);
    db.prepare("DELETE FROM library_scan_runs WHERE source = 'test-unrelated-write'").run();
  }
});

test("overlapping scans keep change tracking isolated", async () => {
  const identityKey = `name:overlapping-scan-${process.pid}`;
  let releaseFirst = () => {};
  const holdFirst = new Promise<void>((resolve) => {
    releaseFirst = resolve;
  });
  let markFirstChanged = () => {};
  const firstChanged = new Promise<void>((resolve) => {
    markFirstChanged = resolve;
  });

  try {
    const first = withLibraryScan("test-overlap-first", null, async () => {
      upsertLibraryArtist({ identityKey, name: "Overlapping Scan", syncSearch: false });
      markFirstChanged();
      await holdFirst;
      return { filesSeen: 0, filesIndexed: 0, filesFailed: 0 };
    });
    await firstChanged;

    const second = await withLibraryScan("test-overlap-second", null, async () => ({
      filesSeen: 0,
      filesIndexed: 0,
      filesFailed: 0,
    }));
    releaseFirst();

    assert.equal(second.changed, false);
    assert.equal((await first).changed, true);
  } finally {
    releaseFirst?.();
    db.prepare("DELETE FROM library_artists WHERE identity_key = ?").run(identityKey);
    db.prepare("DELETE FROM library_scan_runs WHERE source LIKE 'test-overlap-%'").run();
  }
});

test("a failed scan-run insert does not leak scan state", async () => {
  const identityKey = `name:scan-insert-failure-${process.pid}`;
  let artist: import("../../backend/db/rows.ts").LibraryArtistsRow | undefined;
  try {
    artist = upsertLibraryArtist({ identityKey, name: "Before Failure", syncSearch: false });
    const album = upsertLibraryAlbum({
      identityKey: `${identityKey}:album`,
      artistId: artist.id,
      title: "Scan Failure Album",
      syncSearch: false,
    });
    const track = upsertLibraryTrack({
      identityKey: `${identityKey}:track`,
      title: "Scan Failure Track",
      artistName: "Before Failure",
      syncSearch: false,
    });
    linkLibraryAlbumTrack({ albumId: album.id, trackId: track.id, syncSearch: false });
    upsertLibraryMediaFile({
      trackId: track.id,
      albumId: album.id,
      source: "aurral",
      path: `/tmp/scan-insert-failure-${process.pid}.flac`,
      available: true,
    });
    assert.equal(
      getLibrary().artists.find((item) => item.id === requireValue(artist).id)?.name,
      "Before Failure",
    );

    db.exec(`CREATE TEMP TRIGGER fail_library_scan_insert
      BEFORE INSERT ON library_scan_runs BEGIN
        SELECT RAISE(FAIL, 'scan insert failed');
      END`);
    await assert.rejects(
      () => withLibraryScan("test-insert-failure", null, async () => ({})),
      /scan insert failed/,
    );
    db.exec("DROP TRIGGER fail_library_scan_insert");

    await withLibraryScan("test-after-insert-failure", null, async () => {
      upsertLibraryArtist({ identityKey, name: "After Failure", syncSearch: false });
      return { filesSeen: 0, filesIndexed: 0, filesFailed: 0 };
    });

    assert.equal(
      getLibrary().artists.find((item) => item.id === requireValue(artist).id)?.name,
      "After Failure",
    );
  } finally {
    db.exec("DROP TRIGGER IF EXISTS fail_library_scan_insert");
    if (artist) db.prepare("DELETE FROM library_artists WHERE id = ?").run(artist.id);
    db.prepare("DELETE FROM library_scan_runs WHERE source LIKE 'test-%insert-failure'").run();
    invalidateLibraryQueryCache();
  }
});

test("root scans ignore empty root values instead of scanning the process directory", async () => {
  const source = `empty-root-scan-${process.pid}-${Date.now()}`;
  try {
    const result = await scanMusicRoots({
      rootPaths: ["", "  ", null],
      source,
      syncSearch: false,
    });

    assert.deepEqual(result, {
      filesSeen: 0,
      filesIndexed: 0,
      filesFailed: 0,
      rootsMissed: 0,
      changed: false,
    });
    assert.equal(
      requireValue(
        db
          .prepare<unknown[], { count: number }>(
            "SELECT COUNT(*) AS count FROM library_scan_runs WHERE source = ?",
          )
          .get(source),
      ).count,
      0,
    );
  } finally {
    db.prepare("DELETE FROM library_scan_runs WHERE source = ?").run(source);
  }
});

test("a scan of several folders reconciles only those folders", async () => {
  const roots = await Promise.all([
    mkdtemp(path.join(tmpdir(), "aurral-local-folder-root-one-")),
    mkdtemp(path.join(tmpdir(), "aurral-local-folder-root-two-")),
  ]);
  const paths = await Promise.all([
    createAudioFile(roots[0], "Local Artist/Local Album/01 Local Track.flac"),
    createAudioFile(roots[1], "Local Artist/Local Album/02 Local Track.flac"),
  ]);
  const outsidePath = path.join(tmpdir(), `aurral-local-folder-outside-${process.pid}.flac`);
  const scanMetadata = {
    ...metadata,
    common: {
      ...metadata.common,
      albumArtist: `Local Artist ${process.pid}`,
      artist: `Local Artist ${process.pid}`,
      album: `Local Album ${process.pid}`,
      title: `Local Track ${process.pid}`,
      mbAlbumArtistId: [`11111111-1111-4111-8111-${String(process.pid).padStart(12, "0")}`],
      mbReleaseGroupId: `22222222-2222-4222-8222-${String(process.pid).padStart(12, "0")}`,
      mbRecordingId: `33333333-3333-4333-8333-${String(process.pid).padStart(12, "0")}`,
    },
  };
  let trackId: number | undefined;
  try {
    const result = await scanMusicRoots({
      rootPaths: roots,
      source: "readonly",
      metadataReader: async () => scanMetadata,
      syncSearch: false,
    });
    assert.equal(result.filesIndexed, 2);
    trackId = getLibrarySnapshot().tracks.find(
      (track) => track.title === scanMetadata.common.title,
    )?.id;
    upsertLibraryMediaFile({
      trackId: requireFixture(trackId),
      source: "readonly",
      path: outsidePath,
      available: true,
    });

    await rm(paths[0]);
    const rescanned = await scanMusicRoots({
      rootPaths: roots,
      source: "readonly",
      metadataReader: async () => scanMetadata,
      syncSearch: false,
    });
    const snapshot = getLibrarySnapshot();
    assert.equal(rescanned.filesIndexed, 1);
    assert.equal(
      snapshot.files.some((file) => file.path === paths[0]),
      false,
    );
    assert.equal(snapshot.files.find((file) => file.path === outsidePath)?.available, 1);
  } finally {
    const albumIds = trackId
      ? db
          .prepare<unknown[], { album_id: Rows.LibraryAlbumTracksRow["album_id"] }>(
            "SELECT album_id FROM library_album_tracks WHERE track_id = ?",
          )
          .all(trackId)
          .map((row) => row.album_id)
      : [];
    const artistIds = albumIds.length
      ? db
          .prepare<unknown[], { artist_id: Rows.LibraryAlbumsRow["artist_id"] }>(
            `SELECT artist_id FROM library_albums WHERE id IN (${albumIds.map(() => "?").join(",")})`,
          )
          .all(...albumIds)
          .map((row) => row.artist_id)
      : [];
    db.prepare("DELETE FROM library_media_files WHERE path IN (?, ?, ?)").run(
      ...paths,
      outsidePath,
    );
    if (trackId) {
      db.prepare("DELETE FROM library_album_tracks WHERE track_id = ?").run(trackId);
      db.prepare("DELETE FROM library_tracks WHERE id = ?").run(trackId);
    }
    if (albumIds.length) {
      db.prepare(
        `DELETE FROM library_albums WHERE id IN (${albumIds.map(() => "?").join(",")})`,
      ).run(...albumIds);
    }
    if (artistIds.length) {
      db.prepare(
        `DELETE FROM library_artists WHERE id IN (${artistIds.map(() => "?").join(",")})`,
      ).run(...artistIds);
    }
    await Promise.all(roots.map((root) => rm(root, { recursive: true, force: true })));
  }
});

const totalChanges = () =>
  requireValue(db.prepare<unknown[], number>("SELECT total_changes()").pluck().get());

const removeArtistsNamed = (pattern: string) =>
  db.prepare("DELETE FROM library_artists WHERE name LIKE ?").run(pattern);

test("a scan of several roots drops songs whose files are gone from albums nobody asked for, including ones an older scan only marked missing, and keeps songs it cannot read", async (t: import("vite-plus/test").TestContext) => {
  const roots = await Promise.all([
    mkdtemp(path.join(tmpdir(), "aurral-roots-gone-one-")),
    mkdtemp(path.join(tmpdir(), "aurral-roots-gone-two-")),
  ]);
  const source = `test-roots-gone-${process.pid}`;
  const artist = `Roots Gone ${process.pid}`;
  const tags: Record<
    string,
    Awaited<
      ReturnType<NonNullable<NonNullable<Parameters<typeof scanMusicRoot>[0]>["metadataReader"]>>
    >
  > = {};
  t.onTestFinished(async () => {
    for (const filePath of Object.keys(tags)) deleteIndexedFile(source, filePath);
    removeArtistsNamed(artist);
    await Promise.all(roots.map((root) => rm(root, { recursive: true, force: true })));
  });
  for (const [root, album, title, track] of [
    [roots[0], "One", "Stays", 1],
    [roots[0], "One", "Gone", 2],
    [roots[1], "Two", "Other", 1],
    [roots[1], "Two", "Marked", 2],
  ] as const) {
    tags[await createAudioFile(root, `${artist}/${album}/${track} ${title}.flac`)] = untagged(
      artist,
      album,
      title,
      track,
    );
  }
  const unreadable = new Set<string>();
  const scan = () =>
    scanMusicRoots({
      rootPaths: roots,
      source,
      metadataReader: async (filePath: string) => {
        if (unreadable.has(filePath)) throw new Error("unreadable");
        return requireFixture(tags[filePath]);
      },
    });
  const [stays, gone, , marked] = Object.keys(tags);
  assert.ok(stays !== undefined && gone !== undefined && marked !== undefined);
  await scan();
  db.prepare("UPDATE library_media_files SET available = 0 WHERE source = ? AND path = ?").run(
    source,
    marked,
  );
  await rm(gone);
  await rm(marked);
  await utimes(stays, new Date(), new Date(Date.now() + 60_000));
  unreadable.add(stays);
  unreadable.add(await createAudioFile(roots[0], `${artist}/One/3 Partial.flac`));

  await scan();

  assert.deepEqual(
    artistAlbums(artist).map(({ title, tracks }) => [title, tracks]),
    [
      ["One", 1],
      ["Two", 1],
    ],
  );
});

const metadata = {
  common: {
    albumArtist: "Aurral Fixture",
    artist: "Aurral Fixture",
    album: "Playback Roadmap",
    title: "First Step",
    trackNumber: 1,
    trackTotal: 4,
    discNumber: 1,
    discTotal: 1,
    mbAlbumArtistId: ["11111111-1111-4111-8111-111111111111"],
    mbReleaseGroupId: "22222222-2222-4222-8222-222222222222",
    mbRecordingId: "33333333-3333-4333-8333-333333333333",
  },
  format: {
    duration: 123.4,
    codec: "FLAC",
    sampleRate: 44100,
    bitsPerSample: 16,
  },
};

const songAt = (filePath: string) => ({
  ...metadata,
  common: {
    ...metadata.common,
    title: path.basename(filePath, path.extname(filePath)),
    mbRecordingId: undefined,
  },
});

async function createAudioFile(root: string, relativePath: string) {
  const filePath = path.join(root, relativePath);
  await mkdir(path.dirname(filePath), { recursive: true });
  await writeFile(filePath, "fixture");
  return filePath;
}

function deleteIndexedFile(source: string, filePath: string) {
  const links = db
    .prepare<
      unknown[],
      {
        trackId: Rows.LibraryMediaFilesRow["track_id"];
        albumId: Rows.LibraryAlbumTracksRow["album_id"];
        artistId: Rows.LibraryAlbumsRow["artist_id"];
      }
    >(
      `SELECT media.track_id AS trackId, album_track.album_id AS albumId, album.artist_id AS artistId
     FROM library_media_files AS media
     LEFT JOIN library_album_tracks AS album_track ON album_track.track_id = media.track_id
     LEFT JOIN library_albums AS album ON album.id = album_track.album_id
     WHERE media.source = ? AND media.path = ?`,
    )
    .all(source, filePath);
  db.prepare("DELETE FROM library_media_files WHERE source = ? AND path = ?").run(source, filePath);

  for (const { trackId, albumId, artistId } of links) {
    const remainingFiles = requireValue(
      db
        .prepare<unknown[], { count: number }>(
          "SELECT COUNT(*) AS count FROM library_media_files WHERE track_id = ?",
        )
        .get(trackId),
    ).count;
    if (remainingFiles === 0) {
      db.prepare("DELETE FROM library_album_tracks WHERE track_id = ?").run(trackId);
      db.prepare("DELETE FROM library_tracks WHERE id = ?").run(trackId);
    }
    if (albumId != null) {
      db.prepare(
        "DELETE FROM library_albums WHERE id = ? AND NOT EXISTS (SELECT 1 FROM library_album_tracks WHERE album_id = ?)",
      ).run(albumId, albumId);
    }
    if (artistId != null) {
      db.prepare(
        "DELETE FROM library_artists WHERE id = ? AND NOT EXISTS (SELECT 1 FROM library_albums WHERE artist_id = ?)",
      ).run(artistId, artistId);
    }
  }
}

test("scanMusicRoot indexes tagged media, dated by the original release, and ignores Flow output", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "aurral-library-scan-"));
  const source = `test-aurral-${process.pid}`;
  let filePath: string | undefined;
  try {
    filePath = await createAudioFile(root, "Aurral Fixture/Playback Roadmap/01 First Step.flac");
    await createAudioFile(root, "aurral-weekly-flow/flow/ignored.flac");
    await createAudioFile(root, "_playlists/ignored.flac");
    await createAudioFile(root, "_staging/ignored.flac");
    await createAudioFile(root, "_fallback/ignored.flac");
    await createAudioFile(root, "_flows/flow/ignored.flac");
    await createAudioFile(root, ".hidden/ignored.flac");

    const result = await scanMusicRoot({
      rootPath: root,
      source,
      metadataReader: async () => ({
        ...metadata,
        common: { ...metadata.common, date: "2016-02-12", originalDate: "2004-09-07" },
      }),
    });
    const snapshot = getLibrarySnapshot();
    const files = snapshot.files.filter((file) => file.source === source);

    assert.equal(result.filesSeen, 1);
    assert.equal(result.filesIndexed, 1);
    assert.equal(files.length, 1);
    assert.equal(files[0]?.path, filePath);
    assert.equal(
      snapshot.artists.some((artist) => artist.name === "Aurral Fixture"),
      true,
    );
    assert.equal(
      snapshot.albums.find((album) => album.title === "Playback Roadmap")?.release_date,
      "2004-09-07",
    );
    assert.equal(
      snapshot.tracks.some((track) => track.title === "First Step"),
      true,
    );
  } finally {
    if (filePath) deleteIndexedFile(source, filePath);
    await rm(root, { recursive: true, force: true });
  }
});

test("scanMusicRoot stores the duration of an Ogg file longer than music-metadata reads by default", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "aurral-library-ogg-"));
  const source = `test-ogg-${process.pid}`;
  const filePath = path.join(root, "Aurral Fixture/Playback Roadmap/01 First Step.opus");
  try {
    await mkdir(path.dirname(filePath), { recursive: true });
    await promisify(execFile)("ffmpeg", [
      ...["-hide_banner", "-loglevel", "error", "-nostdin", "-y"],
      ...["-f", "lavfi", "-i", "sine=frequency=440:duration=2"],
      ...["-c:a", "libopus", "-page_duration", "20000", filePath],
    ]);

    await scanMusicRoot({ rootPath: root, source });

    assert.equal(
      getLibrarySnapshot().files.find((file) => file.path === filePath)?.duration_ms,
      2000,
    );
  } finally {
    deleteIndexedFile(source, filePath);
    await rm(root, { recursive: true, force: true });
  }
});

test("scanMusicRoot indexes a WMA file as playable and below the quality cutoff, without its cover", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "aurral-library-wma-"));
  const source = `test-wma-${process.pid}`;
  const filePath = path.join(root, "Aurral Fixture/Playback Roadmap/01 First Step.wma");
  try {
    await mkdir(path.dirname(filePath), { recursive: true });
    await promisify(execFile)("ffmpeg", [
      ...["-hide_banner", "-loglevel", "error", "-nostdin", "-y"],
      ...["-f", "lavfi", "-i", "sine=frequency=440:duration=2"],
      ...["-c:a", "wmav2", "-b:a", "192k", filePath],
    ]);
    await writeAudioCover(filePath, new Uint8Array(4096).fill(7), "image/jpeg");

    await scanMusicRoot({ rootPath: root, source });

    const file = getLibrarySnapshot().files.find((entry) => entry.path === filePath);
    assert.equal(file?.available, 1);
    assert.equal(
      getQualityState(classifyLibraryFileQuality(file), { cutoff: "mp3-128" }),
      "below-floor",
    );
    const stored = db
      .prepare<[string], { track: string | null; album: string | null; artist: string | null }>(
        `SELECT json_type(track.metadata_json, '$.tags.picture') IS NOT NULL
             OR json_type(track.metadata_json, '$.tags') IS NULL AS track,
           json_type(album.metadata_json, '$.tags.picture') IS NOT NULL
             OR json_type(album.metadata_json, '$.tags') IS NULL AS album,
           json_type(artist.metadata_json, '$.tags.picture') IS NOT NULL
             OR json_type(artist.metadata_json, '$.tags') IS NULL AS artist
         FROM library_media_files AS media
         JOIN library_tracks AS track ON track.id = media.track_id
         JOIN library_albums AS album ON album.id = media.album_id
         JOIN library_artists AS artist ON artist.id = album.artist_id
         WHERE media.path = ?`,
      )
      .get(filePath);
    assert.deepEqual(stored, { track: 0, album: 0, artist: 0 });
  } finally {
    deleteIndexedFile(source, filePath);
    await rm(root, { recursive: true, force: true });
  }
});

test("scanMusicRoot derives stable fallback records when tags are missing", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "aurral-library-fallback-"));
  const source = `test-fallback-${process.pid}`;
  const filePaths: string[] = [];
  try {
    const names = ["02 Fallback Track", "2-03 - Bomb", "01-99 Luftballons", "02-22 Acacia Avenue"];
    for (const name of names) {
      filePaths.push(await createAudioFile(root, `Fallback Artist/Fallback Album/${name}.mp3`));
    }
    await scanMusicRoot({
      rootPath: root,
      source,
      metadataReader: async () => ({ common: {}, format: {} }),
    });
    const indexed = filePaths.map((filePath) =>
      db
        .prepare<
          unknown[],
          {
            artistName: Rows.LibraryArtistsRow["name"];
            albumTitle: Rows.LibraryAlbumsRow["title"];
            trackTitle: Rows.LibraryTracksRow["title"];
            disc: Rows.LibraryAlbumTracksRow["disc_number"];
            track: Rows.LibraryAlbumTracksRow["track_number"];
            available: Rows.LibraryMediaFilesRow["available"];
          }
        >(
          `SELECT artist.name AS artistName, album.title AS albumTitle,
        track.title AS trackTitle, album_track.disc_number AS disc, album_track.track_number AS track, media.available
       FROM library_media_files AS media
       JOIN library_tracks AS track ON track.id = media.track_id
       JOIN library_album_tracks AS album_track ON album_track.track_id = track.id
       JOIN library_albums AS album ON album.id = album_track.album_id
       JOIN library_artists AS artist ON artist.id = album.artist_id
       WHERE media.source = ? AND media.path = ?`,
        )
        .get(source, filePath),
    );

    assert.deepEqual(
      indexed,
      [
        ["Fallback Track", 1, 2],
        ["Bomb", 2, 3],
        ["99 Luftballons", 1, 1],
        ["22 Acacia Avenue", 1, 2],
      ].map(([trackTitle, disc, track]) => ({
        artistName: "Fallback Artist",
        albumTitle: "Fallback Album",
        trackTitle,
        disc,
        track,
        available: 1,
      })),
    );
  } finally {
    for (const filePath of filePaths) deleteIndexedFile(source, filePath);
    await rm(root, { recursive: true, force: true });
  }
});

test("upsertLibraryArtist promotes a name fallback when its MBID becomes known", () => {
  const name = `Identity Promotion ${process.pid} ${Date.now()}`;
  const mbid = "11111111-1111-4111-8111-111111111112";
  const fallback = upsertLibraryArtist({
    identityKey: buildFallbackIdentityKey("artist", name),
    name,
  });
  const album = upsertLibraryAlbum({
    identityKey: buildFallbackIdentityKey("album", fallback.identity_key, "Album"),
    artistId: fallback.id,
    title: "Album",
  });

  try {
    const resolved = upsertLibraryArtist({
      identityKey: `mbid:${mbid}`,
      mbid,
      name,
    });
    const fallbackAgain = upsertLibraryArtist({
      identityKey: buildFallbackIdentityKey("artist", name),
      name,
    });
    const artists = db
      .prepare<
        unknown[],
        { id: Rows.LibraryArtistsRow["id"]; mbid: Rows.LibraryArtistsRow["mbid"] }
      >("SELECT id, mbid FROM library_artists WHERE name = ?")
      .all(name);
    const linkedAlbum = db
      .prepare<unknown[], { artist_id: Rows.LibraryAlbumsRow["artist_id"] }>(
        "SELECT artist_id FROM library_albums WHERE id = ?",
      )
      .get(album.id);

    assert.deepEqual(artists, [{ id: resolved.id, mbid }]);
    assert.equal(resolved.id, fallback.id);
    assert.equal(fallbackAgain.id, resolved.id);
    assert.equal(requireValue(linkedAlbum).artist_id, resolved.id);
  } finally {
    db.prepare("DELETE FROM library_artists WHERE name = ?").run(name);
  }
});

test("upsertLibraryArtist repairs an existing fallback and MBID duplicate", () => {
  const name = `Identity Repair ${process.pid} ${Date.now()}`;
  const mbid = "11111111-1111-4111-8111-111111111113";
  const fallbackKey = buildFallbackIdentityKey("artist", name);
  const fallback = upsertLibraryArtist({
    identityKey: fallbackKey,
    name,
  });
  const album = upsertLibraryAlbum({
    identityKey: buildFallbackIdentityKey("album", fallback.identity_key, "Album"),
    artistId: fallback.id,
    title: "Album",
  });
  const timestamp = Date.now();
  const resolvedId = Number(
    db
      .prepare(
        `INSERT INTO library_artists
      (identity_key, mbid, name, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?)`,
      )
      .run(`mbid:${mbid}`, mbid, name, timestamp, timestamp).lastInsertRowid,
  );
  const userId = Number(
    db
      .prepare("INSERT INTO users (username, password_hash) VALUES (?, ?)")
      .run(`identity-repair-${process.pid}-${timestamp}`, "hash").lastInsertRowid,
  );
  db.prepare(
    `INSERT INTO subsonic_stars (user_id, entity_kind, entity_key, created_at)
     VALUES (?, 'artist', ?, ?)`,
  ).run(userId, fallbackKey, timestamp);

  try {
    const resolved = upsertLibraryArtist({ identityKey: `mbid:${mbid}`, mbid, name });
    const artists = db
      .prepare<
        unknown[],
        { id: Rows.LibraryArtistsRow["id"]; mbid: Rows.LibraryArtistsRow["mbid"] }
      >("SELECT id, mbid FROM library_artists WHERE name = ?")
      .all(name);
    const linkedAlbum = db
      .prepare<unknown[], { artist_id: Rows.LibraryAlbumsRow["artist_id"] }>(
        "SELECT artist_id FROM library_albums WHERE id = ?",
      )
      .get(album.id);
    const star = db
      .prepare<unknown[], { entity_key: Rows.SubsonicStarsRow["entity_key"] }>(
        "SELECT entity_key FROM subsonic_stars WHERE user_id = ? AND entity_kind = 'artist'",
      )
      .get(userId);

    assert.deepEqual(artists, [{ id: resolvedId, mbid }]);
    assert.equal(resolved.id, resolvedId);
    assert.equal(requireValue(linkedAlbum).artist_id, resolvedId);
    assert.equal(requireValue(star).entity_key, `mbid:${mbid}`);
  } finally {
    db.prepare("DELETE FROM users WHERE id = ?").run(userId);
    db.prepare("DELETE FROM library_artists WHERE name = ?").run(name);
  }
});

test("upsertLibraryArtist merges normalized name variants when the MBID row exists first", () => {
  const suffix = `${process.pid} ${Date.now()}`;
  const cases = [
    {
      canonicalName: `Volcano! ${suffix}`,
      fallbackName: `Volcano ${suffix}`,
      mbid: "11111111-1111-4111-8111-111111111114",
    },
    {
      canonicalName: `Marshmello;Lil Peep ${suffix}`,
      fallbackName: `Marshmello, Lil Peep ${suffix}`,
      mbid: "11111111-1111-4111-8111-111111111115",
    },
  ];

  try {
    for (const entry of cases) {
      const resolved = upsertLibraryArtist({
        identityKey: `mbid:${entry.mbid}`,
        mbid: entry.mbid,
        name: entry.canonicalName,
      });
      const fallback = upsertLibraryArtist({
        identityKey: buildFallbackIdentityKey("artist", entry.fallbackName),
        name: entry.fallbackName,
      });

      assert.equal(fallback.id, resolved.id);
    }

    assert.equal(
      requireValue(
        db
          .prepare<unknown[], { count: number }>(
            "SELECT COUNT(*) AS count FROM library_artists WHERE name LIKE ?",
          )
          .get(`%${suffix}`),
      ).count,
      cases.length,
    );
  } finally {
    db.prepare("DELETE FROM library_artists WHERE name LIKE ?").run(`%${suffix}`);
  }
});

test("a configured scan resolves untagged artists only on one unambiguous MusicBrainz match", async () => {
  const suffix = `${process.pid}${Date.now()}`;
  const names = {
    renamed: `Bravery${suffix}, The`,
    merged: `Pumpkins${suffix}`,
    ambiguous: `Nirvana${suffix}`,
    offline: `Offline${suffix}`,
  };
  const mbids = {
    renamed: "44444444-4444-4444-8444-444444444441",
    merged: "44444444-4444-4444-8444-444444444442",
    ambiguousOne: "44444444-4444-4444-8444-444444444443",
    ambiguousTwo: "44444444-4444-4444-8444-444444444444",
    offline: "44444444-4444-4444-8444-444444444445",
  };
  let offlineAvailable = false;
  const server = await createMockHttpServer((request, response) => {
    const url = new URL(requireValue(request.url), "http://mock");
    if (url.pathname.startsWith("/v1/artist/")) {
      response.setHeader("content-type", "application/json");
      response.end(JSON.stringify({ id: url.pathname.slice("/v1/artist/".length), albums: [] }));
      return;
    }
    const query = url.searchParams.get("q") ?? "";
    const results =
      {
        [names.renamed]: [{ id: mbids.renamed, name: `The Bravery${suffix}` }],
        [names.merged]: [
          { id: mbids.merged, name: `The Pumpkins${suffix}`, aliases: [names.merged] },
          { id: "44444444-4444-4444-8444-444444444449", name: `Pumpkins${suffix} Tribute` },
        ],
        [names.ambiguous]: [
          { id: mbids.ambiguousOne, name: names.ambiguous },
          { id: mbids.ambiguousTwo, name: names.ambiguous },
        ],
        [names.offline]: [{ id: mbids.offline, name: names.offline }],
      }[query] || [];
    if (query === names.offline && !offlineAvailable) {
      response.writeHead(500);
      response.end();
      return;
    }
    response.setHeader("content-type", "application/json");
    response.end(JSON.stringify({ artists: results }));
  });
  const originalSettings = dbOps.getSettings();
  dbOps.updateSettings({
    ...originalSettings,
    integrations: {
      ...originalSettings.integrations,
      metadata: {
        ...originalSettings.integrations.metadata,
        baseUrl: server.url,
      },
    },
  });
  clearMetadataProviderCaches();
  const root = await mkdtemp(path.join(tmpdir(), "aurral-unmatched-artists-"));
  const existing = upsertLibraryArtist({
    identityKey: `mbid:${mbids.merged}`,
    mbid: mbids.merged,
    name: `The Pumpkins${suffix}`,
  });
  const artistFor = (name: string) =>
    db
      .prepare<
        unknown[],
        {
          id: Rows.LibraryArtistsRow["id"];
          mbid: Rows.LibraryArtistsRow["mbid"];
          name: Rows.LibraryArtistsRow["name"];
        }
      >(
        `SELECT artist.id, artist.mbid, artist.name
     FROM library_albums AS album
     JOIN library_artists AS artist ON artist.id = album.artist_id
     WHERE album.title = ?`,
      )
      .get(`${name} Album`);

  try {
    for (const name of [names.renamed, names.merged, names.ambiguous]) {
      await createAudioFile(root, `${name}/${name} Album/01 Track.mp3`);
    }
    await scanConfiguredLibrary({ musicRoot: root, includeReadOnly: false });

    assert.deepEqual(
      {
        mbid: requireValue(artistFor(names.renamed)).mbid,
        name: requireValue(artistFor(names.renamed)).name,
      },
      { mbid: mbids.renamed, name: names.renamed },
    );
    assert.equal(requireValue(artistFor(names.merged)).id, existing.id);
    assert.equal(
      requireValue(
        db
          .prepare<unknown[], { count: number }>(
            "SELECT COUNT(*) AS count FROM library_artists WHERE name = ?",
          )
          .get(names.merged),
      ).count,
      0,
    );
    assert.equal(requireValue(artistFor(names.ambiguous)).mbid, null);

    await createAudioFile(root, `${names.offline}/${names.offline} Album/01 Track.mp3`);
    await scanConfiguredLibrary({ musicRoot: root, includeReadOnly: false });
    assert.equal(requireValue(artistFor(names.offline)).mbid, null);

    offlineAvailable = true;
    clearMetadataProviderCaches();
    await scanConfiguredLibrary({ musicRoot: root, includeReadOnly: false });
    assert.equal(requireValue(artistFor(names.offline)).mbid, mbids.offline);
  } finally {
    for (const filePath of getLibrarySnapshot().files.map((file) => file.path)) {
      if (filePath.startsWith(root)) deleteIndexedFile("aurral", filePath);
    }
    db.prepare("DELETE FROM library_artists WHERE name LIKE ?").run(`%${suffix}%`);
    db.prepare("DELETE FROM musicbrainz_artist_mbid_cache WHERE artist_name_key LIKE ?").run(
      `%${suffix}%`,
    );
    clearMetadataProviderCaches();
    dbOps.updateSettings(originalSettings);
    await server.close();
    await rm(root, { recursive: true, force: true });
  }
});

const uuid = (group: string, index: number) =>
  `${group}-0000-4000-8000-${String(index).padStart(12, "0")}`;

type TestRelease = {
  id: string;
  title?: string;
  titles: string[];
  perDisc?: number;
  recordings?: Record<string, string>;
  merged?: Record<string, string[]>;
};
type TestReleaseGroup = {
  title: string;
  artist: string;
  artistMbid: string;
  recordings: Record<string, string>;
  releases: TestRelease[];
  credits?: { id: string; name: string }[];
};

async function withReleaseGroups(
  releaseGroups: Record<string, TestReleaseGroup>,
  run: (state: { up: boolean; requests: string[] }) => Promise<void>,
  artists: Record<string, { name: string; albums: string[] }> = {},
) {
  const state = { up: true, requests: [] as string[] };
  const server = await createMockHttpServer((request, response) => {
    const pathname = new URL(requireValue(requireValue(request).url), "http://mock").pathname;
    const id = pathname.split("/").at(-1);
    assert.ok(id != null);
    state.requests.push(id);
    const group = releaseGroups[id];
    response.setHeader("content-type", "application/json");
    if (!state.up) {
      response.writeHead(500);
      response.end("{}");
      return;
    }
    if (pathname.startsWith("/v1/artist/")) {
      const artist = artists[id];
      response.end(
        JSON.stringify({
          id,
          name: artist?.name || "",
          sortName: artist?.name || "",
          albums: (artist?.albums || []).map((albumId) => ({
            id: albumId,
            title: releaseGroups[albumId]?.title || "",
            type: "Album",
            secondaryTypes: [],
          })),
          appearsOn: [],
          topTracks: [],
          similar: [],
        }),
      );
      return;
    }
    if (!group) {
      response.writeHead(404);
      response.end(JSON.stringify({ error: "not found" }));
      return;
    }
    response.end(
      JSON.stringify({
        id,
        title: group.title,
        artistId: group.artistMbid,
        artists: [{ id: group.artistMbid, name: group.artist }, ...(group.credits || [])],
        releases: group.releases.map(
          ({
            id: releaseId,
            title: releaseTitle,
            titles,
            perDisc = titles.length,
            recordings = group.recordings,
            merged = {},
          }) => ({
            id: releaseId,
            title: releaseTitle,
            status: "Official",
            tracks: titles.map((title, index) => ({
              id: `${releaseId}-${index}`,
              recordingId: recordings[title],
              oldRecordingIds: merged[title] || [],
              title,
              trackPosition: (index % perDisc) + 1,
              mediumNumber: Math.floor(index / perDisc) + 1,
            })),
          }),
        ),
      }),
    );
  });
  const originalSettings = dbOps.getSettings();
  dbOps.updateSettings({
    ...originalSettings,
    integrations: {
      ...originalSettings.integrations,
      metadata: {
        ...originalSettings.integrations.metadata,
        baseUrl: server.url,
      },
    },
  });
  clearMetadataProviderCaches();
  try {
    await run(state);
  } finally {
    clearMetadataProviderCaches();
    dbOps.updateSettings(originalSettings);
    await server.close();
  }
}

const albumListing = (title: string) =>
  db
    .prepare<unknown[], { title: Rows.LibraryTracksRow["title"]; have: number }>(
      `SELECT track.title,
     EXISTS (SELECT 1 FROM library_media_files AS media WHERE media.track_id = track.id
       AND media.available = 1 AND (media.album_id = link.album_id OR media.album_id IS NULL)) AS have
   FROM library_albums AS album
   JOIN library_album_tracks AS link ON link.album_id = album.id
   JOIN library_tracks AS track ON track.id = link.track_id
   WHERE album.title = ? ORDER BY link.disc_number, link.track_number`,
    )
    .all(title)
    .map(({ title: name, have }) => [name, have ? "have" : "missing"]);

function listedAlbum(
  artist: string,
  artistMbid: string,
  title: string,
  index: number,
  titles: string[],
  releases: TestRelease[] = [{ id: uuid("bbbbbbbb", index), titles }],
) {
  const recordings = Object.fromEntries(
    titles.map((name, position) => [name, uuid("cccccccc", index * 100 + position)]),
  );
  const releaseGroup = uuid("aaaaaaaa", index);
  return {
    releaseGroup,
    group: { title, artist, artistMbid, recordings, releases },
    file: (folder: string, name: string, release: string = releaseGroup) =>
      makeTrack(
        path.join(
          folder,
          artist,
          title,
          `${String(titles.indexOf(name) + 1).padStart(2, "0")} ${name}.flac`,
        ),
        {
          ARTIST: artist,
          ALBUMARTIST: artist,
          ALBUM: title,
          TITLE: name,
          TRACKNUMBER: titles.indexOf(name) + 1,
          MUSICBRAINZ_ALBUMARTISTID: artistMbid,
          MUSICBRAINZ_RELEASEGROUPID: releaseGroup,
          MUSICBRAINZ_ALBUMID: release,
          MUSICBRAINZ_TRACKID: requireFixture(recordings[name]),
        },
      ),
  };
}

test("a single-file scan lists only its album, while multi-file and full scans list every scanned album", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "aurral-scoped-track-list-"));
  const artist = `Scoped List ${process.pid}`;
  const artistMbid = uuid("dddddddd", 36);
  const first = listedAlbum(artist, artistMbid, `Scoped First ${process.pid}`, 360, ["One", "Two"]);
  const other = listedAlbum(artist, artistMbid, `Scoped Other ${process.pid}`, 361, [
    "Other One",
    "Other Two",
  ]);
  const firstFile = path.join(root, artist, first.group.title, "01 One.flac");
  const otherFile = path.join(root, artist, other.group.title, "01 Other One.flac");
  const markStale = (title: string) => {
    const updated = db
      .prepare<[string, string]>(
        "UPDATE library_albums SET metadata_json = json_set(metadata_json, '$.trackList.for', ?) WHERE title = ?",
      )
      .run(`stale-${title}`, title);
    assert.equal(updated.changes, 1);
  };
  const sortedRequests = (requests: string[]) => [...requests].sort();
  try {
    await first.file(root, "One");
    await other.file(root, "Other One");
    await withReleaseGroups(
      {
        [first.releaseGroup]: first.group,
        [other.releaseGroup]: other.group,
      },
      async (provider) => {
        await scanConfiguredLibrary({ musicRoot: root, includeReadOnly: false });
        clearMetadataProviderCaches();
        markStale(other.group.title);
        provider.requests.length = 0;

        const addedFile = await first.file(root, "Two");
        await scanConfiguredLibrary({
          musicRoot: root,
          includeReadOnly: false,
          changedPaths: [addedFile],
        });
        assert.deepEqual(sortedRequests(provider.requests), [first.releaseGroup]);
        assert.deepEqual(albumListing(first.group.title), [
          ["One", "have"],
          ["Two", "have"],
        ]);

        markStale(first.group.title);
        markStale(other.group.title);
        clearMetadataProviderCaches();
        provider.requests.length = 0;
        await scanConfiguredLibrary({
          musicRoot: root,
          includeReadOnly: false,
          changedPaths: [firstFile, otherFile],
        });
        assert.deepEqual(sortedRequests(provider.requests), [
          first.releaseGroup,
          other.releaseGroup,
        ]);

        markStale(first.group.title);
        markStale(other.group.title);
        clearMetadataProviderCaches();
        provider.requests.length = 0;
        await scanConfiguredLibrary({
          musicRoot: root,
          includeReadOnly: false,
          changedPaths: [path.dirname(firstFile)],
        });
        assert.deepEqual(sortedRequests(provider.requests), [first.releaseGroup]);

        markStale(first.group.title);
        markStale(other.group.title);
        clearMetadataProviderCaches();
        provider.requests.length = 0;
        await scanConfiguredLibrary({ musicRoot: root, includeReadOnly: false });
        assert.deepEqual(sortedRequests(provider.requests), [
          first.releaseGroup,
          other.releaseGroup,
        ]);

        await rm(addedFile);
        clearMetadataProviderCaches();
        provider.requests.length = 0;
        await scanConfiguredLibrary({
          musicRoot: root,
          includeReadOnly: false,
          changedPaths: [addedFile],
        });
        assert.deepEqual(sortedRequests(provider.requests), [first.releaseGroup]);
      },
    );
  } finally {
    removeArtistsNamed(artist);
    await rm(root, { recursive: true, force: true });
  }
});

test("a targeted folder scan completes the surviving album after a legacy duplicate merge", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "aurral-legacy-merge-scope-"));
  const artistName = `Legacy Merge ${process.pid}`;
  const artistMbid = uuid("dddddddd", 37);
  const title = `Legacy Merge Album ${process.pid}`;
  const listed = listedAlbum(artistName, artistMbid, title, 370, ["One", "Two"]);
  const releaseId = uuid("bbbbbbbb", 370);
  const recording = requireFixture(listed.group.recordings.One);
  try {
    const filePath = await listed.file(root, "One", releaseId);
    const fileStat = await stat(filePath);
    const artist = upsertLibraryArtist({
      identityKey: `mbid:${artistMbid}`,
      mbid: artistMbid,
      name: artistName,
      syncSearch: false,
    });
    const surviving = upsertLibraryAlbum({
      identityKey: `release-group:${listed.releaseGroup}`,
      mbid: releaseId,
      releaseGroupMbid: listed.releaseGroup,
      artistId: artist.id,
      title,
      albumArtist: artistName,
      syncSearch: false,
    });
    const duplicate = upsertLibraryAlbum({
      identityKey: `release-group:${releaseId}`,
      artistId: artist.id,
      title,
      albumArtist: artistName,
      syncSearch: false,
    });
    const track = upsertLibraryTrack({
      identityKey: `recording:${recording}`,
      mbid: recording,
      title: "One",
      artistName,
      syncSearch: false,
    });
    linkLibraryAlbumTrack({
      albumId: duplicate.id,
      trackId: track.id,
      discNumber: 1,
      trackNumber: 1,
      syncSearch: false,
    });
    upsertLibraryMediaFile({
      trackId: track.id,
      albumId: duplicate.id,
      source: "aurral",
      path: filePath,
      format: "flac",
      size: fileStat.size,
      mtimeMs: fileStat.mtimeMs,
      releaseTagged: true,
      available: true,
    });

    await withReleaseGroups({ [listed.releaseGroup]: listed.group }, async (provider) => {
      await scanConfiguredLibrary({
        musicRoot: root,
        includeReadOnly: false,
        changedPaths: [path.dirname(filePath)],
      });

      assert.deepEqual(provider.requests, [listed.releaseGroup]);
      assert.deepEqual(albumListing(title), [
        ["One", "have"],
        ["Two", "missing"],
      ]);
      const moved = db
        .prepare<[string], number>("SELECT album_id FROM library_media_files WHERE path = ?")
        .pluck()
        .get(filePath);
      assert.equal(moved, surviving.id);
    });
  } finally {
    removeArtistsNamed(artistName);
    await rm(root, { recursive: true, force: true });
  }
});

test("a targeted scan completes a merged survivor outside unrelated request paths only", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "aurral-merge-survivor-scope-"));
  const artistName = `Merge Survivor ${process.pid}`;
  const artistMbid = uuid("dddddddd", 40);
  const title = `Merge Survivor Album ${process.pid}`;
  const listed = listedAlbum(artistName, artistMbid, title, 400, ["One", "Two"]);
  const releaseId = uuid("bbbbbbbb", 400);
  const recording = requireFixture(listed.group.recordings.One);
  const unrelated = listedAlbum(
    `Untouched Merge Scope ${process.pid}`,
    uuid("dddddddd", 41),
    `Untouched Merge Album ${process.pid}`,
    401,
    ["Other"],
  );
  const inputFolder = path.join(root, "input");
  try {
    await mkdir(inputFolder, { recursive: true });
    const filePath = await listed.file(root, "One", releaseId);
    const fileStat = await stat(filePath);
    const artist = upsertLibraryArtist({
      identityKey: `mbid:${artistMbid}`,
      mbid: artistMbid,
      name: artistName,
      syncSearch: false,
    });
    upsertLibraryAlbum({
      identityKey: `release-group:${listed.releaseGroup}`,
      mbid: releaseId,
      releaseGroupMbid: listed.releaseGroup,
      artistId: artist.id,
      title,
      albumArtist: artistName,
      syncSearch: false,
    });
    const duplicate = upsertLibraryAlbum({
      identityKey: `release-group:${releaseId}`,
      artistId: artist.id,
      title,
      albumArtist: artistName,
      syncSearch: false,
    });
    const track = upsertLibraryTrack({
      identityKey: `recording:${recording}`,
      mbid: recording,
      title: "One",
      artistName,
      syncSearch: false,
    });
    linkLibraryAlbumTrack({
      albumId: duplicate.id,
      trackId: track.id,
      discNumber: 1,
      trackNumber: 1,
      syncSearch: false,
    });
    upsertLibraryMediaFile({
      trackId: track.id,
      albumId: duplicate.id,
      source: "aurral",
      path: filePath,
      format: "flac",
      size: fileStat.size,
      mtimeMs: fileStat.mtimeMs,
      releaseTagged: true,
      available: true,
    });
    const unrelatedArtist = upsertLibraryArtist({
      identityKey: `mbid:${unrelated.group.artistMbid}`,
      mbid: unrelated.group.artistMbid,
      name: unrelated.group.artist,
      syncSearch: false,
    });
    upsertLibraryAlbum({
      identityKey: `release-group:${unrelated.releaseGroup}`,
      releaseGroupMbid: unrelated.releaseGroup,
      artistId: unrelatedArtist.id,
      title: unrelated.group.title,
      albumArtist: unrelated.group.artist,
      syncSearch: false,
    });

    await withReleaseGroups(
      {
        [listed.releaseGroup]: listed.group,
        [unrelated.releaseGroup]: unrelated.group,
      },
      async (provider) => {
        await scanConfiguredLibrary({
          musicRoot: root,
          includeReadOnly: false,
          changedPaths: [inputFolder],
        });

        assert.deepEqual(provider.requests, [listed.releaseGroup]);
        assert.deepEqual(albumListing(title), [
          ["One", "have"],
          ["Two", "missing"],
        ]);
        assert.deepEqual(albumListing(unrelated.group.title), []);
      },
    );
  } finally {
    removeArtistsNamed(artistName);
    removeArtistsNamed(unrelated.group.artist);
    await rm(root, { recursive: true, force: true });
  }
});

test("a targeted scan relists a post-completion reconciliation survivor whose edition changed", async () => {
  const scanRoot = await mkdtemp(path.join(tmpdir(), "aurral-reconcile-edition-scan-"));
  const root = await mkdtemp(path.join(tmpdir(), "aurral-reconcile-edition-scope-"));
  const artistName = `Reconcile Edition ${process.pid}`;
  const artistMbid = uuid("dddddddd", 42);
  const title = `Reconcile Edition Album ${process.pid}`;
  const trigger = listedAlbum(
    artistName,
    artistMbid,
    `Reconcile Edition Trigger ${process.pid}`,
    420,
    ["Trigger"],
  );
  const trackNames = ["One", "Two", "Three", "Four", "Five"];
  const standardRelease = { id: uuid("bbbbbbbb", 421), titles: ["One", "Two"] };
  const deluxeRelease = { id: uuid("bbbbbbbb", 422), titles: trackNames };
  const edition = listedAlbum(artistName, artistMbid, title, 421, trackNames, [
    standardRelease,
    deluxeRelease,
  ]);
  const unrelated = listedAlbum(
    `Unrelated Reconcile Edition ${process.pid}`,
    uuid("dddddddd", 43),
    `Unrelated Reconcile Edition Album ${process.pid}`,
    423,
    ["Other"],
  );
  const inputFolder = path.join(root, "input");
  const outsideFolder = path.join(root, "outside-input");
  const releaseObject = ({ id, titles }: { id: string; titles: string[] }) => ({
    id,
    title,
    tracks: titles.map((trackTitle, index) => ({
      id: `${id}-${index}`,
      recordingId: edition.group.recordings[trackTitle],
      title: trackTitle,
      trackPosition: index + 1,
      mediumNumber: 1,
    })),
  });
  const currentBasis = (albumId: number) => {
    const songs = db
      .prepare<[number], { path: string; mtimeMs: number | null }>(
        `SELECT DISTINCT media.path, media.mtime_ms AS mtimeMs
         FROM library_album_tracks AS link
         JOIN library_tracks AS track ON track.id = link.track_id
         JOIN library_media_files AS media ON media.track_id = track.id
           AND (media.album_id = link.album_id OR media.album_id IS NULL)
         WHERE link.album_id = ?
         ORDER BY media.path`,
      )
      .all(albumId);
    return createHash("sha1")
      .update(JSON.stringify(songs.map((file) => [file.path, file.mtimeMs])))
      .digest("hex");
  };
  try {
    await mkdir(inputFolder, { recursive: true });
    await mkdir(outsideFolder, { recursive: true });
    const triggerFile = await trigger.file(inputFolder, "Trigger");
    const oneFile = await edition.file(outsideFolder, "One", standardRelease.id);
    const threeFile = await edition.file(outsideFolder, "Three", deluxeRelease.id);
    const fourFile = await edition.file(outsideFolder, "Four", deluxeRelease.id);
    const artist = upsertLibraryArtist({
      identityKey: `mbid:${artistMbid}`,
      mbid: artistMbid,
      name: artistName,
      syncSearch: false,
    });
    const seedFile = async (
      albumId: number,
      name: string,
      position: number,
      filePath: string,
      recording = edition.group.recordings[name],
    ) => {
      const track = upsertLibraryTrack({
        identityKey: `recording:${recording}`,
        mbid: recording,
        title: name,
        artistName,
        syncSearch: false,
      });
      linkLibraryAlbumTrack({
        albumId,
        trackId: track.id,
        discNumber: 1,
        trackNumber: position,
        syncSearch: false,
      });
      const fileStat = await stat(filePath);
      upsertLibraryMediaFile({
        trackId: track.id,
        albumId,
        source: "aurral",
        path: filePath,
        format: "flac",
        size: fileStat.size,
        mtimeMs: fileStat.mtimeMs,
        releaseTagged: true,
        available: true,
      });
    };
    const scoped = upsertLibraryAlbum({
      identityKey: `release-group:${trigger.releaseGroup}`,
      mbid: requireFixture(trigger.group.releases[0]).id,
      releaseGroupMbid: trigger.releaseGroup,
      artistId: artist.id,
      title: trigger.group.title,
      albumArtist: artistName,
      syncSearch: false,
    });
    await seedFile(scoped.id, "Trigger", 1, triggerFile, trigger.group.recordings.Trigger);
    const survivor = upsertLibraryAlbum({
      identityKey: `release-group:${edition.releaseGroup}`,
      mbid: standardRelease.id,
      releaseGroupMbid: edition.releaseGroup,
      artistId: artist.id,
      title,
      albumArtist: artistName,
      syncSearch: false,
    });
    await seedFile(survivor.id, "One", 1, oneFile);
    storeLibraryAlbumTrackList(survivor.id, {
      release: releaseObject(standardRelease) as never,
      basis: currentBasis(survivor.id),
    });
    const folded = upsertLibraryAlbum({
      identityKey: `name:reconcile-edition-folded-${process.pid}`,
      mbid: deluxeRelease.id,
      releaseGroupMbid: edition.releaseGroup,
      artistId: artist.id,
      title,
      albumArtist: artistName,
      syncSearch: false,
    });
    await seedFile(folded.id, "Three", 3, threeFile);
    await seedFile(folded.id, "Four", 4, fourFile);
    storeLibraryAlbumTrackList(folded.id, {
      release: releaseObject(deluxeRelease) as never,
      basis: currentBasis(folded.id),
    });
    const unrelatedArtist = upsertLibraryArtist({
      identityKey: `mbid:${unrelated.group.artistMbid}`,
      mbid: unrelated.group.artistMbid,
      name: unrelated.group.artist,
      syncSearch: false,
    });
    const unrelatedAlbum = upsertLibraryAlbum({
      identityKey: `release-group:${unrelated.releaseGroup}`,
      releaseGroupMbid: unrelated.releaseGroup,
      artistId: unrelatedArtist.id,
      title: unrelated.group.title,
      albumArtist: unrelated.group.artist,
      syncSearch: false,
    });
    assert.ok(unrelatedAlbum.id > 0);

    await withReleaseGroups(
      {
        [trigger.releaseGroup]: trigger.group,
        [edition.releaseGroup]: edition.group,
        [unrelated.releaseGroup]: unrelated.group,
      },
      async (provider) => {
        await scanConfiguredLibrary({
          musicRoot: scanRoot,
          includeReadOnly: false,
          changedPaths: [inputFolder],
        });

        assert.deepEqual(
          [...new Set(provider.requests)].sort(),
          [edition.releaseGroup, trigger.releaseGroup].sort(),
        );
        assert.equal(
          db
            .prepare<[number], string>(
              "SELECT json_extract(metadata_json, '$.trackList.release') FROM library_albums WHERE id = ?",
            )
            .pluck()
            .get(survivor.id),
          deluxeRelease.id,
        );
        assert.deepEqual(albumListing(title), [
          ["One", "have"],
          ["Two", "missing"],
          ["Three", "have"],
          ["Four", "have"],
          ["Five", "missing"],
        ]);

        db.prepare<[number, string]>(
          "UPDATE library_media_files SET mtime_ms = mtime_ms + 1000, updated_at = ? WHERE path = ?",
        ).run(Date.now(), triggerFile);
        clearMetadataProviderCaches();
        provider.requests.length = 0;
        await scanConfiguredLibrary({
          musicRoot: scanRoot,
          includeReadOnly: false,
          changedPaths: [inputFolder],
        });
        assert.deepEqual(provider.requests, [trigger.releaseGroup]);
        assert.deepEqual(albumListing(title), [
          ["One", "have"],
          ["Two", "missing"],
          ["Three", "have"],
          ["Four", "have"],
          ["Five", "missing"],
        ]);
      },
    );
  } finally {
    removeArtistsNamed(artistName);
    removeArtistsNamed(unrelated.group.artist);
    await rm(scanRoot, { recursive: true, force: true });
    await rm(root, { recursive: true, force: true });
  }
});

test("a bounded survivor refresh folds name-keyed bonus files into their release rows", async () => {
  const scanRoot = await mkdtemp(path.join(tmpdir(), "aurral-namekey-scan-"));
  const root = await mkdtemp(path.join(tmpdir(), "aurral-namekey-media-"));
  const artistName = `Namekey Bonus ${process.pid}`;
  const artistMbid = uuid("dddddddd", 44);
  const title = `Namekey Bonus Album ${process.pid}`;
  const trigger = listedAlbum(artistName, artistMbid, `Namekey Trigger ${process.pid}`, 440, [
    "Trigger",
  ]);
  const trackNames = ["One", "Two", "Three", "Four", "Five"];
  const standardRelease = { id: uuid("bbbbbbbb", 441), titles: ["One", "Two"] };
  const deluxeRelease = { id: uuid("bbbbbbbb", 442), titles: trackNames };
  const edition = listedAlbum(artistName, artistMbid, title, 441, trackNames, [
    standardRelease,
    deluxeRelease,
  ]);
  const unrelated = listedAlbum(
    `Unrelated Namekey ${process.pid}`,
    uuid("dddddddd", 45),
    `Unrelated Namekey Album ${process.pid}`,
    443,
    ["Other"],
  );
  const inputFolder = path.join(root, "input");
  const outsideFolder = path.join(root, "outside-input");
  const releaseObject = ({ id, titles }: { id: string; titles: string[] }) => ({
    id,
    title,
    tracks: titles.map((trackTitle, index) => ({
      id: `${id}-${index}`,
      recordingId: edition.group.recordings[trackTitle],
      title: trackTitle,
      trackPosition: index + 1,
      mediumNumber: 1,
    })),
  });
  const currentBasis = (albumId: number) => {
    const songs = db
      .prepare<[number], { path: string; mtimeMs: number | null }>(
        `SELECT DISTINCT media.path, media.mtime_ms AS mtimeMs
         FROM library_album_tracks AS link
         JOIN library_tracks AS track ON track.id = link.track_id
         JOIN library_media_files AS media ON media.track_id = track.id
           AND (media.album_id = link.album_id OR media.album_id IS NULL)
         WHERE link.album_id = ?
         ORDER BY media.path`,
      )
      .all(albumId);
    return createHash("sha1")
      .update(JSON.stringify(songs.map((file) => [file.path, file.mtimeMs])))
      .digest("hex");
  };
  try {
    await mkdir(inputFolder, { recursive: true });
    await mkdir(outsideFolder, { recursive: true });
    const triggerFile = await trigger.file(inputFolder, "Trigger");
    const oneFile = await edition.file(outsideFolder, "One", standardRelease.id);
    const localFile = (name: string, position: number) =>
      makeTrack(path.join(outsideFolder, `${String(position).padStart(2, "0")} ${name}.flac`), {
        ARTIST: artistName,
        ALBUMARTIST: artistName,
        ALBUM: title,
        TITLE: name,
        TRACKNUMBER: position,
        MUSICBRAINZ_ALBUMARTISTID: artistMbid,
      });
    const threeFile = await localFile("Three", 3);
    const fourFile = await localFile("Four", 4);
    const artist = upsertLibraryArtist({
      identityKey: `mbid:${artistMbid}`,
      mbid: artistMbid,
      name: artistName,
      syncSearch: false,
    });
    const seedFile = async (
      albumId: number,
      name: string,
      position: number,
      filePath: string,
      recording: string | null,
      identityKey?: string | null,
    ) => {
      const track = upsertLibraryTrack({
        identityKey: identityKey || `recording:${recording}`,
        mbid: recording,
        title: name,
        artistName,
        syncSearch: false,
      });
      linkLibraryAlbumTrack({
        albumId,
        trackId: track.id,
        discNumber: 1,
        trackNumber: position,
        syncSearch: false,
      });
      const fileStat = await stat(filePath);
      upsertLibraryMediaFile({
        trackId: track.id,
        albumId,
        source: "aurral",
        path: filePath,
        format: "flac",
        size: fileStat.size,
        mtimeMs: fileStat.mtimeMs,
        releaseTagged: Boolean(recording),
        available: true,
      });
    };
    const scoped = upsertLibraryAlbum({
      identityKey: `release-group:${trigger.releaseGroup}`,
      mbid: requireFixture(trigger.group.releases[0]).id,
      releaseGroupMbid: trigger.releaseGroup,
      artistId: artist.id,
      title: trigger.group.title,
      albumArtist: artistName,
      syncSearch: false,
    });
    await seedFile(
      scoped.id,
      "Trigger",
      1,
      triggerFile,
      requireFixture(trigger.group.recordings.Trigger),
    );
    const survivor = upsertLibraryAlbum({
      identityKey: `release-group:${edition.releaseGroup}`,
      mbid: standardRelease.id,
      releaseGroupMbid: edition.releaseGroup,
      artistId: artist.id,
      title,
      albumArtist: artistName,
      syncSearch: false,
    });
    await seedFile(survivor.id, "One", 1, oneFile, requireFixture(edition.group.recordings.One));
    storeLibraryAlbumTrackList(survivor.id, {
      release: releaseObject(standardRelease) as never,
      basis: currentBasis(survivor.id),
    });
    const localAlbumKey = buildFallbackIdentityKey("album", `mbid:${artistMbid}`, title);
    const folded = upsertLibraryAlbum({
      identityKey: localAlbumKey,
      mbid: deluxeRelease.id,
      releaseGroupMbid: edition.releaseGroup,
      artistId: artist.id,
      title,
      albumArtist: artistName,
      syncSearch: false,
    });
    await seedFile(
      folded.id,
      "Three",
      3,
      threeFile,
      null,
      buildFallbackIdentityKey("track", localAlbumKey, 1, 3, "Three"),
    );
    await seedFile(
      folded.id,
      "Four",
      4,
      fourFile,
      null,
      buildFallbackIdentityKey("track", localAlbumKey, 1, 4, "Four"),
    );
    const unrelatedArtist = upsertLibraryArtist({
      identityKey: `mbid:${unrelated.group.artistMbid}`,
      mbid: unrelated.group.artistMbid,
      name: unrelated.group.artist,
      syncSearch: false,
    });
    upsertLibraryAlbum({
      identityKey: `release-group:${unrelated.releaseGroup}`,
      releaseGroupMbid: unrelated.releaseGroup,
      artistId: unrelatedArtist.id,
      title: unrelated.group.title,
      albumArtist: unrelated.group.artist,
      syncSearch: false,
    });

    await withReleaseGroups(
      {
        [trigger.releaseGroup]: trigger.group,
        [edition.releaseGroup]: edition.group,
        [unrelated.releaseGroup]: unrelated.group,
      },
      async (provider) => {
        await scanConfiguredLibrary({
          musicRoot: scanRoot,
          includeReadOnly: false,
          changedPaths: [inputFolder],
        });

        assert.deepEqual(
          [...new Set(provider.requests)].sort(),
          [edition.releaseGroup, trigger.releaseGroup].sort(),
        );
        assert.equal(
          db
            .prepare<[number], string>(
              "SELECT json_extract(metadata_json, '$.trackList.release') FROM library_albums WHERE id = ?",
            )
            .pluck()
            .get(survivor.id),
          deluxeRelease.id,
        );
        assert.deepEqual(albumListing(title), [
          ["One", "have"],
          ["Two", "missing"],
          ["Three", "have"],
          ["Four", "have"],
          ["Five", "missing"],
        ]);
        assert.equal(
          db
            .prepare<[number], number>(
              `SELECT COUNT(*) FROM (
                 SELECT link.disc_number, link.track_number
                 FROM library_album_tracks AS link
                 WHERE link.album_id = ?
                 GROUP BY link.disc_number, link.track_number
                 HAVING COUNT(*) > 1
               )`,
            )
            .pluck()
            .get(survivor.id),
          0,
        );
      },
    );
  } finally {
    removeArtistsNamed(artistName);
    removeArtistsNamed(unrelated.group.artist);
    await rm(scanRoot, { recursive: true, force: true });
    await rm(root, { recursive: true, force: true });
  }
});

test("a targeted scan completes an album newly matched outside its paths without listing unrelated albums", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "aurral-newly-matched-scope-"));
  const artistName = `Newly Matched ${process.pid}`;
  const artistMbid = uuid("dddddddd", 38);
  const title = `Newly Matched Album ${process.pid}`;
  const listed = listedAlbum(artistName, artistMbid, title, 380, ["One", "Two"]);
  const recording = requireFixture(listed.group.recordings.One);
  const unrelated = listedAlbum(
    `Unrelated Scope ${process.pid}`,
    uuid("dddddddd", 39),
    `Unrelated Scope Album ${process.pid}`,
    381,
    ["Other"],
  );
  const inputFolder = path.join(root, "input");
  const outsideFile = path.join(root, "outside", "01 One.flac");
  try {
    await mkdir(inputFolder, { recursive: true });
    await makeTrack(outsideFile, {
      ARTIST: artistName,
      ALBUMARTIST: artistName,
      ALBUM: title,
      TITLE: "One",
      TRACKNUMBER: 1,
    });
    const fileStat = await stat(outsideFile);
    const artist = upsertLibraryArtist({
      identityKey: `mbid:${artistMbid}`,
      mbid: artistMbid,
      name: artistName,
      syncSearch: false,
    });
    const albumKey = buildFallbackIdentityKey("album", `mbid:${artistMbid}`, title);
    const album = upsertLibraryAlbum({
      identityKey: albumKey,
      artistId: artist.id,
      title,
      albumArtist: artistName,
      syncSearch: false,
    });
    const track = upsertLibraryTrack({
      identityKey: `recording:${recording}`,
      mbid: recording,
      title: "One",
      artistName,
      syncSearch: false,
    });
    linkLibraryAlbumTrack({
      albumId: album.id,
      trackId: track.id,
      discNumber: 1,
      trackNumber: 1,
      syncSearch: false,
    });
    upsertLibraryMediaFile({
      trackId: track.id,
      albumId: album.id,
      source: "aurral",
      path: outsideFile,
      format: "flac",
      size: fileStat.size,
      mtimeMs: fileStat.mtimeMs,
      available: true,
    });
    const unrelatedArtist = upsertLibraryArtist({
      identityKey: `mbid:${unrelated.group.artistMbid}`,
      mbid: unrelated.group.artistMbid,
      name: unrelated.group.artist,
      syncSearch: false,
    });
    upsertLibraryAlbum({
      identityKey: `release-group:${unrelated.releaseGroup}`,
      releaseGroupMbid: unrelated.releaseGroup,
      artistId: unrelatedArtist.id,
      title: unrelated.group.title,
      albumArtist: unrelated.group.artist,
      syncSearch: false,
    });

    await withReleaseGroups(
      {
        [listed.releaseGroup]: listed.group,
        [unrelated.releaseGroup]: unrelated.group,
      },
      async (provider) => {
        await scanConfiguredLibrary({
          musicRoot: root,
          includeReadOnly: false,
          changedPaths: [inputFolder],
        });

        assert.equal(
          db
            .prepare<[string], string | null>(
              "SELECT release_group_mbid FROM library_albums WHERE title = ?",
            )
            .pluck()
            .get(title),
          listed.releaseGroup,
        );
        assert.deepEqual(albumListing(title), [
          ["One", "have"],
          ["Two", "missing"],
        ]);
        assert.deepEqual(albumListing(unrelated.group.title), []);
        assert.equal(provider.requests.includes(unrelated.releaseGroup), false);
      },
      { [artistMbid]: { name: artistName, albums: [listed.releaseGroup] } },
    );
  } finally {
    removeArtistsNamed(artistName);
    removeArtistsNamed(unrelated.group.artist);
    await rm(root, { recursive: true, force: true });
  }
});

test("an album lists every track of the edition its files come from, including the ones it is missing, whatever edition a file is tagged with", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "aurral-track-list-"));
  const artist = `Track List ${process.pid}`;
  const artistMbid = uuid("dddddddd", 1);
  const deluxe = uuid("eeeeeeee", 1);
  const album = listedAlbum(
    artist,
    artistMbid,
    "Deluxe",
    1,
    ["One", "Two", "Three", "Bonus"],
    [
      { id: uuid("eeeeeeee", 2), titles: ["One", "Two", "Three"] },
      { id: uuid("eeeeeeee", 3), titles: ["One", "Two", "Three"] },
      { id: deluxe, titles: ["One", "Two", "Three", "Bonus"] },
    ],
  );
  const scan = () => scanConfiguredLibrary({ musicRoot: root, includeReadOnly: false });
  try {
    await album.file(root, "One", deluxe);
    const two = await makeTrack(path.join(root, artist, "Deluxe", "02 Two.flac"), {
      ARTIST: artist,
      ALBUMARTIST: artist,
      ALBUM: "Deluxe",
      TITLE: "Two",
      TRACKNUMBER: 2,
    });
    const hidden = await makeTrack(path.join(root, artist, "Deluxe", "05 Hidden.flac"), {
      ARTIST: artist,
      ALBUMARTIST: artist,
      ALBUM: "Deluxe",
      TITLE: "Hidden",
      TRACKNUMBER: 5,
    });
    await makeTrack(path.join(root, artist, "Bonus Single", "01 Bonus.flac"), {
      ARTIST: artist,
      ALBUMARTIST: artist,
      ALBUM: "Bonus Single",
      TITLE: "Bonus (Radio Edit)",
      TRACKNUMBER: 1,
      MUSICBRAINZ_TRACKID: requireFixture(album.group.recordings.Bonus),
    });
    await withReleaseGroups({ [album.releaseGroup]: album.group }, async (provider) => {
      provider.up = false;
      await scan();
      assert.deepEqual(albumListing("Deluxe"), [
        ["One", "have"],
        ["Two", "have"],
        ["Hidden", "have"],
      ]);

      provider.up = true;
      await scan();
      const listed = [
        ["One", "have"],
        ["Two", "have"],
        ["Three", "missing"],
        ["Hidden", "have"],
      ];
      assert.deepEqual(albumListing("Deluxe"), listed);
      assert.deepEqual(albumListing("Bonus Single"), [["Bonus (Radio Edit)", "have"]]);
      const page = getLibraryPage({ kind: "albums", page: 1, pageSize: 10, query: "Deluxe" });
      assert.deepEqual([page.items[0]?.availableTrackCount, page.items[0]?.trackCount], [3, 4]);

      const modified = getLibraryIndexLastModified();
      await scan();
      assert.deepEqual(albumListing("Deluxe"), listed);
      assert.equal(getLibraryIndexLastModified(), modified);

      await rm(two);
      await rm(hidden);
      await scan();
      assert.deepEqual(albumListing("Deluxe"), [
        ["One", "have"],
        ["Two", "missing"],
        ["Three", "missing"],
      ]);
    });
  } finally {
    removeArtistsNamed(artist);
    await rm(root, { recursive: true, force: true });
  }
});

test("a release that lists a song twice lists it at both places, and a file numbered apart from the release is listed once", async (t: import("vite-plus/test").TestContext) => {
  const root = await mkdtemp(path.join(tmpdir(), "aurral-track-list-twice-"));
  const artist = `Twice List ${process.pid}`;
  const twice = listedAlbum(artist, uuid("dddddddd", 5), `Twice ${process.pid}`, 50, [
    "Intro",
    "Song",
    "Intro",
  ]);
  const numbered = listedAlbum(artist, uuid("dddddddd", 5), `Numbered ${process.pid}`, 51, [
    "First",
    "Second",
  ]);
  t.onTestFinished(async () => {
    removeArtistsNamed(artist);
    await rm(root, { recursive: true, force: true });
  });
  await makeTrack(path.join(root, artist, `Twice ${process.pid}`, "03 Intro.flac"), {
    ARTIST: artist,
    ALBUMARTIST: artist,
    ALBUM: `Twice ${process.pid}`,
    TITLE: "Intro",
    TRACKNUMBER: 3,
    MUSICBRAINZ_ALBUMARTISTID: uuid("dddddddd", 5),
    MUSICBRAINZ_RELEASEGROUPID: twice.releaseGroup,
    MUSICBRAINZ_ALBUMID: uuid("bbbbbbbb", 50),
    MUSICBRAINZ_TRACKID: requireFixture(twice.group.recordings.Intro),
  });
  await makeTrack(path.join(root, artist, `Numbered ${process.pid}`, "04 First.flac"), {
    ARTIST: artist,
    ALBUMARTIST: artist,
    ALBUM: `Numbered ${process.pid}`,
    TITLE: "First",
    TRACKNUMBER: 4,
    MUSICBRAINZ_ALBUMARTISTID: uuid("dddddddd", 5),
    MUSICBRAINZ_RELEASEGROUPID: numbered.releaseGroup,
    MUSICBRAINZ_ALBUMID: uuid("bbbbbbbb", 51),
    MUSICBRAINZ_TRACKID: requireFixture(numbered.group.recordings.First),
  });
  await withReleaseGroups(
    { [twice.releaseGroup]: twice.group, [numbered.releaseGroup]: numbered.group },
    async () => {
      await scanConfiguredLibrary({ musicRoot: root, includeReadOnly: false });

      assert.deepEqual(albumListing(`Twice ${process.pid}`), [
        ["Intro", "have"],
        ["Song", "missing"],
        ["Intro", "have"],
      ]);
      assert.deepEqual(albumListing(`Numbered ${process.pid}`), [
        ["Second", "missing"],
        ["First", "have"],
      ]);
    },
  );
});

test("a song an album keeps after its untagged file is gone is listed once", async (t: import("vite-plus/test").TestContext) => {
  const downloads = await mkdtemp(path.join(tmpdir(), "aurral-track-list-kept-downloads-"));
  const artist = `Kept List ${process.pid}`;
  const title = `Kept ${process.pid}`;
  const album = listedAlbum(artist, uuid("dddddddd", 4), title, 40, ["One", "Two", "Three"]);
  t.onTestFinished(async () => {
    removeArtistsNamed(artist);
    await rm(downloads, { recursive: true, force: true });
  });
  await album.file(downloads, "One", uuid("bbbbbbbb", 40));
  const two = await makeTrack(path.join(downloads, artist, title, "02 Two.flac"), {
    ARTIST: artist,
    ALBUMARTIST: artist,
    ALBUM: title,
    TITLE: "Two",
    TRACKNUMBER: 2,
  });
  const scan = () => scanConfiguredLibrary({ musicRoot: downloads });
  await withReleaseGroups({ [album.releaseGroup]: album.group }, async (provider) => {
    provider.up = false;
    await scan();
    setLibraryManagement({
      entityKind: "album",
      entityId: db
        .prepare<[string], number>("SELECT id FROM library_albums WHERE title = ?")
        .pluck()
        .get(title),
      monitorMode: "monitored",
    });
    await rm(two);
    await scan();
    assert.deepEqual(albumListing(title), [
      ["One", "have"],
      ["Two", "missing"],
    ]);

    provider.up = true;
    await scan();
    assert.deepEqual(albumListing(title), [
      ["One", "have"],
      ["Two", "missing"],
      ["Three", "missing"],
    ]);
  });
});

test("an untagged download takes its job's release on a rescan and keeps its track list", async (t: import("vite-plus/test").TestContext) => {
  const downloads = await mkdtemp(path.join(tmpdir(), "aurral-job-release-"));
  const artist = `Job Release ${process.pid}`;
  const title = `Job Release Album ${process.pid}`;
  const album = listedAlbum(artist, uuid("dddddddd", 5), title, 50, ["One"]);
  const release = uuid("bbbbbbbb", 50);
  const filePath = await makeTrack(path.join(downloads, artist, title, "01 One.flac"), {
    ARTIST: artist,
    ALBUMARTIST: artist,
    ALBUM: title,
    TITLE: "One",
    TRACKNUMBER: 1,
  });
  const job = requireValue(
    downloadTracker.ensureLibraryTrackJob(
      { artistName: artist, trackName: "One", albumName: title, albumMbid: album.releaseGroup },
      filePath,
    ),
  );
  t.onTestFinished(async () => {
    downloadTracker.removeJob(job.id);
    removeArtistsNamed(artist);
    await rm(downloads, { recursive: true, force: true });
  });
  const albumIds = () =>
    db
      .prepare<[string], Pick<Rows.LibraryAlbumsRow, "mbid" | "release_group_mbid">>(
        "SELECT mbid, release_group_mbid FROM library_albums WHERE title = ?",
      )
      .get(title);
  await withReleaseGroups({ [album.releaseGroup]: album.group }, async (provider) => {
    await scanConfiguredLibrary({ musicRoot: downloads, includeReadOnly: false });
    assert.deepEqual(albumIds(), { mbid: null, release_group_mbid: album.releaseGroup });
    const groupLookups = () => provider.requests.filter((id) => id === album.releaseGroup).length;
    assert.equal(groupLookups(), 1);

    downloadTracker.updateMetadata(job.id, { releaseMbid: release });
    clearMetadataProviderCaches();
    await scanConfiguredLibrary({ musicRoot: downloads, includeReadOnly: false, force: true });

    assert.deepEqual(albumIds(), { mbid: release, release_group_mbid: album.releaseGroup });
    assert.equal(groupLookups(), 1);
  });
});

test("an album lists the edition its files come from: a bonus track of another edition leaves it standard, and that edition's bonus tracks make it that edition until they go, listing again by new rules only from cached metadata", async (t: import("vite-plus/test").TestContext) => {
  const root = await mkdtemp(path.join(tmpdir(), "aurral-track-list-edition-"));
  const artist = `Edition List ${process.pid}`;
  const title = `Edition ${process.pid}`;
  const standard = ["One", "Two", "Three"];
  const deluxe = [...standard, "Bonus", "Extra"];
  const album = listedAlbum(
    artist,
    uuid("dddddddd", 6),
    title,
    60,
    [...deluxe, "Live"],
    [
      { id: uuid("bbbbbbbb", 63), titles: ["One"] },
      { id: uuid("bbbbbbbb", 60), titles: standard },
      { id: uuid("bbbbbbbb", 64), titles: [...deluxe, "Live"] },
      { id: uuid("bbbbbbbb", 61), titles: standard },
      { id: uuid("bbbbbbbb", 62), title: `${title} (Deluxe)`, titles: deluxe },
    ],
  );
  t.onTestFinished(async () => {
    removeArtistsNamed(artist);
    await rm(root, { recursive: true, force: true });
  });
  const scan = () => scanConfiguredLibrary({ musicRoot: root, includeReadOnly: false });
  await withReleaseGroups({ [album.releaseGroup]: album.group }, async (provider) => {
    await album.file(root, "One");
    await scan();
    assert.deepEqual(albumListing(title), [
      ["One", "have"],
      ["Two", "missing"],
      ["Three", "missing"],
    ]);

    await Promise.all(["Two", "Three"].map((name) => album.file(root, name)));
    await makeTrack(path.join(root, artist, `${title} (Deluxe)`, "04 Bonus.flac"), {
      ARTIST: artist,
      ALBUMARTIST: artist,
      ALBUM: `${title} (Deluxe)`,
      TITLE: "Bonus",
      TRACKNUMBER: 4,
      MUSICBRAINZ_ALBUMARTISTID: album.group.artistMbid,
      MUSICBRAINZ_RELEASEGROUPID: album.releaseGroup,
      MUSICBRAINZ_ALBUMID: uuid("bbbbbbbb", 62),
      MUSICBRAINZ_TRACKID: requireFixture(album.group.recordings.Bonus),
    });
    await scan();
    assert.deepEqual(albumListing(title), [
      ["One", "have"],
      ["Two", "have"],
      ["Three", "have"],
      ["Bonus", "have"],
    ]);

    const extra = await album.file(root, "Extra");
    await scan();
    const listed = [
      ["One", "have"],
      ["Two", "have"],
      ["Three", "have"],
      ["Bonus", "have"],
      ["Extra", "have"],
    ];
    assert.deepEqual(albumListing(`${title} (Deluxe)`), listed);

    const modified = getLibraryIndexLastModified();
    await scan();
    assert.deepEqual(albumListing(`${title} (Deluxe)`), listed);
    assert.equal(getLibraryIndexLastModified(), modified);

    await rm(extra);
    await scan();
    assert.deepEqual(albumListing(title), [
      ["One", "have"],
      ["Two", "have"],
      ["Three", "have"],
      ["Bonus", "have"],
    ]);

    const listedByOlderRules = () =>
      db
        .prepare<[string]>(
          "UPDATE library_albums SET metadata_json = json_remove(metadata_json, '$.trackList.rule') WHERE title = ?",
        )
        .run(title);
    const listingRule = () =>
      db
        .prepare<[string], { rule: number | null }>(
          "SELECT json_extract(metadata_json, '$.trackList.rule') AS rule FROM library_albums WHERE title = ?",
        )
        .get(title)?.rule ?? null;
    provider.requests.length = 0;
    listedByOlderRules();
    await scan();
    assert.notEqual(listingRule(), null);
    clearMetadataProviderCaches();
    listedByOlderRules();
    await scan();
    assert.equal(listingRule(), null);
    assert.deepEqual(provider.requests, []);
  });
});

test("an edition someone chooses stays the album's through rescans, and choosing another drops the songs only the first listed unless they have files", async (t: import("vite-plus/test").TestContext) => {
  const root = await mkdtemp(path.join(tmpdir(), "aurral-chosen-edition-"));
  const artist = `Chosen Edition ${process.pid}`;
  const title = `Chosen ${process.pid}`;
  const standard = ["One", "Two", "Three"];
  const deluxe = [...standard, "Bonus", "Extra"];
  const release = (index: number) => uuid("bbbbbbbb", index);
  const album = listedAlbum(artist, uuid("dddddddd", 19), title, 190, deluxe, [
    { id: release(190), titles: standard },
    { id: release(191), titles: standard },
    { id: release(192), title: `${title} (Deluxe)`, titles: deluxe },
  ]);
  const defaults = libraryManager.getMonitoringDefaultsState().rules;
  t.onTestFinished(async () => {
    libraryManager.setMonitoringDefaults(defaults);
    removeArtistsNamed(artist);
    await rm(root, { recursive: true, force: true });
  });
  const scan = () => scanConfiguredLibrary({ musicRoot: root, includeReadOnly: false });
  await withReleaseGroups({ [album.releaseGroup]: album.group }, async () => {
    await Promise.all([...standard, "Bonus"].map((name) => album.file(root, name)));
    await scan();
    const albumId = requireValue(
      db
        .prepare<[string], { id: number }>("SELECT id FROM library_albums WHERE title = ?")
        .get(title),
    ).id;
    const have = [
      ["One", "have"],
      ["Two", "have"],
      ["Three", "have"],
      ["Bonus", "have"],
    ];
    assert.deepEqual(albumListing(title), have);

    assert.deepEqual(await libraryManager.setAlbumEdition(String(albumId), release(192)), {
      success: true,
      releaseMbid: release(192),
      retag: { updated: 4, unchanged: [], failed: [] },
    });
    const chosen = [...have, ["Extra", "missing"]];
    assert.deepEqual(albumListing(`${title} (Deluxe)`), chosen);
    await scan();
    assert.deepEqual(albumListing(`${title} (Deluxe)`), chosen);

    libraryManager.setMonitoringDefaults({ ...defaults, edition: "expanded" });
    await libraryManager.setAlbumEdition(String(albumId), release(191));
    assert.deepEqual(albumListing(title), have);
    assert.equal(libraryManager.albumWantsExpandedEdition(album.releaseGroup), true);
    assert.equal(
      (await libraryManager.setAlbumEdition(String(albumId), release(199))).statusCode,
      422,
    );
  });
});

test("switching an album's edition updates shared track titles and order", async (t: import("vite-plus/test").TestContext) => {
  const root = await mkdtemp(path.join(tmpdir(), "aurral-switch-edition-tracks-"));
  const artist = `Switch Edition ${process.pid}`;
  const title = `Switch ${process.pid}`;
  const rec1 = uuid("c1c1c1c1", 1);
  const rec2 = uuid("c1c1c1c1", 2);
  const rec3 = uuid("c1c1c1c1", 3);
  const release = (index: number) => uuid("bbbbbbbb", index);
  const album = listedAlbum(
    artist,
    uuid("dddddddd", 20),
    title,
    200,
    ["One", "Two", "Three"],
    [
      {
        id: release(200),
        titles: ["One", "Two", "Three"],
        recordings: { One: rec1, Two: rec2, Three: rec3 },
      },
      {
        id: release(202),
        titles: ["One", "Two", "Three"],
        recordings: { One: rec1, Two: rec2, Three: rec3 },
      },
      {
        id: release(201),
        title: `${title} (Alternate)`,
        titles: ["Two (Repented)", "One (Repented)", "For Stevie"],
        recordings: { "Two (Repented)": rec2, "One (Repented)": rec1, "For Stevie": rec3 },
      },
    ],
  );
  t.onTestFinished(async () => {
    removeArtistsNamed(artist);
    await rm(root, { recursive: true, force: true });
  });
  const scan = () => scanConfiguredLibrary({ musicRoot: root, includeReadOnly: false });
  await withReleaseGroups({ [album.releaseGroup]: album.group }, async () => {
    await makeTrack(path.join(root, artist, title, "01 One.flac"), {
      ARTIST: artist,
      ALBUMARTIST: artist,
      ALBUM: title,
      TITLE: "One",
      TRACKNUMBER: "1",
      MUSICBRAINZ_ALBUMID: release(200),
      MUSICBRAINZ_RELEASEGROUPID: album.releaseGroup,
      MUSICBRAINZ_TRACKID: rec1,
    });
    await makeTrack(path.join(root, artist, title, "02 Two.flac"), {
      ARTIST: artist,
      ALBUMARTIST: artist,
      ALBUM: title,
      TITLE: "Two",
      TRACKNUMBER: "2",
      MUSICBRAINZ_ALBUMID: release(200),
      MUSICBRAINZ_RELEASEGROUPID: album.releaseGroup,
      MUSICBRAINZ_TRACKID: rec2,
    });
    await scan();
    const albumId = requireValue(
      db
        .prepare<[string], { id: number }>("SELECT id FROM library_albums WHERE title = ?")
        .get(title),
    ).id;
    assert.deepEqual(albumListing(title), [
      ["One", "have"],
      ["Two", "have"],
      ["Three", "missing"],
    ]);

    assert.deepEqual(await libraryManager.setAlbumEdition(String(albumId), release(201)), {
      success: true,
      releaseMbid: release(201),
      retag: { updated: 2, unchanged: [], failed: [] },
    });
    const switched = [
      ["Two (Repented)", "have"],
      ["One (Repented)", "have"],
      ["For Stevie", "missing"],
    ];
    assert.deepEqual(albumListing(`${title} (Alternate)`), switched);
    await scanConfiguredLibrary({ musicRoot: root, includeReadOnly: false, force: true });
    assert.deepEqual(albumListing(`${title} (Alternate)`), switched);

    const remasteredRec = uuid("c1c1c1c1", 9);
    const swapped = listedAlbum(
      artist,
      uuid("dddddddd", 20),
      title,
      200,
      ["One", "Two", "Three"],
      [
        {
          id: release(203),
          title: `${title} (Remastered Order)`,
          titles: ["One (Repented)", "Two (Repented)", "For Stevie"],
          recordings: {
            "One (Repented)": rec1,
            "Two (Repented)": remasteredRec,
            "For Stevie": rec3,
          },
        },
      ],
    );
    await withReleaseGroups({ [album.releaseGroup]: swapped.group }, async () => {
      assert.deepEqual(await libraryManager.setAlbumEdition(String(albumId), release(203)), {
        success: true,
        releaseMbid: release(203),
        retag: { updated: 1, unchanged: ["Two (Repented)"], failed: [] },
      });
      const positions = db
        .prepare<[number], { title: string; track_number: number }>(
          `SELECT track.title, link.track_number
           FROM library_album_tracks AS link
           JOIN library_tracks AS track ON track.id = link.track_id
           WHERE link.album_id = ?
           ORDER BY link.disc_number, link.track_number`,
        )
        .all(albumId);
      assert.deepEqual(
        positions.map((entry) => [entry.track_number, entry.title]),
        [
          [1, "One (Repented)"],
          [2, "Two (Repented)"],
          [3, "For Stevie"],
        ],
      );
    });
  });
});

test("an album lists the release whose recordings its files are tagged with when another has the same titles", async (t: import("vite-plus/test").TestContext) => {
  const root = await mkdtemp(path.join(tmpdir(), "aurral-track-list-recording-"));
  const artist = `Recording List ${process.pid}`;
  const title = `Recording ${process.pid}`;
  const remastered: Record<string, string> = {
    One: uuid("c0c0c0c0", 1),
    Two: uuid("c0c0c0c0", 2),
    Bonus: uuid("c0c0c0c0", 3),
  };
  const album = listedAlbum(
    artist,
    uuid("dddddddd", 9),
    title,
    90,
    ["One", "Two"],
    [
      { id: uuid("bbbbbbbb", 90), titles: ["One", "Two"] },
      { id: uuid("bbbbbbbb", 91), titles: ["One", "Two"] },
      { id: uuid("bbbbbbbb", 92), titles: ["One", "Two", "Bonus"], recordings: remastered },
    ],
  );
  t.onTestFinished(async () => {
    removeArtistsNamed(artist);
    await rm(root, { recursive: true, force: true });
  });
  for (const [index, name] of ["One", "Two"].entries()) {
    await makeTrack(path.join(root, artist, title, `0${index + 1} ${name}.flac`), {
      ARTIST: artist,
      ALBUMARTIST: artist,
      ALBUM: title,
      TITLE: name,
      TRACKNUMBER: index + 1,
      MUSICBRAINZ_ALBUMARTISTID: uuid("dddddddd", 9),
      MUSICBRAINZ_RELEASEGROUPID: album.releaseGroup,
      MUSICBRAINZ_ALBUMID: album.releaseGroup,
      MUSICBRAINZ_TRACKID: requireFixture(remastered[name]),
    });
  }
  await withReleaseGroups({ [album.releaseGroup]: album.group }, async () => {
    await scanConfiguredLibrary({ musicRoot: root, includeReadOnly: false });

    assert.deepEqual(albumListing(title), [
      ["One", "have"],
      ["Two", "have"],
      ["Bonus", "missing"],
    ]);
  });
});

test("remastered files numbered as one disc list each song of their edition once", async (t: import("vite-plus/test").TestContext) => {
  const root = await mkdtemp(path.join(tmpdir(), "aurral-track-list-remaster-"));
  const artist = `Remaster List ${process.pid}`;
  const title = `Remaster ${process.pid}`;
  const songs = ["Dawn", "Tonight", "Dusk", "Starlight", "Dawn (Demo)", "Dusk (Demo)"];
  const album = listedAlbum(artist, uuid("dddddddd", 7), title, 70, songs, [
    { id: uuid("bbbbbbbb", 70), titles: songs.slice(0, 4), perDisc: 2 },
    { id: uuid("bbbbbbbb", 71), titles: songs.slice(0, 4), perDisc: 2 },
    { id: uuid("bbbbbbbb", 72), titles: songs, perDisc: 2 },
  ]);
  t.onTestFinished(async () => {
    removeArtistsNamed(artist);
    await rm(root, { recursive: true, force: true });
  });
  const untagged = (name: string, number: number) =>
    makeTrack(path.join(root, artist, title, `${String(number).padStart(2, "0")} ${name}.flac`), {
      ARTIST: artist,
      ALBUMARTIST: artist,
      ALBUM: title,
      TITLE: name,
      TRACKNUMBER: number,
    });
  await makeTrack(path.join(root, artist, title, "01 Dawn.flac"), {
    ARTIST: artist,
    ALBUMARTIST: artist,
    ALBUM: title,
    TITLE: "Dawn - Remastered 2012",
    TRACKNUMBER: 1,
    MUSICBRAINZ_ALBUMARTISTID: uuid("dddddddd", 7),
    MUSICBRAINZ_RELEASEGROUPID: album.releaseGroup,
    MUSICBRAINZ_ALBUMID: album.releaseGroup,
    MUSICBRAINZ_TRACKID: requireFixture(album.group.recordings.Dawn),
  });
  await untagged("Tonight (Remastered 2012)", 2);
  await untagged("Dusk - 2012 Remaster", 3);
  await untagged("Starlight [Remastered]", 4);
  await untagged("Dawn (Demo)", 5);
  await untagged("Dusk (Demo)", 6);
  await untagged("Tonight (Live)", 7);
  await untagged("Dusk (Live, Remastered 2012)", 8);
  const filesOn = () =>
    db
      .prepare<
        unknown[],
        { path: Rows.LibraryMediaFilesRow["path"]; track_id: Rows.LibraryMediaFilesRow["track_id"] }
      >(
        "SELECT media.path, media.track_id FROM library_media_files AS media WHERE media.path LIKE ? ORDER BY media.path",
      )
      .all(`${root}%`);
  await withReleaseGroups({ [album.releaseGroup]: album.group }, async () => {
    await scanConfiguredLibrary({ musicRoot: root, includeReadOnly: false });

    const listed = [
      ["Dawn - Remastered 2012", "have"],
      ["Tonight", "have"],
      ["Tonight (Live)", "have"],
      ["Dusk (Live, Remastered 2012)", "have"],
      ["Dusk", "have"],
      ["Starlight", "have"],
      ["Dawn (Demo)", "have"],
      ["Dusk (Demo)", "have"],
    ];
    assert.deepEqual(albumListing(title), listed);

    const files = filesOn();
    await scanConfiguredLibrary({ musicRoot: root, includeReadOnly: false, force: true });
    assert.deepEqual(albumListing(title), listed);
    assert.deepEqual(filesOn(), files);
  });
});

test("an untagged file at a listed song's place is that song when its title is spelled another way or names a guest or its mix, not when it is another version", async (t: import("vite-plus/test").TestContext) => {
  const root = await mkdtemp(path.join(tmpdir(), "aurral-track-list-place-"));
  const artist = `Place List ${process.pid}`;
  const title = `Place ${process.pid}`;
  const album = listedAlbum(artist, uuid("dddddddd", 8), title, 80, [
    "Tongue Tied",
    "Fly",
    "Hooray",
    "The Rat House",
    "Today",
    "Stand by Me Tonight",
    "Get Down With Me",
    "Anchor",
    "Glide (Sped Up)",
    "Drift (Extended)",
    "Halo",
    "Spark",
    "Echo",
    "Ember",
    "Fable",
  ]);
  t.onTestFinished(async () => {
    removeArtistsNamed(artist);
    await rm(root, { recursive: true, force: true });
  });
  const untagged = (name: string, number: number) =>
    makeTrack(path.join(root, artist, title, `${String(number).padStart(2, "0")} ${name}.flac`), {
      ARTIST: artist,
      ALBUMARTIST: artist,
      ALBUM: title,
      TITLE: name,
      TRACKNUMBER: number,
    });
  await album.file(root, "Anchor", uuid("bbbbbbbb", 80));
  await untagged("Tounge Tied", 1);
  await untagged("Fly (feat. Super Cat)", 2);
  await untagged("Hooray (Live)", 3);
  await untagged("Rat House", 4);
  await untagged("Today (Smashing Pumpkins Cover)", 5);
  await untagged("Stand", 6);
  await untagged("Groove With Me", 7);
  await untagged("Glide", 9);
  await untagged("Drift", 10);
  await untagged("Halo (feat. Live)", 11);
  await untagged("Spark feat. Live", 12);
  await untagged("Echo (Mono)", 13);
  await untagged("Ember - Mono Version", 14);
  await untagged("Fable (Stereo Mix)", 15);
  await withReleaseGroups({ [album.releaseGroup]: album.group }, async () => {
    await scanConfiguredLibrary({ musicRoot: root, includeReadOnly: false });

    assert.deepEqual(albumListing(title).sort(), [
      ["Anchor", "have"],
      ["Drift (Extended)", "missing"],
      ["Drift", "have"],
      ["Echo", "have"],
      ["Ember", "have"],
      ["Fable", "have"],
      ["Fly", "have"],
      ["Get Down With Me", "missing"],
      ["Glide (Sped Up)", "missing"],
      ["Glide", "have"],
      ["Groove With Me", "have"],
      ["Halo", "have"],
      ["Hooray (Live)", "have"],
      ["Hooray", "missing"],
      ["Spark", "have"],
      ["Stand by Me Tonight", "missing"],
      ["Stand", "have"],
      ["The Rat House", "have"],
      ["Today", "have"],
      ["Tongue Tied", "have"],
    ]);
  });
});

test("an untagged song numbered apart from the album's song with its title stays its own when that song has a file or another copy shares the title", async (t: import("vite-plus/test").TestContext) => {
  const root = await mkdtemp(path.join(tmpdir(), "aurral-track-list-apart-"));
  const artist = `Apart List ${process.pid}`;
  const title = `Apart ${process.pid}`;
  const album = listedAlbum(artist, uuid("dddddddd", 10), title, 100, [
    "Intro",
    "Interlude",
    "Outro",
    "Skit",
    "Theme",
    "Theme (Remastered)",
  ]);
  t.onTestFinished(async () => {
    removeArtistsNamed(artist);
    await rm(root, { recursive: true, force: true });
  });
  const untagged = (name: string, number: number) =>
    makeTrack(path.join(root, artist, title, `${String(number).padStart(2, "0")} ${name}.flac`), {
      ARTIST: artist,
      ALBUMARTIST: artist,
      ALBUM: title,
      TITLE: name,
      TRACKNUMBER: number,
    });
  await album.file(root, "Interlude", uuid("bbbbbbbb", 100));
  await untagged("Outro", 3);
  await untagged("Interlude", 7);
  await untagged("Skit", 8);
  await untagged("Skit", 9);
  await untagged("Outro", 10);
  await untagged("Theme", 11);
  await withReleaseGroups({ [album.releaseGroup]: album.group }, async () => {
    await scanConfiguredLibrary({ musicRoot: root, includeReadOnly: false });

    assert.deepEqual(albumListing(title), [
      ["Intro", "missing"],
      ["Interlude", "have"],
      ["Outro", "have"],
      ["Skit", "missing"],
      ["Theme", "missing"],
      ["Theme (Remastered)", "missing"],
      ["Interlude", "have"],
      ["Skit", "have"],
      ["Skit", "have"],
      ["Outro", "have"],
      ["Theme", "have"],
    ]);
  });
});

const taggedTrack = (
  root: string,
  artist: string,
  title: string,
  album: ReturnType<typeof listedAlbum>,
  name: string,
  number: number,
  recording: string,
  artistMbid = album.group.artistMbid,
) =>
  makeTrack(path.join(root, artist, title, `${String(number).padStart(2, "0")} ${name}.flac`), {
    ARTIST: artist,
    ALBUMARTIST: artist,
    ALBUM: title,
    TITLE: name,
    TRACKNUMBER: number,
    MUSICBRAINZ_ALBUMARTISTID: artistMbid,
    MUSICBRAINZ_RELEASEGROUPID: album.releaseGroup,
    MUSICBRAINZ_ALBUMID: album.releaseGroup,
    MUSICBRAINZ_TRACKID: recording,
  });

test("a file at a listed song's place is that song, keeping its own title when the album first lists, and taking the place of a song an earlier listing left there without a file", async (t: import("vite-plus/test").TestContext) => {
  const root = await mkdtemp(path.join(tmpdir(), "aurral-track-list-stale-"));
  const artist = `Stale List ${process.pid}`;
  const title = `Stale ${process.pid}`;
  const titles = ["One", "You're in My Head", "Two", "Three"];
  const merged = { Three: [uuid("c1c1c1c1", 4)] };
  const album = listedAlbum(artist, uuid("dddddddd", 11), title, 110, titles, [
    { id: uuid("bbbbbbbb", 110), titles, merged },
  ]);
  t.onTestFinished(async () => {
    removeArtistsNamed(artist);
    await rm(root, { recursive: true, force: true });
  });
  await withReleaseGroups({ [album.releaseGroup]: album.group }, async () => {
    await album.file(root, "One");
    await taggedTrack(root, artist, title, album, "Two (feat. Guest)", 3, uuid("c1c1c1c1", 3));
    await scanConfiguredLibrary({ musicRoot: root, includeReadOnly: false });
    assert.deepEqual(albumListing(title), [
      ["One", "have"],
      ["You're in My Head", "missing"],
      ["Two (feat. Guest)", "have"],
      ["Three", "missing"],
    ]);

    await taggedTrack(root, artist, title, album, "You'r in My Head", 2, uuid("c1c1c1c1", 2));
    await taggedTrack(root, artist, title, album, "Trois", 4, requireFixture(merged.Three[0]));
    await scanConfiguredLibrary({ musicRoot: root, includeReadOnly: false });
    assert.deepEqual(albumListing(title), [
      ["One", "have"],
      ["You're in My Head", "have"],
      ["Two (feat. Guest)", "have"],
      ["Trois", "have"],
    ]);
  });
});

test("an owned album lets go of a song it does not list once the song's file is retagged as a listed one, and keeps a song saved to it", async (t: import("vite-plus/test").TestContext) => {
  const root = await mkdtemp(path.join(tmpdir(), "aurral-track-list-owned-retag-"));
  const artist = `Owned Retag ${process.pid}`;
  const title = `Owned Retag ${process.pid}`;
  const album = listedAlbum(artist, uuid("dddddddd", 30), title, 300, [
    "One",
    "Sabre Dance (extended)",
  ]);
  const elsewhere = listedAlbum(artist, uuid("dddddddd", 30), `${title} Live`, 301, ["Encore"]);
  t.onTestFinished(async () => {
    removeArtistsNamed(artist);
    await rm(root, { recursive: true, force: true });
  });
  await withReleaseGroups(
    { [album.releaseGroup]: album.group, [elsewhere.releaseGroup]: elsewhere.group },
    async () => {
      await album.file(root, "One");
      await elsewhere.file(root, "Encore");
      const other = await taggedTrack(
        root,
        artist,
        title,
        album,
        "Sabre Dance",
        2,
        uuid("c7c7c7c7", 1),
      );
      await scanConfiguredLibrary({ musicRoot: root, includeReadOnly: false });
      const albumId = requireValue(
        db
          .prepare<[string], Rows.LibraryAlbumsRow["id"]>(
            "SELECT id FROM library_albums WHERE title = ?",
          )
          .pluck()
          .get(title),
      );
      setLibraryManagement({ entityKind: "album", entityId: albumId, monitorMode: "monitored" });
      const saved = upsertLibraryTrack({
        identityKey: `recording:${uuid("c7c7c7c7", 2)}`,
        mbid: uuid("c7c7c7c7", 2),
        title: "Bonus",
        artistName: artist,
      });
      linkLibraryAlbumTrack({ albumId, trackId: saved.id, trackNumber: 3, keepPosition: true });
      const encore = upsertLibraryTrack({
        identityKey: `recording:${requireFixture(elsewhere.group.recordings.Encore)}`,
        title: "Encore",
      });
      linkLibraryAlbumTrack({ albumId, trackId: encore.id, trackNumber: 4, keepPosition: true });
      await rm(other);
      await album.file(root, "Sabre Dance (extended)");
      await scanConfiguredLibrary({ musicRoot: root, includeReadOnly: false });

      assert.deepEqual(albumListing(title), [
        ["One", "have"],
        ["Sabre Dance (extended)", "have"],
        ["Bonus", "missing"],
        ["Encore", "missing"],
      ]);
    },
  );
});

test("a file is the listed song its recording is, before another whose title it shares at its place", async (t: import("vite-plus/test").TestContext) => {
  const root = await mkdtemp(path.join(tmpdir(), "aurral-track-list-recording-first-"));
  const artist = `Recording First List ${process.pid}`;
  const title = `Recording First ${process.pid}`;
  const album = listedAlbum(artist, uuid("dddddddd", 16), title, 160, [
    "Tonight",
    "Tonight, Tonight",
  ]);
  t.onTestFinished(async () => {
    removeArtistsNamed(artist);
    await rm(root, { recursive: true, force: true });
  });
  await taggedTrack(
    root,
    artist,
    title,
    album,
    "Tonight",
    2,
    requireFixture(album.group.recordings.Tonight),
  );
  await withReleaseGroups({ [album.releaseGroup]: album.group }, async () => {
    await scanConfiguredLibrary({ musicRoot: root, includeReadOnly: false });

    assert.deepEqual(albumListing(title).sort(), [
      ["Tonight, Tonight", "missing"],
      ["Tonight", "have"],
    ]);
  });
});

test("a file tagged with a recording MusicBrainz merged into a release's song is that song, and counts toward its release", async (t: import("vite-plus/test").TestContext) => {
  const root = await mkdtemp(path.join(tmpdir(), "aurral-track-list-merged-"));
  const artist = `Merged List ${process.pid}`;
  const title = `Merged ${process.pid}`;
  const remastered = {
    One: uuid("c2c2c2c2", 1),
    Two: uuid("c2c2c2c2", 2),
    Three: uuid("c2c2c2c2", 3),
    Bonus: uuid("c2c2c2c2", 4),
  };
  const merged = { One: [uuid("c3c3c3c3", 1)], Two: [uuid("c3c3c3c3", 2)] };
  const album = listedAlbum(
    artist,
    uuid("dddddddd", 12),
    title,
    120,
    ["One", "Two"],
    [
      { id: uuid("bbbbbbbb", 120), titles: ["One", "Two"] },
      { id: uuid("bbbbbbbb", 121), titles: ["One", "Two"] },
      {
        id: uuid("bbbbbbbb", 122),
        titles: ["One", "Two", "Three", "Bonus"],
        recordings: remastered,
        merged,
      },
    ],
  );
  t.onTestFinished(async () => {
    removeArtistsNamed(artist);
    await rm(root, { recursive: true, force: true });
  });
  await taggedTrack(root, artist, title, album, "One", 1, requireFixture(merged.One[0]));
  await taggedTrack(
    root,
    artist,
    title,
    album,
    "Two (LP Version)",
    6,
    requireFixture(merged.Two[0]),
  );
  await withReleaseGroups({ [album.releaseGroup]: album.group }, async () => {
    await scanConfiguredLibrary({ musicRoot: root, includeReadOnly: false });

    assert.deepEqual(albumListing(title), [
      ["One", "have"],
      ["Three", "missing"],
      ["Bonus", "missing"],
      ["Two (LP Version)", "have"],
    ]);
  });
});

test("a tagged file numbered apart from its release is the release's song with its title, unless the release lists the title twice or another file has it", async (t: import("vite-plus/test").TestContext) => {
  const root = await mkdtemp(path.join(tmpdir(), "aurral-track-list-tagged-apart-"));
  const artist = `Tagged Apart List ${process.pid}`;
  const title = `Tagged Apart ${process.pid}`;
  const album = listedAlbum(artist, uuid("dddddddd", 13), title, 130, [
    "When You Die",
    "Intro",
    "Song",
    "Intro",
    "Outro",
  ]);
  t.onTestFinished(async () => {
    removeArtistsNamed(artist);
    await rm(root, { recursive: true, force: true });
  });
  await taggedTrack(root, artist, title, album, "When You Die", 7, uuid("c4c4c4c4", 1));
  await taggedTrack(root, artist, title, album, "Intro", 8, uuid("c4c4c4c4", 2));
  await taggedTrack(root, artist, title, album, "Outro", 9, uuid("c4c4c4c4", 3));
  await taggedTrack(root, artist, title, album, "Outro", 10, uuid("c4c4c4c4", 4));
  await withReleaseGroups({ [album.releaseGroup]: album.group }, async () => {
    await scanConfiguredLibrary({ musicRoot: root, includeReadOnly: false });

    assert.deepEqual(albumListing(title), [
      ["Intro", "missing"],
      ["Song", "missing"],
      ["Intro", "missing"],
      ["Outro", "missing"],
      ["When You Die", "have"],
      ["Intro", "have"],
      ["Outro", "have"],
      ["Outro", "have"],
    ]);
  });
});

test("a second file of a song, tagged with a recording its album's release does not list, is that song's with an untagged third through a full rescan, unless it is another version or at another song's place", async (t: import("vite-plus/test").TestContext) => {
  const root = await mkdtemp(path.join(tmpdir(), "aurral-track-list-copies-"));
  const artist = `Copies List ${process.pid}`;
  const title = `Copies ${process.pid}`;
  const album = listedAlbum(artist, uuid("dddddddd", 17), title, 170, [
    "Sex and Candy",
    "3 A.M.",
    "Kids",
    "Song",
  ]);
  const scan = (force: boolean = false) =>
    scanConfiguredLibrary({ musicRoot: root, includeReadOnly: false, force });
  const filesOf = (name: string) =>
    db
      .prepare<unknown[], Rows.LibraryMediaFilesRow["path"]>(
        `SELECT media.path FROM library_media_files AS media JOIN library_tracks AS track ON track.id = media.track_id
     WHERE track.title = ? AND media.available = 1 ORDER BY media.path`,
      )
      .pluck()
      .all(name);
  const listed = [
    ["3 A.M.", "have"],
    ["Kids (Live)", "have"],
    ["Kids", "missing"],
    ["Sex & Candy", "have"],
    ["Sex and Candy", "have"],
    ["Song", "missing"],
  ];
  t.onTestFinished(async () => {
    removeArtistsNamed(artist);
    await rm(root, { recursive: true, force: true });
  });
  await withReleaseGroups({ [album.releaseGroup]: album.group }, async (provider) => {
    provider.up = false;
    const untagged = await taggedTrack(root, artist, title, album, "3 AM", 2, "");
    await scan();
    const candy = [
      await album.file(root, "Sex and Candy"),
      await taggedTrack(root, artist, title, album, "Sex & Candy", 1, uuid("c5c5c5c5", 1)),
    ];
    const am = [
      await album.file(root, "3 A.M."),
      await taggedTrack(root, artist, title, album, "3AM", 2, uuid("c5c5c5c5", 2)),
      untagged,
    ];
    await taggedTrack(root, artist, title, album, "Kids (Live)", 3, uuid("c5c5c5c5", 3));
    await taggedTrack(root, artist, title, album, "Sex & Candy", 4, uuid("c5c5c5c5", 4));
    await scan();
    provider.up = true;
    await scan();

    assert.deepEqual(albumListing(title).sort(), listed);
    assert.deepEqual(filesOf("Sex and Candy"), candy.toSorted());
    assert.deepEqual(filesOf("3 A.M."), am.toSorted());

    await scan(true);
    assert.deepEqual(albumListing(title).sort(), listed);
    assert.deepEqual(filesOf("3 A.M."), am.toSorted());
  });
});

test("library cleanup does not fold a tagged recording into a different guest performance or mismatched length (#2435)", async (t) => {
  const artistName = `Guest Conflict ${process.pid}`;
  const listedMbid = "5d518114-cceb-4acb-8980-1e849364a6ac";
  const debbieMbid = "69b15f2e-c29a-4048-ba6a-b136fefc8b82";
  const artist = upsertLibraryArtist({
    identityKey: `name:artist:guest-conflict-${process.pid}`,
    name: artistName,
    syncSearch: false,
  });
  t.onTestFinished(() => {
    removeArtistsNamed(artistName);
  });
  const album = upsertLibraryAlbum({
    identityKey: `release-group:guest-conflict-${process.pid}`,
    artistId: artist.id,
    title: "Reasonable Woman",
    metadata: {
      trackList: {
        release: "57fe4456-4c1d-45f6-8100-6ac722fc4129",
        rule: 3,
        recordings: [listedMbid],
      },
    },
    syncSearch: false,
  });
  const biancaTrack = upsertLibraryTrack({
    identityKey: `recording:${listedMbid}`,
    mbid: listedMbid,
    title: "Immortal Queen",
    artistName: "Sia feat. Chaka Khan & Bianca Costa",
    metadata: { durationMs: 201000 },
    syncSearch: false,
  });
  const debbieTrack = upsertLibraryTrack({
    identityKey: `recording:${debbieMbid}`,
    mbid: debbieMbid,
    title: "Immortal Queen",
    artistName: "Sia feat. Chaka Khan & Debbie Harry",
    syncSearch: false,
  });
  linkLibraryAlbumTrack({
    albumId: album.id,
    trackId: biancaTrack.id,
    discNumber: 1,
    trackNumber: 1,
    syncSearch: false,
  });
  linkLibraryAlbumTrack({
    albumId: album.id,
    trackId: debbieTrack.id,
    discNumber: 1,
    trackNumber: 1,
    syncSearch: false,
  });
  const filePath = `/tmp/guest-conflict-${process.pid}/01 - Immortal Queen.flac`;
  upsertLibraryMediaFile({
    trackId: debbieTrack.id,
    albumId: album.id,
    source: "aurral",
    path: filePath,
    format: "flac",
    durationMs: 214595,
    available: true,
  });

  reconcileLibraryAlbums();

  const file = db
    .prepare<[string], { track_id: number }>(
      "SELECT track_id FROM library_media_files WHERE path = ?",
    )
    .get(filePath);
  assert.equal(file?.track_id, debbieTrack.id);

  const regularRgMbid = uuid("f0f0f0f0", 301);
  const regularReleaseId = uuid("f0f0f0f0", 302);
  const regularListedMbid = uuid("f0f0f0f0", 303);
  const regularFileMbid = uuid("f0f0f0f0", 304);
  const regularAlbum = upsertLibraryAlbum({
    identityKey: `release-group:${regularRgMbid}`,
    releaseGroupMbid: regularRgMbid,
    artistId: artist.id,
    title: "Reasonable Woman (Structured Credits)",
    syncSearch: false,
  });
  const regularFileTrack = upsertLibraryTrack({
    identityKey: `recording:${regularFileMbid}`,
    mbid: regularFileMbid,
    title: "Immortal Queen",
    artistName: "Sia feat. Chaka Khan & Debbie Harry",
    syncSearch: false,
  });
  linkLibraryAlbumTrack({
    albumId: regularAlbum.id,
    trackId: regularFileTrack.id,
    discNumber: 1,
    trackNumber: 1,
    syncSearch: false,
  });
  const regularFilePath = `/tmp/guest-conflict-credits-${process.pid}/01 - Immortal Queen.flac`;
  upsertLibraryMediaFile({
    trackId: regularFileTrack.id,
    albumId: regularAlbum.id,
    source: "aurral",
    path: regularFilePath,
    format: "flac",
    durationMs: 201000,
    available: true,
  });

  storeLibraryAlbumTrackList(regularAlbum.id, {
    release: {
      id: regularReleaseId,
      title: "Reasonable Woman (Structured Credits)",
      tracks: [
        {
          id: regularListedMbid,
          recordingId: regularListedMbid,
          oldRecordingIds: [],
          title: "Immortal Queen",
          mediumNumber: 1,
          trackNumber: 1,
          trackPosition: 1,
          durationMs: 201000,
          artistId: null,
          credits: [
            { name: "Sia", mbid: null, joinPhrase: " feat. " },
            { name: "Chaka Khan", mbid: null, joinPhrase: " & " },
            { name: "Bianca Costa", mbid: null, joinPhrase: "" },
          ],
        },
      ],
    },
  });
  reconcileLibraryAlbums();

  const regularFile = db
    .prepare<[string], { track_id: number }>(
      "SELECT track_id FROM library_media_files WHERE path = ?",
    )
    .get(regularFilePath);
  assert.equal(regularFile?.track_id, regularFileTrack.id);

  const cachedRgMbid = uuid("f0f0f0f0", 311);
  const cachedReleaseId = uuid("f0f0f0f0", 312);
  const cachedListedMbid = uuid("f0f0f0f0", 313);
  const cachedFileMbid = uuid("f0f0f0f0", 314);
  const cachedAlbum = upsertLibraryAlbum({
    identityKey: `release-group:${cachedRgMbid}`,
    releaseGroupMbid: cachedRgMbid,
    artistId: artist.id,
    title: "Reasonable Woman (Cached Duration)",
    metadata: {
      trackList: {
        release: cachedReleaseId,
        recordings: [cachedListedMbid],
      },
    },
    syncSearch: false,
  });
  const legacyFilelessTrack = upsertLibraryTrack({
    identityKey: `recording:${cachedListedMbid}`,
    mbid: cachedListedMbid,
    title: "Immortal Queen",
    artistName: "Sia",
    syncSearch: false,
  });
  const longTaggedTrack = upsertLibraryTrack({
    identityKey: `recording:${cachedFileMbid}`,
    mbid: cachedFileMbid,
    title: "Immortal Queen",
    artistName: "Sia",
    syncSearch: false,
  });
  linkLibraryAlbumTrack({
    albumId: cachedAlbum.id,
    trackId: legacyFilelessTrack.id,
    discNumber: 1,
    trackNumber: 1,
    syncSearch: false,
  });
  linkLibraryAlbumTrack({
    albumId: cachedAlbum.id,
    trackId: longTaggedTrack.id,
    discNumber: 1,
    trackNumber: 1,
    syncSearch: false,
  });
  const cachedFilePath = `/tmp/guest-conflict-cached-${process.pid}/01 - Immortal Queen.flac`;
  upsertLibraryMediaFile({
    trackId: longTaggedTrack.id,
    albumId: cachedAlbum.id,
    source: "aurral",
    path: cachedFilePath,
    format: "flac",
    durationMs: 240000,
    available: true,
  });
  const cacheKey = `${getMetadataBaseUrl()}/v1/album/${cachedRgMbid}:{}`;
  await dbOps.setMetadataResponseAsync(cacheKey, {
    value: {
      id: cachedRgMbid,
      title: "Reasonable Woman (Cached Duration)",
      artistId: uuid("f0f0f0f0", 310),
      artists: [{ id: uuid("f0f0f0f0", 310), name: "Sia" }],
      releases: [
        {
          id: cachedReleaseId,
          title: "Reasonable Woman (Cached Duration)",
          tracks: [
            {
              id: cachedListedMbid,
              recordingId: cachedListedMbid,
              title: "Immortal Queen",
              mediumNumber: 1,
              trackPosition: 1,
              durationMs: 201000,
            },
          ],
        },
      ],
    },
    freshUntil: Date.now() + 60_000,
    staleUntil: Date.now() + 600_000,
  });
  t.onTestFinished(() => {
    dbOps.deleteMetadataResponse(cacheKey);
    clearMetadataProviderCaches();
  });

  reconcileLibraryAlbums();

  const cachedFile = db
    .prepare<[string], { track_id: number }>(
      "SELECT track_id FROM library_media_files WHERE path = ?",
    )
    .get(cachedFilePath);
  assert.equal(cachedFile?.track_id, longTaggedTrack.id);

  const legacyRgMbid = uuid("f0f0f0f0", 321);
  const legacyReleaseId = uuid("f0f0f0f0", 322);
  const legacyListedMbid = uuid("f0f0f0f0", 323);
  const legacyFileMbid = uuid("f0f0f0f0", 324);
  const legacyAlbum = upsertLibraryAlbum({
    identityKey: `release-group:${legacyRgMbid}`,
    releaseGroupMbid: legacyRgMbid,
    artistId: artist.id,
    title: "Reasonable Woman (Legacy Uncached)",
    metadata: {
      trackList: {
        release: legacyReleaseId,
        rule: 2,
        recordings: [legacyListedMbid],
      },
    },
    syncSearch: false,
  });
  const uncachedLegacyTrack = upsertLibraryTrack({
    identityKey: `recording:${legacyListedMbid}`,
    mbid: legacyListedMbid,
    title: "Immortal Queen",
    artistName: "Sia",
    syncSearch: false,
  });
  const uncachedFileTrack = upsertLibraryTrack({
    identityKey: `recording:${legacyFileMbid}`,
    mbid: legacyFileMbid,
    title: "Immortal Queen",
    artistName: "Sia",
    syncSearch: false,
  });
  linkLibraryAlbumTrack({
    albumId: legacyAlbum.id,
    trackId: uncachedLegacyTrack.id,
    discNumber: 1,
    trackNumber: 1,
    syncSearch: false,
  });
  linkLibraryAlbumTrack({
    albumId: legacyAlbum.id,
    trackId: uncachedFileTrack.id,
    discNumber: 1,
    trackNumber: 1,
    syncSearch: false,
  });
  const legacyFilePath = `/tmp/guest-conflict-legacy-${process.pid}/01 - Immortal Queen.flac`;
  upsertLibraryMediaFile({
    trackId: uncachedFileTrack.id,
    albumId: legacyAlbum.id,
    source: "aurral",
    path: legacyFilePath,
    format: "flac",
    durationMs: 240000,
    available: true,
  });

  reconcileLibraryAlbums();

  const legacyFile = db
    .prepare<[string], { track_id: number }>(
      "SELECT track_id FROM library_media_files WHERE path = ?",
    )
    .get(legacyFilePath);
  assert.equal(legacyFile?.track_id, uncachedFileTrack.id);

  const crossScriptRgMbid = uuid("f0f0f0f0", 331);
  const crossScriptReleaseId = uuid("f0f0f0f0", 332);
  const crossScriptListedMbid = uuid("f0f0f0f0", 333);
  const crossScriptFileMbid = uuid("f0f0f0f0", 334);
  const crossScriptAlbum = upsertLibraryAlbum({
    identityKey: `release-group:${crossScriptRgMbid}`,
    releaseGroupMbid: crossScriptRgMbid,
    artistId: artist.id,
    title: "Reasonable Woman (Cross-Script Guest)",
    syncSearch: false,
  });
  const crossScriptFileTrack = upsertLibraryTrack({
    identityKey: `recording:${crossScriptFileMbid}`,
    mbid: crossScriptFileMbid,
    title: "Immortal Queen",
    artistName: "Sia feat. Debbie Harry",
    syncSearch: false,
  });
  linkLibraryAlbumTrack({
    albumId: crossScriptAlbum.id,
    trackId: crossScriptFileTrack.id,
    discNumber: 1,
    trackNumber: 1,
    syncSearch: false,
  });
  const crossScriptFilePath = `/tmp/guest-conflict-script-${process.pid}/01 - Immortal Queen.flac`;
  upsertLibraryMediaFile({
    trackId: crossScriptFileTrack.id,
    albumId: crossScriptAlbum.id,
    source: "aurral",
    path: crossScriptFilePath,
    format: "flac",
    durationMs: 201000,
    available: true,
  });
  storeLibraryAlbumTrackList(crossScriptAlbum.id, {
    release: {
      id: crossScriptReleaseId,
      title: "Reasonable Woman (Cross-Script Guest)",
      tracks: [
        {
          id: crossScriptListedMbid,
          recordingId: crossScriptListedMbid,
          oldRecordingIds: [],
          title: "Immortal Queen",
          mediumNumber: 1,
          trackNumber: 1,
          trackPosition: 1,
          durationMs: 201000,
          artistId: null,
          credits: [
            { name: "Sia", mbid: null, joinPhrase: " feat. " },
            { name: "ゲスト", mbid: null, joinPhrase: "" },
          ],
        },
      ],
    },
  });
  reconcileLibraryAlbums();
  const crossScriptFile = db
    .prepare<[string], { track_id: number }>(
      "SELECT track_id FROM library_media_files WHERE path = ?",
    )
    .get(crossScriptFilePath);
  assert.equal(crossScriptFile?.track_id, crossScriptFileTrack.id);

  const hyphenListedMbid = uuid("f0f0f0f0", 341);
  const hyphenFileMbid = uuid("f0f0f0f0", 342);
  const hyphenAlbum = upsertLibraryAlbum({
    identityKey: `release-group:${uuid("f0f0f0f0", 340)}`,
    artistId: artist.id,
    title: "Reasonable Woman (Hyphenated Guest)",
    metadata: {
      trackList: {
        release: uuid("f0f0f0f0", 343),
        rule: 3,
        recordings: [hyphenListedMbid],
      },
    },
    syncSearch: false,
  });
  const djMaxTrack = upsertLibraryTrack({
    identityKey: `recording:${hyphenListedMbid}`,
    mbid: hyphenListedMbid,
    title: "Immortal Queen feat. DJ-Max",
    artistName: "Sia",
    metadata: { durationMs: 201000 },
    syncSearch: false,
  });
  const djNovaTrack = upsertLibraryTrack({
    identityKey: `recording:${hyphenFileMbid}`,
    mbid: hyphenFileMbid,
    title: "Immortal Queen feat. DJ-Nova",
    artistName: "Sia",
    syncSearch: false,
  });
  linkLibraryAlbumTrack({
    albumId: hyphenAlbum.id,
    trackId: djMaxTrack.id,
    discNumber: 1,
    trackNumber: 1,
    syncSearch: false,
  });
  linkLibraryAlbumTrack({
    albumId: hyphenAlbum.id,
    trackId: djNovaTrack.id,
    discNumber: 1,
    trackNumber: 1,
    syncSearch: false,
  });
  const hyphenFilePath = `/tmp/guest-conflict-hyphen-${process.pid}/01 - Immortal Queen.flac`;
  upsertLibraryMediaFile({
    trackId: djNovaTrack.id,
    albumId: hyphenAlbum.id,
    source: "aurral",
    path: hyphenFilePath,
    format: "flac",
    durationMs: 201000,
    available: true,
  });
  reconcileLibraryAlbums();
  const hyphenFile = db
    .prepare<[string], { track_id: number }>(
      "SELECT track_id FROM library_media_files WHERE path = ?",
    )
    .get(hyphenFilePath);
  assert.equal(hyphenFile?.track_id, djNovaTrack.id);

  const emptyCachedRgMbid = uuid("f0f0f0f0", 351);
  const emptyCachedReleaseId = uuid("f0f0f0f0", 352);
  const emptyCachedListedMbid = uuid("f0f0f0f0", 353);
  const emptyCachedFileMbid = uuid("f0f0f0f0", 354);
  const emptyCachedAlbum = upsertLibraryAlbum({
    identityKey: `release-group:${emptyCachedRgMbid}`,
    releaseGroupMbid: emptyCachedRgMbid,
    artistId: artist.id,
    title: "Reasonable Woman (Empty Cache Row)",
    metadata: {
      trackList: {
        release: emptyCachedReleaseId,
        rule: 2,
        recordings: [emptyCachedListedMbid],
      },
    },
    syncSearch: false,
  });
  const emptyCachedListedTrack = upsertLibraryTrack({
    identityKey: `recording:${emptyCachedListedMbid}`,
    mbid: emptyCachedListedMbid,
    title: "Immortal Queen",
    artistName: "Sia",
    syncSearch: false,
  });
  const emptyCachedFileTrack = upsertLibraryTrack({
    identityKey: `recording:${emptyCachedFileMbid}`,
    mbid: emptyCachedFileMbid,
    title: "Immortal Queen",
    artistName: "Sia",
    syncSearch: false,
  });
  linkLibraryAlbumTrack({
    albumId: emptyCachedAlbum.id,
    trackId: emptyCachedListedTrack.id,
    discNumber: 1,
    trackNumber: 1,
    syncSearch: false,
  });
  linkLibraryAlbumTrack({
    albumId: emptyCachedAlbum.id,
    trackId: emptyCachedFileTrack.id,
    discNumber: 1,
    trackNumber: 1,
    syncSearch: false,
  });
  const emptyCachedFilePath = `/tmp/guest-conflict-empty-cache-${process.pid}/01 - Immortal Queen.flac`;
  upsertLibraryMediaFile({
    trackId: emptyCachedFileTrack.id,
    albumId: emptyCachedAlbum.id,
    source: "aurral",
    path: emptyCachedFilePath,
    format: "flac",
    durationMs: 240000,
    available: true,
  });
  const emptyCacheKey = `${getMetadataBaseUrl()}/v1/album/${emptyCachedRgMbid}:{}`;
  await dbOps.setMetadataResponseAsync(emptyCacheKey, {
    value: {
      id: emptyCachedRgMbid,
      title: "Reasonable Woman (Empty Cache Row)",
      artistId: uuid("f0f0f0f0", 350),
      artists: [{ id: uuid("f0f0f0f0", 350), name: "Sia" }],
      releases: [
        {
          id: emptyCachedReleaseId,
          title: "Reasonable Woman (Empty Cache Row)",
          tracks: [
            {
              id: emptyCachedListedMbid,
              recordingId: emptyCachedListedMbid,
              title: "Immortal Queen",
              mediumNumber: 1,
              trackPosition: 1,
            },
          ],
        },
      ],
    },
    freshUntil: Date.now() + 60_000,
    staleUntil: Date.now() + 600_000,
  });
  t.onTestFinished(() => {
    dbOps.deleteMetadataResponse(emptyCacheKey);
    clearMetadataProviderCaches();
  });
  reconcileLibraryAlbums();
  const emptyCachedFile = db
    .prepare<[string], { track_id: number }>(
      "SELECT track_id FROM library_media_files WHERE path = ?",
    )
    .get(emptyCachedFilePath);
  assert.equal(emptyCachedFile?.track_id, emptyCachedFileTrack.id);

  storeLibraryAlbumTrackList(emptyCachedAlbum.id, {
    release: {
      id: emptyCachedReleaseId,
      title: "Reasonable Woman (Empty Cache Row)",
      tracks: [
        {
          id: emptyCachedListedMbid,
          recordingId: emptyCachedListedMbid,
          oldRecordingIds: [],
          title: "Immortal Queen",
          mediumNumber: 1,
          trackNumber: 1,
          trackPosition: 1,
          durationMs: null,
          artistId: null,
        },
      ],
    },
  });
  reconcileLibraryAlbums();
  const emptyCachedAfterRefresh = db
    .prepare<[string], { track_id: number }>(
      "SELECT track_id FROM library_media_files WHERE path = ?",
    )
    .get(emptyCachedFilePath);
  assert.equal(emptyCachedAfterRefresh?.track_id, emptyCachedFileTrack.id);
  const refreshedTrackList = db
    .prepare<[number], { recordings: string; rule: number | null }>(
      `SELECT json_extract(metadata_json, '$.trackList.recordings') AS recordings,
              json_extract(metadata_json, '$.trackList.rule') AS rule
       FROM library_albums WHERE id = ?`,
    )
    .get(emptyCachedAlbum.id);
  assert.deepEqual(JSON.parse(refreshedTrackList?.recordings ?? "[]"), [emptyCachedListedMbid]);
  assert.equal(refreshedTrackList?.rule, 2);

  db.prepare("UPDATE library_tracks SET metadata_json = ? WHERE id = ?").run(
    JSON.stringify({ durationMs: 200000, credits: ["Sia", "Chaka Khan", "Bianca Costa"] }),
    emptyCachedListedTrack.id,
  );
  storeLibraryAlbumTrackList(emptyCachedAlbum.id, {
    release: {
      id: emptyCachedReleaseId,
      title: "Reasonable Woman (Empty Cache Row)",
      tracks: [
        {
          id: emptyCachedListedMbid,
          recordingId: emptyCachedListedMbid,
          oldRecordingIds: [],
          title: "Immortal Queen",
          mediumNumber: 1,
          trackNumber: 1,
          trackPosition: 1,
          durationMs: null,
          artistId: null,
        },
      ],
    },
  });
  reconcileLibraryAlbums();
  const storedEvidenceAfterRefresh = db
    .prepare<[string], { track_id: number }>(
      "SELECT track_id FROM library_media_files WHERE path = ?",
    )
    .get(emptyCachedFilePath);
  assert.equal(storedEvidenceAfterRefresh?.track_id, emptyCachedFileTrack.id);

  const featuringListedMbid = uuid("f0f0f0f0", 361);
  const featuringFileMbid = uuid("f0f0f0f0", 362);
  const featuringAlbum = upsertLibraryAlbum({
    identityKey: `release-group:${uuid("f0f0f0f0", 360)}`,
    artistId: artist.id,
    title: "Reasonable Woman (Featuring Word)",
    syncSearch: false,
  });
  const featuringFileTrack = upsertLibraryTrack({
    identityKey: `recording:${featuringFileMbid}`,
    mbid: featuringFileMbid,
    title: "Immortal Queen",
    artistName: "Sia featuring Chaka Khan",
    syncSearch: false,
  });
  linkLibraryAlbumTrack({
    albumId: featuringAlbum.id,
    trackId: featuringFileTrack.id,
    discNumber: 1,
    trackNumber: 1,
    syncSearch: false,
  });
  const featuringFilePath = `/tmp/guest-featuring-${process.pid}/01 - Immortal Queen.flac`;
  upsertLibraryMediaFile({
    trackId: featuringFileTrack.id,
    albumId: featuringAlbum.id,
    source: "aurral",
    path: featuringFilePath,
    format: "flac",
    durationMs: 201000,
    available: true,
  });
  storeLibraryAlbumTrackList(featuringAlbum.id, {
    release: {
      id: uuid("f0f0f0f0", 363),
      title: "Reasonable Woman (Featuring Word)",
      tracks: [
        {
          id: featuringListedMbid,
          recordingId: featuringListedMbid,
          oldRecordingIds: [],
          title: "Immortal Queen",
          mediumNumber: 1,
          trackNumber: 1,
          trackPosition: 1,
          durationMs: 201000,
          artistId: null,
          credits: [
            { name: "Sia", mbid: null, joinPhrase: " feat. " },
            { name: "Chaka Khan", mbid: null, joinPhrase: "" },
          ],
        },
      ],
    },
  });
  const featuringRecordings = db
    .prepare<[number], { recordings: string }>(
      "SELECT json_extract(metadata_json, '$.trackList.recordings') AS recordings FROM library_albums WHERE id = ?",
    )
    .get(featuringAlbum.id);
  assert.deepEqual(JSON.parse(featuringRecordings?.recordings ?? "[]"), [featuringFileMbid]);
});

test("an album lists its release group only when the group holds one of its files, by recording and title when the group is another artist's", async (t: import("vite-plus/test").TestContext) => {
  const root = await mkdtemp(path.join(tmpdir(), "aurral-track-list-guessed-"));
  const artist = `Guessed List ${process.pid}`;
  const artistMbid = uuid("dddddddd", 14);
  const other = { artist: "Someone Else", artistMbid: uuid("dddddddd", 15) };
  const album = (name: string, index: number, titles: string[]) =>
    listedAlbum(artist, artistMbid, `${name} ${process.pid}`, index, titles);
  const elsewhere = album("Elsewhere", 140, ["One", "Two"]);
  const merged = { One: [uuid("c6c6c6c6", 1)] };
  const renamed = listedAlbum(
    artist,
    artistMbid,
    `Renamed ${process.pid}`,
    145,
    ["One", "Two"],
    [{ id: uuid("bbbbbbbb", 145), titles: ["One", "Two"], merged }],
  );
  const otherSong = album("Other Song", 141, ["One", "Two"]);
  const titleOnly = album("Title Only", 142, ["One", "Two"]);
  const featured = album("Featured", 143, ["One", "Two"]);
  const credited = album("Credited", 144, ["Duet", "Solo"]);
  t.onTestFinished(async () => {
    removeArtistsNamed(artist);
    await rm(root, { recursive: true, force: true });
  });
  await taggedTrack(root, artist, `Elsewhere ${process.pid}`, elsewhere, "Stranger", 1, "");
  await taggedTrack(
    root,
    artist,
    `Renamed ${process.pid}`,
    renamed,
    "Another Name",
    1,
    requireFixture(merged.One[0]),
  );
  await taggedTrack(
    root,
    artist,
    `Other Song ${process.pid}`,
    otherSong,
    "Main Theme",
    1,
    requireFixture(otherSong.group.recordings.One),
  );
  await taggedTrack(root, artist, `Title Only ${process.pid}`, titleOnly, "One", 1, "");
  await taggedTrack(
    root,
    artist,
    `Featured ${process.pid}`,
    featured,
    "One (feat. Guest)",
    1,
    requireFixture(featured.group.recordings.One),
  );
  await taggedTrack(root, artist, `Credited ${process.pid}`, credited, "Duet", 1, "");
  await withReleaseGroups(
    {
      [elsewhere.releaseGroup]: elsewhere.group,
      [renamed.releaseGroup]: renamed.group,
      [otherSong.releaseGroup]: { ...otherSong.group, ...other },
      [titleOnly.releaseGroup]: { ...titleOnly.group, ...other },
      [featured.releaseGroup]: { ...featured.group, ...other },
      [credited.releaseGroup]: {
        ...credited.group,
        ...other,
        credits: [{ id: artistMbid, name: artist }],
      },
    },
    async () => {
      await scanConfiguredLibrary({ musicRoot: root, includeReadOnly: false });

      assert.deepEqual(albumListing(`Elsewhere ${process.pid}`), [["Stranger", "have"]]);
      assert.deepEqual(albumListing(`Renamed ${process.pid}`), [
        ["Another Name", "have"],
        ["Two", "missing"],
      ]);
      assert.deepEqual(albumListing(`Other Song ${process.pid}`), [["Main Theme", "have"]]);
      assert.deepEqual(albumListing(`Title Only ${process.pid}`), [["One", "have"]]);
      assert.deepEqual(albumListing(`Featured ${process.pid}`), [
        ["One (feat. Guest)", "have"],
        ["Two", "missing"],
      ]);
      assert.deepEqual(albumListing(`Credited ${process.pid}`), [
        ["Duet", "have"],
        ["Solo", "missing"],
      ]);
    },
  );
});

test("an album someone asked for keeps the release it lists after its files are gone, and its title when a file tagged with another arrives", async (t: import("vite-plus/test").TestContext) => {
  const root = await mkdtemp(path.join(tmpdir(), "aurral-track-list-gone-"));
  const artist = `Gone List ${process.pid}`;
  const title = `Gone ${process.pid}`;
  const album = listedAlbum(artist, uuid("dddddddd", 18), title, 180, ["One", "Two"]);
  const listedRelease = () =>
    JSON.parse(
      requireValue(
        db
          .prepare<unknown[], Rows.LibraryAlbumsRow["metadata_json"]>(
            "SELECT metadata_json FROM library_albums WHERE title = ?",
          )
          .pluck()
          .get(title),
      ),
    ).trackList.release;
  t.onTestFinished(async () => {
    removeArtistsNamed(artist);
    await rm(root, { recursive: true, force: true });
  });
  await withReleaseGroups({ [album.releaseGroup]: album.group }, async () => {
    const file = await album.file(root, "One");
    await scanConfiguredLibrary({ musicRoot: root, includeReadOnly: false });
    const albumId = db
      .prepare<unknown[], Rows.LibraryAlbumsRow["id"]>(
        "SELECT id FROM library_albums WHERE title = ?",
      )
      .pluck()
      .get(title);
    setLibraryManagement({
      entityKind: "album",
      entityId: albumId,
      monitorMode: "monitored",
    });
    await rm(file);
    await scanConfiguredLibrary({ musicRoot: root, includeReadOnly: false });

    assert.deepEqual(albumListing(title), [
      ["One", "missing"],
      ["Two", "missing"],
    ]);
    assert.equal(listedRelease(), uuid("bbbbbbbb", 180));

    db.prepare<[string, number]>(
      `UPDATE library_albums SET metadata_json = json_set(metadata_json,
         '$.trackListComplete', json('true'), '$.requestedRelease', ?) WHERE id = ?`,
    ).run(uuid("bbbbbbbb", 180), requireValue(albumId));
    await makeTrack(path.join(root, artist, `${title} (Deluxe)`, "02 Two.flac"), {
      ARTIST: artist,
      ALBUMARTIST: artist,
      ALBUM: `${title} (Deluxe)`,
      TITLE: "Two",
      TRACKNUMBER: 2,
      MUSICBRAINZ_ALBUMARTISTID: album.group.artistMbid,
      MUSICBRAINZ_RELEASEGROUPID: album.releaseGroup,
      MUSICBRAINZ_TRACKID: requireFixture(album.group.recordings.Two),
    });
    await scanConfiguredLibrary({ musicRoot: root, includeReadOnly: false });
    assert.deepEqual(albumListing(title), [
      ["One", "missing"],
      ["Two", "have"],
    ]);
  });
});

test("an album the metadata provider does not know keeps its songs and does not stop the others being listed", async (t) => {
  stubMissingMusicbrainz(t);
  resumePausedServices();
  const root = await mkdtemp(path.join(tmpdir(), "aurral-track-list-unknown-"));
  const artist = `Unknown List ${process.pid}`;
  const artistMbid = uuid("dddddddd", 2);
  const unknown = listedAlbum(artist, artistMbid, `Unknown ${process.pid}`, 20, ["Only"]);
  const known = [1, 2, 3, 4, 5, 6].map((index) =>
    listedAlbum(artist, artistMbid, `Known ${index} ${process.pid}`, 20 + index, ["Have", "Want"]),
  );
  const scan = () => scanConfiguredLibrary({ musicRoot: root, includeReadOnly: false });
  try {
    await unknown.file(root, "Only", uuid("bbbbbbbb", 20));
    await withReleaseGroups(
      Object.fromEntries(known.map((album) => [album.releaseGroup, album.group])),
      async (provider) => {
        provider.up = false;
        await scan();
        for (const [index, album] of known.entries())
          await album.file(root, "Have", uuid("bbbbbbbb", 21 + index));
        provider.up = true;
        await scan();

        assert.deepEqual(albumListing(`Unknown ${process.pid}`), [["Only", "have"]]);
        for (const index of [1, 2, 3, 4, 5, 6]) {
          assert.deepEqual(albumListing(`Known ${index} ${process.pid}`), [
            ["Have", "have"],
            ["Want", "missing"],
          ]);
        }
        const modified = getLibraryIndexLastModified();
        await scan();
        assert.equal(getLibraryIndexLastModified(), modified);
      },
    );
  } finally {
    removeArtistsNamed(artist);
    await rm(root, { recursive: true, force: true });
  }
});

test("scanMusicRoot applies trusted job metadata when file tags omit identities", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "aurral-library-job-metadata-"));
  const source = `test-job-metadata-${process.pid}`;
  let filePath: string | undefined;
  try {
    filePath = await createAudioFile(root, "Aurral Artist/Aurral Album/01 Track.flac");
    await scanMusicRoot({
      rootPath: root,
      source,
      metadataReader: async () => ({ common: {}, format: {} }),
      metadataEnricher: () => ({
        artistMbid: "11111111-1111-4111-8111-111111111111",
        albumMbid: "22222222-2222-4222-8222-222222222222",
        trackMbid: "33333333-3333-4333-8333-333333333333",
        artistName: "Aurral Artist",
        albumName: "Aurral Album",
        trackName: "Track",
      }),
    });
    const indexed = db
      .prepare<
        unknown[],
        {
          artistMbid: Rows.LibraryArtistsRow["mbid"];
          releaseGroupMbid: Rows.LibraryAlbumsRow["release_group_mbid"];
          trackMbid: Rows.LibraryTracksRow["mbid"];
        }
      >(
        `SELECT artist.mbid AS artistMbid, album.release_group_mbid AS releaseGroupMbid,
        track.mbid AS trackMbid
       FROM library_media_files AS media
       JOIN library_tracks AS track ON track.id = media.track_id
       JOIN library_album_tracks AS album_track ON album_track.track_id = track.id
       JOIN library_albums AS album ON album.id = album_track.album_id
       JOIN library_artists AS artist ON artist.id = album.artist_id
       WHERE media.source = ? AND media.path = ?`,
      )
      .get(source, filePath);

    assert.deepEqual(indexed, {
      artistMbid: "11111111-1111-4111-8111-111111111111",
      releaseGroupMbid: "22222222-2222-4222-8222-222222222222",
      trackMbid: "33333333-3333-4333-8333-333333333333",
    });
  } finally {
    if (filePath) deleteIndexedFile(source, filePath);
    await rm(root, { recursive: true, force: true });
  }
});

const fileRows = (source: string, filePath: string) =>
  db
    .prepare<
      unknown[],
      {
        albumId: Rows.LibraryMediaFilesRow["album_id"];
        trackId: Rows.LibraryMediaFilesRow["track_id"];
        albumKey: Rows.LibraryAlbumsRow["identity_key"];
        trackKey: Rows.LibraryTracksRow["identity_key"];
      }
    >(
      `SELECT media.album_id AS albumId, media.track_id AS trackId, album.identity_key AS albumKey, track.identity_key AS trackKey
   FROM library_media_files AS media
   JOIN library_albums AS album ON album.id = media.album_id
   JOIN library_tracks AS track ON track.id = media.track_id
   WHERE media.source = ? AND media.path = ?`,
    )
    .get(source, filePath);

const artistAlbums = (artistName: string) =>
  db
    .prepare<
      unknown[],
      {
        id: Rows.LibraryAlbumsRow["id"];
        title: Rows.LibraryAlbumsRow["title"];
        identityKey: Rows.LibraryAlbumsRow["identity_key"];
        tracks: number;
      }
    >(
      `SELECT album.id, album.title, album.identity_key AS identityKey,
     (SELECT COUNT(*) FROM library_album_tracks AS link WHERE link.album_id = album.id) AS tracks
   FROM library_albums AS album JOIN library_artists AS artist ON artist.id = album.artist_id
   WHERE artist.name = ? ORDER BY album.title`,
    )
    .all(artistName);

const untagged = (artist: string, album: string, title: string, track: number = 1) => ({
  common: {
    artist,
    albumArtist: artist,
    album,
    title,
    trackNumber: track,
    trackTotal: 2,
    discNumber: 1,
    discTotal: 1,
  },
  format: { duration: 100 + track },
});

function starFor(userId: number, ...keys: [string, string][]) {
  db.prepare("INSERT OR IGNORE INTO users (id, username, password_hash) VALUES (?, ?, 'x')").run(
    userId,
    `fan-${userId}`,
  );
  for (const [kind, key] of keys) {
    db.prepare(
      "INSERT INTO subsonic_stars (user_id, entity_kind, entity_key, created_at) VALUES (?, ?, ?, 1)",
    ).run(userId, kind, key);
  }
}

const starredKeys = (userId: number) =>
  db
    .prepare<
      unknown[],
      { kind: Rows.SubsonicStarsRow["entity_kind"]; key: Rows.SubsonicStarsRow["entity_key"] }
    >(
      "SELECT entity_kind AS kind, entity_key AS key FROM subsonic_stars WHERE user_id = ? ORDER BY entity_kind, entity_key",
    )
    .all(userId)
    .map(({ kind, key }) => [kind, key]);

test("a file that gains MusicBrainz IDs keeps its album and track, with their favorites and plays", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "aurral-library-gains-ids-"));
  const source = `test-gains-ids-${process.pid}`;
  const artist = `Gains Ids ${process.pid}`;
  const userId = 9100 + (process.pid % 500);
  const releaseGroup = "f0ad7307-116d-4cf7-b2e6-8d865225373f";
  const recording = "056264d9-9c08-4201-a11c-849aa9306c0e";
  const filePath = await createAudioFile(root, `${artist}/22 Grand Job/01 - 22 Grand Job.flac`);
  try {
    await scanMusicRoot({
      rootPath: root,
      source,
      metadataReader: async () => untagged(artist, "22 Grand Job", "22 Grand Job"),
    });
    const before = fileRows(source, filePath);
    starFor(
      userId,
      ["album", requireValue(before).albumKey],
      ["song", requireValue(before).trackKey],
    );
    db.prepare(
      "INSERT INTO play_album_stats (user_id, album_key, play_count, last_played_at) VALUES (?, ?, 3, 1)",
    ).run(userId, requireValue(before).albumKey);
    db.prepare(
      "INSERT INTO subsonic_ratings (user_id, entity_kind, entity_key, rating, updated_at) VALUES (?, 'song', ?, 4, 1)",
    ).run(userId, requireValue(before).trackKey);

    const tagged = untagged(artist, "22 Grand Job", "22 Grand Job");
    Object.assign(tagged.common, {
      mbReleaseGroupId: releaseGroup,
      mbRecordingId: recording,
    });
    await scanMusicRoot({
      rootPath: root,
      source,
      force: true,
      metadataReader: async () => tagged,
    });

    const after = fileRows(source, filePath);
    assert.deepEqual(
      artistAlbums(artist).map((album) => album.identityKey),
      [`release-group:${releaseGroup}`],
    );
    assert.deepEqual(
      [requireValue(after).albumId, requireValue(after).trackId],
      [requireValue(before).albumId, requireValue(before).trackId],
    );
    assert.equal(requireValue(after).trackKey, `recording:${recording}`);
    assert.deepEqual(starredKeys(userId), [
      ["album", requireValue(after).albumKey],
      ["song", requireValue(after).trackKey],
    ]);
    assert.deepEqual(
      db
        .prepare<unknown[], Rows.SubsonicRatingsRow["entity_key"]>(
          "SELECT entity_key FROM subsonic_ratings WHERE user_id = ?",
        )
        .pluck()
        .all(userId),
      [requireValue(after).trackKey],
    );
    assert.equal(
      db
        .prepare<unknown[], Rows.PlayAlbumStatsRow["play_count"]>(
          "SELECT play_count FROM play_album_stats WHERE user_id = ? AND album_key = ?",
        )
        .pluck()
        .get(userId, requireValue(after).albumKey),
      3,
    );
  } finally {
    db.prepare("DELETE FROM users WHERE id = ?").run(userId);
    deleteIndexedFile(source, filePath);
    await rm(root, { recursive: true, force: true });
  }
});

test("MusicBrainz IDs tagged in capitals are the same IDs, other services' IDs are none, and rows an older scan keyed by them move with their favorites", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "aurral-library-foreign-ids-"));
  const source = `test-foreign-ids-${process.pid}`;
  const artist = `Foreign Ids ${process.pid}`;
  const userId = 9600 + (process.pid % 300);
  const artistMbid = "2db9d3bf-c1da-45a9-a635-e19bdc3c1add";
  const groups = ["5a5dce64-e5b1-359c-96f6-fb4bebc4cf6c", "6b6edf75-f6c2-46ad-a7a7-ac5cfcd5d07d"];
  const recordings = [
    "c9824483-339f-4392-b7a9-2983ead513f4",
    "f5d74f4e-ebc0-4b1e-9d0c-1f2a3b4c5d6e",
    "e45cd7a6-64d1-4a2b-8c3d-4e5f6a7b8c9d",
    "a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d",
  ];
  const capitals = (id: string) =>
    id.replace(/(^|-)([a-f])/g, (_, dash, letter: string) => dash + letter.toUpperCase());
  const deezer = "4246362661";
  const files = [
    {
      name: "Lack/01 One.flac",
      title: "One",
      group: capitals(requireFixture(groups[0])),
      recording: capitals(requireFixture(recordings[0])),
      artist: capitals(artistMbid),
      was: {
        artist: artistMbid,
        group: groups[0],
        track: `recording:${capitals(requireFixture(recordings[0]))}`,
      },
    },
    {
      name: "Lack/02 Two.flac",
      title: "Two",
      group: capitals(requireFixture(groups[0])),
      recording: capitals(requireFixture(recordings[1])),
      artist: capitals(artistMbid),
      was: {
        artist: artistMbid,
        group: capitals(requireFixture(groups[0])),
        track: `recording:${recordings[1]}`,
      },
    },
    {
      name: "Lack/03 Four.flac",
      title: "Four",
      group: groups[0],
      recording: deezer,
      artist: artistMbid,
      was: { artist: artistMbid, group: groups[0], track: `recording:${deezer}` },
    },
    {
      name: "Pawn/01 Three.flac",
      title: "Three",
      group: groups[1],
      recording: recordings[2],
      artist: capitals(artistMbid),
      was: { artist: capitals(artistMbid), group: groups[1], track: `recording:${recordings[2]}` },
    },
    {
      name: "Violent Things/01 Five.flac",
      title: "Five",
      group: "",
      recording: recordings[3],
      artist: artistMbid,
      was: {
        artist: artistMbid,
        album: "1KLBdhphdiK82hYpAiw8DR",
        track: `recording:${recordings[3]}`,
      },
    },
  ].map((file) => ({ ...file, path: "" }));
  for (const file of files) file.path = await createAudioFile(root, `${artist}/${file.name}`);
  const metadataReader = async (filePath: string) => {
    const file = files.find((entry) => entry.path === filePath);
    assert.ok(file != null);
    const metadata = untagged(
      artist,
      path.basename(path.dirname(filePath)),
      file.title,
      Number(path.basename(filePath).slice(0, 2)),
    );
    Object.assign(metadata.common, {
      mbAlbumArtistId: [file.artist],
      mbReleaseGroupId: file.group,
      mbReleaseId: "1KLBdhphdiK82hYpAiw8DR",
      mbRecordingId: file.recording,
    });
    return metadata;
  };
  try {
    await withLibraryScan(source, root, async (scanId) => {
      for (const file of files) {
        const { size, mtimeMs } = await stat(file.path);
        const artistRow = upsertLibraryArtist({
          identityKey: `mbid:${file.was.artist}`,
          mbid: file.was.artist,
          name: artist,
        });
        const album = upsertLibraryAlbum({
          identityKey: file.was.group
            ? `release-group:${file.was.group}`
            : `album:${file.was.album}`,
          releaseGroupMbid: file.was.group || null,
          mbid: file.was.album || null,
          artistId: artistRow.id,
          title: path.dirname(file.name),
        });
        const track = upsertLibraryTrack({
          identityKey: file.was.track,
          mbid: file.was.track.split(":")[1],
          title: file.title,
          artistName: artist,
        });
        linkLibraryAlbumTrack({
          albumId: album.id,
          trackId: track.id,
          discNumber: 1,
          trackNumber: Number(path.basename(file.name).slice(0, 2)),
        });
        upsertLibraryMediaFile({
          trackId: track.id,
          albumId: album.id,
          source,
          path: file.path,
          format: "flac",
          size,
          mtimeMs,
          scanId,
        });
      }
      return {};
    });
    starFor(
      userId,
      ["album", `release-group:${capitals(requireFixture(groups[0]))}`],
      ["artist", `mbid:${capitals(artistMbid)}`],
      ["song", `recording:${capitals(requireFixture(recordings[0]))}`],
      ["song", `recording:${deezer}`],
    );

    await scanMusicRoot({ rootPath: root, source, metadataReader });

    const rows = files.map((file) => fileRows(source, file.path));
    assert.deepEqual(
      rows.slice(0, 4).map((row) => requireValue(row).albumKey),
      [groups[0], groups[0], groups[0], groups[1]].map((id) => `release-group:${id}`),
    );
    assert.match(requireValue(rows[4]).albumKey, /^name:/u);
    assert.deepEqual(
      [0, 1, 3, 4].map((index) => requireValue(rows[index]).trackKey),
      recordings.map((id) => `recording:${id}`),
    );
    assert.match(requireValue(rows[2]).trackKey, /^name:/u);
    assert.deepEqual(
      db
        .prepare<unknown[], Rows.LibraryArtistsRow["identity_key"]>(
          "SELECT identity_key FROM library_artists WHERE name = ?",
        )
        .pluck()
        .all(artist),
      [`mbid:${artistMbid}`],
    );
    assert.deepEqual(
      artistAlbums(artist).map((album) => album.identityKey),
      [...groups.map((id) => `release-group:${id}`), requireValue(rows[4]).albumKey],
    );
    assert.deepEqual(starredKeys(userId), [
      ["album", `release-group:${groups[0]}`],
      ["artist", `mbid:${artistMbid}`],
      ["song", requireValue(rows[2]).trackKey],
      ["song", `recording:${recordings[0]}`],
    ]);
    assert.equal(
      db
        .prepare<unknown[], number>(
          "SELECT COUNT(*) FROM library_tracks WHERE identity_key IN (?, ?)",
        )
        .pluck()
        .get(`recording:${capitals(requireFixture(recordings[0]))}`, `recording:${deezer}`),
      0,
    );
  } finally {
    db.prepare("DELETE FROM users WHERE id = ?").run(userId);
    for (const file of files) deleteIndexedFile(source, file.path);
    removeArtistsNamed(artist);
    await rm(root, { recursive: true, force: true });
  }
});

test("an artist an older scan keyed by another service's ID becomes unlinked, keeping its albums and favorites", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "aurral-library-foreign-artist-"));
  const source = `test-foreign-artist-${process.pid}`;
  const artist = `Foreign Artist ${process.pid}`;
  const userId = 9900 + (process.pid % 90);
  const spotify = "29TCgxO6qzQx4O3pjUIMzn";
  const filePath = await createAudioFile(root, `${artist}/Violent Things/01 One.flac`);
  const metadataReader = async () => {
    const metadata = untagged(artist, "Violent Things", "One");
    Object.assign(metadata.common, { mbAlbumArtistId: [spotify] });
    return metadata;
  };
  try {
    await withLibraryScan(source, root, async (scanId) => {
      const { size, mtimeMs } = await stat(filePath);
      const artistRow = upsertLibraryArtist({
        identityKey: `mbid:${spotify}`,
        mbid: spotify,
        name: artist,
      });
      const album = upsertLibraryAlbum({
        identityKey: `${source}-album`,
        artistId: artistRow.id,
        title: "Violent Things",
      });
      const track = upsertLibraryTrack({
        identityKey: `${source}-track`,
        title: "One",
        artistName: artist,
      });
      linkLibraryAlbumTrack({
        albumId: album.id,
        trackId: track.id,
        discNumber: 1,
        trackNumber: 1,
      });
      upsertLibraryMediaFile({
        trackId: track.id,
        albumId: album.id,
        source,
        path: filePath,
        format: "flac",
        size,
        mtimeMs,
        scanId,
      });
      return {};
    });
    starFor(userId, ["artist", `mbid:${spotify}`]);

    await scanMusicRoot({ rootPath: root, source, metadataReader });

    const unlinked = buildFallbackIdentityKey("artist", artist);
    assert.deepEqual(
      db
        .prepare<unknown[], Pick<Rows.LibraryArtistsRow, "identity_key" | "mbid">>(
          "SELECT identity_key, mbid FROM library_artists WHERE name = ?",
        )
        .all(artist),
      [{ identity_key: unlinked, mbid: null }],
    );
    assert.deepEqual(
      artistAlbums(artist).map((album) => album.title),
      ["Violent Things"],
    );
    assert.deepEqual(starredKeys(userId), [["artist", unlinked]]);
  } finally {
    db.prepare("DELETE FROM users WHERE id = ?").run(userId);
    deleteIndexedFile(source, filePath);
    removeArtistsNamed(artist);
    await rm(root, { recursive: true, force: true });
  }
});

test("a file retagged onto another album leaves no empty track or album behind", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "aurral-library-retagged-"));
  const source = `test-retagged-${process.pid}`;
  const artist = `Retagged ${process.pid}`;
  const first = await createAudioFile(root, `${artist}/Old/01.flac`);
  const second = await createAudioFile(root, `${artist}/Old/02.flac`);
  const albumOf = { [first]: "Old", [second]: "Old" };
  const scan = () =>
    scanMusicRoot({
      rootPath: root,
      source,
      force: true,
      metadataReader: async (filePath: string) =>
        untagged(
          artist,
          requireFixture(albumOf[filePath]),
          filePath === first ? "One" : "Two",
          filePath === first ? 1 : 2,
        ),
    });
  try {
    await scan();
    albumOf[second] = "New";
    await scan();
    assert.deepEqual(
      artistAlbums(artist).map(({ title, tracks }) => [title, tracks]),
      [
        ["New", 1],
        ["Old", 1],
      ],
    );

    albumOf[first] = "New";
    await scan();
    assert.deepEqual(
      artistAlbums(artist).map(({ title, tracks }) => [title, tracks]),
      [["New", 2]],
    );
    assert.equal(
      db
        .prepare<unknown[], number>(
          `SELECT COUNT(*) FROM library_tracks AS track WHERE track.title IN ('One', 'Two')
         AND track.identity_key LIKE ? AND NOT EXISTS (SELECT 1 FROM library_media_files AS media WHERE media.track_id = track.id)`,
        )
        .pluck()
        .get(`%${artist.toLowerCase()}%`),
      0,
    );
  } finally {
    deleteIndexedFile(source, first);
    deleteIndexedFile(source, second);
    await rm(root, { recursive: true, force: true });
  }
});

test("a scan folds an album an earlier scan left without files into the album its files moved to, and removes ones with nowhere to go but keeps their favorites", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "aurral-library-leftover-"));
  const source = `test-leftover-${process.pid}`;
  const artist = `Leftover ${process.pid}`;
  const userId = 9600 + (process.pid % 300);
  const filePath = await createAudioFile(root, `${artist}/7 Devils/08 - Jesus.flac`);
  const reader = async () => untagged(artist, "7 Devils", "Jesus", 8);
  try {
    await scanMusicRoot({ rootPath: root, source, metadataReader: reader });
    const left = fileRows(source, filePath);
    const artistId = db
      .prepare<unknown[], Rows.LibraryAlbumsRow["artist_id"]>(
        "SELECT artist_id FROM library_albums WHERE id = ?",
      )
      .pluck()
      .get(requireValue(left).albumId);
    const twinAlbum = upsertLibraryAlbum({
      identityKey: "release-group:0ef07919-a3b3-47fd-a8ce-7e9a54543c9c",
      artistId: requireFixture(artistId),
      title: "7 Devils",
      syncSearch: false,
    });
    const twinTrack = upsertLibraryTrack({
      identityKey: "recording:466ad431-4159-4b53-ac9e-aac9599d9786",
      title: "Jesus",
      syncSearch: false,
    });
    linkLibraryAlbumTrack({
      albumId: twinAlbum.id,
      trackId: twinTrack.id,
      discNumber: 1,
      trackNumber: 8,
      syncSearch: false,
    });
    db.prepare(
      "UPDATE library_media_files SET album_id = ?, track_id = ? WHERE source = ? AND path = ?",
    ).run(twinAlbum.id, twinTrack.id, source, filePath);
    const lonely = (title: string, key: string) => {
      const album = upsertLibraryAlbum({
        identityKey: `name:album:${key}`,
        artistId: requireFixture(artistId),
        title,
        syncSearch: false,
      });
      const track = upsertLibraryTrack({
        identityKey: `name:track:${key}`,
        title,
        syncSearch: false,
      });
      linkLibraryAlbumTrack({
        albumId: album.id,
        trackId: track.id,
        discNumber: 1,
        trackNumber: 1,
        syncSearch: false,
      });
      return track;
    };
    lonely("Gone Elsewhere", `${artist} gone`);
    const kept = lonely("Still Starred", `${artist} starred`);
    starFor(
      userId,
      ["album", requireValue(left).albumKey],
      ["song", requireValue(left).trackKey],
      ["song", kept.identity_key],
    );

    await scanMusicRoot({ rootPath: root, source, metadataReader: reader });

    assert.deepEqual(
      artistAlbums(artist).map(({ title, tracks }) => [title, tracks]),
      [["7 Devils", 1]],
    );
    assert.deepEqual(fileRows(source, filePath), {
      albumId: twinAlbum.id,
      trackId: twinTrack.id,
      albumKey: twinAlbum.identity_key,
      trackKey: twinTrack.identity_key,
    });
    assert.deepEqual(starredKeys(userId), [
      ["album", twinAlbum.identity_key],
      ["song", kept.identity_key],
      ["song", twinTrack.identity_key],
    ]);
  } finally {
    db.prepare("DELETE FROM users WHERE id = ?").run(userId);
    deleteIndexedFile(source, filePath);
    await rm(root, { recursive: true, force: true });
  }
});

const tagged = (
  artist: string,
  album: string,
  title: string,
  track: number,
  releaseGroup: string,
  recording: string,
) => {
  const metadata = untagged(artist, album, title, track);
  Object.assign(metadata.common, {
    mbReleaseGroupId: releaseGroup,
    mbRecordingId: recording,
  });
  return metadata;
};

const filesOnTrack = (trackId: number) =>
  db
    .prepare<unknown[], Rows.LibraryMediaFilesRow["path"]>(
      "SELECT path FROM library_media_files WHERE track_id = ? ORDER BY path",
    )
    .pluck()
    .all(trackId);

test("an album split between untagged and tagged files is one album that lists each song once, through rescans", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "aurral-library-split-"));
  const source = `test-split-${process.pid}`;
  const artist = `Split ${process.pid}`;
  const userId = 9900 + (process.pid % 90);
  const releaseGroup = "6c4a1b2e-3d4f-4a5b-8c6d-7e8f9a0b1c2d";
  const tags: Record<
    string,
    Awaited<
      ReturnType<NonNullable<NonNullable<Parameters<typeof scanMusicRoot>[0]>["metadataReader"]>>
    >
  > = {};
  const reader = async (filePath: string) => requireFixture(tags[filePath]);
  const copy = await createAudioFile(root, `${artist}/Mellon Collie/01 Tonight.flac`);
  const only = await createAudioFile(root, `${artist}/Mellon Collie/02 Zero.flac`);
  tags[copy] = untagged(artist, "Mellon Collie", "Tonight, Tonight", 1);
  tags[only] = untagged(artist, "Mellon Collie", "Zero", 2);
  try {
    await scanMusicRoot({ rootPath: root, source, metadataReader: reader });
    starFor(userId, ["album", requireValue(fileRows(source, only)).albumKey]);
    const original = await createAudioFile(
      root,
      `${artist}/Mellon Collie (Tagged)/01 Tonight.flac`,
    );
    tags[original] = tagged(
      artist,
      "Mellon Collie",
      "Tonight, Tonight",
      1,
      releaseGroup,
      "0a1b2c3d-4e5f-4a6b-8c7d-8e9f0a1b2c3d",
    );

    for (const force of [false, true]) {
      await scanMusicRoot({
        rootPath: root,
        source,
        force,
        metadataReader: reader,
      });
      assert.deepEqual(
        artistAlbums(artist).map(({ title, identityKey, tracks }) => [title, identityKey, tracks]),
        [["Mellon Collie", `release-group:${releaseGroup}`, 2]],
      );
      assert.deepEqual(
        filesOnTrack(requireValue(fileRows(source, original)).trackId),
        [copy, original].sort(),
      );
      assert.deepEqual(starredKeys(userId), [["album", `release-group:${releaseGroup}`]]);
    }
  } finally {
    db.prepare("DELETE FROM users WHERE id = ?").run(userId);
    for (const filePath of Object.keys(tags)) deleteIndexedFile(source, filePath);
    await rm(root, { recursive: true, force: true });
  }
});

test("an untagged file joins the one of an artist's same-titled releases that lists its song", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "aurral-library-same-title-"));
  const source = `test-same-title-${process.pid}`;
  const artist = `Same Title ${process.pid}`;
  const tags: Record<
    string,
    Awaited<
      ReturnType<NonNullable<NonNullable<Parameters<typeof scanMusicRoot>[0]>["metadataReader"]>>
    >
  > = {};
  const blue = await createAudioFile(root, `${artist}/Blue/04 Buddy Holly.flac`);
  const green = await createAudioFile(root, `${artist}/Green/03 Hash Pipe.flac`);
  tags[blue] = tagged(
    artist,
    "Weezer",
    "Buddy Holly",
    4,
    "1b2c3d4e-5f6a-4b7c-8d9e-0f1a2b3c4d5e",
    "2c3d4e5f-6a7b-4c8d-9e0f-1a2b3c4d5e6f",
  );
  tags[green] = tagged(
    artist,
    "Weezer",
    "Hash Pipe",
    3,
    "3d4e5f6a-7b8c-4d9e-8f0a-1b2c3d4e5f6a",
    "4e5f6a7b-8c9d-4e0f-8a1b-2c3d4e5f6a7b",
  );
  const reader = async (filePath: string) => requireFixture(tags[filePath]);
  try {
    await scanMusicRoot({ rootPath: root, source, metadataReader: reader });
    const copy = await createAudioFile(root, `${artist}/Weezer/04 Buddy Holly.mp3`);
    tags[copy] = untagged(artist, "Weezer", "Buddy Holly", 4);
    await scanMusicRoot({ rootPath: root, source, metadataReader: reader });

    assert.deepEqual(
      artistAlbums(artist).map(({ title, tracks }) => [title, tracks]),
      [
        ["Weezer", 1],
        ["Weezer", 1],
      ],
    );
    assert.equal(
      requireValue(fileRows(source, copy)).trackId,
      requireValue(fileRows(source, blue)).trackId,
    );
  } finally {
    for (const filePath of Object.keys(tags)) deleteIndexedFile(source, filePath);
    await rm(root, { recursive: true, force: true });
  }
});

test("a Library tidy with nothing to change never waits for another process's write", () => {
  reconcileLibraryAlbums();
  const other = new Database(db.name);
  db.pragma("busy_timeout = 0");
  try {
    other.exec("BEGIN IMMEDIATE");
    reconcileLibraryAlbums();
  } finally {
    other.exec("ROLLBACK");
    other.close();
    db.pragma("busy_timeout = 5000");
  }
});

test("a scan removes albums nobody can play or asked for, and keeps the ones someone asked for", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "aurral-library-owners-"));
  const artistName = `Owners ${process.pid}`;
  const leftoverName = `Catalogue Only ${process.pid}`;
  const artist = upsertLibraryArtist({
    identityKey: `name:artist:owners ${process.pid}`,
    name: artistName,
    syncSearch: false,
  });
  const leftoverArtist = upsertLibraryArtist({
    identityKey: `name:artist:catalogue ${process.pid}`,
    name: leftoverName,
    syncSearch: false,
  });
  const album = (
    owner: import("../../backend/db/rows.ts").LibraryArtistsRow,
    title: string,
    metadata: NonNullable<Parameters<typeof upsertLibraryAlbum>[0]>["metadata"],
    management: Omit<
      Parameters<typeof setLibraryManagement>[0],
      "entityKind" | "entityId"
    > | null = null,
  ) => {
    const row = upsertLibraryAlbum({
      identityKey: `owners:${process.pid}:${title}`,
      artistId: owner.id,
      title,
      metadata,
      syncSearch: false,
    });
    const track = upsertLibraryTrack({
      identityKey: `owners:${process.pid}:${title}:track`,
      title: `${title} Song`,
      syncSearch: false,
    });
    linkLibraryAlbumTrack({
      albumId: row.id,
      trackId: track.id,
      trackNumber: 1,
      syncSearch: false,
    });
    if (management) setLibraryManagement({ entityKind: "album", entityId: row.id, ...management });
    return track;
  };
  const catalogueRecord = {
    foreignAlbumId: "5f6a7b8c-9d0e-4f1a-8b2c-3d4e5f6a7b8c",
    profileId: 1,
    anyReleaseOk: true,
    monitored: true,
  };
  const catalogueTrack = album(artist, "Catalogue", catalogueRecord);
  album(leftoverArtist, "Catalogue Elsewhere", catalogueRecord);
  album(
    artist,
    "Scanned Away",
    { tags: { album: "Scanned Away" }, monitored: false },
    { managed: true },
  );
  album(
    artist,
    "Requested",
    { librarySource: "aurral", trackListComplete: true, monitored: true },
    { managed: true, monitorMode: "monitored" },
  );
  album(
    artist,
    "Unmonitored",
    { librarySource: "aurral", trackListComplete: true, monitored: false },
    { managed: true, monitorMode: "unmonitored" },
  );
  const wanted = upsertLibraryAlbum({
    identityKey: `owners:${process.pid}:Wanted`,
    artistId: artist.id,
    title: "Wanted",
    metadata: { librarySource: "aurral", monitored: true },
    syncSearch: false,
  });
  setLibraryManagement({ entityKind: "album", entityId: wanted.id, monitorMode: "monitored" });
  const leftover = upsertLibraryAlbum({
    identityKey: `name:album:owners ${process.pid}:wanted`,
    artistId: artist.id,
    title: "Wanted",
    syncSearch: false,
  });
  const leftoverTrack = upsertLibraryTrack({
    identityKey: `name:track:owners ${process.pid}:wanted`,
    title: "Wanted Song",
    syncSearch: false,
  });
  linkLibraryAlbumTrack({
    albumId: leftover.id,
    trackId: leftoverTrack.id,
    trackNumber: 1,
    syncSearch: false,
  });
  try {
    await scanMusicRoot({ rootPath: root, source: `test-owners-${process.pid}` });

    assert.deepEqual(
      artistAlbums(artistName).map(({ title }) => title),
      ["Requested", "Unmonitored", "Wanted"],
    );
    assert.equal(
      db
        .prepare<unknown[], number>(
          "SELECT COUNT(*) FROM library_management WHERE entity_kind = 'album' AND entity_id = ?",
        )
        .pluck()
        .get(wanted.id),
      1,
    );
    assert.deepEqual(artistAlbums(leftoverName), []);
    assert.equal(
      db
        .prepare<unknown[], number>("SELECT COUNT(*) FROM library_artists WHERE name = ?")
        .pluck()
        .get(leftoverName),
      0,
    );
    assert.equal(
      db
        .prepare<unknown[], number>("SELECT COUNT(*) FROM library_tracks WHERE id = ?")
        .pluck()
        .get(catalogueTrack.id),
      0,
    );
  } finally {
    removeArtistsNamed(`Owners ${process.pid}`);
    removeArtistsNamed(`Catalogue Only ${process.pid}`);
    await rm(root, { recursive: true, force: true });
  }
});

test("songs a catalogue album shares with other albums keep their identity and stop matching its title when it folds or goes", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "aurral-library-shared-recording-"));
  const source = `test-shared-recording-${process.pid}`;
  const artist = `Shared Recording ${process.pid}`;
  const blueTitle = `Blue ${process.pid}`;
  const vaultTitle = `Vault ${process.pid}`;
  const tags: Record<
    string,
    Awaited<
      ReturnType<NonNullable<NonNullable<Parameters<typeof scanMusicRoot>[0]>["metadataReader"]>>
    >
  > = {};
  const blue = await createAudioFile(root, `${artist}/Blue/04 Buddy Holly.flac`);
  const hit = await createAudioFile(root, `${artist}/Hits/01 Buddy Holly.flac`);
  const rarity = await createAudioFile(root, `${artist}/Hits/02 Susanne.flac`);
  const hitsGroup = "2a3b4c5d-6e7f-4a8b-8c9d-0e1f2a3b4c5d";
  tags[blue] = tagged(
    artist,
    blueTitle,
    "Buddy Holly",
    4,
    "0e1f2a3b-4c5d-4e6f-8a7b-8c9d0e1f2a3b",
    "1f2a3b4c-5d6e-4f7a-8b8c-9d0e1f2a3b4c",
  );
  tags[hit] = tagged(
    artist,
    "Greatest Hits",
    "Buddy Holly",
    1,
    hitsGroup,
    "3b4c5d6e-7f8a-4b9c-8d0e-1f2a3b4c5d6e",
  );
  tags[rarity] = tagged(
    artist,
    "Greatest Hits",
    "Susanne",
    2,
    hitsGroup,
    "6e7f8a9b-0c1d-4e2f-8a3b-4c5d6e7f8a9b",
  );
  const reader = async (filePath: string) => requireFixture(tags[filePath]);
  const searchedTracks = (query: string) =>
    getLibrarySearchPage({ query }).tracks.tracks.map((track) => Number(track.id));
  try {
    await scanMusicRoot({ rootPath: root, source, metadataReader: reader });
    const before = Object.fromEntries(
      Object.keys(tags).map((filePath) => [filePath, fileRows(source, filePath)]),
    );
    const artistId = db
      .prepare<unknown[], Rows.LibraryAlbumsRow["artist_id"]>(
        "SELECT artist_id FROM library_albums WHERE id = ?",
      )
      .pluck()
      .get(requireValue(before[hit]).albumId);
    const catalogued: [string, string, string, number][] = [
      [vaultTitle, "5d6e7f8a-9b0c-4d1e-8f2a-3b4c5d6e7f8a", rarity, 1],
      [blueTitle, "4c5d6e7f-8a9b-4c0d-8e1f-2a3b4c5d6e7f", hit, 4],
    ];
    for (const [title, releaseGroup, filePath, trackNumber] of catalogued) {
      const catalogue = upsertLibraryAlbum({
        identityKey: `release-group:${releaseGroup}`,
        artistId: requireFixture(artistId),
        title,
        metadata: { foreignAlbumId: releaseGroup, monitored: true },
      });
      linkLibraryAlbumTrack({
        albumId: catalogue.id,
        trackId: requireValue(before[filePath]).trackId,
        discNumber: 1,
        trackNumber,
      });
    }
    assert.deepEqual(searchedTracks(vaultTitle), [requireValue(before[rarity]).trackId]);
    assert.deepEqual(
      searchedTracks(blueTitle).sort(),
      [requireValue(before[blue]).trackId, requireValue(before[hit]).trackId].sort(),
    );

    await scanMusicRoot({ rootPath: root, source, metadataReader: reader });

    assert.deepEqual(
      artistAlbums(artist).map(({ title, tracks }) => [title, tracks]),
      [
        [blueTitle, 1],
        ["Greatest Hits", 2],
      ],
    );
    for (const filePath of Object.keys(tags))
      assert.deepEqual(fileRows(source, filePath), before[filePath]);
    assert.deepEqual(searchedTracks(vaultTitle), []);
    assert.deepEqual(searchedTracks(blueTitle), [requireValue(before[blue]).trackId]);
  } finally {
    for (const filePath of Object.keys(tags)) deleteIndexedFile(source, filePath);
    await rm(root, { recursive: true, force: true });
  }
});

test("a song whose file is gone leaves an album nobody asked for, and stays on one someone asked for, even when another file cannot be read", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "aurral-library-missing-"));
  const source = `test-missing-${process.pid}`;
  const artist = `Missing ${process.pid}`;
  const tags: Record<
    string,
    Awaited<
      ReturnType<NonNullable<NonNullable<Parameters<typeof scanMusicRoot>[0]>["metadataReader"]>>
    >
  > = {};
  const file = async (album: string, title: string, track: number, extension: string = "flac") => {
    const filePath = await createAudioFile(
      root,
      `${artist}/${album}/${track} ${title}.${extension}`,
    );
    tags[filePath] = untagged(artist, album, title, track);
    return filePath;
  };
  const headlight = await file("Horse", "One Headlight", 1);
  const lostCopy = await file("Horse", "One Headlight", 1, "m4a");
  const marlenas = await file("Horse", "Three Marlenas", 2);
  await file("Requested", "Kept", 1);
  const coming = await file("Requested", "Coming", 2);
  const lonely = await file("Unplugged", "Lonely", 1);
  const unreadable = new Set<string>();
  const scan = () =>
    scanMusicRoot({
      rootPath: root,
      source,
      metadataReader: async (filePath: string) => {
        if (unreadable.has(filePath)) throw new Error("unreadable");
        return requireFixture(tags[filePath]);
      },
    });
  try {
    await scan();
    const catalogueTrack = upsertLibraryTrack({
      identityKey: `missing:${process.pid}:difference`,
      title: "The Difference",
      monitored: true,
      syncSearch: false,
    });
    linkLibraryAlbumTrack({
      albumId: requireValue(requireValue(fileRows(source, headlight)).albumId),
      trackId: catalogueTrack.id,
      trackNumber: 3,
      syncSearch: false,
    });
    setLibraryManagement({
      entityKind: "album",
      entityId: requireValue(fileRows(source, coming)).albumId,
      monitorMode: "monitored",
    });
    const comingTrack = requireValue(fileRows(source, coming)).trackId;
    for (const filePath of [lostCopy, marlenas, coming, lonely]) await rm(filePath);
    await utimes(headlight, new Date(), new Date(Date.now() + 60_000));
    unreadable.add(headlight);
    unreadable.add(await createAudioFile(root, `${artist}/Unplugged/2 Partial.flac`));

    await scan();

    assert.deepEqual(
      artistAlbums(artist).map(({ title, tracks }) => [title, tracks]),
      [
        ["Horse", 1],
        ["Requested", 2],
      ],
    );
    assert.deepEqual(filesOnTrack(requireValue(fileRows(source, headlight)).trackId), [headlight]);
    assert.deepEqual(filesOnTrack(comingTrack), []);

    await file("Horse", "Three Marlenas", 2);
    await scan();

    assert.deepEqual(
      artistAlbums(artist).map(({ title, tracks }) => [title, tracks]),
      [
        ["Horse", 2],
        ["Requested", 2],
      ],
    );
  } finally {
    for (const filePath of Object.keys(tags)) deleteIndexedFile(source, filePath);
    removeArtistsNamed(artist);
    await rm(root, { recursive: true, force: true });
  }
});

test("a folder left empty, as by a disconnected drive, keeps its songs until the files come back", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "aurral-library-unplugged-"));
  const source = `test-unplugged-${process.pid}`;
  const artist = `Unplugged ${process.pid}`;
  const tags: Record<
    string,
    Awaited<
      ReturnType<NonNullable<NonNullable<Parameters<typeof scanMusicRoot>[0]>["metadataReader"]>>
    >
  > = {};
  const drive: [string, number][] = [
    ["Plugged", 1],
    ["In", 2],
  ];
  for (const [title, track] of drive) {
    tags[await createAudioFile(root, `${artist}/Drive/${track} ${title}.flac`)] = untagged(
      artist,
      "Drive",
      title,
      track,
    );
  }
  const scan = () =>
    scanMusicRoot({
      rootPath: root,
      source,
      metadataReader: async (filePath: string) => requireFixture(tags[filePath]),
    });
  const rows = () => Object.keys(tags).map((filePath) => fileRows(source, filePath));
  const available = () =>
    db
      .prepare<unknown[], Rows.LibraryMediaFilesRow["available"]>(
        "SELECT available FROM library_media_files WHERE source = ? ORDER BY path",
      )
      .pluck()
      .all(source);
  try {
    await scan();
    const before = rows();
    await rm(path.join(root, artist), { recursive: true });
    await mkdir(path.join(root, "_flows"));

    await scan();

    assert.deepEqual(rows(), before);
    assert.deepEqual(available(), [0, 0]);

    for (const filePath of Object.keys(tags))
      await createAudioFile(root, path.relative(root, filePath));
    await scan();

    assert.deepEqual(rows(), before);
    assert.deepEqual(available(), [1, 1]);
  } finally {
    for (const filePath of Object.keys(tags)) deleteIndexedFile(source, filePath);
    removeArtistsNamed(artist);
    await rm(root, { recursive: true, force: true });
  }
});

test("an untagged track several albums list becomes each album's own tagged track for that album's files", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "aurral-library-shared-untagged-"));
  const source = `test-shared-untagged-${process.pid}`;
  const elsewhere = `test-shared-untagged-elsewhere-${process.pid}`;
  const artist = `Shared Untagged ${process.pid}`;
  const tags: Record<
    string,
    Awaited<
      ReturnType<NonNullable<NonNullable<Parameters<typeof scanMusicRoot>[0]>["metadataReader"]>>
    >
  > = {};
  const first = await createAudioFile(root, `${artist}/First/01 Song.flac`);
  const second = await createAudioFile(root, `${artist}/Second/01 Song.flac`);
  tags[first] = tagged(
    artist,
    "First",
    "Song",
    1,
    "a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d",
    "b2c3d4e5-f6a7-4b8c-9d0e-1f2a3b4c5d6e",
  );
  tags[second] = tagged(
    artist,
    "Second",
    "Song",
    1,
    "c3d4e5f6-a7b8-4c9d-8e1f-2a3b4c5d6e7f",
    "d4e5f6a7-b8c9-4d0e-8f2a-3b4c5d6e7f8a",
  );
  const scan = () =>
    scanMusicRoot({
      rootPath: root,
      source,
      metadataReader: async (filePath: string) => requireFixture(tags[filePath]),
    });
  const copies: string[] = [];
  try {
    await scan();
    const rows = [fileRows(source, first), fileRows(source, second)];
    const artistId = db
      .prepare<unknown[], Rows.LibraryAlbumsRow["artist_id"]>(
        "SELECT artist_id FROM library_albums WHERE id = ?",
      )
      .pluck()
      .get(requireValue(rows[0]).albumId);
    const leftover = upsertLibraryAlbum({
      identityKey: `name:album:shared untagged ${process.pid}`,
      artistId: requireFixture(artistId),
      title: "First",
      syncSearch: false,
    });
    const shared = upsertLibraryTrack({
      identityKey: `name:track:shared untagged ${process.pid}:song`,
      title: "Song",
      syncSearch: false,
    });
    for (const albumId of [leftover.id, ...rows.map((row) => requireValue(row).albumId)]) {
      linkLibraryAlbumTrack({
        albumId: requireFixture(albumId),
        trackId: shared.id,
        discNumber: 1,
        trackNumber: 1,
        syncSearch: false,
      });
    }
    for (const row of rows) {
      const copy = path.join(root, "elsewhere", `${requireValue(row).albumId}.mp3`);
      upsertLibraryMediaFile({
        trackId: shared.id,
        albumId: requireValue(row).albumId,
        source: elsewhere,
        path: copy,
      });
      copies.push(copy);
    }

    await scan();

    assert.deepEqual(
      artistAlbums(artist).map(({ title, tracks }) => [title, tracks]),
      [
        ["First", 1],
        ["Second", 1],
      ],
    );
    assert.deepEqual(filesOnTrack(requireValue(rows[0]).trackId), [first, copies[0]].sort());
    assert.deepEqual(filesOnTrack(requireValue(rows[1]).trackId), [second, copies[1]].sort());
  } finally {
    for (const copy of copies) deleteIndexedFile(elsewhere, copy);
    for (const filePath of Object.keys(tags)) deleteIndexedFile(source, filePath);
    await rm(root, { recursive: true, force: true });
  }
});

test("a scan that removes an album moves the Library's last-modified time forward, so clients drop it", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "aurral-library-removal-time-"));
  const artistName = `Removal Time ${process.pid}`;
  const artist = upsertLibraryArtist({
    identityKey: `name:artist:removal time ${process.pid}`,
    name: artistName,
    syncSearch: false,
  });
  upsertLibraryAlbum({
    identityKey: `removal-time:${process.pid}`,
    artistId: artist.id,
    title: "Never Downloaded",
    syncSearch: false,
  });
  const before = getLibraryIndexLastModified();
  assert.ok(before != null);
  try {
    await scanMusicRoot({ rootPath: root, source: `test-removal-time-${process.pid}` });

    assert.deepEqual(artistAlbums(artistName), []);
    assert.ok(requireValue(getLibraryIndexLastModified()) > before);
  } finally {
    removeArtistsNamed(artistName);
    await rm(root, { recursive: true, force: true });
  }
});

test("a file gone from an album someone asked for moves the Library's last-modified time forward", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "aurral-library-gone-time-"));
  const source = `test-gone-time-${process.pid}`;
  const artist = `Gone Time ${process.pid}`;
  const filePath = await createAudioFile(root, `${artist}/Requested/01 Song.flac`);
  const scan = () =>
    scanMusicRoot({
      rootPath: root,
      source,
      metadataReader: async () => untagged(artist, "Requested", "Song"),
    });
  try {
    await scan();
    setLibraryManagement({
      entityKind: "album",
      entityId: requireValue(fileRows(source, filePath)).albumId,
      monitorMode: "monitored",
    });
    const before = getLibraryIndexLastModified();
    assert.ok(before != null);
    await rm(filePath);

    await scan();

    assert.deepEqual(
      artistAlbums(artist).map(({ title, tracks }) => [title, tracks]),
      [["Requested", 1]],
    );
    assert.ok(requireValue(getLibraryIndexLastModified()) > before);
  } finally {
    removeArtistsNamed(artist);
    await rm(root, { recursive: true, force: true });
  }
});

test("a file row naming an album its track is not on shows on the track's album when that empty album goes", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "aurral-library-stray-"));
  const source = `test-stray-${process.pid}`;
  const elsewhere = `test-stray-elsewhere-${process.pid}`;
  const artist = `Stray ${process.pid}`;
  const strayPath = path.join(root, "elsewhere", "Where Is My Mind.flac");
  const filePath = await createAudioFile(
    root,
    `${artist}/Death to the Pixies/01 Where Is My Mind.flac`,
  );
  const reader = async () =>
    tagged(
      artist,
      "Death to the Pixies",
      "Where Is My Mind?",
      1,
      "6a7b8c9d-0e1f-4a2b-8c3d-4e5f6a7b8c9d",
      "7b8c9d0e-1f2a-4b3c-8d4e-5f6a7b8c9d0e",
    );
  try {
    await scanMusicRoot({ rootPath: root, source, metadataReader: reader });
    const twin = fileRows(source, filePath);
    const artistId = db
      .prepare<unknown[], Rows.LibraryAlbumsRow["artist_id"]>(
        "SELECT artist_id FROM library_albums WHERE id = ?",
      )
      .pluck()
      .get(requireValue(twin).albumId);
    const leftover = upsertLibraryAlbum({
      identityKey: `name:album:stray ${process.pid}`,
      artistId: requireFixture(artistId),
      title: "Pixies Rarities",
      syncSearch: false,
    });
    const leftoverTrack = upsertLibraryTrack({
      identityKey: `name:track:stray ${process.pid}`,
      title: "Where Is My Mind?",
      syncSearch: false,
    });
    linkLibraryAlbumTrack({
      albumId: leftover.id,
      trackId: leftoverTrack.id,
      trackNumber: 0,
      syncSearch: false,
    });
    upsertLibraryMediaFile({
      trackId: requireValue(twin).trackId,
      albumId: leftover.id,
      source: elsewhere,
      path: strayPath,
    });

    await scanMusicRoot({ rootPath: root, source, metadataReader: reader });

    assert.deepEqual(
      artistAlbums(artist).map(({ title, tracks }) => [title, tracks]),
      [["Death to the Pixies", 1]],
    );
    assert.equal(requireValue(fileRows(elsewhere, strayPath)).albumId, requireValue(twin).albumId);
    assert.deepEqual(filesOnTrack(requireValue(twin).trackId), [filePath, strayPath].sort());
  } finally {
    deleteIndexedFile(elsewhere, strayPath);
    deleteIndexedFile(source, filePath);
    await rm(root, { recursive: true, force: true });
  }
});

test("scanMusicRoot reads Aurral identity markers from portable comments", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "aurral-library-comment-metadata-"));
  const source = `test-comment-metadata-${process.pid}`;
  let filePath: string | undefined;
  try {
    filePath = await createAudioFile(root, "Aurral Artist/Aurral Album/01 Track.flac");
    await scanMusicRoot({
      rootPath: root,
      source,
      metadataReader: async () => ({
        common: {
          comments: [
            {
              text: 'AURRAL_IDS={"artistMbid":"11111111-1111-4111-1111-111111111111","albumMbid":"22222222-2222-2222-2222-222222222222","trackMbid":"33333333-3333-3333-3333-333333333333"}',
            },
          ],
        },
        format: {},
      }),
    });
    const indexed = db
      .prepare<
        unknown[],
        {
          artistMbid: Rows.LibraryArtistsRow["mbid"];
          releaseGroupMbid: Rows.LibraryAlbumsRow["release_group_mbid"];
          trackMbid: Rows.LibraryTracksRow["mbid"];
        }
      >(
        `SELECT artist.mbid AS artistMbid, album.release_group_mbid AS releaseGroupMbid,
        track.mbid AS trackMbid
       FROM library_media_files AS media
       JOIN library_tracks AS track ON track.id = media.track_id
       JOIN library_album_tracks AS album_track ON album_track.track_id = track.id
       JOIN library_albums AS album ON album.id = album_track.album_id
       JOIN library_artists AS artist ON artist.id = album.artist_id
       WHERE media.source = ? AND media.path = ?`,
      )
      .get(source, filePath);

    assert.deepEqual(indexed, {
      artistMbid: "11111111-1111-4111-1111-111111111111",
      releaseGroupMbid: "22222222-2222-2222-2222-222222222222",
      trackMbid: "33333333-3333-3333-3333-333333333333",
    });
  } finally {
    if (filePath) deleteIndexedFile(source, filePath);
    await rm(root, { recursive: true, force: true });
  }
});

test("scan metadata keeps recording, release-track, release group, and edition IDs distinct", () => {
  const file = "/music/Artist/Album/01 Track.flac";
  const group = "11111111-1111-4111-8111-111111111111";
  const edition = "22222222-2222-4222-8222-222222222222";
  const releaseTrack = "33333333-3333-4333-8333-333333333333";
  const recording = "44444444-4444-4444-8444-444444444444";
  const metadata = { common: { mbReleaseTrackId: releaseTrack }, format: {} };
  const groupOnly = buildMetadataRecord(
    applyMetadataEnrichment(metadata, { albumMbid: group }),
    file,
    "/music",
  );
  assert.deepEqual(
    [groupOnly.releaseGroupMbid, groupOnly.albumMbid, groupOnly.trackMbid],
    [group, null, null],
  );

  const matched = buildMetadataRecord(
    applyMetadataEnrichment(metadata, {
      albumMbid: group,
      releaseMbid: edition,
      trackMbid: recording,
    }),
    file,
    "/music",
  );
  assert.deepEqual(
    [matched.releaseGroupMbid, matched.albumMbid, matched.trackMbid],
    [group, edition, recording],
  );
});

test("scanMusicRoot reads Aurral identity markers from grouping tags", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "aurral-library-grouping-metadata-"));
  const source = `test-grouping-metadata-${process.pid}`;
  let filePath: string | undefined;
  try {
    filePath = await createAudioFile(root, "Aurral Artist/Aurral Album/01 Track.m4a");
    await scanMusicRoot({
      rootPath: root,
      source,
      metadataReader: async () => ({
        common: {
          grouping: 'AURRAL_IDS={"trackMbid":"33333333-3333-3333-3333-333333333333"}',
          comments: [
            {
              text: 'AURRAL_IDS={"artistMbid":"11111111-1111-4111-1111-111111111111","albumMbid":"22222222-2222-2222-2222-222222222222"}',
            },
          ],
        },
        format: {},
      }),
    });
    const indexed = db
      .prepare<
        unknown[],
        {
          artistMbid: Rows.LibraryArtistsRow["mbid"];
          releaseGroupMbid: Rows.LibraryAlbumsRow["release_group_mbid"];
          trackMbid: Rows.LibraryTracksRow["mbid"];
        }
      >(
        `SELECT artist.mbid AS artistMbid, album.release_group_mbid AS releaseGroupMbid,
        track.mbid AS trackMbid
       FROM library_media_files AS media
       JOIN library_tracks AS track ON track.id = media.track_id
       JOIN library_album_tracks AS album_track ON album_track.track_id = track.id
       JOIN library_albums AS album ON album.id = album_track.album_id
       JOIN library_artists AS artist ON artist.id = album.artist_id
       WHERE media.source = ? AND media.path = ?`,
      )
      .get(source, filePath);

    assert.deepEqual(indexed, {
      artistMbid: "11111111-1111-4111-1111-111111111111",
      releaseGroupMbid: "22222222-2222-2222-2222-222222222222",
      trackMbid: "33333333-3333-3333-3333-333333333333",
    });
  } finally {
    if (filePath) deleteIndexedFile(source, filePath);
    await rm(root, { recursive: true, force: true });
  }
});

test("scanMusicRoot reads Aurral identity markers from native ID3 comments", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "aurral-library-native-comment-metadata-"));
  const source = `test-native-comment-metadata-${process.pid}`;
  let filePath: string | undefined;

  try {
    filePath = await createAudioFile(root, "Aurral Artist/Aurral Album/01 Track.mp3");

    await scanMusicRoot({
      rootPath: root,
      source,
      metadataReader: async () => ({
        common: {
          albumArtist: "Aurral Artist",
          artist: "Aurral Artist",
          album: "Aurral Album",
          title: "Track",
          mbReleaseTrackId: "44444444-4444-4444-8444-444444444444",
        },
        native: {
          "ID3v2.4": [
            {
              id: "TXXX:comment",
              value:
                'AURRAL_IDS={"artistMbid":"11111111-1111-4111-8111-111111111111","albumMbid":"22222222-2222-4222-8222-222222222222","trackMbid":"33333333-3333-4333-8333-333333333333"}',
            },
          ],
        },
        format: {},
      }),
    });

    const indexed = db
      .prepare<
        unknown[],
        {
          artistMbid: Rows.LibraryArtistsRow["mbid"];
          releaseGroupMbid: Rows.LibraryAlbumsRow["release_group_mbid"];
          trackMbid: Rows.LibraryTracksRow["mbid"];
        }
      >(
        `SELECT artist.mbid AS artistMbid, album.release_group_mbid AS releaseGroupMbid,
        track.mbid AS trackMbid
       FROM library_media_files AS media
       JOIN library_tracks AS track ON track.id = media.track_id
       JOIN library_album_tracks AS album_track ON album_track.track_id = track.id
       JOIN library_albums AS album ON album.id = album_track.album_id
       JOIN library_artists AS artist ON artist.id = album.artist_id
       WHERE media.source = ? AND media.path = ?`,
      )
      .get(source, filePath);

    assert.deepEqual(indexed, {
      artistMbid: "11111111-1111-4111-8111-111111111111",
      releaseGroupMbid: "22222222-2222-4222-8222-222222222222",
      trackMbid: "33333333-3333-4333-8333-333333333333",
    });
  } finally {
    if (filePath) deleteIndexedFile(source, filePath);
    await rm(root, { recursive: true, force: true });
  }
});

test("a rescan leaves the songs of files in another folder, and drops ones an older scan took from a folder it skips", async () => {
  const roots = await Promise.all([
    mkdtemp(path.join(tmpdir(), "aurral-library-scanned-")),
    mkdtemp(path.join(tmpdir(), "aurral-library-elsewhere-")),
  ]);
  const source = `test-elsewhere-${process.pid}`;
  const artist = `Elsewhere ${process.pid}`;
  const tags: Record<
    string,
    Awaited<
      ReturnType<NonNullable<NonNullable<Parameters<typeof scanMusicRoot>[0]>["metadataReader"]>>
    >
  > = {};
  try {
    for (const [root, album] of [
      [roots[0], "Scanned"],
      [roots[1], "Elsewhere"],
    ] as const) {
      tags[await createAudioFile(root, `${artist}/${album}/01 Song.flac`)] = untagged(
        artist,
        album,
        "Song",
      );
    }
    const reader = async (filePath: string) => requireFixture(tags[filePath]);
    const skipped = await createAudioFile(roots[0], `_flows/flow/${artist}/Skipped/01 Song.flac`);
    tags[skipped] = untagged(artist, "Skipped", "Song");
    for (const root of roots)
      await scanMusicRoot({ rootPath: root, source, metadataReader: reader });
    await scanMusicRoot({
      rootPath: roots[0],
      source,
      filePaths: [skipped],
      metadataReader: reader,
    });

    await scanMusicRoot({ rootPath: roots[0], source, metadataReader: reader });

    assert.deepEqual(
      artistAlbums(artist).map(({ title, tracks }) => [title, tracks]),
      [
        ["Elsewhere", 1],
        ["Scanned", 1],
      ],
    );
  } finally {
    for (const filePath of Object.keys(tags)) deleteIndexedFile(source, filePath);
    removeArtistsNamed(artist);
    await Promise.all(roots.map((root) => rm(root, { recursive: true, force: true })));
  }
});

test("a partial rescan preserves the last known-good file availability", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "aurral-library-partial-"));
  const source = `test-partial-${process.pid}`;
  try {
    await createAudioFile(root, "Artist/Album/01 Track.flac");
    await scanMusicRoot({
      rootPath: root,
      source,
      metadataReader: async () => metadata,
    });

    await scanMusicRoot({
      rootPath: root,
      source,
      metadataReader: async () => {
        throw new Error("metadata unavailable");
      },
    });
    const file = getLibrarySnapshot().files.find((entry) => entry.source === source);

    assert.equal(file?.available, 1);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("an unchanged local rescan skips metadata parsing", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "aurral-library-unchanged-"));
  const source = `test-unchanged-${process.pid}`;
  let filePath: string | undefined;
  let metadataReads = 0;
  try {
    filePath = await createAudioFile(root, "Artist/Album/01 Track.flac");
    const metadataReader = async () => {
      metadataReads += 1;
      return metadata;
    };

    await scanMusicRoot({ rootPath: root, source, metadataReader });
    await scanMusicRoot({ rootPath: root, source, metadataReader });

    assert.equal(metadataReads, 1);
  } finally {
    if (filePath) deleteIndexedFile(source, filePath);
    await rm(root, { recursive: true, force: true });
  }
});

test("a targeted local rescan refreshes a named file even when its size and timestamp are unchanged", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "aurral-library-targeted-"));
  const source = `test-targeted-${process.pid}`;
  const filePaths: string[] = [];
  const metadataReads: string[] = [];
  let currentMetadata = metadata;
  const metadataReader = async (filePath: string) => {
    metadataReads.push(filePath);
    return currentMetadata;
  };
  try {
    const first = await createAudioFile(root, "Artist/Album/01 First.flac");
    filePaths.push(first, await createAudioFile(root, "Artist/Album/02 Second.flac"));

    await scanMusicRoot({ rootPath: root, source, metadataReader });
    metadataReads.length = 0;
    currentMetadata = { ...metadata, common: { ...metadata.common, title: "Updated Step" } };
    const indexed = getLibrarySnapshot().files.find((file) => file.path === first);
    await utimes(
      first,
      requireValue(indexed)!.mtime_ms! / 1000,
      requireValue(indexed)!.mtime_ms! / 1000,
    );
    db.prepare("UPDATE library_media_files SET mtime_ms = ? WHERE source = ? AND path = ?").run(
      (await stat(first)).mtimeMs,
      source,
      first,
    );
    await scanMusicRoot({
      rootPath: root,
      source,
      changedPaths: [first],
      metadataReader,
    });

    assert.deepEqual(metadataReads, [first]);
    assert.equal(
      requireValue(getLibrarySnapshot())!.tracks.find(
        (track) => track.id === requireValue(indexed).track_id,
      )!.title,
      "Updated Step",
    );
  } finally {
    for (const filePath of filePaths) deleteIndexedFile(source, filePath);
    await rm(root, { recursive: true, force: true });
  }
});

test("a targeted rescan forgets a deleted changed file", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "aurral-library-targeted-delete-"));
  const source = `test-targeted-delete-${process.pid}`;
  let filePath: string | undefined;
  try {
    filePath = await createAudioFile(root, "Artist/Album/01 Track.flac");
    await scanMusicRoot({
      rootPath: root,
      source,
      metadataReader: async (filePath: string) => songAt(filePath),
    });
    await rm(filePath);
    await scanMusicRoot({
      rootPath: root,
      source,
      changedPaths: [filePath],
      metadataReader: async (filePath: string) => songAt(filePath),
    });

    assert.equal(
      getLibrarySnapshot().files.some((file) => file.path === filePath),
      false,
    );
  } finally {
    if (filePath) deleteIndexedFile(source, filePath);
    await rm(root, { recursive: true, force: true });
  }
});

test("path scope matching handles large watcher batches without pairwise comparisons", () => {
  const root = path.join(tmpdir(), "aurral-large-path-scope");
  const scopes = Array.from({ length: 4096 }, (_, index) =>
    path.join(root, `Artist ${index}`, "Album", `${index}.flac`),
  );
  const matchesScope = createPathScopeMatcher(scopes);
  const cpuBefore = process.cpuUsage();

  for (let index = 0; index < scopes.length; index += 1) {
    assert.equal(matchesScope(scopes[index]), true);
    assert.equal(
      matchesScope(path.join(root, `Unrelated ${index}`, "Album", `${index}.flac`)),
      false,
    );
  }

  const cpu = process.cpuUsage(cpuBefore);
  assert.ok((cpu.user + cpu.system) / 1000 < 2_000);
});

test("a targeted directory rescan forgets only removed descendants", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "aurral-library-targeted-directory-"));
  const source = `test-targeted-directory-${process.pid}`;
  const removedDirectory = path.join(root, "Artist", "Removed Album");
  const filePaths: string[] = [];
  try {
    filePaths.push(await createAudioFile(root, "Artist/Removed Album/01 First.flac"));
    filePaths.push(await createAudioFile(root, "Artist/Removed Album/02 Second.flac"));
    filePaths.push(await createAudioFile(root, "Artist/Kept Album/01 Kept.flac"));
    await scanMusicRoot({
      rootPath: root,
      source,
      metadataReader: async (filePath: string) => songAt(filePath),
    });

    await rm(removedDirectory, { recursive: true });
    await scanMusicRoot({
      rootPath: root,
      source,
      changedPaths: [removedDirectory],
      metadataReader: async (filePath: string) => songAt(filePath),
    });

    const files = getLibrarySnapshot().files;
    assert.deepEqual(
      files
        .filter((file) => filePaths.includes(file.path))
        .map((file) => [file.path, file.available]),
      [[filePaths[2], 1]],
    );
  } finally {
    for (const filePath of filePaths) deleteIndexedFile(source, filePath);
    await rm(root, { recursive: true, force: true });
  }
});

test("a targeted rescan ignores symbolic links", async () => {
  const roots = await Promise.all([
    mkdtemp(path.join(tmpdir(), "aurral-library-symlink-root-")),
    mkdtemp(path.join(tmpdir(), "aurral-library-symlink-outside-")),
  ]);
  const source = `test-symlink-${process.pid}`;
  let linkPath: string | undefined;
  try {
    const outsidePath = await createAudioFile(roots[1], "Artist/Album/01 Track.flac");
    linkPath = path.join(roots[0], "linked.flac");
    await symlink(outsidePath, linkPath);
    let metadataReads = 0;

    await scanMusicRoot({
      rootPath: roots[0],
      source,
      changedPaths: [linkPath],
      metadataReader: async () => {
        metadataReads += 1;
        return metadata;
      },
    });

    assert.equal(metadataReads, 0);
    assert.equal(
      getLibrarySnapshot().files.some((file) => file.path === linkPath),
      false,
    );
  } finally {
    if (linkPath) deleteIndexedFile(source, linkPath);
    await Promise.all(roots.map((root) => rm(root, { recursive: true, force: true })));
  }
});

test("a forced rescan of an unchanged folder does not rewrite library rows", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "aurral-folder-unchanged-"));
  const filePath = await createAudioFile(root, "Stable Artist/Stable Album/01 Stable Track.flac");
  const artistMbid = "10101010-1010-4010-8010-101010101010";
  const albumMbid = "20202020-2020-4020-8020-202020202020";
  const trackMbid = "30303030-3030-4030-8030-303030303030";
  const genreStatsKey = `libraryGenreStats:unchanged-${process.pid}`;
  const scanMetadata = {
    ...metadata,
    common: {
      ...metadata.common,
      albumArtist: "Stable Artist",
      artist: "Stable Artist",
      album: "Stable Album",
      title: "Stable Track",
      mbAlbumArtistId: [artistMbid],
      mbReleaseGroupId: albumMbid,
      mbRecordingId: trackMbid,
    },
  };
  const scan = () =>
    scanMusicRoots({
      rootPaths: [root],
      source: "readonly",
      force: true,
      metadataReader: async () => scanMetadata,
      syncSearch: false,
    });

  try {
    await scan();
    db.prepare("UPDATE library_artists SET updated_at = 1 WHERE mbid = ?").run(artistMbid);
    db.prepare("UPDATE library_albums SET updated_at = 1 WHERE release_group_mbid = ?").run(
      albumMbid,
    );
    db.prepare("UPDATE library_tracks SET updated_at = 1 WHERE mbid = ?").run(trackMbid);
    db.prepare(
      "UPDATE library_media_files SET updated_at = 1 WHERE source = 'readonly' AND path = ?",
    ).run(filePath);

    const changesBefore = totalChanges();
    const result = await scan();
    const changesAfter = totalChanges();

    assert.equal(result.changed, false);
    assert.equal(changesAfter - changesBefore, 2);
    assert.deepEqual(
      {
        artist: db
          .prepare<unknown[], { updated_at: Rows.LibraryArtistsRow["updated_at"] }>(
            "SELECT updated_at FROM library_artists WHERE mbid = ?",
          )
          .get(artistMbid)?.updated_at,
        album: db
          .prepare<unknown[], { updated_at: Rows.LibraryAlbumsRow["updated_at"] }>(
            "SELECT updated_at FROM library_albums WHERE release_group_mbid = ?",
          )
          .get(albumMbid)?.updated_at,
        track: db
          .prepare<unknown[], { updated_at: Rows.LibraryTracksRow["updated_at"] }>(
            "SELECT updated_at FROM library_tracks WHERE mbid = ?",
          )
          .get(trackMbid)?.updated_at,
        media: db
          .prepare<unknown[], { updated_at: Rows.LibraryMediaFilesRow["updated_at"] }>(
            "SELECT updated_at FROM library_media_files WHERE source = 'readonly' AND path = ?",
          )
          .get(filePath)?.updated_at,
      },
      { artist: 1, album: 1, track: 1, media: 1 },
    );

    db.prepare("INSERT INTO settings (key, value) VALUES (?, ?)").run(genreStatsKey, "preserved");
    assert.equal(
      db
        .prepare<unknown[], { value: Rows.SettingsRow["value"] }>(
          "SELECT value FROM settings WHERE key = ?",
        )
        .get(genreStatsKey)?.value,
      "preserved",
    );
  } finally {
    db.prepare("DELETE FROM settings WHERE key = ?").run(genreStatsKey);
    deleteIndexedFile("readonly", filePath);
    await rm(root, { recursive: true, force: true });
  }
});

test("a read-only file joins only the album it is tagged with", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "aurral-read-only-album-scope-"));
  const filePath = await createAudioFile(root, "Artist/Eve 6/01 Showerhead.flac");
  const artistMbid = "11111111-1111-4111-8111-111111111111";
  const firstAlbumMbid = "22222222-2222-4222-8222-222222222222";
  const secondAlbumMbid = "33333333-3333-4333-8333-333333333333";
  const recordingMbid = "44444444-4444-4444-8444-444444444444";
  const aurralPath = path.join(root, "Aurral/Eve 6/01 Showerhead.flac");
  try {
    const artist = upsertLibraryArtist({
      identityKey: `mbid:${artistMbid}`,
      mbid: artistMbid,
      name: "Eve 6",
    });
    const album = upsertLibraryAlbum({
      identityKey: `release-group:${secondAlbumMbid}`,
      mbid: secondAlbumMbid,
      releaseGroupMbid: secondAlbumMbid,
      artistId: artist.id,
      title: "Inside Out",
    });
    const track = upsertLibraryTrack({
      identityKey: `recording:${recordingMbid}`,
      mbid: recordingMbid,
      title: "Showerhead",
      artistName: "Eve 6",
    });
    linkLibraryAlbumTrack({ albumId: album.id, trackId: track.id, trackNumber: 1 });
    upsertLibraryMediaFile({
      trackId: track.id,
      albumId: album.id,
      source: "aurral",
      path: aurralPath,
    });

    await scanMusicRoots({
      rootPaths: [root],
      source: "readonly",
      metadataReader: async () => ({
        ...metadata,
        common: {
          ...metadata.common,
          albumArtist: "Eve 6",
          artist: "Eve 6",
          album: "Eve 6",
          title: "Showerhead",
          mbAlbumArtistId: [artistMbid],
          mbReleaseGroupId: firstAlbumMbid,
          mbRecordingId: recordingMbid,
        },
      }),
      syncSearch: false,
    });

    const albumRows = db
      .prepare<unknown[], { title: Rows.LibraryAlbumsRow["title"]; files: number }>(
        `SELECT album.title AS title, COUNT(DISTINCT media.id) AS files
       FROM library_albums AS album
       JOIN library_album_tracks AS album_track ON album_track.album_id = album.id
       LEFT JOIN library_media_files AS media
         ON media.track_id = album_track.track_id
        AND media.album_id = album_track.album_id
        AND media.source = 'readonly'
        AND media.available = 1
       WHERE album.identity_key IN (?, ?)
       GROUP BY album.id
       ORDER BY album.title`,
      )
      .all(`release-group:${firstAlbumMbid}`, `release-group:${secondAlbumMbid}`);
    assert.deepEqual(albumRows, [
      { title: "Eve 6", files: 1 },
      { title: "Inside Out", files: 0 },
    ]);
    const readOnlyPage = getLibraryPage({
      source: "readonly",
      kind: "albums",
      page: 1,
      pageSize: 10,
    });
    assert.deepEqual(
      readOnlyPage.items.map((item) => item.title),
      ["Eve 6"],
    );
  } finally {
    db.prepare("DELETE FROM library_media_files WHERE source = 'readonly' AND path = ?").run(
      filePath,
    );
    db.prepare("DELETE FROM library_media_files WHERE source = 'aurral' AND path = ?").run(
      aurralPath,
    );
    const albumRows = db
      .prepare<unknown[], { id: Rows.LibraryAlbumsRow["id"] }>(
        "SELECT id FROM library_albums WHERE identity_key IN (?, ?)",
      )
      .all(`release-group:${firstAlbumMbid}`, `release-group:${secondAlbumMbid}`);
    const albumIds = albumRows.map((row) => row.id);
    if (albumIds.length) {
      db.prepare(
        `DELETE FROM library_album_tracks WHERE album_id IN (${albumIds.map(() => "?").join(",")})`,
      ).run(...albumIds);
      db.prepare(
        `DELETE FROM library_albums WHERE id IN (${albumIds.map(() => "?").join(",")})`,
      ).run(...albumIds);
    }
    db.prepare("DELETE FROM library_tracks WHERE identity_key = ?").run(
      `recording:${recordingMbid}`,
    );
    db.prepare("DELETE FROM library_artists WHERE identity_key = ?").run(`mbid:${artistMbid}`);
    await rm(root, { recursive: true, force: true });
  }
});

test("album/track relation changes move the library timestamp", async () => {
  const identityKey = `name:relation-timestamp-${process.pid}`;
  const artist = upsertLibraryArtist({
    identityKey,
    name: "Relation Timestamp",
    syncSearch: false,
  });
  const album = upsertLibraryAlbum({
    identityKey: `${identityKey}:album`,
    artistId: artist.id,
    title: "Relation Timestamp Album",
    syncSearch: false,
  });
  const tracks = ["kept", "dropped"].map((suffix) =>
    upsertLibraryTrack({
      identityKey: `${identityKey}:${suffix}`,
      title: `Relation Timestamp ${suffix}`,
      artistName: "Relation Timestamp",
      syncSearch: false,
    }),
  );
  const albumUpdatedAt = () =>
    db
      .prepare<unknown[], { updated_at: Rows.LibraryAlbumsRow["updated_at"] }>(
        "SELECT updated_at FROM library_albums WHERE id = ?",
      )
      .get(album.id)?.updated_at;
  // Park the timestamp in the past so a bump is unambiguous at millisecond resolution.
  const parkTimestamp = () =>
    db.prepare("UPDATE library_albums SET updated_at = 1 WHERE id = ?").run(album.id);
  const relationCount = () =>
    requireValue(
      db
        .prepare<unknown[], { total: number }>(
          "SELECT COUNT(*) AS total FROM library_album_tracks WHERE album_id = ?",
        )
        .get(album.id),
    ).total;

  try {
    linkLibraryAlbumTrack({
      albumId: album.id,
      trackId: requireFixture(tracks[0]).id,
      syncSearch: false,
    });
    upsertLibraryMediaFile({
      trackId: requireFixture(tracks[0]).id,
      albumId: album.id,
      source: "aurral",
      path: `/tmp/relation-timestamp-${process.pid}.flac`,
      available: true,
    });

    parkTimestamp();
    linkLibraryAlbumTrack({
      albumId: album.id,
      trackId: requireFixture(tracks[1]).id,
      syncSearch: false,
    });
    assert.equal(relationCount(), 2);
    assert.ok(
      requireValue(albumUpdatedAt()) > 1,
      "linking a track must refresh the album timestamp",
    );
    assert.ok(requireValue(getLibraryIndexLastModified()) >= requireValue(albumUpdatedAt()));

    upsertLibraryMediaFile({
      trackId: requireFixture(tracks[1]).id,
      albumId: album.id,
      source: "aurral",
      path: `/tmp/relation-timestamp-dropped-${process.pid}.flac`,
      available: false,
    });
    parkTimestamp();
    assert.equal(removeLibraryTrackIfNoAvailableMedia(requireFixture(tracks[1]).id), true);
    assert.equal(relationCount(), 1);
    assert.ok(
      requireValue(albumUpdatedAt()) > 1,
      "dropping a track must refresh the album timestamp",
    );
    assert.ok(requireValue(getLibraryIndexLastModified()) >= requireValue(albumUpdatedAt()));
  } finally {
    for (const track of tracks) {
      db.prepare("DELETE FROM library_media_files WHERE track_id = ?").run(track.id);
      db.prepare("DELETE FROM library_album_tracks WHERE track_id = ?").run(track.id);
      db.prepare("DELETE FROM library_tracks WHERE id = ?").run(track.id);
    }
    db.prepare("DELETE FROM library_albums WHERE id = ?").run(album.id);
    db.prepare("DELETE FROM library_artists WHERE id = ?").run(artist.id);
    invalidateLibraryQueryCache();
  }
});

function requireValue<T>(value: T | null | undefined): T {
  assert.ok(value != null);
  return value;
}
