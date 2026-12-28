import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createCipheriv } from "node:crypto";
import { copyFileSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, test, vi } from "vite-plus/test";
import { cleanupIsolatedState, setupIsolatedBackend } from "./helpers/backendTestHarness.ts";
import { setPlaybackActive } from "../backend/services/playbackActivity.ts";
import { createAnalyzer } from "../backend/services/audioProfiles/analysis.ts";
import { createFastDecoder } from "../backend/services/audioProfiles/fastDecode.ts";
import { ANALYSIS_RATE, PcmSink } from "../backend/services/audioProfiles/pcmResampler.ts";
import { autocorrelate } from "../backend/services/audioProfiles/fft.ts";
import {
  profileFromBeats,
  profileFromRawBeats,
  readFeatures,
  type RawBeatBuffers,
} from "../backend/services/audioProfiles/profile.ts";

const [
  state,
  { db },
  media,
  { scheduleAudioAnalysis },
  { analysisBudget, analysisDelay, closeAudioAnalysisWorker, indexBatch },
  { audioAnalysisQueue, libraryScanQueue },
  { activityOverview },
] = await setupIsolatedBackend(
  "audio-profiles",
  () => import("../backend/config/db-sqlite.ts"),
  () => import("../backend/services/libraryMediaStore.ts"),
  () => import("../backend/services/audioProfiles/index.ts"),
  () => import("../backend/services/audioProfiles/worker.ts"),
  () => import("../backend/services/jobs/queues.ts"),
  () => import("../backend/services/activityPanel.ts"),
);
afterAll(async () => {
  await closeAudioAnalysisWorker(true);
  await cleanupIsolatedState(state);
});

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

test("local audio creates compact profiles, reuses analyses and invalidates changed files", async () => {
  const samples = new Float32Array(76 * 8000);
  for (let beat = 0; beat < 32; beat++) {
    const frequency = beat % 8 < 4 ? 220 : 330;
    for (let i = 0; i < 3600; i++) {
      const t = i / 8000;
      samples[20 * 8000 + beat * 4000 + i + 200] =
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
      durationMs: 76_000,
      path,
    });
  }
  const now = Date.now();
  scheduleAudioAnalysis();
  scheduleAudioAnalysis();
  assert.equal(audioAnalysisQueue.list().length, 1);
  assert.equal(audioAnalysisQueue.hasClaimableJobs(now), false);
  assert.equal(audioAnalysisQueue.hasClaimableJobs(now + 120_000), true);
  const progress = () =>
    activityOverview({ id: 1, username: "listener", role: "user", permissions: {} }).analysis;
  assert.deepEqual(progress(), { completed: 0, total: 3, paused: false });
  libraryScanQueue.enqueue({});
  const scan = libraryScanQueue.claim();
  assert.ok(scan);
  const initial = audioAnalysisQueue.claim("test", now + 120_000);
  assert.ok(initial);
  const retry = await indexBatch(3, new AbortController().signal);
  assert.ok(initial.ack());
  scheduleAudioAnalysis(retry);
  const pending = audioAnalysisQueue.list()[0];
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
  const resumed = audioAnalysisQueue.claim("test", pending.run_at);
  assert.ok(resumed);
  assert.deepEqual(progress(), { completed: 0, total: 3, paused: false });
  resumed.ack();
  const controller = new AbortController();
  const indexing = indexBatch(3, controller.signal, () => 1);
  controller.abort();
  await assert.rejects(indexing, { name: "AbortError" });
  assert.equal(progress()?.completed, 0);
  const interrupted = indexBatch(3, new AbortController().signal, () => 1);
  setPlaybackActive(true);
  try {
    assert.equal(progress()?.paused, true);
    await interrupted;
    await indexBatch(3, new AbortController().signal, () => 1);
    assert.equal(progress()?.completed, 0);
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
  assert.deepEqual(progress(), { completed: 1, total: 3, paused: false });
  assert.ok(
    db
      .prepare(`SELECT 1 FROM audio_profiles s JOIN library_media_files f ON f.id=s.file_id
    WHERE path=? AND bpm>0`)
      .get(join(state.baseDir, "A.flac")),
  );
  await indexBatch(3, new AbortController().signal, () => 1);
  const profiles = db
    .prepare<[], { bpm: number; features: Buffer }>("SELECT bpm, features FROM audio_profiles")
    .all();
  assert.equal(profiles.length, 3);
  for (const profile of profiles) {
    assert.ok(Math.abs(profile.bpm - 120) < 1);
    assert.equal(profile.features.length, 192);
    assert.ok(readFeatures(profile.features)?.every(Number.isFinite));
  }
  scheduleAudioAnalysis();
  assert.equal(progress(), null);
  db.prepare("UPDATE library_media_files SET size=size+1 WHERE path=?").run(
    join(state.baseDir, "A.flac"),
  );
  scheduleAudioAnalysis();
  assert.deepEqual(progress(), { completed: 2, total: 3, paused: false });

  const analyzer = createAnalyzer();
  const trackA = join(state.baseDir, "A.flac");
  const silent = join(state.baseDir, "silent.flac");
  execFileSync(
    "ffmpeg",
    ["-v", "error", "-f", "f32le", "-ar", "8000", "-ac", "1", "-i", "pipe:0", silent],
    { input: Buffer.from(new Float32Array(8000 * 4).buffer) },
  );
  const first = await analyzer(trackA, new AbortController().signal, 76_000);
  assert.ok(first?.result);
  assert.equal((await analyzer(trackA, new AbortController().signal, null))?.result, null);
  assert.equal(
    await analyzer(join(state.baseDir, "missing.flac"), new AbortController().signal, null),
    null,
  );
  assert.equal((await analyzer(silent, new AbortController().signal, null))?.result, null);
  const second = await analyzer(trackA, new AbortController().signal, 76_000);
  assert.ok(second?.result);
  assert.equal(second.result.bpm, first.result.bpm);
  assert.equal(Buffer.compare(second.result.data, first.result.data), 0);
  await analyzer.free();
});

