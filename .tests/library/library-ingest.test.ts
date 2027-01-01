import "../helpers/unpacedMetadata.ts";
import type * as Rows from "../../backend/db/rows.ts";
import { test, beforeEach, afterAll, vi } from "vite-plus/test";
import assert from "node:assert/strict";
import Database from "better-sqlite3";
import { execFile } from "node:child_process";
import {
  chmod,
  copyFile,
  link,
  mkdir,
  readdir,
  readFile,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";

import {
  cleanupIsolatedState,
  resetDatabase,
  setupIsolatedBackend,
} from "../helpers/backendTestHarness.ts";
import { writeFlacFixture } from "../helpers/flacFixture.ts";
import { requireFixture } from "../playlists/fixtures.ts";

vi.mock("../../backend/services/metadataProviderBudget.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../backend/services/metadataProviderBudget.ts")>()),
  reserveMetadataProviderRequest: () => 0,
}));

const execFileAsync = promisify(execFile);

const [
  isolatedState,
  { db },
  { dbOps },
  { scanMusicRoot },
  operations,
  { getLibraryFileOperation, getLatestLibraryFileOperation },
  { settleIngestedMusic, checkIngestSource },
  { resolveDownloadRoot },
  { clearScheduledLibraryScan, scanRegistrySchema },
] = await setupIsolatedBackend(
  "library-ingest",
  () => import("../../backend/config/db-sqlite.ts"),
  () => import("../../backend/db/helpers/index.ts"),
  () => import("../../backend/services/libraryFileScanner.ts"),
  () => import("../../backend/services/libraryFiles/operations.ts"),
  () => import("../../backend/services/libraryFiles/operationStore.ts"),
  () => import("../../backend/services/libraryFiles/ingest.ts"),
  () => import("../../backend/services/downloadPaths.ts"),
  () => import("../../backend/services/libraryScanWorker.ts"),
);

const root = resolveDownloadRoot();
let sourceCount = 0;
let tone = 200;

async function makeTrack(
  filePath: string,
  tags: {} | undefined = {},
  { seconds = 0.2, bitrate }: { seconds?: number | undefined; bitrate?: string } = {},
) {
  if (filePath.endsWith(".flac")) return writeFlacFixture(filePath, tags, { seconds });
  await mkdir(path.dirname(filePath), { recursive: true });
  const args = [
    "-hide_banner",
    "-loglevel",
    "error",
    "-nostdin",
    "-y",
    "-f",
    "lavfi",
    "-i",
    `sine=frequency=${(tone += 7)}:duration=${seconds}`,
  ];
  for (const [key, value] of Object.entries(tags)) args.push("-metadata", `${key}=${value}`);
  if (bitrate) args.push("-b:a", bitrate);
  await execFileAsync("ffmpeg", [...args, filePath]);
  return filePath;
}

const newSource = () => path.join(isolatedState.baseDir, `source-${(sourceCount += 1)}`);

async function runUntilSettled(id: number) {
  for (let slice = 0; slice < 100; slice += 1) {
    if ((await operations.runLibraryFileOperation(id)).done) return getLibraryFileOperation(id);
  }
  throw new Error("operation did not settle");
}

async function runUntilChecked(id: number) {
  for (let slice = 0; slice < 100; slice += 1) {
    if (requireValue(getLibraryFileOperation(id)).status !== "planning")
      return getLibraryFileOperation(id);
    await operations.runLibraryFileOperation(id);
  }
  throw new Error("operation did not finish checking files");
}

async function ingest(sourcePath: string, mode: string, monitor?: string) {
  const operation = await operations.startIngest({ sourcePath, mode, monitor });
  assert.ok(operation != null);
  assert.match(requireValue(await runUntilChecked(operation.id)).status, /^(running|complete)$/);
  return operation.id;
}

async function apply(id: number) {
  const finished = await runUntilSettled(id);
  assert.ok(finished != null);
  assert.equal(finished.status, "complete");
  return operations.describeLibraryFileOperationItems(finished, {});
}

const exists = (filePath: string) =>
  stat(filePath).then(
    () => true,
    () => false,
  );
const libraryAlbums = () =>
  db.prepare<unknown[], Rows.LibraryAlbumsRow>("SELECT * FROM library_albums ORDER BY id").all();

beforeEach(async () => {
  await rm(root, { recursive: true, force: true });
  resetDatabase(db);
  db.prepare("DELETE FROM library_management").run();
});

afterAll(async () => {
  await cleanupIsolatedState(isolatedState);
});

test("copy files music under Aurral's names, skips recycle bins, keeps the source, and starts unmonitored", async () => {
  const source = newSource();
  const first = await makeTrack(path.join(source, "rips", "a.flac"), {
    artist: "Copy Artist",
    album: "Copy Album",
    title: "First: Song",
    track: "1",
  });
  await makeTrack(path.join(source, "rips", "b.flac"), {
    artist: "Copy Artist",
    album: "Copy Album",
    title: "Second",
    track: "2",
  });
  await writeFile(path.join(source, "rips", "a.lrc"), "[00:00.00]Hello");
  await writeFile(path.join(source, "rips", "cover.jpg"), "cover");
  for (const bin of ["#recycle", "@Recycle", "$RECYCLE.BIN"]) {
    await makeTrack(path.join(source, bin, "rips", "deleted.flac"), {
      artist: "Copy Artist",
      album: "Copy Album",
      title: `Deleted in ${bin}`,
    });
  }

  const items = await apply(await ingest(source, "copy"));

  const albumDir = path.join(root, "Copy Artist", "Copy Album");
  assert.deepEqual(
    items.map((item) => [item.status, item.target]),
    [
      ["done", path.join("Copy Artist", "Copy Album", "01 - First_ Song.flac")],
      ["done", path.join("Copy Artist", "Copy Album", "02 - Second.flac")],
    ],
  );
  assert.equal(await exists(first), true);
  assert.equal(
    await readFile(path.join(albumDir, "01 - First_ Song.lrc"), "utf8"),
    "[00:00.00]Hello",
  );
  assert.equal(await readFile(path.join(albumDir, "cover.jpg"), "utf8"), "cover");
  assert.notEqual(
    (await stat(first)).ino,
    (await stat(path.join(albumDir, "01 - First_ Song.flac"))).ino,
  );

  await scanMusicRoot({ rootPath: root, source: "aurral" });
  await settleIngestedMusic();
  const [album] = libraryAlbums();
  assert.ok(album);
  assert.equal(album.title, "Copy Album");
  assert.equal(
    db
      .prepare("SELECT monitor_mode FROM library_management WHERE entity_kind = 'album'")
      .pluck()
      .get(),
    null,
  );
  assert.deepEqual(
    db
      .prepare<unknown[], Rows.LibraryAlbumTracksRow["monitored"]>(
        "SELECT monitored FROM library_album_tracks",
      )
      .pluck()
      .all(),
    [0, 0],
  );
  assert.equal(
    db
      .prepare<unknown[], { monitor_mode: Rows.LibraryManagementRow["monitor_mode"] }>(
        "SELECT monitor_mode FROM library_management WHERE entity_kind = 'artist'",
      )
      .get(),
    undefined,
  );
});

test("a title on both discs of an album files twice, with the second disc in its name", async () => {
  const source = newSource();
  const discs: [number, string][] = [
    [1, "CD 01"],
    [2, "CD 02"],
  ];
  for (const [disc, folder] of discs) {
    await makeTrack(path.join(source, folder, "03 Bomb.flac"), {
      artist: "Bush",
      album: "Sixteen Stone",
      title: "Bomb",
      track: "3",
      disc: String(disc),
    });
  }

  const items = await apply(await ingest(source, "copy"));

  assert.deepEqual(
    items.map((item) => [item.status, item.target]),
    [
      ["done", path.join("Bush", "Sixteen Stone", "03 - Bomb.flac")],
      ["done", path.join("Bush", "Sixteen Stone", "2-03 - Bomb.flac")],
    ],
  );
  await scanMusicRoot({ rootPath: root, source: "aurral" });
  assert.deepEqual(
    db
      .prepare<
        unknown[],
        {
          disc_number: Rows.LibraryAlbumTracksRow["disc_number"];
          track_number: Rows.LibraryAlbumTracksRow["track_number"];
          path: Rows.LibraryMediaFilesRow["path"];
        }
      >(
        `SELECT link.disc_number, link.track_number, media.path FROM library_album_tracks AS link
     JOIN library_media_files AS media ON media.track_id = link.track_id ORDER BY link.disc_number`,
      )
      .all()
      .map((row) => [row.disc_number, row.track_number, path.basename(row.path)]),
    [
      [1, 3, "03 - Bomb.flac"],
      [2, 3, "2-03 - Bomb.flac"],
    ],
  );
});

