import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterAll, test, vi } from "vite-plus/test";
import * as analysis from "../backend/services/smartRepeatAnalysis.ts";
import { sampleRate } from "../lib/musicAnalysis.ts";
import { cleanupIsolatedState, setupIsolatedBackend } from "./helpers/backendTestHarness.ts";

const [state, { smartRepeatPlan }] = await setupIsolatedBackend(
  "smart-repeat",
  () => import("../backend/services/smartRepeat.ts"),
);
afterAll(() => cleanupIsolatedState(state));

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
      "adelay=720000",
      path,
    ],
    { input: Buffer.from(samples.buffer) },
  );
  const analyze = vi.spyOn(analysis, "analyzeSmartRepeatFile");
  const [plan, concurrent] = await Promise.all([smartRepeatPlan(path), smartRepeatPlan(path)]);
  assert.ok(plan);
  assert.ok(Math.abs(plan.overlap - 2) < 0.01);
  const jump = plan.jumps.at(-1);
  assert.ok(jump && jump.enter >= 720 && jump.exit - jump.enter >= 24);
  assert.ok(
    Math.abs((jump.exit - jump.enter) / 4 - Math.round((jump.exit - jump.enter) / 4)) < 0.01,
  );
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
