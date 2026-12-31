import type * as Rows from "../../backend/db/rows.ts";
import { test, beforeEach, afterAll, vi } from "vite-plus/test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import {
  copyFile,
  link,
  mkdir,
  readFile,
  rename,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import fsPromises from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import sharp from "sharp";

import {
  cleanupIsolatedState,
  resetDatabase,
  setupIsolatedBackend,
} from "../helpers/backendTestHarness.ts";
import { requireFixture } from "../playlists/fixtures.ts";
import { startWorkerForQueuedWork } from "../download/fixtures.ts";

const execFileAsync = promisify(execFile);

const [
  isolatedState,
  { db },
  { dbOps },
  { scanMusicRoot },
  operations,
  { getLibraryFileOperation },
  { resolveDownloadRoot },
  { downloadTracker },
  { downloadWorker, startWorkerIfPending },
  qualityProfileService,
  { playlistManager },
  { findUniqueLibrarySong },
  { getPlayQueue, savePlayQueue },
  { scanRegistrySchema },
  { finalizeQualityUpgradeSuccess },
  { saveCustomArtworkUpload },
] = await setupIsolatedBackend(
  "library-cleanup",
  () => import("../../backend/config/db-sqlite.ts"),
  () => import("../../backend/db/helpers/index.ts"),
  () => import("../../backend/services/libraryFileScanner.ts"),
  () => import("../../backend/services/libraryFiles/operations.ts"),
  () => import("../../backend/services/libraryFiles/operationStore.ts"),
  () => import("../../backend/services/downloadPaths.ts"),
  () => import("../../backend/services/downloadJobs/downloadTracker.ts"),
  () => import("../../backend/services/downloadJobs/downloadWorker.ts"),
  () => import("../../backend/services/qualityProfileService.ts"),
  () => import("../../backend/services/playlists/playlistManager.ts"),
  () => import("../../backend/services/subsonicLibraryService.ts"),
  () => import("../../backend/services/playQueueService.ts"),
  () => import("../../backend/services/libraryScanWorker.ts"),
  () => import("../../backend/services/qualityUpgradeOutcome.ts"),
  () => import("../../backend/services/customArtworkService.ts"),
);

const root = resolveDownloadRoot();
const outside = path.join(isolatedState.baseDir, "seed");
const releaseGroup = "3f3f3f3f-0000-4000-8000-000000000001";
const recording = "3f3f3f3f-0000-4000-8000-0000000000a1";
let tone = 300;

async function makeTrack(
  filePath: string,
  tags: Record<string, string> = {},
  codec: string[] = [],
  { seconds = 0.2 }: { seconds?: number } = {},
) {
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
    `sine=frequency=${(tone += 11)}:duration=${seconds}`,
    ...codec,
  ];
  for (const [key, value] of Object.entries(tags)) args.push("-metadata", `${key}=${value}`);
  await execFileAsync("ffmpeg", [...args, filePath]);
  return filePath;
}

const exists = (filePath: string) =>
  stat(filePath).then(
    () => true,
    () => false,
  );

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

async function cleanUp() {
  const operation = await operations.startCleanup();
  assert.ok(operation != null);
  const checked = await runUntilChecked(operation.id);
  assert.ok(checked != null);
  const preview = operations.describeLibraryFileOperationItems(checked, {});
  const finished = await runUntilSettled(operation.id);
  assert.ok(finished != null);
  assert.equal(finished.status, "complete");
  return {
    id: operation.id,
    preview,
    items: operations.describeLibraryFileOperationItems(finished, {}),
  };
}

const mediaAt = (filePath: string) =>
  db
    .prepare<unknown[], Rows.LibraryMediaFilesRow>(
      "SELECT * FROM library_media_files WHERE path = ?",
    )
    .get(filePath);

const originalSettings = dbOps.getSettings();

function useSettings() {
  dbOps.updateSettings({
    ...originalSettings,
    qualityProfile: { ...originalSettings.qualityProfile, cutoff: "flac-standard" },
    integrations: {
      ...originalSettings.integrations,
      slskd: { enabled: true, url: "http://127.0.0.1:9", apiKey: "test-key" },
    },
  });
}

beforeEach(async () => {
  await rm(root, { recursive: true, force: true });
  await rm(outside, { recursive: true, force: true });
  resetDatabase(db);
  db.prepare("DELETE FROM library_management").run();
  downloadTracker.clearAll();
  useSettings();
});

afterAll(async () => {
  dbOps.updateSettings(originalSettings);
  await cleanupIsolatedState(isolatedState);
});

