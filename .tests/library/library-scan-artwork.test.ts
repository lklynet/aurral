import "../helpers/unpacedMetadata.ts";
import assert from "node:assert/strict";
import { mkdir, readdir } from "node:fs/promises";
import path from "node:path";
import sharp from "sharp";
import { afterAll, test, vi } from "vite-plus/test";
import { cleanupIsolatedState, setupIsolatedBackend } from "../helpers/backendTestHarness.ts";
import { writeFlacFixture } from "../helpers/flacFixture.ts";
import { requireFixture } from "../playlists/fixtures.ts";

vi.mock(import("../../backend/services/apiClients/deezer.ts"), async (importOriginal) => ({
  ...(await importOriginal()),
  findDeezerAlbumCover: vi.fn(async () => null),
}));

vi.mock(import("../../backend/services/imageProxyService.ts"), async (importOriginal) => ({
  ...(await importOriginal()),
  fetchOptimizedImage: vi.fn(async () => {
    throw new Error("external artwork lookup");
  }),
}));

vi.mock(import("../../backend/services/releaseGroupCoverService.ts"), async (importOriginal) => ({
  ...(await importOriginal()),
  fetchReleaseGroupCoverUrl: vi.fn(async () => ({
    imageUrl: null,
    types: [],
    notFound: true,
    transientError: false,
  })),
}));

const [
  isolatedState,
  { db },
  scanWorker,
  scanArtworkWorker,
  { libraryScanQueue, libraryScanArtworkQueue },
  { clearLibraryArtwork },
  { resolveDownloadRoot },
  { saveReadOnlyFolderPaths },
  { setPlaybackActive },
] = await setupIsolatedBackend(
  "library-scan-artwork",
  () => import("../../backend/config/db-sqlite.ts"),
  () => import("../../backend/services/libraryScanWorker.ts"),
  () => import("../../backend/services/libraryScanArtworkWorker.ts"),
  () => import("../../backend/services/jobs/queues.ts"),
  () => import("../../backend/services/libraryArtwork.ts"),
  () => import("../../backend/services/downloadPaths.ts"),
  () => import("../../backend/services/libraryFolders.ts"),
  () => import("../../backend/services/playbackActivity.ts"),
);
const { scheduleLibraryScan, startLibraryScanWorker, stopLibraryScanWorker } = scanWorker;
const { startLibraryScanArtworkWorker, stopLibraryScanArtworkWorker } = scanArtworkWorker;
const { findDeezerAlbumCover } = await import("../../backend/services/apiClients/deezer.ts");
const { fetchOptimizedImage } = await import("../../backend/services/imageProxyService.ts");
const { fetchReleaseGroupCoverUrl } =
  await import("../../backend/services/releaseGroupCoverService.ts");
const metadataImageLookup = vi.mocked(fetchOptimizedImage);
const deezerLookup = vi.mocked(findDeezerAlbumCover);
const releaseGroupLookup = vi.mocked(fetchReleaseGroupCoverUrl);

const root = resolveDownloadRoot();

afterAll(async () => {
  setPlaybackActive(false);
  await stopLibraryScanArtworkWorker();
  await stopLibraryScanWorker();
  await cleanupIsolatedState(isolatedState);
});

async function writeAlbum(
  name: string,
  { cover = false, title = `${name} Track` }: { cover?: boolean; title?: string } = {},
  parent = root,
) {
  const folder = path.join(parent, name);
  const hash = [...name].reduce((value, char) => (value * 33 + char.charCodeAt(0)) >>> 0, 7);
  const suffix = hash.toString(16).padStart(8, "0").repeat(2).slice(0, 12);
  await writeFlacFixture(path.join(folder, "01-track.flac"), {
    artist: "Scan Artist",
    album: name,
    title,
    MUSICBRAINZ_ALBUMARTISTID: "78787878-7878-4787-8787-787878787878",
    MUSICBRAINZ_ALBUMID: `90909090-9090-4909-8909-${suffix}`,
    MUSICBRAINZ_TRACKID: `12341234-1234-4123-8123-${suffix}`,
  });
  if (cover) {
    await sharp({ create: { width: 16, height: 16, channels: 3, background: "red" } })
      .png()
      .toFile(path.join(folder, "cover.png"));
  }
  return folder;
}

function startScanWorkers() {
  void startLibraryScanWorker();
  void startLibraryScanArtworkWorker();
}