test("profileFromRawBeats produces byte-identical output to profileFromBeats", () => {
  const count = 24;
  const beats: Parameters<typeof profileFromBeats>[0] = [];
  const raw: RawBeatBuffers = {
    count,
    times: new Float64Array(count + 1),
    levels: new Float32Array(count),
    bands: new Float32Array(count * 13),
    tones: new Float32Array(count * 12),
    pulses: new Float32Array(count * 4),
    contours: new Float32Array(count * 4),
    sortScratch: new Float64Array(count * 4),
    values: new Float64Array(24),
    sums: new Float64Array(24),
    squares: new Float64Array(24),
  };
  for (let i = 0; i < count; i++) {
    const time = i * 0.5 + (i % 3) * 0.002;
    const level = -14 + Math.sin(i * 0.7) * 4;
    const bands = Array.from({ length: 13 }, (_, j) => -35 + ((i * 5 + j * 3) % 24));
    const tones = Array.from({ length: 12 }, (_, j) => Math.max(0, Math.sin(i + j * 0.5)));
    const pulses = Array.from({ length: 4 }, (_, j) => 0.1 + ((i + j) % 5) * 0.25);
    const contours = Array.from({ length: 4 }, (_, j) => level + j * 0.8 - 1.2);
    beats.push({ time, level, band: bands, tone: tones, pulse: pulses, contour: contours });
    raw.times[i] = time;
    raw.levels[i] = level;
    raw.bands.set(bands, i * 13);
    raw.tones.set(tones, i * 12);
    raw.pulses.set(pulses, i * 4);
    raw.contours.set(contours, i * 4);
  }
  raw.times[count] = count * 0.5;

  const expected = profileFromBeats(beats);
  const actual = profileFromRawBeats(raw);
  assert.ok(expected && actual);
  assert.equal(actual.bpm, expected.bpm);
  assert.equal(Buffer.compare(actual.data, expected.data), 0);
});

