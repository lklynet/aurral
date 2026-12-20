import assert from "node:assert/strict";
import { afterAll, beforeEach, test, vi } from "vite-plus/test";
import {
  cleanupIsolatedState,
  resetDatabase,
  setupIsolatedBackend,
} from "../helpers/backendTestHarness.ts";

const [
  isolatedState,
  { db },
  { CHANGED_ALBUM_PATH_BATCH_SIZE, findChangedAlbumIds },
  { enqueueScanArtworkAlbums, queueFullScanAlbumArtwork },
  { libraryScanArtworkQueue },
  { processLibraryScanArtworkBatch, processScanArtworkJob, SCAN_ARTWORK_JOB_BATCH_SIZE },
  { jobInterruption },
  { setPlaybackActive },
] = await setupIsolatedBackend(
  "library-scan-artwork-queue",
  () => import("../../backend/config/db-sqlite.ts"),
  () => import("../../backend/services/libraryArtwork.ts"),
  () => import("../../backend/services/libraryScanArtwork.ts"),
  () => import("../../backend/services/jobs/queues.ts"),
  () => import("../../backend/services/libraryScanArtworkWorker.ts"),
  () => import("../../backend/services/jobs/worker.ts"),
  () => import("../../backend/services/playbackActivity.ts"),
);

afterAll(async () => {
  setPlaybackActive(false);
  await cleanupIsolatedState(isolatedState);
});

beforeEach(() => {
  resetDatabase(db);
});

function insertArtist(name: string) {
  return Number(
    db
      .prepare(
        "INSERT INTO library_artists (identity_key, name, created_at, updated_at) VALUES (?, ?, 0, 0)",
      )
      .run(`artist-${name}`, name).lastInsertRowid,
  );
}

function insertAlbum(artistId: number, title: string) {
  const albumId = Number(
    db
      .prepare(
        "INSERT INTO library_albums (identity_key, artist_id, title, created_at, updated_at) VALUES (?, ?, ?, 0, 0)",
      )
      .run(`album-${title}`, artistId, title).lastInsertRowid,
  );
  const trackId = Number(
    db
      .prepare(
        "INSERT INTO library_tracks (identity_key, title, created_at, updated_at) VALUES (?, ?, 0, 0)",
      )
      .run(`track-${title}`, `${title} track`).lastInsertRowid,
  );
  return { albumId, trackId };
}

function insertMedia(trackId: number, albumId: number, filePath: string) {
  db.prepare(
    "INSERT INTO library_media_files (track_id, album_id, source, path, created_at, updated_at) VALUES (?, ?, 'aurral', ?, 0, 0)",
  ).run(trackId, albumId, filePath);
}

test("changed album lookup resolves paths in bounded batches", () => {
  const artistId = insertArtist("batching");
  const first = insertAlbum(artistId, "batching first");
  const second = insertAlbum(artistId, "batching second");
  const paths = Array.from(
    { length: CHANGED_ALBUM_PATH_BATCH_SIZE + 1 },
    (_, index) => `/batching/${index}.flac`,
  );
  for (const [index, filePath] of paths.entries()) {
    const album = index % 2 === 0 ? first : second;
    insertMedia(album.trackId, album.albumId, filePath);
  }

  const stringify = vi.spyOn(JSON, "stringify");
  try {
    const albumIds = findChangedAlbumIds(paths, { localOnly: true });
    assert.deepEqual(
      [...albumIds].sort((left, right) => left - right),
      [first.albumId, second.albumId].sort((left, right) => left - right),
    );
    const pathBatches = stringify.mock.calls
      .map(([value]) => value)
      .filter(
        (value): value is string[] =>
          Array.isArray(value) &&
          value.every((entry) => typeof entry === "string" && entry.startsWith("/batching/")),
      );
    assert.deepEqual(
      pathBatches.map((batch) => batch.length),
      [CHANGED_ALBUM_PATH_BATCH_SIZE, 1],
    );
  } finally {
    stringify.mockRestore();
  }
});