async function waitForScanJob(jobId: number) {
  await vi.waitFor(
    () => {
      const job = libraryScanQueue.getJob(jobId);
      assert.notEqual(job?.state, "failed", job?.last_error ?? undefined);
      assert.equal(job?.state, "done");
    },
    { timeout: 15_000, interval: 25 },
  );
}

async function runFullScan() {
  const jobId = scheduleLibraryScan({ includeReadOnly: true });
  startScanWorkers();
  await waitForScanJob(jobId);
}

async function runTargetedScan(filePath: string) {
  const jobId = scheduleLibraryScan({ changedPaths: [filePath] });
  startScanWorkers();
  await waitForScanJob(jobId);
}

async function waitForScanArtworkIdle() {
  await vi.waitFor(() => assert.equal(libraryScanArtworkQueue.list().length, 0), {
    timeout: 15_000,
    interval: 25,
  });
}

function albumId(title: string) {
  return requireFixture(
    db
      .prepare<[string], { id: number }>("SELECT id FROM library_albums WHERE title = ?")
      .get(title),
  ).id;
}

async function storedArtworkFiles(album: number) {
  const folder = path.join(isolatedState.dataDir, "library-artwork", `album-${album}`);
  return readdir(folder).catch(() => []);
}

test("a full scan stores local artwork only for new and changed albums", async () => {
  const readOnlyRoot = path.join(isolatedState.baseDir, "read-only-music");
  await mkdir(readOnlyRoot, { recursive: true });
  saveReadOnlyFolderPaths([readOnlyRoot]);
  await mkdir(root, { recursive: true });
  await writeAlbum("Unchanged Album", { cover: true });
  await writeAlbum("Changed Album", { cover: true });
  await writeAlbum("External Only Album");

  await runFullScan();
  assert.ok(
    db.prepare("SELECT 1 FROM sqlite_stat1 WHERE tbl = 'library_media_files'").get(),
    "SQLite plans file lookups with the Library's statistics after its first full scan",
  );
  await waitForScanArtworkIdle();
  await clearLibraryArtwork();

  await writeAlbum("New Album", { cover: true });
  await writeAlbum("New Read Only Album", { cover: true }, readOnlyRoot);
  await writeAlbum("Changed Album", { cover: true, title: "Changed Album Track Revised" });
  metadataImageLookup.mockClear();
  deezerLookup.mockClear();
  releaseGroupLookup.mockClear();

  setPlaybackActive(true);
  try {
    await runFullScan();
    await vi.waitFor(
      () =>
        assert.ok(
          libraryScanArtworkQueue.list().some((job) => job.state === "running"),
          "full-scan artwork job did not start",
        ),
      { timeout: 5000, interval: 25 },
    );
    assert.equal((await storedArtworkFiles(albumId("New Album"))).length, 0);
    assert.equal((await storedArtworkFiles(albumId("New Read Only Album"))).length, 0);
    assert.equal((await storedArtworkFiles(albumId("Changed Album"))).length, 0);

    const targetedFolder = await writeAlbum("Targeted Album", { cover: true });
    await runTargetedScan(path.join(targetedFolder, "01-track.flac"));
    await vi.waitFor(
      async () => assert.notEqual((await storedArtworkFiles(albumId("Targeted Album"))).length, 0),
      { timeout: 5000, interval: 25 },
    );
    assert.equal((await storedArtworkFiles(albumId("New Album"))).length, 0);
    assert.equal((await storedArtworkFiles(albumId("New Read Only Album"))).length, 0);
    assert.equal((await storedArtworkFiles(albumId("Changed Album"))).length, 0);
  } finally {
    setPlaybackActive(false);
  }
  await waitForScanArtworkIdle();

  assert.notEqual((await storedArtworkFiles(albumId("New Album"))).length, 0);
  assert.notEqual((await storedArtworkFiles(albumId("New Read Only Album"))).length, 0);
  assert.notEqual((await storedArtworkFiles(albumId("Changed Album"))).length, 0);
  assert.equal((await storedArtworkFiles(albumId("Unchanged Album"))).length, 0);
  assert.equal((await storedArtworkFiles(albumId("External Only Album"))).length, 0);
  assert.equal(metadataImageLookup.mock.calls.length, 0);
  assert.equal(releaseGroupLookup.mock.calls.length, 0);
  assert.equal(deezerLookup.mock.calls.length, 0);
});