function synthStereoBeat(seconds: number, sampleRate: number) {
  const frames = seconds * sampleRate;
  const pcm = new Int16Array(frames * 2);
  const beatFrames = sampleRate / 2;
  for (let i = 0; i < frames; i++) {
    const beat = Math.floor(i / beatFrames);
    const bt = (i % beatFrames) / sampleRate;
    const freq = beat % 4 < 2 ? 220 : 330;
    const kick = 0.5 * Math.sin(2 * Math.PI * 62 * bt) * Math.exp(-26 * bt);
    const tone = 0.35 * Math.sin(2 * Math.PI * freq * (i / sampleRate)) * Math.exp(-3 * bt);
    pcm[i * 2] = Math.round((kick + tone) * 28_000);
    pcm[i * 2 + 1] = Math.round((kick + tone * 0.8) * 28_000);
  }
  return Buffer.from(pcm.buffer);
}

async function decodeWindow(file: string, split: boolean) {
  const decoder = createFastDecoder();
  const first = 10 * ANALYSIS_RATE;
  const full = 16 * ANALYSIS_RATE;
  const pad = 2048;
  const mono = new Float32Array(full + pad * 2);
  const side = new Float32Array(full / 32);
  const sink = new PcmSink(mono, side, pad, full);
  sink.reset(split ? first : full);
  const session = await decoder.openFast(file, 2, 24, sink);
  assert.ok(session);
  try {
    if (split) {
      await session.fillTo(first);
      assert.deepEqual(sink.snapshot(), { samples: first, blocks: first / 32 });
      assert.ok(mono.subarray(pad + first, pad * 2 + first).every((v) => v === 0));
    }
    await session.fillTo(full);
    assert.deepEqual(sink.snapshot(), { samples: full, blocks: full / 32 });
    return { mono, side };
  } finally {
    session.close();
    await decoder.free();
  }
}

function encodeBeat(name: string, extraArgs: string[]) {
  const raw = synthStereoBeat(24, 44_100);
  const out = join(state.baseDir, name);
  execFileSync(
    "ffmpeg",
    [
      "-y",
      "-v",
      "error",
      "-f",
      "s16le",
      "-ar",
      "44100",
      "-ac",
      "2",
      "-i",
      "pipe:0",
      ...extraArgs,
      out,
    ],
    { input: raw },
  );
  return out;
}

test("extending a sample preserves the same audio and stereo energy as a continuous decode", async () => {
  for (const ext of ["mp3", "ogg", "flac", "wav", "opus", "aiff"]) {
    const file = encodeBeat("window." + ext, ext === "mp3" ? ["-b:a", "192k"] : []);
    const split = await decodeWindow(file, true);
    const continuous = await decodeWindow(file, false);
    assert.ok(
      split.mono.every((v, i) => v === continuous.mono[i]),
      ext,
    );
    assert.ok(
      split.side.every((v, i) => v === continuous.side[i]),
      ext,
    );
  }
});