test("rename gives a file Aurral's name and keeps its Library row, jobs, and lyrics", async () => {
  const oldPath = await makeTrack(path.join(root, "odd folder", "track.flac"), {
    artist: "Rename Artist",
    album: "Rename Album",
    title: "Song",
    track: "3",
  });
  await writeFile(path.join(root, "odd folder", "track.lrc"), "[00:00.00]la");
  await scanMusicRoot({ rootPath: root, source: "aurral" });
  const before = mediaAt(oldPath);
  const jobId = downloadTracker.addJob(
    { artistName: "Rename Artist", trackName: "Song" },
    "library",
  );
  assert.ok(jobId != null);
  downloadTracker.setDone(jobId, oldPath, "Rename Album");

  const { preview, items } = await cleanUp();

  const newPath = path.join(root, "Rename Artist", "Rename Album", "03 - Song.flac");
  assert.deepEqual(
    preview.map((item) => [item.status, item.target]),
    [["pending", path.relative(root, newPath)]],
  );
  assert.equal(items[0]?.status, "done");
  assert.equal(await exists(newPath), true);
  assert.equal(await exists(path.join(root, "odd folder")), false);
  assert.equal(
    await readFile(path.join(root, "Rename Artist", "Rename Album", "03 - Song.lrc"), "utf8"),
    "[00:00.00]la",
  );
  assert.equal(mediaAt(newPath)?.id, requireValue(before).id);
  assert.equal(requireValue(downloadTracker.getJob(jobId)).finalPath, newPath);
});

test("a second-disc file takes the disc in its name once, and first-disc and undisced names stay", async () => {
  const albumDir = path.join(root, "Bush", "Sixteen Stone");
  const tags = { artist: "Bush", album: "Sixteen Stone", title: "Bomb", track: "3" };
  const firstDisc = await makeTrack(path.join(albumDir, "03 - Bomb.flac"), { ...tags, disc: "1" });
  const secondDisc = await makeTrack(path.join(albumDir, "03 - Bomb (2).flac"), {
    ...tags,
    disc: "2",
  });
  const undisced = await makeTrack(path.join(albumDir, "05 - Swim.flac"), {
    ...tags,
    title: "Swim",
    track: "5",
  });
  await scanMusicRoot({ rootPath: root, source: "aurral" });
  const before = mediaAt(secondDisc);
  const jobId = downloadTracker.addJob(
    { artistName: "Bush", trackName: "Bomb", trackNumber: 3 },
    "library",
  );
  assert.ok(jobId != null);
  downloadTracker.setDone(jobId, secondDisc, "Sixteen Stone");

  const { items } = await cleanUp();

  const renamed = path.join(albumDir, "2-03 - Bomb.flac");
  const renames = (list: ReturnType<typeof operations.describeLibraryFileOperationItems>) =>
    list.filter((item) => item.target).map((item) => [item.status, item.target]);
  assert.deepEqual(renames(items), [["done", path.relative(root, renamed)]]);
  assert.equal(await exists(secondDisc), false);
  assert.equal(mediaAt(renamed)?.id, requireValue(before).id);
  assert.equal(requireValue(downloadTracker.getJob(jobId)).finalPath, renamed);
  for (const kept of [firstDisc, undisced]) assert.equal(mediaAt(kept)?.available, 1);
  assert.deepEqual(renames((await cleanUp()).items), []);
});

test("a rename a restart interrupted still rewrites every playlist file", async () => {
  const oldPath = await makeTrack(path.join(root, "loose", "track.flac"), {
    artist: "Resume Artist",
    album: "Resume Album",
    title: "Song",
    track: "2",
  });
  await scanMusicRoot({ rootPath: root, source: "aurral" });
  const jobId = downloadTracker.addJob(
    { artistName: "Resume Artist", trackName: "Song" },
    "static-mix",
  );
  assert.ok(jobId != null);
  downloadTracker.setDone(jobId, oldPath, "Resume Album");
  const refreshed: unknown[] = [];
  vi.spyOn(playlistManager, "requestPlaylistSync").mockImplementation((playlistIds) => {
    refreshed.push(playlistIds ?? "every playlist");
  });

  const operation = await operations.startCleanup();
  assert.ok(operation != null);
  await runUntilChecked(operation.id);
  const newPath = path.join(root, "Resume Artist", "Resume Album", "02 - Song.flac");
  await mkdir(path.dirname(newPath), { recursive: true });
  await link(oldPath, newPath);
  await rm(oldPath);
  downloadTracker.updateFinalPath(jobId, newPath);
  const finished = await runUntilSettled(operation.id);
  assert.ok(finished != null);

  assert.equal(finished.status, "complete");
  assert.equal(operations.describeLibraryFileOperationItems(finished, {})[0]?.status, "done");
  assert.ok(mediaAt(newPath));
  assert.deepEqual(refreshed, ["every playlist"]);
});

test("rename never takes a name another file has", async () => {
  const oldPath = await makeTrack(path.join(root, "Clash", "x.flac"), {
    artist: "Clash",
    album: "Album",
    title: "Song",
    track: "1",
  });
  await scanMusicRoot({ rootPath: root, source: "aurral" });
  const occupant = await makeTrack(path.join(root, "Clash", "Album", "01 - Song.flac"), {
    artist: "Clash",
    album: "Elsewhere",
    title: "Song",
    track: "1",
  });
  const occupantBytes = await readFile(occupant);

  const { items } = await cleanUp();

  assert.equal(items[0]?.status, "conflict");
  assert.equal(await exists(oldPath), true);
  assert.deepEqual(await readFile(occupant), occupantBytes);
});

