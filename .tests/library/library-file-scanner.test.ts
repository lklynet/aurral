import { test, vi } from "vite-plus/test";
import assert from "node:assert/strict";
import {
  applyMetadataEnrichment,
  buildMetadataRecord,
} from "../../backend/services/libraryFileScanner.ts";
import {
  linkLibraryAlbumTrack,
  upsertLibraryAlbum,
  upsertLibraryArtist,
  upsertLibraryMediaFile,
  upsertLibraryTrack,
} from "../../backend/services/libraryMediaStore.ts";
import { VARIOUS_ARTISTS_MBID } from "../../lib/artistCredit.ts";

const RELEASE_GROUP = "11111111-1111-4111-8111-111111111111";
const RELEASE = "22222222-2222-4222-8222-222222222222";
const OTHER_GROUP = "33333333-3333-4333-8333-333333333333";
const GROUPLESS_RELEASE = "44444444-4444-4444-8444-444444444444";

test("an untagged download files under its job's release group and release, never one as the other, and a file tagged with another group keeps no job release", () => {
  const record = (releaseMbid: string | null) =>
    buildMetadataRecord(
      applyMetadataEnrichment(
        { common: {} },
        { artistName: "Artist", albumName: "Album", albumMbid: RELEASE_GROUP, releaseMbid },
      ),
      "/music/Artist/Album/01 Song.flac",
      "/music",
    );

  assert.deepEqual(
    [record(RELEASE).releaseGroupMbid, record(RELEASE).albumMbid],
    [RELEASE_GROUP, RELEASE],
  );
  assert.deepEqual([record(null).releaseGroupMbid, record(null).albumMbid], [RELEASE_GROUP, null]);

  const retagged = buildMetadataRecord(
    applyMetadataEnrichment(
      { common: { mbReleaseGroupId: OTHER_GROUP } },
      { albumMbid: RELEASE_GROUP, releaseMbid: RELEASE },
    ),
    "/music/Artist/Album/01 Song.flac",
    "/music",
  );
  assert.deepEqual([retagged.releaseGroupMbid, retagged.albumMbid], [OTHER_GROUP, null]);

  const artist = upsertLibraryArtist({ identityKey: "artist:groupless", name: "Artist" });
  upsertLibraryAlbum({
    identityKey: `album:${GROUPLESS_RELEASE}`,
    mbid: GROUPLESS_RELEASE,
    artistId: artist.id,
    title: "Album",
  });
  upsertLibraryAlbum({
    identityKey: `release-group:${RELEASE_GROUP}`,
    mbid: RELEASE,
    releaseGroupMbid: RELEASE_GROUP,
    artistId: artist.id,
    title: "Album",
  });
  const keyedByRelease = (albumMbid: string) => {
    const { releaseGroupMbid, albumMbid: releaseMbid } = buildMetadataRecord(
      applyMetadataEnrichment({ common: {} }, { albumMbid }),
      "/music/Artist/Album/01 Song.flac",
      "/music",
    );
    return [releaseGroupMbid, releaseMbid];
  };
  assert.deepEqual(keyedByRelease(GROUPLESS_RELEASE), [null, GROUPLESS_RELEASE]);
  assert.deepEqual(keyedByRelease(RELEASE), [RELEASE_GROUP, RELEASE]);
});

test("a Various Artists album files under Various Artists when only its tracks carry artist IDs", () => {
  const identity = (tags: Record<string, string>, job: { artistMbid?: string } = {}) => {
    const { artistKey, artistMbid, artistMbids } = buildMetadataRecord(
      applyMetadataEnrichment(
        { common: { albumArtist: "Various Artists", artist: "Blue Swede", ...tags } },
        job,
      ),
      "/music/Various Artists/Awesome Mix/01 Hooked on a Feeling.flac",
      "/music",
    );
    return { artistKey, artistMbid, artistMbids };
  };

  assert.deepEqual(
    identity({ mbArtistId: "33333333-3333-4333-8333-333333333333" }),
    identity({ mbAlbumArtistId: VARIOUS_ARTISTS_MBID }),
  );
  assert.deepEqual(
    identity({}, { artistMbid: "33333333-3333-4333-8333-333333333333" }),
    identity({ mbAlbumArtistId: VARIOUS_ARTISTS_MBID }),
  );
});