test("fast decoders handle FLAC, WAV, AIFF, MP3, Opus, Ogg and M4A fallback deterministically", async () => {
  const flac16 = encodeBeat("fmt-16.flac", ["-compression_level", "8"]);
  const flac24 = encodeBeat("fmt-24.flac", ["-sample_fmt", "s32", "-bits_per_raw_sample", "24"]);
  const coverJpg = join(state.baseDir, "cover.jpg");
  execFileSync("ffmpeg", [
    "-y",
    "-v",
    "error",
    "-f",
    "lavfi",
    "-i",
    "testsrc=size=512x512:duration=0.1",
    "-frames:v",
    "1",
    coverJpg,
  ]);
  const flacArt = join(state.baseDir, "fmt-art.flac");
  execFileSync("ffmpeg", [
    "-y",
    "-v",
    "error",
    "-i",
    flac16,
    "-i",
    coverJpg,
    "-map",
    "0:a",
    "-map",
    "1:v",
    "-c:a",
    "copy",
    "-c:v",
    "copy",
    "-disposition:v",
    "attached_pic",
    flacArt,
  ]);
  const wav = encodeBeat("fmt.wav", []);
  const aiff = encodeBeat("fmt.aiff", []);
  const mp3 = encodeBeat("fmt.mp3", ["-b:a", "192k", "-metadata", "title=TestTrack"]);
  const mp3Mono48 = encodeBeat("fmt-mono48.mp3", ["-ac", "1", "-ar", "48000", "-b:a", "128k"]);
  const opus = encodeBeat("fmt.opus", ["-c:a", "libopus", "-b:a", "128k"]);
  const ogg = encodeBeat("fmt.ogg", ["-c:a", "libvorbis", "-q:a", "4"]);
  const m4a = encodeBeat("fmt.m4a", ["-c:a", "aac", "-b:a", "128k"]);

  const analyzer = createAnalyzer();
  const signal = new AbortController().signal;
  try {
    for (const file of [flac16, flac24, flacArt, wav, aiff, mp3, mp3Mono48, opus, ogg]) {
      const res = await analyzer(file, signal, 24_000);
      assert.ok(res?.result, `expected profile for ${file}`);
      assert.equal(res.cpuMs, 0, `expected in-process decode for ${file}`);
      assert.ok(Math.abs(res.result.bpm - 120) < 2, `bad bpm ${res.result.bpm} for ${file}`);
      assert.equal(res.result.data.length, 192);
      assert.ok(readFeatures(res.result.data)?.every(Number.isFinite));
    }

    const m4aRes = await analyzer(m4a, signal, 24_000);
    assert.ok(m4aRes?.result);
    assert.ok(Math.abs(m4aRes.result.bpm - 120) < 2);
    assert.equal(m4aRes.result.data.length, 192);

    const mp3First = await analyzer(mp3, signal, 24_000);
    await analyzer(mp3Mono48, signal, 24_000);
    const mp3Second = await analyzer(mp3, signal, 24_000);
    assert.ok(mp3First?.result && mp3Second?.result);
    assert.equal(Buffer.compare(mp3First.result.data, mp3Second.result.data), 0);

    const opusFirst = await analyzer(opus, signal, 24_000);
    await analyzer(ogg, signal, 24_000);
    const opusSecond = await analyzer(opus, signal, 24_000);
    assert.ok(opusFirst?.result && opusSecond?.result);
    assert.equal(Buffer.compare(opusFirst.result.data, opusSecond.result.data), 0);
  } finally {
    await analyzer.free();
  }
});

test("a FLAC with a damaged section still gets its tempo without FFmpeg", async () => {
  const file = encodeBeat("damaged.flac", []);
  const audio = readFileSync(file);
  audio.fill(0, Math.floor(audio.length / 2), Math.floor(audio.length / 2) + 20_000);
  writeFileSync(file, audio);
  const analyzer = createAnalyzer();
  try {
    const res = await analyzer(file, new AbortController().signal, 24_000);
    assert.ok(res?.result);
    assert.equal(res.cpuMs, 0);
    assert.ok(Math.abs(res.result.bpm - 120) < 2, `bad bpm ${res.result.bpm}`);
  } finally {
    await analyzer.free();
  }
});

const NOISE_SECONDS = 4;
const NOISE_SAMPLES = ANALYSIS_RATE * NOISE_SECONDS;

