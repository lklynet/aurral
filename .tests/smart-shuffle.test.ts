import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { afterAll, test, vi } from "vite-plus/test";
import { cleanupIsolatedState, setupIsolatedBackend } from "./helpers/backendTestHarness.ts";
import { setPlaybackActive } from "../backend/services/playbackActivity.ts";
import { createShuffleAnalyzer } from "../backend/services/smartShuffle/analysis.ts";
import { autocorrelate } from "../backend/services/smartShuffle/fft.ts";
import { packBeats, readBeats, matchSongs } from "../backend/services/smartShuffle/fingerprint.ts";

const [
  state,
  { db },
  media,
  { continuousLinks, shuffleStation, scheduleShuffleIndex, sampleSongs },
  { analysisBudget, analysisDelay, indexBatch },
  { smartShuffleQueue, libraryScanQueue },
  { activityOverview },
] = await setupIsolatedBackend(
  "shuffle",
  () => import("../backend/config/db-sqlite.ts"),
  () => import("../backend/services/libraryMediaStore.ts"),
  () => import("../backend/services/smartShuffle/index.ts"),
  () => import("../backend/services/smartShuffle/worker.ts"),
  () => import("../backend/services/jobs/queues.ts"),
  () => import("../backend/services/activityPanel.ts"),
);
afterAll(() => cleanupIsolatedState(state));

test("pause under pressure and give smaller machines more rest between songs", () => {
  const gib = 1024 ** 3;
  const server = { cores: 4, load: 1, availableBytes: 2 * gib };
  assert.equal(analysisBudget(server), 0.25);
  assert.equal(analysisBudget({ ...server, cores: 16 }), 0.5);
  assert.equal(analysisBudget({ ...server, cores: 2 }), 0.1);
  assert.equal(analysisBudget({ ...server, load: 3 }), null);
  assert.equal(analysisBudget({ ...server, availableBytes: gib / 4 }), null);
  assert.equal(analysisBudget({ ...server, availableBytes: gib * 0.75 }), 0.1);
});

test("a four-core container uses its own CPU pressure and compares host load to all 16 CPUs", () => {
  const container = { cores: 4, hostCores: 16, load: 4.53, availableBytes: 2 * 1024 ** 3 };
  assert.equal(analysisBudget(container), 0.25);
  assert.equal(analysisBudget({ ...container, load: 13 }), null);
  assert.equal(analysisBudget({ ...container, load: 13, cpuPressure: 0 }), 0.1);
  assert.equal(analysisBudget({ ...container, load: 1, cpuPressure: 30 }), null);
});

test("pace decoder and analysis CPU together, including time already spent waiting for audio", () => {
  assert.equal(analysisDelay(0.1, 4000, 800, 500), 9000);
  assert.equal(analysisDelay(0.5, 4000, 800, 500), 0);
  assert.equal(analysisDelay(0.25, 4000, 800, null), 15_200);
});

test("FFT tempo scores match direct correlation for each beat interval", () => {
  const signal = Float64Array.from({ length: 257 }, (_, i) => Math.cos(i / 7) + Math.sin(i / 5));
  const scores = autocorrelate(signal, signal.length, 50);
  for (let lag = 0; lag <= 50; lag++) {
    const overlap = signal.subarray(lag);
    const sum = overlap.reduce((total, value, i) => total + value * (signal[i] ?? 0), 0);
    assert.ok(Math.abs((scores[lag] ?? NaN) - sum / overlap.length) < 1e-10);
  }
});

test("random sampling wraps around without repeating sparse matches", () => {
  const random = vi.spyOn(Math, "random").mockReturnValue(0.5);
  try {
    const keys = [0, 1, 2 ** 30, 2 ** 31 - 1];
    const sample = (count: number) =>
      sampleSongs(count, (from, to, limit) =>
        keys.filter((key) => key >= from && key < to).slice(0, limit),
      );
    assert.deepEqual(sample(3), [2 ** 30, 2 ** 31 - 1, 0]);
    assert.deepEqual(sample(8), [2 ** 30, 2 ** 31 - 1, 0, 1]);
  } finally {
    random.mockRestore();
  }
});