async function ingestBesideExistingTrack(monitor: string) {
  await makeTrack(path.join(root, "Watch", "Album", "01 - Kept.flac"), {
    artist: "Watch",
    album: "Album",
    title: "Kept",
    track: "1",
  });
  await scanMusicRoot({ rootPath: root, source: "aurral" });
  const source = newSource();
  await makeTrack(path.join(source, "b.flac"), {
    artist: "Watch",
    album: "Album",
    title: "Added",
    track: "2",
  });
  await apply(await ingest(source, "copy", monitor));
  await settleIngestedMusic();
  const monitored = () =>
    Object.fromEntries(
      db
        .prepare<
          unknown[],
          {
            title: Rows.LibraryTracksRow["title"];
            monitored: Rows.LibraryAlbumTracksRow["monitored"];
          }
        >(
          `SELECT track.title, link.monitored
           FROM library_album_tracks AS link
           JOIN library_tracks AS track ON track.id = link.track_id
           ORDER BY track.title`,
        )
        .all()
        .map((row) => [row.title, row.monitored]),
    );
  assert.deepEqual(monitored(), { Kept: 0 });
  await scanMusicRoot({ rootPath: root, source: "aurral" });
  await settleIngestedMusic();
  return {
    tracks: monitored(),
    album: db
      .prepare<unknown[], Rows.LibraryManagementRow["monitor_mode"]>(
        "SELECT monitor_mode FROM library_management WHERE entity_kind = 'album'",
      )
      .pluck()
      .get(),
  };
}

test("ingesting as Tracks monitors the ingested tracks once the scan finds them, and nothing else", async () => {
  assert.deepEqual(await ingestBesideExistingTrack("tracks"), {
    tracks: { Added: 1, Kept: 0 },
    album: null,
  });
});

test("ingesting as Albums also monitors each ingested track's album", async () => {
  assert.deepEqual(await ingestBesideExistingTrack("albums"), {
    tracks: { Added: 1, Kept: 1 },
    album: "monitored",
  });
});

test("an ingest that files nothing has nothing to monitor", async () => {
  const source = newSource();
  const gone = await makeTrack(path.join(source, "a.flac"), {
    artist: "Gone",
    album: "Album",
    title: "Gone",
    track: "1",
  });
  const id = await ingest(source, "copy", "tracks");
  await rm(gone);
  const finished = operations.describeLibraryFileOperation(await runUntilSettled(id));
  assert.ok(finished != null);
  assert.deepEqual([finished.status, finished.counts.failed], ["complete", 1]);
  assert.equal(finished.summary.monitor, undefined);
});

test("an ingest refuses a Monitor choice it does not know", async () => {
  await assert.rejects(
    operations.startIngest({ sourcePath: newSource(), mode: "copy", monitor: "artists" }),
    /Choose None/,
  );
});

test("copying from a former Library folder keeps the new copy after scanning", async () => {
  const source = newSource();
  const original = await makeTrack(path.join(source, "Song.flac"), {
    artist: "Former Artist",
    album: "Former Album",
    title: "Song",
    track: "1",
  });
  await scanMusicRoot({ rootPath: source, source: "aurral" });
  const [item] = await apply(await ingest(source, "copy"));
  assert.equal(item?.status, "done");
  await scanMusicRoot({ rootPath: root, source: "aurral" });
  await settleIngestedMusic();
  assert.equal(await exists(original), true);
  assert.equal(
    await exists(path.join(root, "Former Artist", "Former Album", "01 - Song.flac")),
    true,
  );
});

test("moving a former Library folder keeps its indexed files and playlist jobs together", async () => {
  const { downloadTracker } =
    await import("../../backend/services/downloadJobs/downloadTracker.ts");
  const source = newSource();
  const oldPath = await makeTrack(path.join(source, "Old", "Song.flac"), {
    artist: "Moved Artist",
    album: "Moved Album",
    title: "Song",
    track: "1",
  });
  await scanMusicRoot({ rootPath: source, source: "aurral" });
  const media = db.prepare<[], Pick<Rows.LibraryMediaFilesRow, "id" | "path" | "track_id">>(
    "SELECT id, path, track_id FROM library_media_files WHERE source = 'aurral'",
  );
  const original = requireValue(media.get());
  const job = requireValue(
    downloadTracker.addJob({ artistName: "Moved Artist", trackName: "Song" }, "playlist-1"),
  );
  downloadTracker.setDone(job, oldPath, "Moved Album");

  const { playlistManager } = await import("../../backend/services/playlists/playlistManager.ts");
  const sync = vi.spyOn(playlistManager, "requestPlaylistSync").mockImplementation(() => {});
  const [item] = await apply(await ingest(source, "move"));
  assert.equal(item?.status, "done");
  assert.equal(sync.mock.calls.length, 1);
  sync.mockRestore();
  const destination = path.join(root, "Moved Artist", "Moved Album", "01 - Song.flac");
  assert.equal(await exists(destination), true);
  await scanMusicRoot({ rootPath: root, source: "aurral" });
  await settleIngestedMusic();
  assert.deepEqual(media.all(), [{ ...original, path: destination }]);
  assert.equal(downloadTracker.getJob(job)?.finalPath, destination);
});

test("never overwrites: a different file in the way stays, and the source is skipped", async () => {
  const source = newSource();
  const incoming = await makeTrack(path.join(source, "Busy", "Album", "01.flac"), {
    artist: "Busy",
    album: "Album",
    title: "Taken",
    track: "1",
  });
  const occupant = await makeTrack(path.join(root, "Busy", "Album", "01 - Taken.flac"), {
    artist: "Someone Else",
    album: "Other",
    title: "Taken",
  });
  const before = await readFile(occupant);

  const id = await ingest(source, "move");
  const [planned] = operations.describeLibraryFileOperationItems(
    requireValue(getLibraryFileOperation(id)),
    {},
  );
  assert.ok(planned);
  assert.equal(planned.status, "skipped");
  const items = await apply(id);

  assert.equal(items[0]?.status, "skipped");
  assert.deepEqual(await readFile(occupant), before);
  assert.equal(await exists(incoming), true);
});

test("an identical file already in the Library is kept once", async () => {
  const library = await makeTrack(path.join(root, "Twin", "Album", "01 - Same.flac"), {
    artist: "Twin",
    album: "Album",
    title: "Same",
    track: "1",
  });
  await scanMusicRoot({ rootPath: root, source: "aurral" });
  const copySource = newSource();
  const copied = path.join(copySource, "Twin", "Album", "same.flac");
  await mkdir(path.dirname(copied), { recursive: true });
  await copyFile(library, copied);
  const moveSource = newSource();
  const moved = path.join(moveSource, "Twin", "Album", "same.flac");
  await mkdir(path.dirname(moved), { recursive: true });
  await copyFile(library, moved);
  await scanMusicRoot({ rootPath: moveSource, source: "aurral" });
  const { downloadTracker } =
    await import("../../backend/services/downloadJobs/downloadTracker.ts");
  const job = requireValue(
    downloadTracker.addJob({ artistName: "Twin", trackName: "Same" }, "playlist-1"),
  );
  downloadTracker.setDone(job, moved, "Album");

  assert.equal((await apply(await ingest(copySource, "copy")))[0]?.status, "duplicate");
  assert.equal(await exists(copied), true);

  assert.equal((await apply(await ingest(moveSource, "move")))[0]?.status, "duplicate");
  assert.equal(await exists(moved), false);
  assert.equal(await exists(library), true);
  assert.equal(await exists(path.join(moveSource, "Twin")), false);
  assert.equal(downloadTracker.getJob(job)?.finalPath, library);
  assert.deepEqual(db.prepare<[], string>("SELECT path FROM library_media_files").pluck().all(), [
    library,
  ]);
});