test("a compilation flag groups a named album without replacing its performers", () => {
  const read = (artist: string, id: string, tags = {}) =>
    buildMetadataRecord(
      { common: { album: "Night Drive", compilation: true, artist, mbArtistId: [id], ...tags } },
      "/music/" + artist + "/Song.flac",
      "/music",
    );

  const first = read("One", RELEASE);
  const second = read("Two", OTHER_GROUP);
  assert.equal(first.albumKey, second.albumKey);
  assert.equal(first.albumArtist, "Various Artists");
  assert.equal(first.artistMbid, VARIOUS_ARTISTS_MBID);
  assert.equal(first.trackArtistName, "One");
  assert.deepEqual(first.trackArtistMbids, [RELEASE]);
  assert.deepEqual(second.trackArtistMbids, [OTHER_GROUP]);
  assert.equal(read("One", RELEASE, { compilation: false }).albumArtist, "One");
  assert.equal(read("One", RELEASE, { album: "" }).albumArtist, "One");
  const credited = read("One", RELEASE, { albumArtist: "Resident DJ" });
  assert.equal(credited.albumArtist, "Resident DJ");
  assert.equal(credited.artistMbid, null);
  const guest = read("One", RELEASE, { compilation: false, albumArtist: "Resident DJ" });
  assert.equal(guest.artistMbid, null);
  assert.deepEqual(guest.trackArtistMbids, [RELEASE]);
  assert.equal(
    read("One", RELEASE, { compilation: false, albumArtist: "One" }).artistMbid,
    RELEASE,
  );
  assert.equal(read("One", RELEASE, { album: "Unknown Album" }).albumArtist, "One");
  assert.equal(
    read("One", RELEASE, { mbAlbumArtistId: [GROUPLESS_RELEASE] }).artistMbid,
    GROUPLESS_RELEASE,
  );
});

test("an album artist tag holding several NUL-separated values names the album for its first artist", () => {
  const names = (taggedAlbumArtist: string) => {
    const { artistName, albumArtist } = buildMetadataRecord(
      {
        common: {
          artist: "Proxy",
          artists: ["Proxy"],
          albumArtist: taggedAlbumArtist,
          albumArtists: [taggedAlbumArtist],
        },
      },
      "/music/Proxy/Bubble Bite EP/01 Bubble.mp3",
      "/music",
    );
    return [artistName, albumArtist];
  };

  assert.deepEqual(names("Proxy\0﻿\0﻿"), ["Proxy", "Proxy"]);
  assert.deepEqual(names("Mason Maynard\0﻿Green Velvet"), ["Mason Maynard", "Mason Maynard"]);
});

test("a release date tagged day or month first is stored year first", () => {
  const releaseDate = (date: string) =>
    buildMetadataRecord({ common: { date } }, "/music/Artist/Album/01 Song.mp3", "/music")
      .releaseDate;

  assert.deepEqual(
    [
      "25/03/2022",
      "03/25/2022",
      "25.03.2022",
      "05/05/2022",
      "05/04/2022",
      "2022-03-25",
      "Unknown",
      "",
    ].map(releaseDate),
    ["2022-03-25", "2022-03-25", "2022-03-25", "2022-05-05", "2022", "2022-03-25", "Unknown", null],
  );
  assert.equal(
    buildMetadataRecord({ common: { year: 2022 } }, "/music/Artist/Album/01 Song.mp3", "/music")
      .releaseDate,
    "2022",
  );
});

test("buildMetadataRecord preserves ordered track artist MBIDs and drops Various Artists", async () => {
  const { artistMbidsFromTag } = await import("../../lib/artistCredit.ts");
  const firstId = "860b2707-1111-4111-8111-111111111111";
  const secondId = "cacbe57b-2222-4222-8222-222222222222";
  const ids = (mbArtistId: string[]) =>
    buildMetadataRecord(
      {
        common: {
          albumArtist: "Various Artists",
          mbAlbumArtistId: [VARIOUS_ARTISTS_MBID],
          artist: "Justice feat. Michael McDonald",
          mbArtistId,
        },
      },
      "/music/Various Artists/Comp/01 Song.flac",
      "/music",
    ).trackArtistMbids;

  assert.deepEqual(ids([firstId.toUpperCase(), secondId, firstId]), [firstId, secondId]);
  assert.deepEqual(ids([VARIOUS_ARTISTS_MBID, firstId]), [firstId]);
  assert.deepEqual(artistMbidsFromTag(`${firstId.toUpperCase()};${secondId}`), [firstId, secondId]);
  assert.deepEqual(artistMbidsFromTag(`${firstId}\0\uFEFF${secondId}`), [firstId, secondId]);
  assert.deepEqual(artistMbidsFromTag(`${firstId}/${secondId}`), [firstId, secondId]);
});