test("a match requires four similar beats at a compatible tempo", () => {
  function song(period: number, wrongBeat = -1) {
    const packed = packBeats(
      Array.from({ length: 23 }, (_, i) => ({
        time: i * period,
        level: -6,
        band: Array<number>(13).fill(-12),
        tone: Array.from({ length: 12 }, (_, k) => Number(k === (i === wrongBeat ? 5 : 1))),
        pulse: [1, 0, 0, 0.25],
        contour: [-6, -10, -8, -9],
      })),
    );
    assert.ok(packed);
    return readBeats(packed.data);
  }
  const original = song(0.5);
  assert.ok(matchSongs(original, song(0.501)).length);
  assert.deepEqual(matchSongs(original, song(0.53)), []);
  assert.deepEqual(matchSongs(original, song(0.5, 11)), []);

  let time = 0;
  const drifted = packBeats(
    Array.from({ length: 30 }, (_, i) => {
      const t = time;
      time += i < 14 ? 0.56 : 0.5;
      return {
        time: t,
        level: -6,
        band: Array<number>(13).fill(-12),
        tone: Array.from({ length: 12 }, (_, k) => Number(k === 1)),
        pulse: [1, 0, 0, 0.25],
        contour: [-6, -10, -8, -9],
      };
    }),
  );
  assert.ok(drifted);
  assert.ok(matchSongs(original, readBeats(drifted.data)).length > 0);
});

test("drop dead ends recursively, including immediate returns and short passages", () => {
  const edge = (source: number, target: number, exit = 60) => ({
    source,
    target,
    exit,
    enter: 10,
    overlap: 2,
    score: 0.87,
  });
  const cycle = [edge(1, 2), edge(2, 3), edge(3, 1)];
  const links = continuousLinks([
    ...cycle,
    edge(2, 4),
    edge(4, 5),
    edge(5, 4),
    edge(2, 6),
    edge(6, 3, 20),
  ]);
  assert.deepEqual(
    links.map((l) => l.next),
    [[1], [2], [0]],
  );
});