const describe = (id: number) =>
  operations.describeLibraryFileOperation(getLibraryFileOperation(id));

async function libraryTrack(
  relativePath: string,
  tags: Parameters<typeof makeTrack>[1],
  options: Parameters<typeof makeTrack>[2] = {},
) {
  const filePath = await makeTrack(path.join(root, relativePath), tags, options);
  await scanMusicRoot({ rootPath: root, source: "aurral" });
  return filePath;
}

test("a track the Library has in a different file is skipped as already in the Library, and only Move offers to remove it", async () => {
  const library = await libraryTrack(path.join("Held", "Album", "01 - Song.flac"), {
    artist: "Held",
    album: "Album",
    title: "Song",
    track: "1",
  });
  const libraryBytes = await readFile(library);
  const tags = { artist: "Held", album: "Album", title: "Song", track: "1" };
  const copySource = newSource();
  const copied = await makeTrack(path.join(copySource, "Held", "Album", "song.mp3"), tags);
  const moveSource = newSource();
  const kept = await makeTrack(path.join(moveSource, "Held", "Album", "song.mp3"), tags);
  await makeTrack(path.join(moveSource, "Held", "Album", "other.mp3"), {
    ...tags,
    title: "Other",
    track: "2",
  });
  await writeFile(path.join(moveSource, "Held", "Album", "cover.jpg"), "art");

  const copyId = await ingest(copySource, "copy");
  const [copiedItem] = await apply(copyId);
  assert.ok(copiedItem);
  const moveId = await ingest(moveSource, "move");
  const keptItem = (await apply(moveId)).find((item) => item.source.endsWith("song.mp3"));
  assert.ok(keptItem != null);

  assert.deepEqual([copiedItem.status, keptItem.status], ["duplicate", "duplicate"]);
  assert.equal(keptItem.target, path.relative(root, library));
  assert.equal(requireValue(describe(copyId)).sources, null);
  await assert.rejects(operations.removeDuplicateFiles(copyId), /Only a Move ingest/);
  assert.deepEqual(requireValue(describe(moveId)).sources, { removable: 1, removed: 0 });
  assert.equal(await exists(copied), true);
  assert.equal(await exists(kept), true);
  assert.equal(await exists(path.join(moveSource, "Held", "Album", "cover.jpg")), true);
  assert.deepEqual(await readFile(library), libraryBytes);
  assert.equal(await exists(path.join(root, "Held", "Album", "01 - Song.mp3")), false);
});

test("music joins the folders and names already on disk when the Library writes them in a different case", async () => {
  await libraryTrack(path.join("Cloud Nothings", "Turning On", "01 - Intro.flac"), {
    artist: "CLOUD NOTHINGS",
    album: "TURNING ON",
    title: "Intro",
    track: "1",
  });
  const unindexed = await makeTrack(
    path.join(root, "Cloud Nothings", "Turning On", "03 - closer.flac"),
    {
      title: "Something Else",
    },
  );
  const before = await readFile(unindexed);
  const source = newSource();
  await makeTrack(path.join(source, "b.flac"), {
    artist: "Cloud Nothings",
    album: "Turning On",
    title: "Opening",
    track: "2",
  });
  const closer = await makeTrack(path.join(source, "c.flac"), {
    artist: "Cloud Nothings",
    album: "Turning On",
    title: "Closer",
    track: "3",
  });

  const items = await apply(await ingest(source, "copy"));

  assert.deepEqual(
    items.map((item) => [item.status, item.target]),
    [
      ["done", path.join("Cloud Nothings", "Turning On", "02 - Opening.flac")],
      ["skipped", path.join("Cloud Nothings", "Turning On", "03 - closer.flac")],
    ],
  );
  assert.deepEqual(await readdir(root), ["Cloud Nothings"]);
  assert.deepEqual(await readdir(path.join(root, "Cloud Nothings")), ["Turning On"]);
  assert.deepEqual(await readFile(unindexed), before);
  assert.equal(await exists(closer), true);
});

test("an untagged source of a song on one of an artist's same-titled releases is already in the Library", async () => {
  const kept = await libraryTrack(path.join("Twice", "Album", "01 - Song.flac"), {
    artist: "Twice",
    album: "Album",
    title: "Song",
    track: "1",
    MUSICBRAINZ_RELEASEGROUPID: "88888888-8888-4888-8888-888888888888",
  });
  await libraryTrack(path.join("Twice", "Album (Tagged)", "01 - Other.flac"), {
    artist: "Twice",
    album: "Album",
    title: "Other",
    track: "1",
    MUSICBRAINZ_RELEASEGROUPID: "99999999-9999-4999-8999-999999999999",
  });
  const source = newSource();
  await makeTrack(path.join(source, "Twice", "Album", "song.mp3"), {
    artist: "Twice",
    album: "Album",
    title: "Song",
    track: "1",
  });

  const [item] = await apply(await ingest(source, "copy"));
  assert.ok(item);

  assert.deepEqual([item.status, item.target], ["duplicate", path.relative(root, kept)]);
  assert.equal(await exists(path.join(root, "Twice", "Album", "01 - Song.mp3")), false);
});

// A download can finish while an ingest runs, so the Library's own copy of a
// track arrives after the ingest checked its source, and the scan files the
// ingested copy with it.
async function sourceTheScanJoinsToALibraryTrack<Prepared extends object = object>({
  keptFolder = "Album",
  mode = "copy",
  monitor,
  prepare,
}: {
  keptFolder?: string;
  mode?: string;
  monitor?: string;
  prepare?: (source: string, file: string) => Promise<Prepared>;
} = {}) {
  const source = newSource();
  const file = await makeTrack(path.join(source, "Twice", "Album", "song.mp3"), {
    artist: "Twice",
    album: "Album",
    title: "Song",
    track: "1",
  });
  const prepared = prepare ? await prepare(source, file) : ({} as Prepared);
  const id = await ingest(source, mode, monitor);
  const kept = await libraryTrack(path.join("Twice", keptFolder, "01 - Song.flac"), {
    artist: "Twice",
    album: "Album",
    title: "Song",
    track: "1",
    MUSICBRAINZ_RELEASEGROUPID: "88888888-8888-4888-8888-888888888888",
  });
  return {
    ...prepared,
    id,
    kept,
    source,
    file,
    filed: path.join(root, "Twice", "Album", "01 - Song.mp3"),
  };
}

const filesOfTrack = (title: string) =>
  db
    .prepare<unknown[], Rows.LibraryMediaFilesRow["path"]>(
      `SELECT media.path FROM library_media_files AS media JOIN library_tracks AS track ON track.id = media.track_id
   WHERE track.title = ? AND media.available = 1 ORDER BY media.path`,
    )
    .pluck()
    .all(title);

test("a copy the Library scan files with a track the Library already had is taken back out, and the source stays", async () => {
  const { id, kept, file, filed } = await sourceTheScanJoinsToALibraryTrack({ monitor: "tracks" });
  const keptLyrics = kept.replace(/\.flac$/, ".lrc");
  await writeFile(keptLyrics, "[00:00.00]kept");
  const [placed] = await apply(id);
  assert.ok(placed);
  assert.equal(placed.status, "done");
  await scanMusicRoot({ rootPath: root, source: "aurral" });
  assert.deepEqual(filesOfTrack("Song"), [kept, filed]);

  await settleIngestedMusic();

  const [item] = operations.describeLibraryFileOperationItems(
    requireValue(getLibraryFileOperation(id)),
    {},
  );
  assert.ok(item);
  assert.deepEqual([item.status, item.target], ["duplicate", path.relative(root, kept)]);
  assert.equal(await exists(filed), false);
  assert.equal(await exists(file), true);
  assert.equal(await exists(kept), true);
  assert.equal(await readFile(keptLyrics, "utf8"), "[00:00.00]kept");
  assert.deepEqual(requireValue(describe(id)).counts, { duplicate: 1 });
  await scanMusicRoot({ rootPath: root, source: "aurral" });
  assert.deepEqual(filesOfTrack("Song"), [kept]);
  assert.equal(
    db
      .prepare<unknown[], Rows.LibraryAlbumTracksRow["monitored"]>(
        `SELECT link.monitored
         FROM library_album_tracks AS link
         JOIN library_tracks AS track ON track.id = link.track_id
         WHERE track.title = 'Song'`,
      )
      .pluck()
      .get(),
    0,
  );
});

