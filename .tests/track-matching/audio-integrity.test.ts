// A Soulseek copy keeps the uploader's size and tags even when a frame inside
// it is damaged, so the only evidence is the decoder. These cases generate real
// audio with ffmpeg and damage the frame data, never the header.

import { test, afterAll } from "vite-plus/test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  checkAudioIntegrity,
  classifyDecodeRun,
  isCleanSplitDecode,
  type DecodeRun,
} from "../../backend/services/trackMatching/audioIntegrity.ts";

const hasFfmpeg = (() => {
  try {
    execFileSync("ffmpeg", ["-version"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
})();

const fixtureDir = hasFfmpeg ? mkdtempSync(join(tmpdir(), "aurral-audio-integrity-")) : null;
afterAll(() => {
  if (fixtureDir) rmSync(fixtureDir, { recursive: true, force: true });
});

function makeFlac(fileName: string) {
  assert.ok(fixtureDir);
  const filePath = join(fixtureDir, fileName);
  execFileSync(
    "ffmpeg",
    [
      "-y",
      "-f",
      "lavfi",
      "-i",
      "anoisesrc=d=5:c=pink:r=44100",
      "-ac",
      "2",
      "-c:a",
      "flac",
      filePath,
    ],
    { stdio: "ignore" },
  );
  return filePath;
}

// Frame data starts after the tag and STREAMINFO, so damaging the middle of the
// file leaves a readable container with a frame the decoder cannot accept.
function damageFrames(filePath: string) {
  const bytes = readFileSync(filePath);
  const start = Math.floor(bytes.length / 2);
  for (let index = start; index < start + 1024 && index < bytes.length; index += 1) {
    bytes[index] = (bytes[index] ?? 0) ^ 0xff;
  }
  writeFileSync(filePath, bytes);
}

test(
  "a download that decodes cleanly passes the integrity check",
  { skip: !hasFfmpeg },
  async () => {
    const filePath = makeFlac("clean.flac");

    const result = await checkAudioIntegrity(filePath);

    assert.equal(result.status, "clean");
  },
);

test("a download with a damaged frame is reported as corrupt", { skip: !hasFfmpeg }, async () => {
  const filePath = makeFlac("damaged.flac");
  damageFrames(filePath);

  const result = await checkAudioIntegrity(filePath);

  assert.equal(result.status, "corrupt");
  assert.ok(result.status === "corrupt" && result.reason.length > 0);
});

for (const durationSec of [5, 100]) {
  test(
    `a ${durationSec}-second download cut off halfway is reported as corrupt`,
    { skip: !hasFfmpeg },
    async () => {
      assert.ok(fixtureDir);
      const whole = join(fixtureDir, `whole-${durationSec}.mp3`);
      const source = `sine=440:duration=${durationSec}`;
      execFileSync("ffmpeg", ["-y", "-f", "lavfi", "-i", source, whole], { stdio: "ignore" });
      const bytes = readFileSync(whole);
      const cutOff = join(fixtureDir, `cut-off-${durationSec}.mp3`);
      writeFileSync(cutOff, bytes.subarray(0, Math.floor(bytes.length / 2)));

      const options = { durationMs: durationSec * 1000 };
      assert.equal((await checkAudioIntegrity(whole, options)).status, "clean");
      const result = await checkAudioIntegrity(cutOff, options);

      assert.equal(result.status, "corrupt");
      assert.match(result.status === "corrupt" ? result.reason : "", /^the audio stops after/);
    },
  );
}

test("a decoder that never read the file is not evidence of damage", () => {
  const run = (overrides: Partial<DecodeRun> = {}): DecodeRun => ({
    code: 0,
    stderr: "",
    decodedUs: 0,
    unavailable: false,
    timedOut: false,
    ...overrides,
  });

  // A folder that times out, a wrapper on PATH, and a path that vanished all
  // end without any stream time: the file is left exactly as it was.
  assert.equal(
    classifyDecodeRun(run({ code: 1, stderr: "Connection timed out" })).status,
    "unchecked",
  );
  assert.equal(
    classifyDecodeRun(
      run({ code: 127, stderr: "[in#0 @ 0x1] Error opening input: No such file or directory" }),
    ).status,
    "unchecked",
  );

  // The decoder reached the audio and still complained: that is the damage.
  const corrupt = classifyDecodeRun(
    run({ decodedUs: 537143, stderr: "[flac @ 0x1] CRC error at PTS 64512" }),
  );
  assert.equal(corrupt.status, "corrupt");
  assert.match(corrupt.status === "corrupt" ? corrupt.reason : "", /CRC error/);

  assert.equal(classifyDecodeRun(run({ decodedUs: 2000000 })).status, "clean");
  assert.equal(classifyDecodeRun(run({ unavailable: true })).status, "unchecked");
  assert.equal(classifyDecodeRun(run({ timedOut: true })).status, "unchecked");

  // A silent decoder that failed, was killed or read no audio never vouched for the file.
  for (const silent of [{}, { code: 1, decodedUs: 100_000 }, { code: null, decodedUs: 100_000 }]) {
    assert.equal(classifyDecodeRun(run(silent), 200_000).status, "unchecked");
  }
});

test("split decode accepts only clean overlapping halves that cover the full duration", () => {
  const run = (overrides: Partial<DecodeRun> = {}): DecodeRun => ({
    code: 0,
    stderr: "",
    decodedUs: 62_000_000,
    unavailable: false,
    timedOut: false,
    ...overrides,
  });

  assert.equal(isCleanSplitDecode(run(), run(), 120_000), true);
  assert.equal(isCleanSplitDecode(run({ decodedUs: 58_000_000 }), run(), 120_000), false);
  assert.equal(isCleanSplitDecode(run(), run({ decodedUs: 55_000_000 }), 120_000), false);
  assert.equal(isCleanSplitDecode(run(), run({ stderr: "CRC error" }), 120_000), false);
  assert.equal(isCleanSplitDecode(run({ code: 1 }), run(), 120_000), false);
  assert.equal(isCleanSplitDecode(run({ timedOut: true }), run(), 120_000), false);
});

test(
  "parallel split decode passes clean long M4A and catches damage at start, midpoint, and end",
  { skip: !hasFfmpeg },
  async () => {
    assert.ok(fixtureDir);
    const seed = join(fixtureDir, "split-seed.m4a");
    execFileSync(
      "ffmpeg",
      [
        "-y",
        "-f",
        "lavfi",
        "-i",
        "anoisesrc=d=5:c=pink:r=44100:seed=77",
        "-ac",
        "2",
        "-c:a",
        "aac",
        "-b:a",
        "128k",
        seed,
      ],
      { stdio: "ignore" },
    );
    const clean = join(fixtureDir, "split-clean.m4a");
    execFileSync(
      "ffmpeg",
      ["-y", "-stream_loop", "19", "-i", seed, "-c", "copy", "-movflags", "+faststart", clean],
      { stdio: "ignore" },
    );

    assert.equal((await checkAudioIntegrity(clean, { durationMs: 100_000 })).status, "clean");

    const sourceBytes = readFileSync(clean);
    for (const [label, fraction] of [
      ["start", 0.08],
      ["midpoint", 0.5],
      ["end", 0.92],
    ] as const) {
      const damaged = join(fixtureDir, `split-damaged-${label}.m4a`);
      const bytes = Buffer.from(sourceBytes);
      const offset = Math.floor(bytes.length * fraction);
      for (let index = offset; index < offset + 2048 && index < bytes.length; index += 1) {
        bytes[index] = (bytes[index] ?? 0) ^ 0xff;
      }
      writeFileSync(damaged, bytes);
      const outcome = await checkAudioIntegrity(damaged, { durationMs: 100_000 });
      assert.equal(outcome.status, "corrupt", `expected ${label} damage to fail`);
    }
  },
);