test("local audio creates a playable station, reuses analyses and invalidates changed files", async () => {
  const samples = new Float32Array(44 * 8000);
  for (let beat = 0; beat < 87; beat++) {
    const frequency = beat % 8 < 4 ? 220 : 330;
    for (let i = 0; i < 3600; i++) {
      const t = i / 8000;
      samples[beat * 4000 + i + 200] =
        0.5 * Math.sin(2 * Math.PI * frequency * t) * Math.exp(-4 * t) +
        0.45 * Math.sin(2 * Math.PI * 62 * t) * Math.exp(-30 * t);
    }
  }
  for (const name of ["A", "B", "C"]) {
    const path = join(state.baseDir, name + ".flac");
    execFileSync(
      "ffmpeg",
      ["-v", "error", "-f", "f32le", "-ar", "8000", "-ac", "1", "-i", "pipe:0", path],
      { input: Buffer.from(samples.buffer) },
    );
    const artist = media.upsertLibraryArtist({ identityKey: name, name });
    const album = media.upsertLibraryAlbum({ identityKey: name, artistId: artist.id, title: name });
    const track = media.upsertLibraryTrack({ identityKey: name, title: name, artistName: name });
    media.linkLibraryAlbumTrack({ albumId: album.id, trackId: track.id });
    media.upsertLibraryMediaFile({
      trackId: track.id,
      albumId: album.id,
      source: "readonly",
      path,
    });
  }
  const now = Date.now();
  scheduleShuffleIndex();
  scheduleShuffleIndex();
  assert.equal(smartShuffleQueue.list().length, 1);
  assert.equal(smartShuffleQueue.hasClaimableJobs(now), false);
  assert.equal(smartShuffleQueue.hasClaimableJobs(now + 120_000), true);
  assert.equal(shuffleStation().remaining, 3);
  const progress = () =>
    activityOverview({ id: 1, username: "listener", role: "user", permissions: {} }).analysis;
  assert.deepEqual(progress(), { completed: 0, total: 3, paused: false });
  libraryScanQueue.enqueue({});
  const scan = libraryScanQueue.claim();
  assert.ok(scan);
  const initial = smartShuffleQueue.claim("test", now + 120_000);
  assert.ok(initial);
  const retry = await indexBatch(3, new AbortController().signal);
  assert.ok(initial.ack());
  scheduleShuffleIndex(retry);
  const pending = smartShuffleQueue.list()[0];
  assert.ok(pending);
  assert.equal(pending.run_at - pending.created_at, 30_000);
  assert.equal(progress()?.waitingForResources, true);
  setPlaybackActive(true);
  try {
    assert.deepEqual(progress(), { completed: 0, total: 3, paused: true });
  } finally {
    setPlaybackActive(false);
  }
  scan.ack();
  const resumed = smartShuffleQueue.claim("test", pending.run_at);
  assert.ok(resumed);
  assert.deepEqual(progress(), { completed: 0, total: 3, paused: false });
  resumed.ack();
  assert.equal(shuffleStation().remaining, 3);
  const controller = new AbortController();
  const indexing = indexBatch(3, controller.signal, () => 1);
  controller.abort();
  await assert.rejects(indexing, { name: "AbortError" });
  assert.equal(shuffleStation().remaining, 3);
  const interrupted = indexBatch(3, new AbortController().signal, () => 1);
  setPlaybackActive(true);
  try {
    assert.equal(progress()?.paused, true);
    await interrupted;
    await indexBatch(3, new AbortController().signal, () => 1);
    assert.equal(shuffleStation().remaining, 3);
  } finally {
    setPlaybackActive(false);
  }
  const listener = db
    .prepare("INSERT INTO users(username,password_hash) VALUES ('listener','')")
    .run();
  db.prepare(`INSERT INTO play_events(user_id,track_id,title,artist,played_at,source,created_at)
    SELECT ?,track_id,'A','A',?,'native-player',? FROM library_media_files WHERE path=?`).run(
    listener.lastInsertRowid,
    now,
    now,
    join(state.baseDir, "A.flac"),
  );
  let checks = 0;
  vi.stubEnv("WATCH_REPORT_DEPENDENCIES", "1");
  try {
    await indexBatch(3, new AbortController().signal, () => (++checks === 1 ? 1 : null));
  } finally {
    vi.unstubAllEnvs();
  }
  assert.equal(shuffleStation().remaining, 2);
  assert.deepEqual(progress(), { completed: 1, total: 3, paused: false });
  assert.equal(shuffleStation().links.length, 0);
  assert.ok(
    db
      .prepare(`SELECT 1 FROM shuffle_songs s JOIN library_media_files f ON f.id=s.file_id
    WHERE path=? AND bpm>0`)
      .get(join(state.baseDir, "A.flac")),
  );
  await indexBatch(3, new AbortController().signal, () => 1);
  const station = shuffleStation();
  assert.equal(station.tracks.length, 3);
  assert.equal(shuffleStation(station.tracks[0]?.libraryTrackId).tracks.length, 3);
  assert.deepEqual(shuffleStation(99999).links, []);
  assert.ok(station.links.length > 0);
  for (const link of station.links) {
    assert.ok(Math.abs(link.overlap - 2) < 0.05);
    assert.ok(link.next.length > 0);
    for (const i of link.next) assert.equal(station.links[i]?.source, link.target);
  }
  scheduleShuffleIndex();
  assert.equal(shuffleStation().remaining, 0);
  assert.equal(progress(), null);
  db.prepare("UPDATE library_media_files SET size=size+1 WHERE path=?").run(
    join(state.baseDir, "A.flac"),
  );
  scheduleShuffleIndex();
  assert.equal(shuffleStation().remaining, 1);
  assert.deepEqual(progress(), { completed: 2, total: 3, paused: false });
  assert.equal(shuffleStation().links.length, 0);

  const analyzer = createShuffleAnalyzer();
  const trackA = join(state.baseDir, "A.flac");
  const silent = join(state.baseDir, "silent.flac");
  execFileSync(
    "ffmpeg",
    ["-v", "error", "-f", "f32le", "-ar", "8000", "-ac", "1", "-i", "pipe:0", silent],
    { input: Buffer.from(new Float32Array(8000 * 4).buffer) },
  );
  const first = await analyzer(trackA, new AbortController().signal);
  assert.ok(first?.result);
  assert.equal(
    await analyzer(join(state.baseDir, "missing.flac"), new AbortController().signal),
    null,
  );
  assert.equal((await analyzer(silent, new AbortController().signal))?.result, null);
  const start = performance.now();
  const second = await analyzer(trackA, new AbortController().signal, true);
  assert.ok(performance.now() - start >= 600, "pace the 44-second track at 64× on small servers");
  assert.ok(second?.result);
  assert.equal(second.result.bpm, first.result.bpm);
  assert.equal(Buffer.compare(second.result.data, first.result.data), 0);
});