test("a rename that cannot remove the old name fails and leaves the file under one name", async () => {
  const oldPath = await makeTrack(path.join(root, "Stuck", "x.flac"), {
    artist: "Stuck",
    album: "Album",
    title: "Song",
    track: "1",
  });
  await scanMusicRoot({ rootPath: root, source: "aurral" });
  const realUnlink = fsPromises.unlink;
  vi.spyOn(fsPromises, "unlink").mockImplementation(async (target) => {
    if (path.resolve(String(target)) === oldPath)
      throw Object.assign(new Error("denied"), { code: "EACCES" });
    return realUnlink(target);
  });

  const { items } = await cleanUp();

  assert.deepEqual(
    items.map((item) => [item.status, item.reason]),
    [["failed", "Aurral could not rename the file: EACCES"]],
  );
  assert.equal(await exists(oldPath), true);
  assert.equal(await exists(path.join(root, "Stuck", "Album", "01 - Song.flac")), false);
  assert.equal(mediaAt(oldPath)?.available, 1);
});

const describe = (id: number) =>
  operations.describeLibraryFileOperation(getLibraryFileOperation(id));
const availablePaths = (title: string) =>
  db
    .prepare<unknown[], Rows.LibraryMediaFilesRow["path"]>(
      `SELECT media.path FROM library_media_files AS media JOIN library_tracks AS track ON track.id = media.track_id
   WHERE track.title = ? AND media.available = 1 ORDER BY media.path`,
    )
    .pluck()
    .all(title);

test("a name that differs only in case is already the file's name, and a second copy is its duplicate", async () => {
  const tags = { artist: "Tate McRae", album: "vicious", title: "vicious", track: "1" };
  const named = await makeTrack(
    path.join(root, "Tate McRae", "vicious", "01 - Vicious.flac"),
    tags,
  );
  const copy = path.join(root, "loose", "track.flac");
  await mkdir(path.dirname(copy), { recursive: true });
  await copyFile(named, copy);
  await scanMusicRoot({ rootPath: root, source: "aurral" });

  const { id, items } = await cleanUp();

  assert.deepEqual(
    items.filter((item) => item.target).map((item) => [item.source, item.status, item.target]),
    [[path.relative(root, copy), "duplicate", path.relative(root, named)]],
  );

  await operations.removeDuplicateFiles(id);
  assert.equal(requireValue(await runUntilSettled(id)).status, "complete");

  assert.equal(await exists(copy), false);
  assert.deepEqual(availablePaths("vicious"), [named]);
});

test("a second copy of a track is a duplicate, removed only when asked, and playlists and favorites stay on the kept copy", async () => {
  const tags = { artist: "Twice", album: "Album", title: "Song", track: "1" };
  const first = await makeTrack(path.join(root, "loose a", "track.flac"), tags);
  const second = path.join(root, "loose b", "track.flac");
  await mkdir(path.dirname(second), { recursive: true });
  await copyFile(first, second);
  await writeFile(path.join(root, "loose b", "track.lrc"), "[00:00.00]la");
  await scanMusicRoot({ rootPath: root, source: "aurral" });
  const track = db
    .prepare<unknown[], Rows.LibraryTracksRow>("SELECT * FROM library_tracks WHERE title = 'Song'")
    .get();
  db.prepare("INSERT INTO users (id, username, password_hash) VALUES (7, 'fan', 'x')").run();
  db.prepare(
    "INSERT INTO subsonic_stars (user_id, entity_kind, entity_key, created_at) VALUES (7, 'song', ?, 1)",
  ).run(requireValue(track).identity_key);
  const jobId = downloadTracker.addJob({ artistName: "Twice", trackName: "Song" }, "static-mix");
  assert.ok(jobId != null);
  downloadTracker.setDone(jobId, second, "Album");
  const refreshed: unknown[] = [];
  vi.spyOn(playlistManager, "requestPlaylistSync").mockImplementation((playlistIds) => {
    refreshed.push(playlistIds ?? "every playlist");
  });

  const { id, items } = await cleanUp();

  const named = path.join(root, "Twice", "Album", "01 - Song.flac");
  const itemFor = (filePath: string) =>
    items.find((item) => path.resolve(root, item.source) === filePath);
  assert.equal(requireValue(itemFor(first)).status, "done");
  assert.equal(requireValue(itemFor(second)).status, "duplicate");
  assert.equal(requireValue(itemFor(second)).target, path.relative(root, named));
  assert.deepEqual(requireValue(describe(id)).sources, { removable: 1, removed: 0 });
  assert.equal(await exists(second), true);

  await operations.removeDuplicateFiles(id);
  assert.equal(requireValue(await runUntilSettled(id)).status, "complete");

  assert.equal(await exists(second), false);
  assert.equal(await exists(path.join(root, "loose b")), false);
  assert.equal(
    await readFile(path.join(root, "Twice", "Album", "01 - Song.lrc"), "utf8"),
    "[00:00.00]la",
  );
  assert.deepEqual(availablePaths("Song"), [named]);
  assert.equal(
    db
      .prepare<unknown[], Rows.LibraryTracksRow["id"]>(
        "SELECT id FROM library_tracks WHERE title = 'Song'",
      )
      .pluck()
      .get(),
    requireValue(track).id,
  );
  assert.equal(
    db
      .prepare<unknown[], Rows.SubsonicStarsRow["entity_key"]>(
        "SELECT entity_key FROM subsonic_stars WHERE user_id = 7",
      )
      .pluck()
      .get(),
    requireValue(track).identity_key,
  );
  assert.equal(requireValue(downloadTracker.getJob(jobId)).finalPath, named);
  assert.ok(refreshed.includes("every playlist"));
  assert.deepEqual(requireValue(describe(id)).sources, { removable: 0, removed: 1 });
});