test("a copy the Library scan also lists under another letter case is kept", async () => {
  const source = newSource();
  for (const [folder, artist, album] of [
    ["1", "Case Artist", "First Album"],
    ["2", "Case artist", "Second Album"],
  ] as const)
    await makeTrack(path.join(source, folder, "song.flac"), {
      artist,
      album,
      title: "Song",
      track: "1",
    });
  const items = await apply(await ingest(source, "copy"));
  const targets = items.map((item) => path.join(root, requireValue(item.target)));
  const filed = requireValue(targets.find((target) => target.includes("Case artist")));
  // A disk that ignores letter case shows one file under both spellings.
  const listedAs = filed.replace("Case artist", "Case Artist");
  await mkdir(path.dirname(listedAs), { recursive: true });
  await link(filed, listedAs);

  await scanMusicRoot({ rootPath: root, source: "aurral" });
  assert.equal(filesOfTrack("Song").length, 3);
  await settleIngestedMusic();

  for (const target of targets) assert.equal(await exists(target), true, target);
});

test("a filed track that shares its recording with another track of the album stays after the Library scan", async () => {
  const silence = {
    artist: "Silent",
    album: "Album",
    title: "[silence]",
    MUSICBRAINZ_TRACKID: "aaaaaaaa-0000-4000-8000-0000000000a1",
  };
  const first = await libraryTrack(path.join("Silent", "Album", "01 - [silence].flac"), {
    ...silence,
    track: "1",
  });
  const source = newSource();
  await makeTrack(path.join(source, "Silent", "Album", "silence.flac"), { ...silence, track: "2" });
  const id = await ingest(source, "copy", "tracks");
  const [placed] = await apply(id);
  assert.ok(placed);
  assert.equal(placed.status, "done");
  const filed = path.resolve(root, requireValue(requireValue(placed).target));
  await scanMusicRoot({ rootPath: root, source: "aurral" });
  assert.deepEqual(filesOfTrack("[silence]"), [first, filed]);

  await settleIngestedMusic();

  assert.equal(await exists(filed), true);
  assert.deepEqual(requireValue(describe(id)).counts, { done: 1 });
});

test("a copy taken back out is recorded and rescanned even when its lyrics cannot be removed", async () => {
  const { id, filed } = await sourceTheScanJoinsToALibraryTrack({
    monitor: "tracks",
    prepare: async (_source, song: string) => {
      await writeFile(song.replace(/\.mp3$/, ".lrc"), "[00:00.00]la");
      return {};
    },
  });
  await apply(id);
  const filedLyrics = filed.replace(/\.mp3$/, ".lrc");
  await rm(filedLyrics);
  await mkdir(filedLyrics);
  await scanMusicRoot({ rootPath: root, source: "aurral" });
  clearScheduledLibraryScan();

  await settleIngestedMusic();

  assert.equal(await exists(filed), false);
  assert.deepEqual(requireValue(describe(id)).counts, { duplicate: 1 });
  assert.equal(
    requireValue(
      dbOps.getJSONSetting("pendingLibraryScanJob", scanRegistrySchema),
    ).changedPaths?.includes(filed),
    true,
  );
});

test("a playlist follows the kept track when another copy arrives during Move", async () => {
  const { downloadTracker } =
    await import("../../backend/services/downloadJobs/downloadTracker.ts");
  const { id, kept, job, filed } = await sourceTheScanJoinsToALibraryTrack({
    mode: "move",
    prepare: async (source, song) => {
      await scanMusicRoot({ rootPath: source, source: "aurral" });
      const job = requireValue(
        downloadTracker.addJob({ artistName: "Twice", trackName: "Song" }, "playlist-1"),
      );
      downloadTracker.setDone(job, song, "Album");
      return { job };
    },
  });
  await apply(id);
  assert.equal(downloadTracker.getJob(job)?.finalPath, filed);
  await scanMusicRoot({ rootPath: root, source: "aurral" });
  await settleIngestedMusic();
  assert.equal(await exists(filed), false);
  assert.equal(downloadTracker.getJob(job)?.finalPath, kept);
});

test("a moved file the Library scan files with a track the Library already had goes back to its source with its art and lyrics, offered for removal, and the Library keeps its own, even when two source folders filed into one album", async () => {
  const otherTags = { artist: "Twice", album: "Album", title: "Tune", track: "2" };
  const { id, kept, file, filed, art, lyrics, otherFile, otherArt } =
    await sourceTheScanJoinsToALibraryTrack({
      keptFolder: "Earlier Rip",
      mode: "move",
      prepare: async (source, song) => {
        const art = path.join(path.dirname(song), "cover.jpg");
        await writeFile(art, "art");
        const lyrics = song.replace(/\.mp3$/, ".lrc");
        await writeFile(lyrics, "[00:00.00]la");
        const otherFile = await makeTrack(
          path.join(source, "Twice", "Album CD2", "tune.mp3"),
          otherTags,
        );
        const otherArt = path.join(path.dirname(otherFile), "back.jpg");
        await writeFile(otherArt, "back");
        return { art, lyrics, otherFile, otherArt };
      },
    });
  const libraryArt = path.join(path.dirname(filed), "folder.jpg");
  await mkdir(path.dirname(libraryArt), { recursive: true });
  await writeFile(libraryArt, "library art");
  await libraryTrack(path.join("Twice", "Earlier Rip", "02 - Tune.flac"), {
    ...otherTags,
    MUSICBRAINZ_RELEASEGROUPID: "88888888-8888-4888-8888-888888888888",
  });
  await apply(id);
  assert.equal(await exists(file), false);
  assert.equal(await readFile(path.join(path.dirname(filed), "cover.jpg"), "utf8"), "art");
  await scanMusicRoot({ rootPath: root, source: "aurral" });
  clearScheduledLibraryScan();

  await settleIngestedMusic();

  assert.equal(await exists(file), true);
  assert.equal(await readFile(art, "utf8"), "art");
  assert.equal(await readFile(lyrics, "utf8"), "[00:00.00]la");
  assert.equal(await exists(otherFile), true);
  assert.equal(await readFile(otherArt, "utf8"), "back");
  assert.deepEqual(await readdir(path.dirname(filed)), ["folder.jpg"]);
  const queued = dbOps.getJSONSetting("pendingLibraryScanJob", scanRegistrySchema);
  assert.equal(requireValue(queued).includeReadOnly, true);
  assert.equal(requireValue(queued).changedPaths?.includes(file), true);
  assert.deepEqual(requireValue(describe(id)).sources, { removable: 2, removed: 0 });
  await operations.removeDuplicateFiles(id);
  assert.equal(requireValue(await runUntilSettled(id)).status, "complete");
  assert.equal(await exists(file), false);
  assert.equal(await exists(otherFile), false);
  assert.equal(await exists(kept), true);
});

test("a source whose MusicBrainz tags miss the Library's album is still the track at its Library name", async () => {
  const library = await libraryTrack(path.join("Quad", "Album", "01 - Song.flac"), {
    artist: "Quad",
    album: "Album",
    title: "Song",
    track: "1",
  });
  const source = newSource();
  await makeTrack(path.join(source, "song.flac"), {
    artist: "Quad",
    album: "Album",
    title: "Song",
    track: "1",
    MUSICBRAINZ_RELEASEGROUPID: "44444444-4444-4444-8444-444444444444",
  });

  const [item] = await apply(await ingest(source, "copy"));
  assert.ok(item);

  assert.equal(item.status, "duplicate");
  assert.equal(item.target, path.relative(root, library));
});

