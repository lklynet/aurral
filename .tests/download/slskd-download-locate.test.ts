import { test, vi } from "vite-plus/test";
import assert from "node:assert/strict";
import fs from "fs/promises";
import { existsSync } from "fs";
import os from "os";
import path from "path";

import {
  locateCompletedDownload,
  parseSlskdRemoteFile,
  predictSlskdLocalPathCandidates,
} from "../../backend/services/slskdOrchestrator.ts";
import {
  buildTrackFileName,
  commitDownloadedFile,
  sanitizePathPart,
} from "../../backend/services/downloadUtils.ts";
import { buildLibraryTrackPath } from "../../backend/services/downloadPaths.ts";

test("parseSlskdRemoteFile reads parent folder and basename from remote paths", () => {
  assert.deepEqual(parseSlskdRemoteFile("Eir Aoi\\Best - A -\\03. Eir Aoi - IGNITE.flac"), {
    fileName: "03. Eir Aoi - IGNITE.flac",
    parentDir: "Best - A -",
  });
  assert.deepEqual(parseSlskdRemoteFile("Single.flac"), {
    fileName: "Single.flac",
    parentDir: "",
  });
});

test("predictSlskdLocalPathCandidates mirrors slskd parent-folder placement", () => {
  const remote = "Artist\\Album Name\\01 - Track.flac";
  assert.deepEqual(predictSlskdLocalPathCandidates("/downloads", remote), [
    path.join("/downloads", "Album Name", "01 - Track.flac"),
    path.join("/downloads", "01 - Track.flac"),
  ]);
});

test("locateCompletedDownload finds predicted slskd paths before recursive fallback", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "aurral-slskd-locate-"));
  const remote = "Eir Aoi\\Best - A -\\03. Eir Aoi - IGNITE.flac";
  const expectedPath = path.join(root, "Best - A -", "03. Eir Aoi - IGNITE.flac");
  await fs.mkdir(path.dirname(expectedPath), { recursive: true });
  await fs.writeFile(expectedPath, "audio-by-size", "utf8");

  const decoyPath = path.join(root, "Other Album", "03. Eir Aoi - IGNITE.flac");
  await fs.mkdir(path.dirname(decoyPath), { recursive: true });
  await fs.writeFile(decoyPath, "another-audio", "utf8");

  const resolved = await locateCompletedDownload(root, null, remote, {
    expectedSizeBytes: Buffer.byteLength("audio-by-size"),
    hintDir: path.dirname(decoyPath),
  });

  assert.equal(resolved, expectedPath);
  await fs.rm(root, { recursive: true, force: true });
});

test("locateCompletedDownload prefers size matches during recursive fallback", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "aurral-slskd-locate-"));
  const remote = "Artist\\Wrong Album\\01 - Track.flac";
  const wrongPath = path.join(root, "Folder A", "01 - Track.flac");
  const rightPath = path.join(root, "Folder B", "01 - Track.flac");
  await fs.mkdir(path.dirname(wrongPath), { recursive: true });
  await fs.mkdir(path.dirname(rightPath), { recursive: true });
  await fs.writeFile(wrongPath, "wrong", "utf8");
  await fs.writeFile(rightPath, "expected-size", "utf8");

  const resolved = await locateCompletedDownload(root, null, remote, {
    expectedSizeBytes: Buffer.byteLength("expected-size"),
  });

  assert.equal(resolved, rightPath);
  await fs.rm(root, { recursive: true, force: true });
});

test("locateCompletedDownload uses transfer filename when slskd reports a local path", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "aurral-slskd-locate-"));
  const remote = "Artist\\Album\\01 - Track.flac";
  const localPath = path.join(root, "Album", "01 - Track.flac");
  await fs.mkdir(path.dirname(localPath), { recursive: true });
  await fs.writeFile(localPath, "audio", "utf8");

  const resolved = await locateCompletedDownload(root, null, remote, {
    transfer: { filename: localPath },
  });

  assert.equal(resolved, localPath);
  await fs.rm(root, { recursive: true, force: true });
});