test("the better copy of a track keeps its name, and a copy of a different length or another track of one recording stays a conflict", async () => {
  const tags = { artist: "Swap", album: "Album", title: "Song", track: "1" };
  const worse = await makeTrack(path.join(root, "Swap", "Album", "01 - Song.mp3"), tags, [
    "-c:a",
    "libmp3lame",
    "-b:a",
    "96k",
  ]);
  const middle = await makeTrack(path.join(root, "Swap", "Album", "song (2).mp3"), tags, [
    "-c:a",
    "libmp3lame",
    "-b:a",
    "192k",
  ]);
  const better = await makeTrack(path.join(root, "Swap", "Album", "song.mp3"), tags, [
    "-c:a",
    "libmp3lame",
    "-b:a",
    "320k",
  ]);
  const betterBytes = await readFile(better);
  const longTags = { artist: "Long", album: "Album", title: "Song", track: "1" };
  const short = await makeTrack(path.join(root, "Long", "Album", "01 - Song.flac"), longTags);
  const long = await makeTrack(path.join(root, "Long", "Album", "song.flac"), longTags, [], {
    seconds: 5,
  });
  const silence = {
    artist: "Silent",
    album: "Album",
    title: "[silence]",
    MUSICBRAINZ_TRACKID: "3f3f3f3f-0000-4000-8000-0000000000b1",
  };
  const firstSilence = await makeTrack(path.join(root, "Silent", "Album", "01 - [silence].flac"), {
    ...silence,
    track: "1",
  });
  const secondSilence = await makeTrack(path.join(root, "Silent", "Album", "02 - [silence].flac"), {
    ...silence,
    track: "2",
  });
  await scanMusicRoot({ rootPath: root, source: "aurral" });
  assert.equal(
    requireValue(mediaAt(firstSilence)).track_id,
    requireValue(mediaAt(secondSilence)).track_id,
  );
  const swapTrack = db
    .prepare<unknown[], Rows.LibraryTracksRow["id"]>(
      "SELECT track.id FROM library_tracks AS track JOIN library_media_files AS media ON media.track_id = track.id WHERE media.path = ?",
    )
    .pluck()
    .get(worse);

  const { id, items } = await cleanUp();
  const itemFor = (filePath: string) =>
    items.find((item) => path.resolve(root, item.source) === filePath);

  assert.equal(requireValue(itemFor(worse)).status, "duplicate");
  assert.equal(requireValue(itemFor(worse)).target, path.relative(root, better));
  assert.equal(requireValue(itemFor(middle)).status, "duplicate");
  assert.equal(requireValue(itemFor(middle)).target, path.relative(root, worse));
  assert.equal(requireValue(itemFor(long)).status, "conflict");
  assert.match(requireValue(requireValue(itemFor(long)).reason), /Track lengths differ by 0:0[45]/);
  assert.equal(requireValue(itemFor(secondSilence)).status, "conflict");
  assert.match(
    requireValue(requireValue(itemFor(secondSilence)).reason),
    /different track numbers, 2 and 1/,
  );

  assert.deepEqual(requireValue(describe(id)).sources, { removable: 2, removed: 0 });
  await operations.removeDuplicateFiles(id);
  assert.equal(requireValue(await runUntilSettled(id)).status, "complete");

  assert.deepEqual(await readFile(worse), betterBytes);
  assert.equal(await exists(better), false);
  assert.equal(await exists(middle), false);
  assert.equal(
    db
      .prepare<unknown[], Rows.LibraryMediaFilesRow["track_id"]>(
        "SELECT track_id FROM library_media_files WHERE path = ? AND available = 1",
      )
      .pluck()
      .get(worse),
    swapTrack,
  );
  assert.equal(await exists(long), true);
  assert.equal(await exists(short), true);
  assert.equal(await exists(firstSilence), true);
  assert.equal(await exists(secondSilence), true);
});