test("a Library file at the track's name is not the same track when its artist, album, or recording differs", async () => {
  const song = { title: "Song", track: "1" };
  await makeTrack(path.join(root, "Busy", "Album", "01 - Song.flac"), {
    ...song,
    artist: "Someone Else",
    album: "Album",
  });
  await makeTrack(path.join(root, "Shared", "Album", "01 - Song.flac"), {
    ...song,
    artist: "Shared",
    album: "Other",
  });
  await makeTrack(path.join(root, "Recorded", "Album", "01 - Song.flac"), {
    ...song,
    artist: "Recorded",
    album: "Album",
    MUSICBRAINZ_TRACKID: "66666666-6666-4666-8666-666666666666",
  });
  await scanMusicRoot({ rootPath: root, source: "aurral" });
  const source = newSource();
  await makeTrack(path.join(source, "busy.flac"), { ...song, artist: "Busy", album: "Album" });
  await makeTrack(path.join(source, "shared.flac"), { ...song, artist: "Shared", album: "Album" });
  await makeTrack(path.join(source, "recorded.flac"), {
    ...song,
    artist: "Recorded",
    album: "Album",
    MUSICBRAINZ_RELEASEGROUPID: "77777777-7777-4777-8777-777777777777",
    MUSICBRAINZ_TRACKID: "88888888-8888-4888-8888-888888888888",
  });

  const id = await ingest(source, "move");
  const items = await apply(id);

  assert.deepEqual(
    items.map((item) => [item.source, item.status]),
    [
      ["busy.flac", "skipped"],
      ["recorded.flac", "skipped"],
      ["shared.flac", "skipped"],
    ],
  );
  for (const item of items)
    assert.match(requireValue(requireValue(item).reason), /different file already has this name/);
  assert.deepEqual(requireValue(describe(id)).sources, { removable: 0, removed: 0 });
});

test("removing sources after a stopped Move ingest never files the music it stopped before", async () => {
  await libraryTrack(path.join("Halt", "Album", "01 - Kept.flac"), {
    artist: "Halt",
    album: "Album",
    title: "Kept",
    track: "1",
  });
  const source = newSource();
  const kept = await makeTrack(path.join(source, "kept", "kept.mp3"), {
    artist: "Halt",
    album: "Album",
    title: "Kept",
    track: "1",
  });
  const waiting = await makeTrack(path.join(source, "waiting", "waiting.flac"), {
    artist: "Halt",
    album: "Album",
    title: "Waiting",
    track: "2",
  });
  const id = await ingest(source, "move");
  assert.equal(operations.cancelLibraryFileOperation(id), true);
  await assert.rejects(operations.removeDuplicateFiles(id), /still stopping/);
  assert.equal(requireValue(await runUntilSettled(id)).status, "cancelled");

  await operations.removeDuplicateFiles(id);
  assert.equal(requireValue(await runUntilSettled(id)).status, "complete");

  assert.equal(await exists(kept), false);
  assert.equal(await exists(waiting), true);
  assert.equal(await exists(path.join(root, "Halt", "Album", "02 - Waiting.flac")), false);
  const items = operations.describeLibraryFileOperationItems(
    requireValue(getLibraryFileOperation(id)),
    {},
  );
  assert.equal(
    requireValue(items.find((item) => item.source.endsWith("waiting.flac"))).status,
    "skipped",
  );
  assert.deepEqual(requireValue(describe(id)).counts, { duplicate: 1, skipped: 1 });
});

test("a source much longer or shorter than the Library's track is a different recording, held back and never offered for removal", async () => {
  await libraryTrack(
    path.join("Kweller", "Sha Sha", "03 - Wasted & Ready.flac"),
    {
      artist: "Kweller",
      album: "Sha Sha",
      title: "Wasted & Ready",
      track: "3",
    },
    { seconds: 0.5 },
  );
  const source = newSource();
  const demo = await makeTrack(
    path.join(source, "Kweller", "Sha Sha", "demo.flac"),
    {
      artist: "Kweller",
      album: "Sha Sha",
      title: "Wasted & Ready",
      track: "3",
    },
    { seconds: 5 },
  );

  const id = await ingest(source, "move");
  const [item] = await apply(id);
  assert.ok(item);

  assert.equal(item.status, "skipped");
  assert.match(requireValue(requireValue(item).reason), /Wasted & Ready.*differs by 0:0[45]/);
  assert.equal(requireValue(describe(id)).counts.duplicate, undefined);
  assert.deepEqual(requireValue(describe(id)).sources, { removable: 0, removed: 0 });
  await operations.removeDuplicateFiles(id);
  assert.equal(requireValue(await runUntilSettled(id)).status, "complete");
  assert.equal(await exists(demo), true);
});