test("locateCompletedDownload uses the file slskd saved when it renamed a duplicate", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "aurral-slskd-locate-"));
  const remote = "Music\\Artist\\Album\\01 - Track.flac";
  const olderPath = path.join(root, "Album", "01 - Track.flac");
  const savedPath = path.join(root, "Album", "01 - Track_639268025041726158.flac");
  await fs.mkdir(path.dirname(olderPath), { recursive: true });
  await fs.writeFile(olderPath, "audio", "utf8");
  await fs.writeFile(savedPath, "audio", "utf8");
  const expectedSizeBytes = Buffer.byteLength("audio");

  assert.equal(await locateCompletedDownload(root, null, remote, { expectedSizeBytes }), olderPath);
  assert.equal(
    await locateCompletedDownload(root, null, remote, {
      expectedSizeBytes,
      localFilename: savedPath,
    }),
    savedPath,
  );
  await fs.unlink(savedPath);
  assert.equal(
    await locateCompletedDownload(root, null, remote, {
      expectedSizeBytes,
      localFilename: savedPath,
      transfer: { filename: olderPath },
    }),
    null,
  );
  await fs.rm(root, { recursive: true, force: true });
});

test("locateCompletedDownload skips a missing slskd root and checks the playlist root", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "aurral-slskd-fallback-"));
  const missingSlskdRoot = path.join(root, "missing-slskd");
  const playlistRoot = path.join(root, "playlists");
  const remote = "Artist\\Album\\01 - Track.flac";
  const expectedPath = path.join(playlistRoot, "Album", "01 - Track.flac");
  await fs.mkdir(path.dirname(expectedPath), { recursive: true });
  await fs.writeFile(expectedPath, "audio", "utf8");

  const resolved = await locateCompletedDownload(missingSlskdRoot, playlistRoot, remote);

  assert.equal(resolved, expectedPath);
  assert.equal(Array.isArray(resolved), false);
  await fs.rm(root, { recursive: true, force: true });
});

test("locateCompletedDownload does not scan directories when the remote filename is empty", async (t: import("vite-plus/test").TestContext) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "aurral-slskd-empty-name-"));
  t.onTestFinished(async () => {
    vi.restoreAllMocks();
    await fs.rm(root, { recursive: true, force: true });
  });
  await fs.mkdir(path.join(root, "Subdir"), { recursive: true });
  const readdir = vi.spyOn(fs, "readdir");

  const resolved = await locateCompletedDownload(root, null, "");

  assert.equal(resolved, null);
  assert.equal(readdir.mock.calls.length, 0);
});

test("locateCompletedDownload does not walk the Library root when slskd has its own download folder", async (t: import("vite-plus/test").TestContext) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "aurral-slskd-no-library-walk-"));
  t.onTestFinished(async () => {
    vi.restoreAllMocks();
    await fs.rm(root, { recursive: true, force: true });
  });
  const slskdRoot = path.join(root, "slskd");
  const libraryRoot = path.join(root, "library");
  await fs.mkdir(slskdRoot, { recursive: true });
  await fs.mkdir(path.join(libraryRoot, "Artist", "Other Folder"), { recursive: true });
  const readdir = vi.spyOn(fs, "readdir");

  const resolved = await locateCompletedDownload(
    slskdRoot,
    libraryRoot,
    "Artist\\Album\\Missing.flac",
  );

  assert.equal(resolved, null);
  assert.equal(
    readdir.mock.calls.some(([dir]) => String(dir).startsWith(libraryRoot)),
    false,
  );
});

test("locateCompletedDownload caps its recursive fallback walk on large download folders", async (t: import("vite-plus/test").TestContext) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "aurral-slskd-walk-cap-"));
  t.onTestFinished(async () => {
    vi.restoreAllMocks();
    await fs.rm(root, { recursive: true, force: true });
  });
  await Promise.all(
    Array.from({ length: 550 }, (_, index) =>
      fs.mkdir(path.join(root, `album-${String(index).padStart(4, "0")}`)),
    ),
  );
  const readdir = vi.spyOn(fs, "readdir");

  const resolved = await locateCompletedDownload(root, null, "Artist\\Album\\Missing.flac");

  assert.equal(resolved, null);
  assert.ok(
    readdir.mock.calls.length <= 500,
    `expected recursive scan to visit at most 500 directories, got ${readdir.mock.calls.length}`,
  );
});