test("scanMusicRoot isolates per-file errors within a batch and resolves untagged files to MBID artists", async () => {
  const { mkdtemp, mkdir, rm, writeFile } = await import("node:fs/promises");
  const os = await import("node:os");
  const path = await import("node:path");
  const { scanMusicRoot } = await import("../../backend/services/libraryFileScanner.ts");
  const { getLibraryMediaFile } = await import("../../backend/services/libraryMediaStore.ts");
  const root = await mkdtemp(path.join(os.tmpdir(), "aurral-scan-batch-"));
  try {
    const dirA = path.join(root, "Artist A", "Album 1");
    const dirB = path.join(root, "Artist A", "Album 2");
    await mkdir(dirA, { recursive: true });
    await mkdir(dirB, { recursive: true });
    const taggedPath = path.join(dirA, "01 Tagged.flac");
    const brokenPath = path.join(dirA, "02 Broken.flac");
    const untaggedPath = path.join(dirB, "01 Untagged.aif");
    await writeFile(taggedPath, "tagged");
    await writeFile(brokenPath, "broken");
    await writeFile(untaggedPath, "untagged");

    const artistMbid = "77777777-7777-4777-8777-777777777777";
    const result = await scanMusicRoot({
      rootPath: root,
      source: "aurral",
      metadataReader: async (filePath) => {
        if (filePath === brokenPath) throw new Error("corrupt header");
        if (filePath === taggedPath) {
          return {
            common: {
              albumArtist: "Batch Artist",
              artist: "Batch Artist",
              album: "Tagged Album",
              title: "Tagged Track",
              mbAlbumArtistId: [artistMbid],
            },
            format: { duration: 180 },
          };
        }
        return {
          common: {
            albumArtist: "Batch Artist",
            artist: "Batch Artist",
            album: "Untagged Album",
            title: "Untagged Track",
          },
          format: { duration: 200 },
        };
      },
    });

    assert.equal(result.filesSeen, 3);
    assert.equal(result.filesIndexed, 2);
    assert.equal(result.filesFailed, 1);
    const taggedFile = getLibraryMediaFile({ source: "aurral", path: taggedPath });
    const untaggedFile = getLibraryMediaFile({ source: "aurral", path: untaggedPath });
    assert.ok(taggedFile?.album_id);
    assert.ok(untaggedFile?.album_id);
    const { db } = await import("../../backend/config/db-sqlite.ts");
    const albumArtists = db
      .prepare<[number, number], { id: number; artist_id: number }>(
        "SELECT id, artist_id FROM library_albums WHERE id IN (?, ?)",
      )
      .all(taggedFile.album_id, untaggedFile.album_id);
    assert.equal(albumArtists.length, 2);
    assert.equal(albumArtists[0]!.artist_id, albumArtists[1]!.artist_id);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("a full rescan resumed after it stopped reads only files it has not read since it began, including ones added or changed since", async () => {
  const { mkdtemp, mkdir, rm, writeFile } = await import("node:fs/promises");
  const os = await import("node:os");
  const path = await import("node:path");
  const { ChangedFiles, scanMusicRoot } =
    await import("../../backend/services/libraryFileScanner.ts");
  const { db } = await import("../../backend/config/db-sqlite.ts");
  const root = await mkdtemp(path.join(os.tmpdir(), "aurral-scan-resume-"));
  try {
    const album = path.join(root, "Resume Artist", "First Album");
    await mkdir(album, { recursive: true });
    const read = path.join(album, "01 Read.flac");
    const changed = path.join(album, "02 Changed.flac");
    const unread = path.join(album, "03 Unread.flac");
    for (const filePath of [read, changed, unread]) await writeFile(filePath, "audio");
    const reads: string[] = [];
    const metadataReader = async (filePath: string) => {
      reads.push(path.relative(root, filePath));
      return {
        common: { albumArtist: "Resume Artist", title: path.basename(filePath, ".flac") },
        format: { duration: 60 },
      };
    };
    await scanMusicRoot({ rootPath: root, metadataReader });

    const fullRescanFrom = db
      .prepare<[], number>("SELECT MAX(id) FROM library_scan_runs")
      .pluck()
      .get()!;
    reads.length = 0;
    await scanMusicRoot({
      rootPath: root,
      filePaths: [read, changed],
      force: true,
      readSince: fullRescanFrom,
      metadataReader,
    });
    assert.equal(reads.length, 2, "the stopped attempt read two unchanged files");

    await writeFile(changed, "audio, retagged");
    const added = path.join(album, "04 Added.flac");
    const newFolder = path.join(root, "Resume Artist", "Second Album", "01 New.flac");
    await mkdir(path.dirname(newFolder));
    await writeFile(added, "audio");
    await writeFile(newFolder, "audio");
    reads.length = 0;
    const changedFiles = new ChangedFiles();
    await scanMusicRoot({
      rootPath: root,
      force: true,
      readSince: fullRescanFrom,
      metadataReader,
      changedFiles,
    });
    assert.deepEqual(
      reads.toSorted(),
      [changed, unread, added, newFolder]
        .map((filePath) => path.relative(root, filePath))
        .toSorted(),
    );
    assert.deepEqual(
      [...changedFiles].toSorted(),
      [read, changed, unread, added, newFolder].toSorted(),
      "downloads still follow the files the stopped attempt read",
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("a full rescan records the unchanged files it read every few seconds, so a slow one cut short keeps them", async () => {
  const { mkdtemp, mkdir, rm, writeFile } = await import("node:fs/promises");
  const os = await import("node:os");
  const path = await import("node:path");
  const { scanMusicRoot } = await import("../../backend/services/libraryFileScanner.ts");
  const { db } = await import("../../backend/config/db-sqlite.ts");
  const root = await mkdtemp(path.join(os.tmpdir(), "aurral-scan-marks-"));
  try {
    const album = path.join(root, "Slow Artist", "Slow Album");
    await mkdir(album, { recursive: true });
    const files = Array.from({ length: 30 }, (_, index) =>
      path.join(album, `${String(index + 1).padStart(2, "0")} Song.flac`),
    );
    for (const filePath of files) await writeFile(filePath, "audio");
    const readMarks = () =>
      db.prepare<[], number>("SELECT COUNT(*) FROM library_scan_reads").pluck().get() ?? 0;
    const tags = (filePath: string) => ({
      common: { albumArtist: "Slow Artist", title: path.basename(filePath, ".flac") },
      format: { duration: 60 },
    });
    await scanMusicRoot({ rootPath: root, metadataReader: async (filePath) => tags(filePath) });
    db.prepare("DELETE FROM library_scan_reads").run();

    const fullRescanFrom = db
      .prepare<[], number>("SELECT MAX(id) FROM library_scan_runs")
      .pluck()
      .get()!;
    vi.useFakeTimers({ toFake: ["Date"] });
    let marksWhenLastFileRead = -1;
    await scanMusicRoot({
      rootPath: root,
      force: true,
      readSince: fullRescanFrom,
      metadataReader: async (filePath) => {
        vi.setSystemTime(Date.now() + 1000);
        if (filePath === files.at(-1)) marksWhenLastFileRead = readMarks();
        return tags(filePath);
      },
    });
    assert.equal(
      marksWhenLastFileRead,
      25,
      "the first 25 files were recorded before the scan ended",
    );
    assert.equal(readMarks(), 30);
  } finally {
    vi.useRealTimers();
    db.prepare("DELETE FROM library_scan_reads").run();
    await rm(root, { recursive: true, force: true });
  }
});

test("a scan leaves its changes unrestructured only when it added new files", async () => {
  const { mkdtemp, rm, unlink, writeFile } = await import("node:fs/promises");
  const os = await import("node:os");
  const path = await import("node:path");
  const { ChangedFiles, scanMusicRoot } =
    await import("../../backend/services/libraryFileScanner.ts");
  const root = await mkdtemp(path.join(os.tmpdir(), "aurral-scan-retag-"));
  try {
    await scanMusicRoot({ rootPath: root });
    const moved = path.join(root, "01 Moved.flac");
    const stayed = path.join(root, "02 Stayed.flac");
    for (const filePath of [moved, stayed]) await writeFile(filePath, "audio");
    let movedAlbum = "Album A";
    const metadataReader = async (filePath: string) => ({
      common: {
        albumArtist: "Retag Artist",
        album: filePath === moved ? movedAlbum : "Album A",
        title: path.basename(filePath, ".flac"),
      },
      format: { duration: 60 },
    });
    const scan = async () => {
      const changedFiles = new ChangedFiles();
      await scanMusicRoot({ rootPath: root, metadataReader, changedFiles });
      return { files: [...changedFiles].toSorted(), restructured: changedFiles.restructured };
    };

    assert.deepEqual(await scan(), { files: [moved, stayed].toSorted(), restructured: false });
    assert.deepEqual(await scan(), { files: [], restructured: false });

    const added = path.join(root, "03 Added.flac");
    await writeFile(added, "audio");
    assert.deepEqual(await scan(), { files: [added], restructured: false });

    await writeFile(stayed, "audio, edited");
    assert.deepEqual(await scan(), { files: [stayed], restructured: true });

    movedAlbum = "Album B";
    await writeFile(moved, "audio, retagged");
    assert.deepEqual(await scan(), { files: [moved], restructured: true });

    await unlink(added);
    assert.deepEqual(await scan(), { files: [added], restructured: true });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("a scan that merges a release-keyed album or tidies an empty one is restructured", async () => {
  const { mkdtemp, rm } = await import("node:fs/promises");
  const os = await import("node:os");
  const path = await import("node:path");
  const { ChangedFiles, scanMusicRoot } =
    await import("../../backend/services/libraryFileScanner.ts");
  const { db } = await import("../../backend/config/db-sqlite.ts");
  const root = await mkdtemp(path.join(os.tmpdir(), "aurral-scan-tidy-"));
  try {
    await scanMusicRoot({ rootPath: root });
    const restructured = async () => {
      const changedFiles = new ChangedFiles();
      await scanMusicRoot({ rootPath: root, changedFiles });
      return changedFiles.restructured;
    };
    assert.equal(await restructured(), false);

    const artist = upsertLibraryArtist({ identityKey: "artist:tidy", name: "Tidy Artist" });
    const release = "55555555-5555-4555-8555-555555555555";
    const group = "66666666-6666-4666-8666-666666666666";
    const kept = upsertLibraryAlbum({
      identityKey: `album:${release}`,
      mbid: release,
      releaseGroupMbid: group,
      artistId: artist.id,
      title: "Merged",
    });
    const duplicate = upsertLibraryAlbum({
      identityKey: `release-group:${release}`,
      artistId: artist.id,
      title: "Merged",
    });
    for (const [album, name] of [
      [kept, "kept"],
      [duplicate, "duplicate"],
    ] as const) {
      const track = upsertLibraryTrack({
        identityKey: `track:merge-${name}`,
        title: name,
        artistName: "Tidy Artist",
      });
      linkLibraryAlbumTrack({ albumId: album.id, trackId: track.id, trackNumber: 1 });
      upsertLibraryMediaFile({
        trackId: track.id,
        albumId: album.id,
        source: "readonly",
        path: `/readonly/${name}.flac`,
        available: true,
      });
    }
    assert.equal(await restructured(), true, "the duplicate merged into its release's album");
    assert.equal(
      db.prepare("SELECT 1 FROM library_albums WHERE id = ?").get(duplicate.id),
      undefined,
    );

    assert.equal(await restructured(), false);
    const emptyArtist = upsertLibraryArtist({ identityKey: "artist:empty", name: "Empty Artist" });
    const empty = upsertLibraryAlbum({
      identityKey: "album:77777777-7777-4777-8777-777777777777",
      artistId: emptyArtist.id,
      title: "Empty",
    });
    assert.equal(await restructured(), true, "the empty album was tidied away");
    assert.equal(db.prepare("SELECT 1 FROM library_albums WHERE id = ?").get(empty.id), undefined);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("numeric titles aren't positions, even when repairing a previous merge on rescan", async () => {
  const { mkdtemp, rm, writeFile } = await import("node:fs/promises");
  const os = await import("node:os");
  const path = await import("node:path");
  const { db } = await import("../../backend/config/db-sqlite.ts");
  const { scanMusicRoot } = await import("../../backend/services/libraryFileScanner.ts");
  const { getLibraryMediaFile } = await import("../../backend/services/libraryMediaStore.ts");
  const root = await mkdtemp(path.join(os.tmpdir(), "aurral-numeric-"));
  try {
    const files = ["210407.2", "210407.3"].map((title) => path.join(root, title + ".mp3"));
    for (const file of files) await writeFile(file, "audio");
    const scan = async (album: string, filePaths: string[], legacy = false) => {
      const result = await scanMusicRoot({
        rootPath: root,
        source: "readonly",
        force: true,
        filePaths,
        metadataReader: async (file) => ({
          common: {
            album,
            artist: "Duo",
            title: path.basename(file, ".mp3"),
            trackNumber: legacy ? 210407 : undefined,
          },
          format: { duration: 380 },
        }),
      });
      assert.equal(result.filesFailed, 0);
      return files.map((file) => getLibraryMediaFile({ source: "readonly", path: file })?.track_id);
    };
    const [kept] = await scan("Numeric", files, true);
    db.prepare("UPDATE library_media_files SET track_id = ? WHERE path IN (?, ?)").run(
      kept,
      ...files,
    );
    const repaired = await scan("Numeric", files);
    assert.ok(repaired.every(Boolean));
    assert.notEqual(repaired[0], repaired[1]);
    assert.deepEqual(await scan("Numeric", files.toReversed()), repaired);
    const reverse = await scan("Reverse", files.toReversed());
    assert.notEqual(reverse[0], reverse[1]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("position inference respects title tags and explicit track numbers", () => {
  const read = (name: string, title?: string, trackNumber?: number) =>
    buildMetadataRecord({ common: { title, trackNumber } }, "/music/" + name + ".flac", "/music");
  assert.equal(read("210407.2", "210407.2").trackNumber, 0);
  assert.equal(read("210407.2", "210407.2", 3).trackNumber, 3);
  assert.equal(read("01 - 210407.2", "210407.2").trackNumber, 1);
  assert.equal(read("2-03 Track", "Track").discNumber, 2);
  assert.equal(read("03-Time", "03-Time").trackNumber, 3);
});

test("similar titles at one position stay separate when their ISRCs or lengths differ", async () => {
  const { mkdtemp, rm, writeFile } = await import("node:fs/promises");
  const os = await import("node:os");
  const path = await import("node:path");
  const { scanMusicRoot } = await import("../../backend/services/libraryFileScanner.ts");
  const { getLibraryMediaFile } = await import("../../backend/services/libraryMediaStore.ts");
  const root = await mkdtemp(path.join(os.tmpdir(), "aurral-conflicts-"));
  const ORIGINAL = { title: "Figa", isrc: "DEE862500603", duration: 141 };
  const cases = [
    { album: "Isrc", other: { isrc: "FXR752404399", duration: 141 }, tracks: 2 },
    { album: "Length", other: { isrc: undefined, duration: 99 }, tracks: 2 },
    { album: "Same", other: { isrc: "DEE862500603", duration: 143 }, tracks: 1 },
    { album: "Unknown", other: { isrc: undefined, duration: 143 }, tracks: 1 },
  ];
  try {
    for (const { album, other, tracks } of cases) {
      const versions = [ORIGINAL, { title: "Figa (Trinix Version)", ...other }];
      const files = versions.map((_, index) => path.join(root, `${album}-${index}.mp3`));
      for (const file of files) await writeFile(file, "audio");
      for (const filePaths of [files, files.toReversed()]) {
        const result = await scanMusicRoot({
          rootPath: root,
          source: "readonly",
          force: true,
          filePaths,
          metadataReader: async (file) => {
            const { title, isrc, duration } = versions[files.indexOf(file)] ?? ORIGINAL;
            return {
              common: { album, artist: "Singer", title, trackNumber: 1, isrcs: isrc ? [isrc] : [] },
              format: { duration },
            };
          },
        });
        assert.equal(result.filesFailed, 0);
        const ids = files.map(
          (file) => getLibraryMediaFile({ source: "readonly", path: file })?.track_id,
        );
        assert.equal(new Set(ids).size, tracks, album);
      }
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