test("a lossless source of a track the Library has only in a lossy format is listed, not skipped as already in the Library", async () => {
  await libraryTrack(path.join("Lossy", "Album", "01 - Song.mp3"), {
    artist: "Lossy",
    album: "Album",
    title: "Song",
    track: "1",
  });
  const source = newSource();
  const flac = await makeTrack(path.join(source, "song.flac"), {
    artist: "Lossy",
    album: "Album",
    title: "Song",
    track: "1",
  });

  const id = await ingest(source, "move");
  const [item] = await apply(id);
  assert.ok(item);

  assert.equal(item.status, "skipped");
  assert.match(requireValue(requireValue(item).reason), /better than the Library's/);
  assert.deepEqual(requireValue(describe(id)).sources, { removable: 0, removed: 0 });
  assert.equal(await exists(flac), true);
});

for (const mode of ["move", "copy", "hardlink"]) {
  test(`replacing the Library's worse copies keeps the track and its name (${mode})`, async () => {
    const song = { artist: "Better", album: "Album", title: "Song", track: "1" };
    const other = { ...song, title: "Other", track: "2" };
    const lossy = await libraryTrack(path.join("Better", "Album", "01 - Song.mp3"), song);
    const low = await libraryTrack(path.join("Better", "Album", "02 - Other.mp3"), other, {
      seconds: 2,
      bitrate: "96k",
    });
    const mediaRow = db.prepare<[string], Rows.LibraryMediaFilesRow>(
      "SELECT * FROM library_media_files WHERE path = ? AND available = 1",
    );
    const trackIds = [lossy, low].map((file) => requireValue(mediaRow.get(file)).track_id);
    const source = newSource();
    const flac = await makeTrack(path.join(source, "song.flac"), song);
    const high = await makeTrack(path.join(source, "other.mp3"), other, {
      seconds: 2,
      bitrate: "320k",
    });
    const highBytes = await readFile(high);

    const id = await ingest(source, mode);
    await apply(id);
    assert.equal(requireValue(describe(id)).replaceable, 2);
    await operations.replaceLibraryCopies(id);
    const items = await apply(id);

    assert.deepEqual(
      items.map(({ status }) => status),
      ["done", "done"],
    );
    assert.equal(requireValue(describe(id)).replaceable, 0);
    const renamed = path.join(path.dirname(lossy), "01 - Song.flac");
    assert.deepEqual((await readdir(path.dirname(lossy))).sort(), [
      "01 - Song.flac",
      "02 - Other.mp3",
    ]);
    assert.deepEqual(await readFile(low), highBytes);
    assert.deepEqual(
      [renamed, low].map((file) => requireValue(mediaRow.get(file)).track_id),
      trackIds,
    );
    assert.equal(mediaRow.get(lossy), undefined);
    assert.deepEqual(
      [await exists(flac), await exists(high)],
      mode === "move" ? [false, false] : [true, true],
    );
  });
}

for (const changed of ["Library copy", "source"]) {
  test(`nothing is replaced when the ${changed} became another song since the ingest`, async () => {
    const tags = { artist: "Changed", album: changed, title: "Song", track: "1" };
    const library = await libraryTrack(path.join("Changed", changed, "01 - Song.mp3"), tags, {
      seconds: 2,
      bitrate: "96k",
    });
    const source = newSource();
    const offered = await makeTrack(path.join(source, "song.mp3"), tags, {
      seconds: 2,
      bitrate: "192k",
    });
    const id = await ingest(source, "move");
    await apply(id);
    await makeTrack(
      changed === "source" ? offered : library,
      { ...tags, title: "Another" },
      { seconds: 2, bitrate: changed === "source" ? "256k" : "64k" },
    );
    const before = await readFile(library);

    await operations.replaceLibraryCopies(id);
    const [item] = await apply(id);

    assert.equal(requireValue(item).status, "skipped");
    assert.deepEqual(await readFile(library), before);
    assert.equal(await exists(offered), true);
  });
}

test("a source at a higher bitrate than the Library's copy is listed, never offered for removal", async () => {
  const tags = { artist: "Bitrate", album: "Album", title: "Song", track: "1" };
  const library = await libraryTrack(path.join("Bitrate", "Album", "01 - Song.mp3"), tags, {
    seconds: 2,
    bitrate: "96k",
  });
  const source = newSource();
  const better = await makeTrack(path.join(source, "song.mp3"), tags, {
    seconds: 2,
    bitrate: "320k",
  });

  const id = await ingest(source, "move");
  const [item] = await apply(id);
  assert.ok(item);

  assert.equal(item.status, "skipped");
  assert.equal(item.target, path.relative(root, library));
  assert.deepEqual(requireValue(describe(id)).sources, { removable: 0, removed: 0 });
  assert.equal(await exists(better), true);
});

test("removing kept sources checks each against the Library again, removes emptied folders, and is safe to repeat", async () => {
  const tags = (title: string, track: number) => ({
    artist: "Tidy",
    album: "Album",
    title,
    track: String(track),
  });
  await libraryTrack(path.join("Tidy", "Album", "01 - One.flac"), tags("One", 1));
  const second = await libraryTrack(path.join("Tidy", "Album", "02 - Two.flac"), tags("Two", 2));
  await libraryTrack(path.join("Tidy", "Album", "03 - Three.flac"), tags("Three", 3), {
    seconds: 0.5,
  });
  const source = newSource();
  const one = await makeTrack(path.join(source, "first", "one.mp3"), tags("One", 1));
  await writeFile(path.join(source, "first", "one.lrc"), "[00:00.00]One");
  await writeFile(path.join(source, "first", "cover.jpg"), "art");
  await writeFile(path.join(root, "Tidy", "Album", "cover.jpg"), "art");
  const two = await makeTrack(path.join(source, "second", "two.mp3"), tags("Two", 2));
  const three = await makeTrack(path.join(source, "second", "three.flac"), tags("Three", 3), {
    seconds: 5,
  });
  await makeTrack(path.join(source, "third", "four.flac"), tags("Four", 4));
  const id = await ingest(source, "move", "tracks");
  await apply(id);
  assert.deepEqual(requireValue(describe(id)).sources, { removable: 2, removed: 0 });
  await scanMusicRoot({ rootPath: root, source: "aurral" });
  await settleIngestedMusic();
  const unmonitorFour = db.prepare(
    "UPDATE library_album_tracks SET monitored = 0 WHERE track_id IN (SELECT id FROM library_tracks WHERE title = 'Four')",
  );
  assert.equal(unmonitorFour.run().changes, 1);

  await operations.removeDuplicateFiles(id);
  assert.equal(operations.cancelLibraryFileOperation(id), true);
  assert.equal(requireValue(await runUntilSettled(id)).status, "cancelled");
  assert.deepEqual(requireValue(describe(id)).sources, { removable: 2, removed: 0 });
  assert.equal(await exists(one), true);

  await rm(second);
  await operations.removeDuplicateFiles(id);
  assert.equal(requireValue(await runUntilSettled(id)).status, "complete");

  assert.equal(await exists(one), false);
  assert.equal(await exists(path.join(source, "first")), false);
  assert.equal(
    await readFile(path.join(root, "Tidy", "Album", "01 - One.lrc"), "utf8"),
    "[00:00.00]One",
  );
  assert.equal(await exists(two), true);
  assert.equal(await exists(three), true);
  assert.equal(await exists(path.join(root, "Tidy", "Album", "01 - One.flac")), true);
  const after = describe(id);
  assert.ok(after != null);
  assert.deepEqual(after.sources, { removable: 0, removed: 1 });
  const items = operations.describeLibraryFileOperationItems(
    requireValue(getLibraryFileOperation(id)),
    {},
  );
  const twoItem = items.find((item) => item.source.endsWith("two.mp3"));
  assert.ok(twoItem != null);
  assert.equal(twoItem.status, "skipped");
  assert.match(requireValue(requireValue(twoItem).reason), /Library copy is missing/);

  await operations.removeDuplicateFiles(id);
  assert.deepEqual(describe(id), after);
  await scanMusicRoot({ rootPath: root, source: "aurral" });
  await settleIngestedMusic();
  assert.equal(
    db
      .prepare<unknown[], Rows.LibraryAlbumTracksRow["monitored"]>(
        `SELECT link.monitored
         FROM library_album_tracks AS link
         JOIN library_tracks AS track ON track.id = link.track_id
         WHERE track.title = 'Four'`,
      )
      .pluck()
      .get(),
    0,
  );
});

test("two files that claim the same track are not both filed, and the second says which track its tags claim", async () => {
  const source = newSource();
  await makeTrack(path.join(source, "a.flac"), {
    artist: "Demo",
    album: "Deluxe",
    title: "In Other Words",
    track: "5",
  });
  const demo = await makeTrack(path.join(source, "b.flac"), {
    artist: "Demo",
    album: "Deluxe",
    title: "In Other Words",
    track: "5",
  });

  const items = await apply(await ingest(source, "move"));

  assert.deepEqual(
    items.map((item) => item.status),
    ["done", "skipped"],
  );
  assert.match(requireValue(requireValue(items[1]).reason), /track 5, In Other Words/);
  assert.equal(await exists(demo), true);
});

test("hardlink and move leave one file on disk under the Library name", async () => {
  const linkSource = newSource();
  const linked = await makeTrack(path.join(linkSource, "Linked", "Album", "x.flac"), {
    artist: "Linked",
    album: "Album",
    title: "Link",
    track: "3",
  });
  await apply(await ingest(linkSource, "hardlink"));
  const linkTarget = path.join(root, "Linked", "Album", "03 - Link.flac");
  assert.equal((await stat(linkTarget)).ino, (await stat(linked)).ino);

  const moveSource = newSource();
  const moved = await makeTrack(path.join(moveSource, "Moved", "Album", "x.flac"), {
    artist: "Moved",
    album: "Album",
    title: "Move",
    track: "4",
  });
  await writeFile(path.join(moveSource, "Moved", "Album", "folder.jpg"), "art");
  await apply(await ingest(moveSource, "move"));
  assert.equal(await exists(path.join(root, "Moved", "Album", "04 - Move.flac")), true);
  assert.equal(await readFile(path.join(root, "Moved", "Album", "folder.jpg"), "utf8"), "art");
  assert.equal(await exists(moved), false);
  assert.equal(await exists(path.join(moveSource, "Moved")), false);
  assert.equal(await exists(moveSource), true);
});

test("move never removes a source file that a link in the Library folder leads back to", async () => {
  const source = newSource();
  const only = await makeTrack(path.join(source, "Alias", "Album", "01 - One.flac"), {
    artist: "Alias",
    album: "Album",
    title: "One",
    track: "1",
  });
  const bytes = await readFile(only);
  await mkdir(root, { recursive: true });
  await symlink(path.join(source, "Alias"), path.join(root, "Alias"));

  const [item] = await apply(await ingest(source, "move"));
  assert.ok(item);

  assert.notEqual(item.status, "done");
  assert.deepEqual(await readFile(only), bytes);
});

test("never files music through a linked folder in the Library folder, which the Library scan does not follow", async () => {
  const source = newSource();
  const only = await makeTrack(path.join(source, "a.flac"), {
    artist: "Linked",
    album: "Album",
    title: "One",
    track: "1",
  });
  const bytes = await readFile(only);
  const elsewhere = path.join(isolatedState.baseDir, `elsewhere-${sourceCount}`);
  await mkdir(elsewhere, { recursive: true });
  await mkdir(root, { recursive: true });
  await symlink(elsewhere, path.join(root, "Linked"));

  const [item] = await apply(await ingest(source, "move"));
  assert.ok(item);

  assert.equal(item.status, "skipped");
  assert.deepEqual(await readFile(only), bytes);
  assert.equal(await exists(path.join(elsewhere, "Album")), false);
});

test("an artist named in another script is filed under its own name, not a different artist's", async () => {
  await makeTrack(path.join(root, "宇多田ヒカル", "First Love", "01 - Automatic.flac"), {
    artist: "宇多田ヒカル",
    album: "First Love",
    title: "Automatic",
    track: "1",
  });
  await scanMusicRoot({ rootPath: root, source: "aurral" });
  const source = newSource();
  await makeTrack(path.join(source, "a.flac"), {
    artist: "椎名林檎",
    album: "無罪モラトリアム",
    title: "正しい街",
    track: "1",
  });

  const [item] = await apply(await ingest(source, "copy"));
  assert.ok(item);

  assert.equal(item.target, path.join("椎名林檎", "無罪モラトリアム", "01 - 正しい街.flac"));
});

test("a run interrupted after placing a file finishes it on resume", async () => {
  const source = newSource();
  const first = await makeTrack(path.join(source, "Resume", "Album", "a.flac"), {
    artist: "Resume",
    album: "Album",
    title: "One",
    track: "1",
  });
  const second = await makeTrack(path.join(source, "Resume", "Album", "b.flac"), {
    artist: "Resume",
    album: "Album",
    title: "Two",
    track: "2",
  });
  const id = await ingest(source, "move");
  const firstTarget = path.join(root, "Resume", "Album", "01 - One.flac");
  await mkdir(path.dirname(firstTarget), { recursive: true });
  await link(first, firstTarget);

  const items = await apply(id);

  assert.deepEqual(
    items.map((item) => item.status),
    ["done", "done"],
  );
  assert.equal(await exists(first), false);
  assert.equal(await exists(second), false);
  assert.equal(await exists(firstTarget), true);
  assert.equal(await exists(path.join(root, "Resume", "Album", "02 - Two.flac")), true);
});

test("untagged music joins the album and artist the Library already has, however its names are spelled, and no other album", async () => {
  await makeTrack(path.join(root, "Known Artist", "Known Æther Album", "01 - Tagged.flac"), {
    artist: "Known Artist",
    album_artist: "Known Artist",
    album: "Known Æther Album",
    title: "Tagged",
    track: "1",
    MUSICBRAINZ_ALBUMARTISTID: "11111111-1111-4111-8111-111111111111",
    MUSICBRAINZ_RELEASEGROUPID: "22222222-2222-4222-8222-222222222222",
  });
  await makeTrack(path.join(root, "Known Artist", "春 2024", "01 - Spring.flac"), {
    artist: "Known Artist",
    album: "春 2024",
    title: "Spring",
    track: "1",
    MUSICBRAINZ_ALBUMARTISTID: "11111111-1111-4111-8111-111111111111",
    MUSICBRAINZ_RELEASEGROUPID: "33333333-3333-4333-8333-333333333333",
  });
  await scanMusicRoot({ rootPath: root, source: "aurral" });
  const source = newSource();
  await makeTrack(path.join(source, "known artist", "KNOWN AETHER ALBUM", "02 untagged.flac"), {
    artist: "known artist",
    album: "known aether album",
    title: "Untagged",
    track: "2",
  });
  await makeTrack(path.join(source, "known artist", "冬 2024", "01 winter.flac"), {
    artist: "known artist",
    album: "冬 2024",
    title: "Winter",
    track: "1",
  });

  const items = await apply(await ingest(source, "copy"));
  assert.deepEqual(items.map((item) => item.target).sort(), [
    path.join("Known Artist", "Known Æther Album", "02 - Untagged.flac"),
    path.join("Known Artist", "冬 2024", "01 - Winter.flac"),
  ]);

  await scanMusicRoot({ rootPath: root, source: "aurral" });
  const albums = libraryAlbums();
  assert.deepEqual(albums.map((album) => album.title).sort(), [
    "Known Æther Album",
    "冬 2024",
    "春 2024",
  ]);
  const trackCount = (title: string) =>
    db
      .prepare<unknown[], number>(
        "SELECT COUNT(*) FROM library_album_tracks JOIN library_albums ON library_albums.id = album_id WHERE title = ?",
      )
      .pluck()
      .get(title);
  assert.equal(trackCount("Known Æther Album"), 2);
  assert.equal(trackCount("春 2024"), 1);
});

test("a compilation files under Various Artists when another compilation's track is tagged with only its own artist", async () => {
  const variousArtists = "89ad4ac3-39f7-470e-963a-56509c546377";
  await makeTrack(path.join(root, "Various Artists", "UKF Dubstep 2011", "01 - Rockstar.flac"), {
    artist: "Nero",
    album_artist: "Various Artists",
    album: "UKF Dubstep 2011",
    title: "Rockstar",
    track: "1",
    MUSICBRAINZ_ALBUMARTISTID: variousArtists,
    MUSICBRAINZ_RELEASEGROUPID: "44444444-4444-4444-8444-444444444444",
  });
  await scanMusicRoot({ rootPath: root, source: "aurral" });
  await makeTrack(path.join(root, "Shygirl", "SXSW 2020 Showcasing Artists", "01 - BB.flac"), {
    artist: "Shygirl",
    album: "SXSW 2020 Showcasing Artists",
    title: "BB",
    track: "1",
    MUSICBRAINZ_ALBUMARTISTID: variousArtists,
    MUSICBRAINZ_RELEASEGROUPID: "55555555-5555-4555-8555-555555555555",
  });
  await scanMusicRoot({ rootPath: root, source: "aurral" });
  const source = newSource();
  await makeTrack(path.join(source, "The Best of Tales", "01.flac"), {
    artist: "misono",
    album_artist: "Various Artists",
    album: "The Best of Tales",
    title: "Starting Now!",
    track: "1",
    MUSICBRAINZ_ALBUMARTISTID: variousArtists,
    MUSICBRAINZ_ALBUMID: "0bb0a3cf-82e3-4c5c-a49b-11aa7a0cdb90",
    MUSICBRAINZ_RELEASEGROUPID: "2458040d-c5f3-3a7a-adb4-2b618e5da707",
  });

  const items = await apply(await ingest(source, "move", "tracks"));
  assert.deepEqual(
    items.map((item) => item.target),
    [path.join("Various Artists", "The Best of Tales", "01 - Starting Now!.flac")],
  );
});

test("files Aurral cannot place are skipped with a reason and left alone", async () => {
  const source = newSource();
  const loose = await makeTrack(path.join(source, "loose.flac"), { title: "No Album" });
  const operation = await operations.startIngest({ sourcePath: source, mode: "move" });
  assert.ok(operation != null);
  const finished = await runUntilSettled(operation.id);
  assert.ok(finished != null);
  assert.equal(finished.status, "complete");
  const [item] = operations.describeLibraryFileOperationItems(finished, {});
  assert.ok(item);
  assert.equal(item.status, "skipped");
  assert.match(requireValue(requireValue(item).reason), /artist and album/i);
  assert.equal(await exists(loose), true);
});

test("ingest ignores non-artist album_artist placeholders and falls back on Unknown Album tags", async () => {
  const source = newSource();
  await makeTrack(path.join(source, "flat", "url.flac"), {
    artist: "FamicomBit",
    album_artist: "https://example.invalid/rips",
    album: "Nine",
    title: "Shadow of the Ninja",
    track: "7",
  });
  await makeTrack(path.join(source, "flat", "year.flac"), {
    artist: "Croatia Squad",
    album_artist: "2014",
    date: "2014",
    album: "Be Good to Me",
    title: "Be Good To Me",
    track: "1",
  });
  await makeTrack(path.join(source, "FamicomBit", "Nine", "08.flac"), {
    artist: "FamicomBit",
    album_artist: "Unknown Artist",
    album: "Unknown Album",
    title: "Ending",
    track: "8",
  });
  await makeTrack(path.join(source, "Real Artist", "Real Album", "02.flac"), {
    album_artist: "2014",
    date: "2014",
    album: "Real Album",
    title: "Folder Artist Fallback",
    track: "2",
  });
  await makeTrack(path.join(source, "solo.flac"), {
    artist: "Only Artist",
    title: "No Album Tag",
  });

  const items = await apply(await ingest(source, "copy"));
  const bySource = (name: string) => items.find((entry) => entry.source.endsWith(name));
  assert.equal(
    bySource("url.flac")?.target,
    path.join("FamicomBit", "Nine", "07 - Shadow of the Ninja.flac"),
  );
  assert.equal(
    bySource("year.flac")?.target,
    path.join("Croatia Squad", "Be Good to Me", "01 - Be Good To Me.flac"),
  );
  assert.equal(bySource("08.flac")?.target, path.join("FamicomBit", "Nine", "08 - Ending.flac"));
  assert.equal(
    bySource("02.flac")?.target,
    path.join("Real Artist", "Real Album", "02 - Folder Artist Fallback.flac"),
  );
  assert.equal(bySource("solo.flac")?.status, "skipped");
  assert.match(requireValue(bySource("solo.flac")?.reason), /^Album unknown/i);
});

test("a file whose saved plan Aurral can't read is left where it is, and the rest are filed", async () => {
  const source = newSource();
  const tags = { artist: "Saved Artist", album: "Saved Album" };
  const first = await makeTrack(path.join(source, "a.flac"), {
    ...tags,
    title: "First",
    track: "1",
  });
  await makeTrack(path.join(source, "b.flac"), { ...tags, title: "Second", track: "2" });
  const id = await ingest(source, "move");
  db.prepare(
    "UPDATE library_file_operation_items SET details_json = ? WHERE operation_id = ? AND source_path = ?",
  ).run('{"action":"file","actions":"tags"}', id, first);

  const items = await apply(id);

  assert.deepEqual(
    items.map((item) => item.status),
    ["failed", "done"],
  );
  assert.match(requireValue(requireFixture(items[0]).reason), /can't read/);
  assert.equal(await exists(first), true);
  assert.equal(
    await exists(path.join(root, "Saved Artist", "Saved Album", "01 - First.flac")),
    false,
  );
});

test("an ingest whose saved options Aurral can't read stops without filing anything", async () => {
  const source = newSource();
  const track = await makeTrack(path.join(source, "a.flac"), {
    artist: "Unread Artist",
    album: "Unread Album",
    title: "Only",
    track: "1",
  });
  const id = await ingest(source, "move");
  db.prepare(
    "UPDATE library_file_operations SET options_json = json_set(options_json, '$.mode', 'shuffle') WHERE id = ?",
  ).run(id);

  await assert.rejects(operations.startCleanup(), { code: "LIBRARY_FILE_OPERATION_ACTIVE" });
  assert.deepEqual(await operations.runLibraryFileOperation(id), { done: true });

  const shown = operations.describeLibraryFileOperation(getLatestLibraryFileOperation());
  assert.equal(shown?.id, id);
  assert.equal(shown?.kind, "ingest");
  assert.equal(shown?.status, "failed");
  assert.match(requireValue(shown?.error), /can't read/);
  assert.equal(await exists(track), true);
  assert.equal(
    await exists(path.join(root, "Unread Artist", "Unread Album", "01 - Only.flac")),
    false,
  );
  assert.ok(await operations.startCleanup());
});

test("an ingest that hits a locked database keeps going once the lock clears", async () => {
  const source = newSource();
  await makeTrack(path.join(source, "a.flac"), {
    artist: "Locked Artist",
    album: "Locked Album",
    title: "Waited",
    track: "1",
  });
  const operation = requireValue(
    await operations.startIngest({ sourcePath: source, mode: "copy" }),
  );
  const other = new Database(db.name);
  db.pragma("busy_timeout = 0");
  try {
    other.exec("BEGIN IMMEDIATE");
    assert.deepEqual(await operations.runLibraryFileOperation(operation.id), { done: false });
    assert.equal(requireValue(getLibraryFileOperation(operation.id)).status, "planning");
  } finally {
    other.exec("ROLLBACK");
    other.close();
    db.pragma("busy_timeout = 5000");
  }

  assert.equal(requireValue(await runUntilSettled(operation.id)).status, "complete");
  assert.equal(
    await exists(path.join(root, "Locked Artist", "Locked Album", "01 - Waited.flac")),
    true,
  );
});

test("the source check rejects the Library folder and unreadable folders", async () => {
  await mkdir(root, { recursive: true });
  await assert.rejects(
    checkIngestSource({ sourcePath: path.join(root) }),
    /already in the Library folder/,
  );
  await assert.rejects(
    checkIngestSource({ sourcePath: isolatedState.baseDir }),
    /Library folder is inside/,
  );
  if (process.getuid?.() !== 0) {
    const source = newSource();
    await makeTrack(path.join(source, "Readable", "Album", "01.flac"), { title: "x" });
    const locked = path.join(source, "Locked");
    await mkdir(locked);
    await chmod(locked, 0o000);
    try {
      await assert.rejects(checkIngestSource({ sourcePath: source }), /cannot read .*Locked/);
    } finally {
      await chmod(locked, 0o755);
    }
  }
});

test("only one file operation runs at a time", async () => {
  const source = newSource();
  await makeTrack(path.join(source, "One", "Album", "a.flac"), {
    artist: "One",
    album: "Album",
    title: "A",
  });
  const first = await operations.startIngest({ sourcePath: source, mode: "copy" });
  assert.ok(first != null);
  await assert.rejects(operations.startIngest({ sourcePath: source, mode: "copy" }), /in progress/);
  assert.equal(operations.cancelLibraryFileOperation(first.id), true);
  assert.equal(requireValue(getLibraryFileOperation(first.id)).status, "cancelled");
});

test("a restart while listing files lists each file once", async () => {
  const source = newSource();
  const track = await makeTrack(path.join(source, "Listed", "Album", "a.flac"), {
    artist: "Listed",
    album: "Album",
    title: "Once",
    track: "1",
  });
  const operation = await operations.startIngest({ sourcePath: source, mode: "copy" });
  assert.ok(operation != null);
  db.prepare(
    `INSERT INTO library_file_operation_items (operation_id, position, source_path, status, updated_at)
     VALUES (?, 0, ?, 'new', 1)`,
  ).run(operation.id, track);

  const checked = await runUntilChecked(operation.id);
  assert.ok(checked != null);

  assert.deepEqual(
    operations.describeLibraryFileOperationItems(checked, {}).map((item) => item.status),
    ["pending"],
  );
});

test("album art stays with music that is skipped", async () => {
  const source = newSource();
  await makeTrack(path.join(source, "Split", "Album", "a.flac"), {
    artist: "Split",
    album: "Album",
    title: "Filed",
    track: "1",
  });
  await makeTrack(path.join(source, "Split", "Album", "b.flac"), {
    artist: "Split",
    album: "Album",
    title: "Blocked",
    track: "2",
  });
  await writeFile(path.join(source, "Split", "Album", "cover.jpg"), "art");
  await makeTrack(path.join(root, "Split", "Album", "02 - Blocked.flac"), { title: "Other" });

  const items = await apply(await ingest(source, "move"));

  assert.deepEqual(
    items.map((item) => item.status),
    ["done", "skipped"],
  );
  assert.equal(await readFile(path.join(source, "Split", "Album", "cover.jpg"), "utf8"), "art");
});

test("cancelling between slices still tidies what was already filed", async () => {
  const source = newSource();
  const filed = await makeTrack(path.join(source, "Stop", "First", "a.flac"), {
    artist: "Stop",
    album: "First",
    title: "Filed",
    track: "1",
  });
  await writeFile(path.join(source, "Stop", "First", "cover.jpg"), "art");
  const waiting = await makeTrack(path.join(source, "Stop", "Second", "b.flac"), {
    artist: "Stop",
    album: "Second",
    title: "Waiting",
    track: "1",
  });
  const id = await ingest(source, "move");
  const [first] = operations.describeLibraryFileOperationItems(
    requireValue(getLibraryFileOperation(id)),
    {},
  );
  assert.ok(first);
  const target = path.join(root, requireValue(requireValue(first).target));
  await mkdir(path.dirname(target), { recursive: true });
  await link(filed, target);
  await rm(filed);
  db.prepare(
    "UPDATE library_file_operation_items SET status = 'done' WHERE operation_id = ? AND position = ?",
  ).run(id, first.position);
  assert.equal(operations.cancelLibraryFileOperation(id), true);

  assert.equal(requireValue(await runUntilSettled(id)).status, "cancelled");

  assert.equal(await readFile(path.join(path.dirname(target), "cover.jpg"), "utf8"), "art");
  assert.equal(await exists(path.join(source, "Stop", "First")), false);
  assert.equal(await exists(waiting), true);
});

function requireValue<T>(value: T | null | undefined): T {
  assert.ok(value != null);
  return value;
}
