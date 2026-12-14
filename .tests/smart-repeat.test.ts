import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { writeFile } from "node:fs/promises";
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

test("a long track keeps absolute four-beat joins and shares its cached analysis until replaced", async () => {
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
  const jump = plan.jumps.at(-1);
  assert.ok(jump && jump.enter >= 720 && jump.exit - jump.enter >= 24);
  assert.ok(
    Math.abs((jump.exit - jump.enter) / 4 - Math.round((jump.exit - jump.enter) / 4)) < 0.01,
  );
  assert.ok(plan.jumps.some((j) => j.exit < 755 && j.enter > j.exit));
  assert.ok(plan.jumps.every((j) => j.enter <= jump.exit - 24));
  assert.deepEqual(concurrent, plan);
  assert.deepEqual(await smartRepeatPlan(path), plan);
  assert.equal(analyze.mock.calls.length, 1);

  await writeFile(path, "broken");
  await assert.rejects(smartRepeatPlan(path));
  await assert.rejects(smartRepeatPlan(path));
  assert.equal(analyze.mock.calls.length, 3);

  execFileSync("ffmpeg", ["-v", "error", "-y", "-f", "lavfi", "-i", "anullsrc=d=60", path]);
  assert.equal(await smartRepeatPlan(path), null);
  assert.equal(await smartRepeatPlan(path), null);
  assert.equal(analyze.mock.calls.length, 4);
});

test("a changing tempo can return to an earlier groove at nearly the same speed", async () => {
  const path = join(state.baseDir, "shifting.wav");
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
  const plan = await analysis.analyzeSmartRepeatFile(path);
  assert.ok(plan);
  assert.ok(Math.abs(plan.overlap - 240 / 175) < 0.02);
  const faster = 0.25 + (80 * 60) / 174;
  const slower = faster + (80 * 60) / 187;
  assert.ok(plan.jumps.some((jump) => jump.exit > slower && jump.enter < faster));
  assert.ok(plan.jumps.some((jump) => jump.exit < faster && jump.enter > slower));
  for (const { exit, enter } of plan.jumps) {
    const middle = (time: number) => time > faster + 1 && time < slower - 1;
    assert.equal(middle(exit), middle(enter));
  }
});