test("commitDownloadedFile moves without overwriting existing targets", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "aurral-import-commit-"));
  const source = path.join(root, "slskd", "Track.flac");
  const target = path.join(root, "aurral", "Track.flac");
  await fs.mkdir(path.dirname(source), { recursive: true });
  await fs.mkdir(path.dirname(target), { recursive: true });
  await fs.writeFile(source, "new-audio", "utf8");
  await fs.writeFile(target, "existing-audio", "utf8");

  const finalPath = await commitDownloadedFile(source, target);

  assert.equal(finalPath, path.join(root, "aurral", "Track (2).flac"));
  assert.equal(await fs.readFile(target, "utf8"), "existing-audio");
  assert.equal(await fs.readFile(finalPath, "utf8"), "new-audio");
  await assert.rejects(() => fs.stat(source), /ENOENT/);
  await fs.rm(root, { recursive: true, force: true });
});

const importingJob = { createdAt: Date.now() - 1000, upgradeForJobId: null };

async function importFolders(t: import("vite-plus/test").TestContext) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "aurral-import-resume-"));
  t.onTestFinished(() => fs.rm(root, { recursive: true, force: true }));
  const source = path.join(root, "Track.flac");
  const target = path.join(root, "aurral", "Track.flac");
  await fs.mkdir(path.dirname(target));
  await fs.writeFile(source, "downloaded-audio", "utf8");
  return { root, source, target };
}

test("commitDownloadedFile finishes an import that stopped before the download was removed", async (t: import("vite-plus/test").TestContext) => {
  for (const place of [fs.link, fs.copyFile]) {
    const { source, target } = await importFolders(t);
    await place(source, target);

    assert.equal(await commitDownloadedFile(source, target, { job: importingJob }), target);
    assert.deepEqual(await fs.readdir(path.dirname(target)), ["Track.flac"]);
    assert.equal(existsSync(source), false);
  }
});

test("commitDownloadedFile adds its own file beside the same song from somewhere else", async (t: import("vite-plus/test").TestContext) => {
  const later = { ...importingJob, createdAt: Date.now() + 60_000 };
  const upgrade = { ...importingJob, upgradeForJobId: "original" };
  for (const job of [undefined, later, upgrade]) {
    const { source, target } = await importFolders(t);
    await fs.copyFile(source, target);

    const placed = await commitDownloadedFile(source, target, { job });
    assert.equal(path.basename(placed), "Track (2).flac");
    assert.equal(await fs.readFile(target, "utf8"), "downloaded-audio");
  }
});

test("commitDownloadedFile never deletes a download that is already the file at its target", async (t: import("vite-plus/test").TestContext) => {
  const { root, source, target } = await importFolders(t);
  await fs.rename(source, target);
  await fs.symlink(path.dirname(target), path.join(root, "downloads"));

  const placed = await commitDownloadedFile(path.join(root, "downloads", "Track.flac"), target, {
    job: importingJob,
  });
  assert.equal(await fs.readFile(placed, "utf8"), "downloaded-audio");
});

test("commitDownloadedFile never deletes a download that a link at its target leads to", async (t: import("vite-plus/test").TestContext) => {
  const { source, target } = await importFolders(t);
  const download = path.join(path.dirname(source), "download.flac");
  await fs.rename(source, download);
  await fs.symlink(download, target);

  const placed = await commitDownloadedFile(download, target, { job: importingJob });
  assert.equal(await fs.readFile(placed, "utf8"), "downloaded-audio");
});

test("commitDownloadedFile finishes an import that keeps its source without a second copy", async (t: import("vite-plus/test").TestContext) => {
  const { source, target } = await importFolders(t);
  await fs.copyFile(source, target);

  const options = { preserveSource: true, job: importingJob };
  assert.equal(await commitDownloadedFile(source, target, options), target);
  assert.deepEqual(await fs.readdir(path.dirname(target)), ["Track.flac"]);
  assert.equal(existsSync(source), true);
});

