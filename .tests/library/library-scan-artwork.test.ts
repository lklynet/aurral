import "../helpers/unpacedMetadata.ts";
import assert from "node:assert/strict";
import { mkdir, readdir, writeFile } from "node:fs/promises";
import path from "node:path";
import sharp from "sharp";
import { afterAll, test, vi } from "vite-plus/test";
import { cleanupIsolatedState, setupIsolatedBackend } from "../helpers/backendTestHarness.ts";
import { requireFixture } from "../playlists/fixtures.ts";

vi.mock(import("../../backend/services/apiClients/deezer.ts"), async (importOriginal) => ({
  ...(await importOriginal()),
  findDeezerAlbumCover: vi.fn(async () => null),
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
  { libraryScanQueue },
  { clearLibraryArtwork },
  { resolveDownloadRoot },
  { saveReadOnlyFolderPaths },
] = await setupIsolatedBackend(
  "library-scan-artwork",
  () => import("../../backend/config/db-sqlite.ts"),
  () => import("../../backend/services/libraryScanWorker.ts"),
  () => import("../../backend/services/jobs/queues.ts"),
  () => import("../../backend/services/libraryArtwork.ts"),
  () => import("../../backend/services/downloadPaths.ts"),
  () => import("../../backend/services/libraryFolders.ts"),
);
const { scheduleLibraryScan, startLibraryScanWorker, stopLibraryScanWorker } = scanWorker;
const { findDeezerAlbumCover } = await import("../../backend/services/apiClients/deezer.ts");
const { fetchReleaseGroupCoverUrl } =
  await import("../../backend/services/releaseGroupCoverService.ts");
const deezerLookup = vi.mocked(findDeezerAlbumCover);
const releaseGroupLookup = vi.mocked(fetchReleaseGroupCoverUrl);

const root = resolveDownloadRoot();

afterAll(async () => {
  await stopLibraryScanWorker();
  await cleanupIsolatedState(isolatedState);
});

const word = (value: number) => {
  const buffer = Buffer.alloc(4);
  buffer.writeUInt32LE(value);
  return buffer;
};

async function writeTrack(
  filePath: string,
  {
    artist,
    album,
    title,
    artistMbid,
    albumMbid,
    trackMbid,
  }: {
    artist: string;
    album: string;
    title: string;
    artistMbid: string;
    albumMbid: string;
    trackMbid: string;
  },
) {
  const tags = [
    `ARTIST=${artist}`,
    `ALBUM=${album}`,
    `TITLE=${title}`,
    `MUSICBRAINZ_ALBUMARTISTID=${artistMbid}`,
    `MUSICBRAINZ_ALBUMID=${albumMbid}`,
    `MUSICBRAINZ_TRACKID=${trackMbid}`,
  ];
  const comment = Buffer.concat([
    word(0),
    word(tags.length),
    ...tags.flatMap((tag) => {
      const buffer = Buffer.from(tag);
      return [word(buffer.length), buffer];
    }),
  ]);
  const streamInfo = Buffer.alloc(34);
  streamInfo.writeUInt16BE(4096, 0);
  streamInfo.writeUInt16BE(4096, 2);
  streamInfo.writeUInt32BE((44100 << 12) | (1 << 9) | (15 << 4), 10);
  const header = Buffer.alloc(4);
  header[0] = 0x84;
  header.writeUIntBE(comment.length, 1, 3);
  await mkdir(path.dirname(filePath), { recursive: true });
  await writeFile(
    filePath,
    Buffer.concat([Buffer.from("fLaC"), Buffer.from([0, 0, 0, 34]), streamInfo, header, comment]),
  );
}

async function writeAlbum(
  name: string,
  { cover = false, title = `${name} Track` }: { cover?: boolean; title?: string } = {},
  parent = root,
) {
  const folder = path.join(parent, name);
  const hash = [...name].reduce((value, char) => (value * 33 + char.charCodeAt(0)) >>> 0, 7);
  const suffix = hash.toString(16).padStart(8, "0").repeat(2).slice(0, 12);
  await writeTrack(path.join(folder, "01-track.flac"), {
    artist: "Scan Artist",
    album: name,
    title,
    artistMbid: "78787878-7878-4787-8787-787878787878",
    albumMbid: `90909090-9090-4909-8909-${suffix}`,
    trackMbid: `12341234-1234-4123-8123-${suffix}`,
  });
  if (cover) {
    await sharp({ create: { width: 16, height: 16, channels: 3, background: "red" } })
      .png()
      .toFile(path.join(folder, "cover.png"));
  }
  return folder;
}

async function runFullScan() {
  const jobId = scheduleLibraryScan({ includeReadOnly: true });
  void startLibraryScanWorker();
  await vi.waitFor(
    () => {
      const job = libraryScanQueue.getJob(jobId);
      assert.notEqual(job?.state, "failed", job?.last_error ?? undefined);
      assert.equal(job?.state, "done");
    },
    { timeout: 15_000, interval: 25 },
  );
  await stopLibraryScanWorker();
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
  await clearLibraryArtwork();

  await writeAlbum("New Album", { cover: true });
  await writeAlbum("New Read Only Album", { cover: true }, readOnlyRoot);
  await writeAlbum("Changed Album", { cover: true, title: "Changed Album Track Revised" });
  deezerLookup.mockClear();
  releaseGroupLookup.mockClear();

  await runFullScan();

  assert.notEqual((await storedArtworkFiles(albumId("New Album"))).length, 0);
  assert.notEqual((await storedArtworkFiles(albumId("New Read Only Album"))).length, 0);
  assert.notEqual((await storedArtworkFiles(albumId("Changed Album"))).length, 0);
  assert.equal((await storedArtworkFiles(albumId("Unchanged Album"))).length, 0);
  assert.equal((await storedArtworkFiles(albumId("External Only Album"))).length, 0);
  assert.equal(releaseGroupLookup.mock.calls.length, 0);
  assert.equal(deezerLookup.mock.calls.length, 0);
});