test("removing duplicates finishes a removal a restart interrupted, and a failed name transfer keeps playlists on the better copy", async () => {
  const pair = async (artist: string) => {
    const tags = { artist, album: "Album", title: "Song", track: "1" };
    return {
      worse: await makeTrack(path.join(root, artist, "Album", "01 - Song.mp3"), tags, [
        "-c:a",
        "libmp3lame",
        "-b:a",
        "96k",
      ]),
      better: await makeTrack(path.join(root, artist, "Album", "song.mp3"), tags, [
        "-c:a",
        "libmp3lame",
        "-b:a",
        "320k",
      ]),
    };
  };
  const gone = await pair("Gone");
  const stuck = await pair("Stuck");
  await scanMusicRoot({ rootPath: root, source: "aurral" });
  const goneTrack = requireValue(mediaAt(gone.worse)).track_id;
  const goneBytes = await readFile(gone.better);
  const goneJob = downloadTracker.addJob({ artistName: "Gone", trackName: "Song" }, "gone-mix");
  assert.ok(goneJob != null);
  downloadTracker.setDone(goneJob, gone.worse, "Album");
  const stuckJob = downloadTracker.addJob({ artistName: "Stuck", trackName: "Song" }, "stuck-mix");
  assert.ok(stuckJob != null);
  downloadTracker.setDone(stuckJob, stuck.better, "Album");
  const refreshed: unknown[] = [];
  vi.spyOn(playlistManager, "requestPlaylistSync").mockImplementation((playlistIds) => {
    refreshed.push(playlistIds ?? "every playlist");
  });

  const { id } = await cleanUp();
  assert.deepEqual(requireValue(describe(id)).sources, { removable: 2, removed: 0 });
  await rm(gone.worse);
  for (const name of ["link", "rename"] as const) {
    const move = fsPromises[name];
    vi.spyOn(fsPromises, name).mockImplementation(async (from, to) => {
      const source = path.resolve(String(from));
      if (source === stuck.better || (name === "link" && source === gone.better))
        throw Object.assign(new Error("denied"), { code: "EACCES" });
      return move(from, to);
    });
  }
  await operations.removeDuplicateFiles(id);
  assert.equal(requireValue(await runUntilSettled(id)).status, "complete");

  assert.deepEqual(await readFile(gone.worse), goneBytes);
  assert.equal(await exists(gone.better), false);
  assert.equal(requireValue(mediaAt(gone.worse)).track_id, goneTrack);
  assert.equal(mediaAt(gone.better), undefined);
  assert.equal(requireValue(downloadTracker.getJob(goneJob)).finalPath, gone.worse);

  assert.equal(await exists(stuck.worse), false);
  assert.equal(await exists(stuck.better), true);
  assert.deepEqual(
    availablePaths("Song").filter((filePath) => filePath.includes("Stuck")),
    [stuck.better],
  );
  assert.equal(requireValue(downloadTracker.getJob(stuckJob)).finalPath, stuck.better);
  assert.ok(refreshed.includes("every playlist"));
});

test("a duplicate stays when its name is behind a linked folder", async () => {
  const pair = async (artist: string) => {
    const tags = { artist, album: "Album", title: "Song", track: "1" };
    return {
      worse: await makeTrack(path.join(root, artist, "Album", "01 - Song.mp3"), tags, [
        "-c:a",
        "libmp3lame",
        "-b:a",
        "96k",
      ]),
      better: await makeTrack(path.join(root, artist, "Album", "song.mp3"), tags, [
        "-c:a",
        "libmp3lame",
        "-b:a",
        "320k",
      ]),
    };
  };
  const linked = await pair("Linked");
  await scanMusicRoot({ rootPath: root, source: "aurral" });
  const { id } = await cleanUp();
  assert.deepEqual(requireValue(describe(id)).sources, { removable: 1, removed: 0 });

  const realFolder = path.join(root, "Linked", "Real");
  await rename(path.dirname(linked.worse), realFolder);
  await symlink(realFolder, path.dirname(linked.worse));
  await operations.removeDuplicateFiles(id);
  assert.equal(requireValue(await runUntilSettled(id)).status, "complete");

  assert.equal(await exists(path.join(realFolder, "01 - Song.mp3")), true);
  assert.equal(await exists(path.join(realFolder, "song.mp3")), true);
  assert.deepEqual(requireValue(describe(id)).sources, { removable: 0, removed: 0 });
});