test("commitDownloadedFile keeps a copy made across filesystems when the download client's file cannot be removed", async (t: import("vite-plus/test").TestContext) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "aurral-import-cross-device-"));
  t.onTestFinished(async () => {
    vi.restoreAllMocks();
    await fs.rm(root, { recursive: true, force: true });
  });
  const source = path.join(root, "slskd", "Track.flac");
  const target = path.join(root, "aurral", "Track.flac");
  await fs.mkdir(path.dirname(source), { recursive: true });
  await fs.writeFile(source, "downloaded-audio", "utf8");
  const link = fs.link.bind(fs);
  vi.spyOn(fs, "link").mockImplementation(async (from, to) => {
    if (from === source) throw Object.assign(new Error("cross-device link"), { code: "EXDEV" });
    return link(from, to);
  });
  const rename = fs.rename.bind(fs);
  vi.spyOn(fs, "rename").mockImplementation(async (from, to) => {
    if (from === source) throw Object.assign(new Error("cross-device link"), { code: "EXDEV" });
    return rename(from, to);
  });
  const rm = fs.rm.bind(fs);
  vi.spyOn(fs, "rm").mockImplementation(async (file, options) => {
    if (file === source) throw Object.assign(new Error("permission denied"), { code: "EACCES" });
    return rm(file, options);
  });

  assert.equal(await commitDownloadedFile(source, target), target);
  assert.equal(await fs.readFile(target, "utf8"), "downloaded-audio");
  assert.deepEqual(await fs.readdir(path.dirname(target)), ["Track.flac"]);
});

test("commitDownloadedFile copies to a share that refuses chmod", async (t: import("vite-plus/test").TestContext) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "aurral-import-no-chmod-"));
  t.onTestFinished(async () => {
    vi.restoreAllMocks();
    await fs.rm(root, { recursive: true, force: true });
  });
  const link = fs.link.bind(fs);
  vi.spyOn(fs, "link").mockImplementation(async (from, to) => {
    if (String(from).includes("staging"))
      throw Object.assign(new Error("cross-device link"), { code: "EXDEV" });
    return link(from, to);
  });
  const rename = fs.rename.bind(fs);
  vi.spyOn(fs, "rename").mockImplementation(async (from, to) => {
    if (String(from).includes("staging"))
      throw Object.assign(new Error("cross-device link"), { code: "EXDEV" });
    return rename(from, to);
  });
  vi.spyOn(fs, "copyFile").mockRejectedValue(
    Object.assign(new Error("operation not permitted, copyfile"), { code: "EPERM" }),
  );

  for (const preserveSource of [false, true]) {
    const source = path.join(root, "staging", `${preserveSource}.m4a`);
    const target = path.join(root, "downloads", `${preserveSource}.m4a`);
    await fs.mkdir(path.dirname(source), { recursive: true });
    await fs.writeFile(source, "downloaded-audio", "utf8");

    assert.equal(await commitDownloadedFile(source, target, { preserveSource }), target);
    assert.equal(await fs.readFile(target, "utf8"), "downloaded-audio");
    assert.equal(existsSync(source), preserveSource);
  }
  assert.deepEqual((await fs.readdir(path.join(root, "downloads"))).sort(), [
    "false.m4a",
    "true.m4a",
  ]);
});

test("commitDownloadedFile waits for a new copy to become visible on a share", async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "aurral-import-late-"));
  t.onTestFinished(async () => {
    vi.restoreAllMocks();
    await fs.rm(root, { recursive: true, force: true });
  });
  const source = path.join(root, "source.flac");
  const target = path.join(root, "target.flac");
  await fs.writeFile(source, "audio");
  const stat = fs.stat.bind(fs);
  let probes = 0;
  vi.spyOn(fs, "stat").mockImplementation(async (file, options) => {
    if (String(file).includes(".aurral-import-") && ++probes === 1) {
      throw Object.assign(new Error("not visible yet"), { code: "ENOENT" });
    }
    if (String(file).includes(".aurral-import-") && probes === 2) {
      const stale = await stat(file);
      stale.size = 0;
      return stale;
    }
    return stat(file, options);
  });
  assert.equal(await commitDownloadedFile(source, target, { preserveSource: true }), target);
  assert.ok(probes >= 3);
  assert.equal(await fs.readFile(target, "utf8"), "audio");
  assert.deepEqual((await fs.readdir(root)).sort(), ["source.flac", "target.flac"]);
});

