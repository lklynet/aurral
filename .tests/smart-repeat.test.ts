import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { appendFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterAll, test, vi } from "vite-plus/test";
import * as analysis from "../backend/services/smartRepeatAnalysis.ts";
import { sampleRate } from "../backend/services/smartRepeatAnalysis.ts";
import { cleanupIsolatedState, setupIsolatedBackend } from "./helpers/backendTestHarness.ts";

const [state, { smartRepeatPlan }] = await setupIsolatedBackend(
  "smart-repeat",
  () => import("../backend/services/smartRepeat.ts"),
);
afterAll(() => cleanupIsolatedState(state));

function writeSong(path: string, samples: Float32Array, delayMs = 0) {
  execFileSync(
    "ffmpeg",
    [
      "-v",
      "error",
      "-f",
      "f32le",
      "-ar",
      String(sampleRate),
      "-ac",
      "1",
      "-i",
      "pipe:0",
      "-af",
      `adelay=${delayMs}`,
      path,
    ],
    { input: Buffer.from(samples.buffer) },
  );
}

test("a long track keeps absolute beat times and shares its cached analysis until replaced", async () => {
  const path = join(state.baseDir, "song.wav");
  const samples = new Float32Array(97 * sampleRate);
  for (let beat = 0; beat < 192; beat++) {
    const start = sampleRate * (0.25 + beat * 0.5);
    const note = beat % 8 < 4 ? 220 : 330;
    for (let j = 0; j < sampleRate * 0.4; j++) {
      const t = j / sampleRate;
      samples[start + j] =
        Math.sin(2 * Math.PI * note * t) * Math.exp(-4 * t) +
        Math.sin(2 * Math.PI * 62 * t) * Math.exp(-30 * t);
    }
  }
  writeSong(path, samples, 720_000);
  const analyze = vi.spyOn(analysis, "analyzeSmartRepeatFile");
  const [plan, concurrent] = await Promise.all([smartRepeatPlan(path), smartRepeatPlan(path)]);
  assert.ok(plan);
  assert.ok(Math.abs(plan.overlap - 2) < 0.01);
  const jump = plan.jumps.find((j) => j.exit === plan.lastBranch);
  assert.ok(jump && jump.enter >= 720 && jump.exit > jump.enter);
  assert.ok(
    Math.abs((jump.exit - jump.enter) / 4 - Math.round((jump.exit - jump.enter) / 4)) < 0.01,
  );
  assert.ok(plan.jumps.some((j) => j.exit < 755 && j.enter > j.exit));
  assert.ok(plan.beats?.includes(jump.enter));
  assert.deepEqual(concurrent, plan);
  assert.deepEqual(await smartRepeatPlan(path), plan);
  assert.equal(analyze.mock.calls.length, 1);

  await writeFile(path, "broken");
  assert.equal(await smartRepeatPlan(path), null);
  assert.equal(await smartRepeatPlan(path), null);
  assert.equal(analyze.mock.calls.length, 3);

  execFileSync("ffmpeg", ["-v", "error", "-y", "-f", "lavfi", "-i", "anullsrc=d=60", path]);
  assert.equal(await smartRepeatPlan(path), null);
  assert.equal(await smartRepeatPlan(path), null);
  assert.equal(analyze.mock.calls.length, 4);
});

test("a FLAC with a trailing ID3v1 tag can return to an earlier groove at nearly the same speed", async () => {
  const path = join(state.baseDir, "shifting.flac");
  const samples = new Float32Array(82 * sampleRate);
  let time = 0.25;
  for (const bpm of [174, 187, 175]) {
    for (let i = 0; i < 80; i++) {
      const start = Math.round(time * sampleRate);
      const pitch = i % 4 < 2 ? 220 : 330;
      for (let j = 0; j < sampleRate * 0.3; j++) {
        const t = j / sampleRate;
        samples[start + j] = Math.sin(2 * Math.PI * pitch * t) * Math.exp(-6 * t);
      }
      time += 60 / bpm;
    }
  }
  writeSong(path, samples);
  const tag = Buffer.alloc(128);
  tag.write("TAG");
  await appendFile(path, tag);
  const plan = (await analysis.analyzeSmartRepeatFile(path))?.plan;
  assert.ok(plan);
  assert.ok(Math.abs(plan.overlap - 240 / 175) < 0.02);
  assert.ok(plan.beats && plan.beats.length > 220);
  const interval = (time: number) => {
    const beats = plan.beats?.filter((start) => start >= time && start < time + 10) ?? [];
    return ((beats.at(-1) ?? 0) - (beats[0] ?? 0)) / (beats.length - 1);
  };
  assert.ok(Math.abs(interval(5) - 60 / 174) < 0.002);
  assert.ok(Math.abs(interval(32) - 60 / 187) < 0.002);
  assert.ok(Math.abs(interval(61) - 60 / 175) < 0.002);
  assert.ok(plan.jumps.some((j) => j.exit > 56 && j.enter < 27));
});