// Loud noise is stored as is, so these samples reach the file as a false frame
// header with a valid checksum. The noise is the same on every run.
function encodeNoise(name: string, falseHeader: number[] = []) {
  const zeros = Buffer.alloc(NOISE_SAMPLES * 2);
  const pcm = createCipheriv("aes-128-ctr", Buffer.alloc(16), Buffer.alloc(16)).update(zeros);
  for (let at = 1000; at < pcm.length; at += 20_000) pcm.set(falseHeader, at);
  const raw = join(state.baseDir, `${name}.raw`);
  const file = join(state.baseDir, `${name}.flac`);
  writeFileSync(raw, pcm.swap16());
  const input = ["-f", "s16le", "-ar", String(ANALYSIS_RATE), "-ac", "1", "-i", raw];
  execFileSync("ffmpeg", ["-v", "error", "-y", ...input, file]);
  return file;
}

async function countDecodedSamples(file: string) {
  const decoder = createFastDecoder();
  const mono = new Float32Array(NOISE_SAMPLES * 2);
  const sink = new PcmSink(mono, new Float32Array(NOISE_SAMPLES), 0, NOISE_SAMPLES);
  sink.reset(NOISE_SAMPLES);
  try {
    const session = await decoder.openFast(file, 0, NOISE_SECONDS, sink);
    assert.ok(session);
    await session.fillTo(NOISE_SAMPLES);
    session.close();
    return sink.outIdx;
  } finally {
    await decoder.free();
  }
}

test("a FLAC keeps every sample when its audio contains bytes that look like a frame", async () => {
  const falseHeader = [0xff, 0xf8, 0xc5, 0x08, 0x7b, 0x09];
  const file = encodeNoise("false-frames", falseHeader);
  assert.ok(readFileSync(file).includes(Buffer.from(falseHeader)));
  assert.equal(await countDecodedSamples(file), NOISE_SAMPLES);
});

test("a FLAC with a missing piece keeps the audio after it", async () => {
  const file = encodeNoise("missing-piece");
  const audio = readFileSync(file);
  // Each of these leaves a cut frame that silences the decoder until it's reset.
  for (const at of [16_000, 34_000, 53_000]) {
    writeFileSync(file, Buffer.concat([audio.subarray(0, at), audio.subarray(at + 100)]));
    const decoded = await countDecodedSamples(file);
    assert.ok(decoded > NOISE_SAMPLES * 0.5, `only ${decoded} samples after a cut at ${at}`);
  }
});

test("indexBatch reuses the warm worker across full batches and flushes batched updates", async () => {
  const srcPath = encodeBeat("batch-source.flac", []);
  const ids: number[] = [];
  for (let i = 0; i < 4; i++) {
    const key = `batch-${i}`;
    const path = join(state.baseDir, `${key}.flac`);
    copyFileSync(srcPath, path);
    const artist = media.upsertLibraryArtist({ identityKey: key, name: key });
    const album = media.upsertLibraryAlbum({ identityKey: key, artistId: artist.id, title: key });
    const track = media.upsertLibraryTrack({ identityKey: key, title: key, artistName: key });
    media.linkLibraryAlbumTrack({ albumId: album.id, trackId: track.id });
    const file = media.upsertLibraryMediaFile({
      trackId: track.id,
      albumId: album.id,
      source: "readonly",
      durationMs: 24_000,
      path,
    });
    assert.ok(file);
    ids.push(file.id);
  }
  const pendingCount = () =>
    db
      .prepare<[], { c: number }>("SELECT count(*) AS c FROM audio_profiles WHERE bpm IS NULL")
      .get()?.c ?? 0;
  const before = pendingCount();
  const first = await indexBatch(2, new AbortController().signal, () => 1);
  assert.ok(first.delayMs <= 30_000);
  assert.equal(pendingCount(), before - 2);

  await indexBatch(10, new AbortController().signal, () => 1);
  assert.equal(pendingCount(), 0);
  const doneAfterSecond = db
    .prepare<[], { c: number }>(
      `SELECT count(*) AS c FROM audio_profiles WHERE bpm > 0 AND file_id IN (${ids.join(",")})`,
    )
    .get()?.c;
  assert.equal(doneAfterSecond, 4);
});