test("full scan artwork jobs merge changed albums into one waiting job", () => {
  const artistId = insertArtist("artwork jobs");
  const paths: string[] = [];
  for (let index = 0; index < 3; index += 1) {
    const album = insertAlbum(artistId, `artwork job ${index}`);
    const filePath = `/artwork-jobs/${index}.flac`;
    insertMedia(album.trackId, album.albumId, filePath);
    paths.push(filePath);
  }

  assert.equal(queueFullScanAlbumArtwork(paths.slice(0, 2)), 2);
  assert.equal(queueFullScanAlbumArtwork(paths.slice(1)), 2);
  const jobs = libraryScanArtworkQueue.list();
  assert.equal(jobs.length, 1);
  const [job] = jobs;
  assert.ok(job);
  assert.equal((job.payload as { albumIds: number[] }).albumIds.length, 3);
});

test("scan artwork jobs carry unprocessed albums forward in bounded batches", async () => {
  const albumIds = Array.from({ length: SCAN_ARTWORK_JOB_BATCH_SIZE + 1 }, (_, index) => index + 1);
  await processScanArtworkJob(albumIds, new AbortController().signal, async () => {});

  const jobs = libraryScanArtworkQueue.list();
  assert.equal(jobs.length, 1);
  const [job] = jobs;
  assert.ok(job);
  assert.deepEqual((job.payload as { albumIds: number[] }).albumIds, [
    SCAN_ARTWORK_JOB_BATCH_SIZE + 1,
  ]);
});

test("scan artwork generation paces local work", async () => {
  const burn = (ms: number) => {
    const end = performance.now() + ms;
    while (performance.now() < end) {}
  };
  const started = performance.now();
  await processLibraryScanArtworkBatch([1, 2], new AbortController().signal, async () => {
    burn(10);
  });
  assert.ok(
    performance.now() - started >= 30,
    "two 10ms artwork units should include paced pauses",
  );
});

test("scan artwork generation pauses while playback is active", async () => {
  const resolved: number[] = [];
  setPlaybackActive(true);
  try {
    const processed = await processLibraryScanArtworkBatch(
      [1],
      new AbortController().signal,
      async (albumId) => {
        resolved.push(albumId);
      },
    );
    assert.equal(processed, 0);
    assert.deepEqual(resolved, []);
  } finally {
    setPlaybackActive(false);
  }
});

test("large scan artwork enqueues are split into batch-sized jobs", () => {
  const total = SCAN_ARTWORK_JOB_BATCH_SIZE * 2 + 3;
  const albumIds = Array.from({ length: total }, (_, index) => index + 1);
  enqueueScanArtworkAlbums(albumIds);

  const jobs = libraryScanArtworkQueue.list();
  assert.deepEqual(
    jobs.map((job) => (job.payload as { albumIds: number[] }).albumIds.length),
    [SCAN_ARTWORK_JOB_BATCH_SIZE, SCAN_ARTWORK_JOB_BATCH_SIZE, 3],
  );
  assert.deepEqual(
    jobs.flatMap((job) => (job.payload as { albumIds: number[] }).albumIds),
    albumIds,
  );
});

test("aborting during a pacing sleep rethrows the job interruption reason", async () => {
  const controller = new AbortController();
  const interruption = jobInterruption("shutdown");
  await assert.rejects(
    processLibraryScanArtworkBatch([1, 2], controller.signal, async () => {
      const end = performance.now() + 25;
      while (performance.now() < end) {}
      setTimeout(() => controller.abort(interruption), 5);
    }),
    (error: unknown) => error === interruption,
  );
});

test("starting playback during a pacing sleep stops the batch immediately", async () => {
  const resolved: number[] = [];
  let pacingStarted = 0;
  try {
    const processed = await processLibraryScanArtworkBatch(
      [1, 2],
      new AbortController().signal,
      async (albumId) => {
        resolved.push(albumId);
        const end = performance.now() + 200;
        while (performance.now() < end) {}
        pacingStarted = performance.now();
        setTimeout(() => setPlaybackActive(true), 10);
      },
    );
    assert.equal(processed, 1);
    assert.deepEqual(resolved, [1]);
    assert.ok(
      performance.now() - pacingStarted < 120,
      "pacing sleep should wake immediately when playback starts",
    );
  } finally {
    setPlaybackActive(false);
  }
});