test("Clean up keeps a file's track number from its tags when the Library's album has no number for it", async () => {
  const recordingId = "3f3f3f3f-0000-4000-8000-0000000000a2";
  const tags = {
    artist: "Interpol",
    album: "Our Love To Admire",
    title: "Pace Is The Trick",
    MUSICBRAINZ_TRACKID: recordingId,
  };
  const download = await makeTrack(
    path.join(root, "Interpol", "Our Love To Admire", "Pace Is The Trick.flac"),
    tags,
  );
  await scanMusicRoot({ rootPath: root, source: "aurral" });
  const numbered = await makeTrack(
    path.join(root, "Interpol", "Our Love to Admire", "06 - Pace Is The Trick.flac"),
    { ...tags, track: "6" },
  );
  await rm(download);
  await scanMusicRoot({ rootPath: root, source: "aurral" });

  const { items } = await cleanUp();

  const named = path.join(root, "Interpol", "Our Love To Admire", "06 - Pace Is The Trick.flac");
  assert.deepEqual(
    items.map((item) => [item.status, item.target]),
    [["done", path.relative(root, named)]],
  );
  assert.equal(await exists(named), true);
  assert.equal(await exists(numbered), false);
  assert.equal(await exists(download), false);
});

test("Clean up gives albums that share a title their own folders, and an album keeps its folder after its namesakes leave", async () => {
  const folder = path.join(root, "Weezer", "Weezer");
  const weezer = async (group: number, date: string, title: string) =>
    makeTrack(path.join(folder, `${title}.flac`), {
      artist: "Weezer",
      album: "Weezer",
      title,
      track: "1",
      date,
      MUSICBRAINZ_RELEASEGROUPID: `3f3f3f3f-0000-4000-8000-00000000010${group}`,
    });
  await weezer(1, "1994", "My Name Is Jonas");
  await scanMusicRoot({ rootPath: root, source: "aurral" });
  await weezer(2, "2001", "Don't Let Go");
  await weezer(3, "2019", "Africa");
  await weezer(4, "2019", "Can't Knock the Hustle");
  await scanMusicRoot({ rootPath: root, source: "aurral" });
  db.prepare(
    "UPDATE library_albums SET metadata_json = json_set(coalesce(metadata_json, '{}'), '$.disambiguation', 'Teal Album') WHERE release_group_mbid = ?",
  ).run("3f3f3f3f-0000-4000-8000-000000000103");

  const { items } = await cleanUp();

  const moved = (album: string, title: string) => path.join("Weezer", album, `01 - ${title}.flac`);
  assert.deepEqual(
    items.flatMap((item) => (item.target ? [item.target] : [])).toSorted(),
    [
      moved("Weezer", "My Name Is Jonas"),
      moved("Weezer (2001)", "Don't Let Go"),
      moved("Weezer (2019)", "Can't Knock the Hustle"),
      moved("Weezer (Teal Album)", "Africa"),
    ].toSorted(),
  );
  await scanMusicRoot({ rootPath: root, source: "aurral" });
  assert.deepEqual(
    (await cleanUp()).items.filter((item) => item.target),
    [],
  );

  for (const album of ["Weezer", "Weezer (2019)", "Weezer (Teal Album)"])
    await rm(path.join(root, "Weezer", album), { recursive: true });
  await scanMusicRoot({ rootPath: root, source: "aurral" });
  assert.deepEqual(
    (await cleanUp()).items.filter((item) => item.target),
    [],
  );
});

test("an album Clean up moves out of a folder it shared gets its own cover", async () => {
  const folder = path.join(root, "Weezer", "Weezer");
  const tags = (group: number, date: string, title: string) => ({
    artist: "Weezer",
    album: "Weezer",
    title,
    track: "1",
    date,
    MUSICBRAINZ_RELEASEGROUPID: `3f3f3f3f-0000-4000-8000-00000000010${group}`,
  });
  await makeTrack(
    path.join(folder, "01 - My Name Is Jonas.flac"),
    tags(1, "1994", "My Name Is Jonas"),
  );
  await scanMusicRoot({ rootPath: root, source: "aurral" });
  await makeTrack(path.join(folder, "Don't Let Go.flac"), tags(2, "2001", "Don't Let Go"));
  await scanMusicRoot({ rootPath: root, source: "aurral" });
  const green = requireValue(
    db
      .prepare<[string], { id: number }>(
        "SELECT id FROM library_albums WHERE release_group_mbid = ?",
      )
      .get("3f3f3f3f-0000-4000-8000-000000000102"),
  );
  const cover = await sharp({
    create: { width: 16, height: 16, channels: 3, background: { r: 0, g: 128, b: 0 } },
  })
    .png()
    .toBuffer();
  await saveCustomArtworkUpload("album", green.id, cover, "image/png");

  await cleanUp();

  assert.equal(await exists(path.join(root, "Weezer", "Weezer (2001)", "cover.jpg")), true);
});

