// A Soulseek copy keeps the uploader's size and tags even when a frame inside
// it is damaged, so the only evidence is the decoder. These cases generate real
// audio with ffmpeg and damage the frame data, never the header.

import { test, afterAll } from "vite-plus/test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkAudioIntegrity } from "../../backend/services/trackMatching/audioIntegrity.ts";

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