test("commitDownloadedFile retries publishing a copy the share briefly hides", async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "aurral-import-publish-"));
  t.onTestFinished(async () => {
    vi.restoreAllMocks();
    await fs.rm(root, { recursive: true, force: true });
  });
  const source = path.join(root, "source.flac");
  const target = path.join(root, "target.flac");
  await fs.writeFile(source, "audio");
  const link = fs.link.bind(fs);
  let attempts = 0;
  vi.spyOn(fs, "link").mockImplementation(async (from, to) => {
    if (String(from).includes(".aurral-import-") && ++attempts === 1) {
      throw Object.assign(new Error("not visible yet"), { code: "ENOENT" });
    }
    return link(from, to);
  });
  assert.equal(await commitDownloadedFile(source, target, { preserveSource: true }), target);
  assert.ok(attempts >= 2);
  assert.equal(await fs.readFile(target, "utf8"), "audio");
  assert.deepEqual((await fs.readdir(root)).sort(), ["source.flac", "target.flac"]);
});

test("commitDownloadedFile can preserve a shared source for another consumer", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "aurral-import-shared-"));
  const source = path.join(root, "usenet", "Track.flac");
  const target = path.join(root, "aurral", "Track.flac");
  await fs.mkdir(path.dirname(source), { recursive: true });
  await fs.writeFile(source, "shared-audio", "utf8");

  const finalPath = await commitDownloadedFile(source, target, { preserveSource: true });

  assert.equal(finalPath, target);
  assert.equal(await fs.readFile(finalPath, "utf8"), "shared-audio");
  assert.equal(await fs.readFile(source, "utf8"), "shared-audio");
  await fs.rm(root, { recursive: true, force: true });
});