test("Clean up leaves a read-only folder inside the Library folder alone", async (t: import("vite-plus/test").TestContext) => {
  t.onTestFinished(() => dbOps.setJSONSetting("readOnlyFolders", []));
  dbOps.setJSONSetting("readOnlyFolders", [path.join(root, "Shared Artist")]);
  const readOnlyFile = await makeTrack(
    path.join(root, "Shared Artist", "Shared Album (2001)", "Shared Artist - 01 - Song.flac"),
    {
      artist: "Shared Artist",
      album: "Shared Album",
      title: "Song",
      track: "1",
    },
  );
  await scanMusicRoot({ rootPath: root, source: "aurral" });
  const bytes = await readFile(readOnlyFile);

  const { items } = await cleanUp();

  assert.deepEqual([...items], []);
  assert.deepEqual(await readFile(readOnlyFile), bytes);
  assert.equal(await exists(path.join(root, "Shared Artist", "Shared Album")), false);
});

test("Clean up never files music into a folder the Library scan skips", async () => {
  await makeTrack(path.join(root, "loose", "track.flac"), {
    artist: ".38 Special",
    album: "...And Justice for All",
    title: "Song",
    track: "1",
  });
  await scanMusicRoot({ rootPath: root, source: "aurral" });

  const { items } = await cleanUp();
  await scanMusicRoot({ rootPath: root, source: "aurral" });

  const newPath = path.join(root, "38 Special", "And Justice for All", "01 - Song.flac");
  assert.equal(items[0]?.status, "done");
  assert.equal(mediaAt(newPath)?.available, 1);
});

test("automatic upgrades reach monitored Library tracks that Aurral did not download, and no others", async () => {
  const mp3 = ["-c:a", "libmp3lame", "-b:a", "128k"];
  const monitored = await makeTrack(
    path.join(root, "Upgrade", "Album", "01 - Low.mp3"),
    {
      artist: "Upgrade",
      album: "Album",
      title: "Low",
      track: "1",
    },
    mp3,
  );
  const unmonitored = await makeTrack(
    path.join(root, "Upgrade", "Album", "02 - Left.mp3"),
    {
      artist: "Upgrade",
      album: "Album",
      title: "Left",
      track: "2",
    },
    mp3,
  );
  await scanMusicRoot({ rootPath: root, source: "aurral" });
  db.prepare(
    "UPDATE library_album_tracks SET monitored = 1 WHERE track_id IN (SELECT id FROM library_tracks WHERE title = 'Low')",
  ).run();
  const queued: string[] = [];
  const originalEnqueue = downloadTracker.enqueueDownloadPipeline;
  downloadTracker.enqueueDownloadPipeline = (id) => queued.push(id) > 0;
  startWorkerForQueuedWork(downloadTracker, startWorkerIfPending);
  try {
    assert.equal(await qualityProfileService.runQualityUpgradeCheck({ force: true }), 1);
    await downloadWorker.waitForIdle();
    const upgrade = downloadTracker.getJob(queued[0]);
    assert.ok(upgrade != null);
    assert.equal(
      requireValue(downloadTracker.getJob(upgrade.upgradeForJobId)).finalPath,
      monitored,
    );
    assert.equal(upgrade.albumTrackCount, 2);
    assert.deepEqual(upgrade.albumTrackTitles, ["Low", "Left"]);
    assert.equal(
      downloadTracker.getAll().some((job) => job.finalPath === unmonitored),
      false,
    );
  } finally {
    await downloadWorker.stopAndDrain();
    downloadTracker.enqueueDownloadPipeline = originalEnqueue;
  }
});

test("an upgrade replaces a hardlinked file without touching its other link", async () => {
  const seed = await makeTrack(path.join(outside, "low.flac"), { title: "Low" });
  const seedBytes = await readFile(seed);
  const libraryPath = path.join(root, "Linked", "Album", "01 - Low.flac");
  await mkdir(path.dirname(libraryPath), { recursive: true });
  await link(seed, libraryPath);
  const upgraded = await makeTrack(path.join(root, "Linked", "Album", "01 - Low (2).flac"), {
    title: "Low",
  });
  const upgradedBytes = await readFile(upgraded);
  const jobId = downloadTracker.addJob({ artistName: "Linked", trackName: "Low" }, "library");
  assert.ok(jobId != null);
  downloadTracker.setDone(jobId, libraryPath, "Album");
  const upgradeId = downloadTracker.addUpgradeJob(downloadTracker.getJob(jobId));

  await finalizeQualityUpgradeSuccess(requireValue(downloadTracker.getJob(upgradeId)), upgraded, {
    tier: "flac-hires",
    format: "flac",
    bitrateKbps: null,
    sampleRate: null,
    bitDepth: null,
  });

  assert.deepEqual(await readFile(seed), seedBytes);
  assert.deepEqual(await readFile(libraryPath), upgradedBytes);
  assert.equal(await exists(upgraded), false);
  assert.equal(requireValue(downloadTracker.getJob(jobId)).finalPath, libraryPath);
});