test("sanitizePathPart, buildTrackFileName, and commitDownloadedFile bound long ASCII and multibyte names to filesystem limits", async (t: import("vite-plus/test").TestContext) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "aurral-long-name-"));
  t.onTestFinished(() => fs.rm(root, { recursive: true, force: true }));

  const fionaApple =
    "When the Pawn Hits the Conflicts He Thinks Like a King What He Knows Throws the Blows When He Goes to the Fight and He’ll Win the Whole Thing ’Fore He Enters the Ring There’s No Body to Batter When Your Mind Is Your Might So When You Go Solo, You Hold Your Own Hand and Remember That Depth Is the Greatest of Heights and If You Know Where You Stand, Then You Know Where to Land and If You Fall It Won’t Matter, Cuz You’ll Know That You’re Right";
  const japanese = "音楽".repeat(60);

  assert.equal(sanitizePathPart("OK Computer"), "OK Computer");
  const safeFiona = sanitizePathPart(fionaApple, "Unknown Album");
  const safeJapanese = sanitizePathPart(japanese, "Unknown Album");
  assert.ok(Buffer.byteLength(safeFiona, "utf8") <= 200);
  assert.ok(Buffer.byteLength(safeJapanese, "utf8") <= 200);
  assert.equal(safeJapanese.endsWith("."), false);
  assert.equal(Buffer.from(safeJapanese, "utf8").toString("utf8"), safeJapanese);
  assert.notEqual(
    sanitizePathPart(`${"a".repeat(205)} One`, "Unknown Album"),
    sanitizePathPart(`${"a".repeat(205)} Two`, "Unknown Album"),
  );
  assert.notEqual(
    sanitizePathPart(`${"a".repeat(195)}.....B`, "Unknown Album"),
    sanitizePathPart("a".repeat(195), "Unknown Album"),
  );

  const longFileName = buildTrackFileName(
    { trackName: `${japanese} ${fionaApple}`, trackNumber: 12, discNumber: 2 },
    ".flac",
  );
  assert.ok(Buffer.byteLength(longFileName, "utf8") <= 230);
  assert.ok(longFileName.startsWith("2-12 - "));
  assert.ok(longFileName.endsWith(".flac"));

  const source = path.join(root, "staging", "track.flac");
  await fs.mkdir(path.dirname(source), { recursive: true });
  await fs.writeFile(source, "audio-one", "utf8");
  const target = path.join(root, "Fiona Apple", safeFiona, longFileName);
  const first = await commitDownloadedFile(source, target, { preserveSource: true });
  assert.equal(first, target);
  assert.equal(await fs.readFile(first, "utf8"), "audio-one");

  const second = await commitDownloadedFile(source, target, { preserveSource: true });
  assert.notEqual(second, first);
  assert.ok(Buffer.byteLength(path.basename(second), "utf8") <= 255);
  assert.equal(await fs.readFile(second, "utf8"), "audio-one");

  const nearLimitTarget = path.join(root, safeJapanese, `${"a".repeat(240)}.flac`);
  await fs.mkdir(path.dirname(nearLimitTarget), { recursive: true });
  await fs.writeFile(nearLimitTarget, "existing", "utf8");
  const collided = await commitDownloadedFile(source, nearLimitTarget, { preserveSource: true });
  assert.ok(Buffer.byteLength(path.basename(collided), "utf8") <= 255);
  assert.equal(await fs.readFile(collided, "utf8"), "audio-one");

  const sourceA = path.join(root, "staging", "a.flac");
  const sourceB = path.join(root, "staging", "b.flac");
  await fs.writeFile(sourceA, "audio-a", "utf8");
  await fs.writeFile(sourceB, "audio-b", "utf8");
  const sharedTarget = path.join(root, "Fiona Apple", safeFiona, "01 - Same.flac");
  const [pathA, pathB] = await Promise.all([
    commitDownloadedFile(sourceA, sharedTarget),
    commitDownloadedFile(sourceB, sharedTarget),
  ]);
  assert.notEqual(pathA, pathB);
  assert.deepEqual(
    (await Promise.all([fs.readFile(pathA, "utf8"), fs.readFile(pathB, "utf8")])).sort(),
    ["audio-a", "audio-b"],
  );

  const sourceC = path.join(root, "staging", "c.flac");
  const sourceD = path.join(root, "staging", "d.flac");
  await fs.writeFile(sourceC, "audio-c", "utf8");
  await fs.writeFile(sourceD, "audio-d", "utf8");
  const linkSpy = vi
    .spyOn(fs, "link")
    .mockRejectedValue(Object.assign(new Error("too many links"), { code: "EMLINK" }));
  try {
    const sharedFallbackTarget = path.join(root, "Fiona Apple", safeFiona, "02 - Fallback.flac");
    const [pathC, pathD] = await Promise.all([
      commitDownloadedFile(sourceC, sharedFallbackTarget),
      commitDownloadedFile(sourceD, sharedFallbackTarget),
    ]);
    assert.notEqual(pathC, pathD);
    assert.deepEqual(
      (await Promise.all([fs.readFile(pathC, "utf8"), fs.readFile(pathD, "utf8")])).sort(),
      ["audio-c", "audio-d"],
    );
  } finally {
    linkSpy.mockRestore();
  }

  const suffixedFolder = `${safeFiona} (1999)`;
  assert.ok(Buffer.byteLength(suffixedFolder, "utf8") > 200);
  const libraryPath = buildLibraryTrackPath(
    root,
    {
      artistName: "Fiona Apple",
      albumFolder: suffixedFolder,
      albumName: fionaApple,
      trackName: "Fast as You Can",
      trackNumber: 2,
    },
    ".flac",
  );
  assert.equal(path.basename(path.dirname(libraryPath)), suffixedFolder);

  const legacyLongArtist = `Artist ${"x".repeat(180)}’s ${"z".repeat(30)}`;
  const legacyLongAlbum = `Album ${"y".repeat(205)}`;
  const legacyDir = path.join(root, legacyLongArtist, legacyLongAlbum);
  await fs.mkdir(legacyDir, { recursive: true });
  const reusedLegacyPath = buildLibraryTrackPath(
    root,
    {
      artistName: legacyLongArtist.replace("’", "'"),
      albumName: legacyLongAlbum,
      trackName: "Track One",
      trackNumber: 1,
    },
    ".flac",
  );
  assert.equal(path.dirname(reusedLegacyPath), legacyDir);
});