test("an upgrade with MusicBrainz tags keeps the Library track, its favorites, its monitoring, and saved play queues", async () => {
  const oldPath = await makeTrack(path.join(root, "Tagless", "Album", "01 - Low.mp3"), {
    artist: "Tagless",
    album: "Album (Old Rip)",
    title: "Low",
    track: "1",
  });
  await makeTrack(path.join(root, "Tagless", "Album", "02 - High.mp3"), {
    artist: "Tagless",
    album: "Album (Old Rip)",
    title: "High",
    track: "2",
  });
  await scanMusicRoot({ rootPath: root, source: "aurral" });
  const track = db
    .prepare<unknown[], Rows.LibraryTracksRow>("SELECT * FROM library_tracks WHERE title = 'Low'")
    .get();
  db.prepare("UPDATE library_album_tracks SET monitored = 1 WHERE track_id = ?").run(
    requireValue(track).id,
  );
  db.prepare("INSERT INTO users (id, username, password_hash) VALUES (8, 'listener', 'x')").run();
  db.prepare(
    "INSERT INTO subsonic_stars (user_id, entity_kind, entity_key, created_at) VALUES (8, 'song', ?, 1)",
  ).run(requireValue(track).identity_key);
  const listener = { id: 8, username: "listener", role: "user", permissions: {} };
  const queued = findUniqueLibrarySong("Tagless", "Low", listener);
  assert.ok(queued != null);
  savePlayQueue(listener, {
    ids: [queued.id],
    current: queued.id,
    position: 4200,
    changedBy: "test",
  });
  const upgraded = await makeTrack(path.join(root, "Tagless", "Album", "01 - Low.flac"), {
    artist: "Tagless",
    album: "Album",
    title: "Low",
    track: "1",
    MUSICBRAINZ_RELEASEGROUPID: releaseGroup,
    MUSICBRAINZ_TRACKID: recording,
  });
  await scanMusicRoot({ rootPath: root, source: "aurral", filePaths: [upgraded] });
  const jobId = downloadTracker.addJob({ artistName: "Tagless", trackName: "Low" }, "library");
  assert.ok(jobId != null);
  downloadTracker.setDone(jobId, oldPath, "Album (Old Rip)");
  const upgradeId = downloadTracker.addUpgradeJob(downloadTracker.getJob(jobId));

  await finalizeQualityUpgradeSuccess(requireValue(downloadTracker.getJob(upgradeId)), upgraded, {
    tier: "flac-standard",
    format: "flac",
    bitrateKbps: null,
    sampleRate: null,
    bitDepth: null,
  });

  assert.equal(await exists(oldPath), false);
  assert.deepEqual(
    dbOps.getJSONSetting("pendingLibraryScanJob", scanRegistrySchema)?.changedPaths,
    [oldPath, upgraded],
    "an upgrade rescans only the files it replaced, not the whole Library",
  );
  const tracks = db
    .prepare<unknown[], Rows.LibraryTracksRow>("SELECT * FROM library_tracks WHERE title = 'Low'")
    .all();
  assert.equal(tracks.length, 1);
  assert.equal(tracks[0]?.identity_key, `recording:${recording}`);
  assert.equal(
    db
      .prepare<[number], Rows.LibraryAlbumTracksRow["monitored"]>(
        "SELECT monitored FROM library_album_tracks WHERE track_id = ? LIMIT 1",
      )
      .pluck()
      .get(requireValue(tracks[0]).id),
    1,
  );
  assert.equal(
    db
      .prepare<unknown[], Rows.SubsonicStarsRow["entity_key"]>(
        "SELECT entity_key FROM subsonic_stars WHERE user_id = 8",
      )
      .pluck()
      .get(),
    tracks[0].identity_key,
  );
  assert.deepEqual(
    db
      .prepare<unknown[], Rows.LibraryMediaFilesRow["path"]>(
        "SELECT path FROM library_media_files WHERE track_id = ?",
      )
      .pluck()
      .all(tracks[0].id),
    [upgraded],
  );
  const queue = getPlayQueue(listener);
  assert.deepEqual(
    queue.entry.map((song) => song.title),
    ["Low"],
  );
  assert.equal(queue.current, requireFixture(queue.entry[0]).id);
  assert.equal(queue.position, 4200);
  assert.deepEqual(
    db
      .prepare<unknown[], Rows.LibraryAlbumsRow["title"]>("SELECT title FROM library_albums")
      .pluck()
      .all(),
    ["Album"],
  );
  assert.deepEqual(
    db
      .prepare<unknown[], Rows.LibrarySearchDocumentsRow["album_name"]>(
        `SELECT document.album_name FROM library_search_documents AS document
     JOIN library_tracks AS track ON track.id = document.entity_id
     WHERE document.entity_kind = 'track' ORDER BY track.title`,
      )
      .pluck()
      .all()
      .map((name) => name.includes("Old Rip")),
    [false, false],
  );
});

function requireValue<T>(value: T | null | undefined): T {
  assert.ok(value != null);
  return value;
}
