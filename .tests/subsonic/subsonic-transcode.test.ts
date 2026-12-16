import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterAll, test } from "vite-plus/test";
import { flacCopy } from "../../backend/services/flacCache.ts";
import { playbackSignal } from "../../backend/services/playbackActivity.ts";
import { streamSubsonicAudio } from "../../backend/services/subsonicTranscodeService.ts";
import { createMockHttpServer } from "../helpers/backendTestHarness.ts";
import { writeFlacFixture } from "../helpers/flacFixture.ts";

const dir = await fs.mkdtemp(path.join(os.tmpdir(), "aurral-transcode-"));

afterAll(() => fs.rm(dir, { recursive: true, force: true }));

async function alacFile(name: string) {
  const filePath = path.join(dir, name);
  await promisify(execFile)("ffmpeg", [
    ...["-hide_banner", "-loglevel", "error", "-nostdin", "-y"],
    ...["-f", "lavfi", "-i", "sine=frequency=440:duration=2", "-c:a", "alac", filePath],
  ]);
  return filePath;
}

async function audioHashes(filePath: string) {
  const md5 = (args: string[]) =>
    promisify(execFile)("ffmpeg", ["-v", "error", "-i", filePath, "-map", "0:a", ...args]).then(
      ({ stdout }) => stdout,
    );
  return {
    frames: await md5(["-c:a", "copy", "-f", "md5", "-"]),
    pcm: await md5(["-f", "md5", "-"]),
  };
}

test("only sending audio pauses analysis, not loudness checks or unsatisfied ranges", async () => {
  const filePath = await writeFlacFixture(path.join(dir, "playback.flac"), {}, { seconds: 2 });
  const server = await createMockHttpServer((req, res) =>
    streamSubsonicAudio(req, res, filePath, { format: "raw", maxBitRate: 0 }),
  );
  try {
    const head = await fetch(server.url, { method: "HEAD" });
    assert.equal(head.status, 200);
    assert.equal(playbackSignal().aborted, false);
    const invalid = await fetch(server.url, { headers: { Range: "bytes=99999999-" } });
    assert.equal(invalid.status, 416);
    assert.equal(playbackSignal().aborted, false);
    const audio = await fetch(server.url, { headers: { Range: "bytes=0-8191" } });
    assert.equal(audio.status, 206);
    await audio.arrayBuffer();
    assert.equal(playbackSignal().aborted, true);
  } finally {
    await server.close();
  }
});

test("an Opus file under the bitrate limit streams as is", async () => {
  const filePath = path.join(dir, "track.opus");
  await promisify(execFile)("ffmpeg", [
    ...["-hide_banner", "-loglevel", "error", "-nostdin", "-y"],
    ...["-f", "lavfi", "-i", "anoisesrc=sample_rate=48000:duration=2:seed=1"],
    ...["-c:a", "libopus", "-b:a", "96k", "-page_duration", "20000", filePath],
  ]);
  const server = await createMockHttpServer((req, res) =>
    streamSubsonicAudio(req, res, filePath, { format: "", maxBitRate: 320 }),
  );
  try {
    const response = await fetch(server.url);
    assert.equal(response.headers.get("content-type"), "audio/ogg");
    assert.ok(Buffer.from(await response.arrayBuffer()).equals(await fs.readFile(filePath)));
  } finally {
    await server.close();
  }
});

test("format=flac serves an ALAC file as FLAC with byte ranges", async () => {
  const filePath = await alacFile("alac.m4a");
  const server = await createMockHttpServer((req, res) =>
    streamSubsonicAudio(req, res, filePath, { format: "flac", maxBitRate: 0 }),
  );
  try {
    const whole = await fetch(server.url);
    assert.equal(whole.headers.get("content-type"), "audio/flac");
    const bytes = Buffer.from(await whole.arrayBuffer());
    assert.equal(bytes.subarray(0, 4).toString(), "fLaC");

    const range = await fetch(server.url, {
      headers: { Range: "bytes=100-199", "If-Range": whole.headers.get("etag") ?? "" },
    });
    assert.equal(range.status, 206);
    assert.equal(range.headers.get("content-range"), `bytes 100-199/${bytes.length}`);
    assert.ok(Buffer.from(await range.arrayBuffer()).equals(bytes.subarray(100, 200)));
  } finally {
    await server.close();
  }
});

test("format=mp4 copies a FLAC file's audio unchanged into MP4 with byte ranges", async () => {
  const filePath = await writeFlacFixture(path.join(dir, "track.flac"), {}, { seconds: 2 });
  const server = await createMockHttpServer((req, res) =>
    streamSubsonicAudio(req, res, filePath, { format: "mp4", maxBitRate: 0 }),
  );
  try {
    const whole = await fetch(server.url);
    assert.equal(whole.headers.get("content-type"), "audio/mp4");
    const bytes = Buffer.from(await whole.arrayBuffer());
    assert.equal(whole.headers.get("content-length"), String(bytes.length));
    assert.ok(bytes.indexOf("moov") < bytes.indexOf("mdat"));

    const range = await fetch(server.url, { headers: { Range: "bytes=100-199" } });
    assert.equal(range.status, 206);
    assert.ok(Buffer.from(await range.arrayBuffer()).equals(bytes.subarray(100, 200)));

    const copy = path.join(dir, "track.mp4");
    await fs.writeFile(copy, bytes);
    assert.deepEqual(await audioHashes(copy), await audioHashes(filePath));
  } finally {
    await server.close();
  }
});

test("format=mp4 sends a file that is not FLAC as is", async () => {
  const filePath = await alacFile("as-is.m4a");
  const server = await createMockHttpServer((req, res) =>
    streamSubsonicAudio(req, res, filePath, { format: "mp4", maxBitRate: 0 }),
  );
  try {
    const response = await fetch(server.url);
    assert.ok(Buffer.from(await response.arrayBuffer()).equals(await fs.readFile(filePath)));
  } finally {
    await server.close();
  }
});

test("format=fmp4 copies FLAC, MP3 and AAC audio unchanged into fragmented MP4 with byte ranges", async () => {
  const flac = await writeFlacFixture(path.join(dir, "fragment.flac"), {}, { seconds: 2 });
  const encode = async (name: string, ...args: string[]) => {
    const filePath = path.join(dir, name);
    await promisify(execFile)("ffmpeg", [
      ...["-hide_banner", "-loglevel", "error", "-nostdin", "-y", "-i", flac, ...args, filePath],
    ]);
    return filePath;
  };
  const sources = [
    flac,
    await encode("fragment.mp3", "-c:a", "libmp3lame"),
    await encode("fragment.m4a", "-c:a", "aac", "-f", "ipod"),
  ];
  for (const filePath of sources) {
    const server = await createMockHttpServer((req, res) =>
      streamSubsonicAudio(req, res, filePath, { format: "fmp4", maxBitRate: 0 }),
    );
    try {
      const whole = await fetch(server.url);
      assert.equal(whole.headers.get("content-type"), "audio/mp4");
      const bytes = Buffer.from(await whole.arrayBuffer());
      assert.equal(whole.headers.get("content-length"), String(bytes.length));
      assert.ok(bytes.indexOf("moov") < bytes.indexOf("moof"), path.basename(filePath));
      assert.ok(bytes.lastIndexOf("mfra") > bytes.lastIndexOf("mdat"), path.basename(filePath));

      const range = await fetch(server.url, { headers: { Range: "bytes=100-199" } });
      assert.equal(range.status, 206);
      assert.ok(Buffer.from(await range.arrayBuffer()).equals(bytes.subarray(100, 200)));

      const copy = path.join(dir, `copy-${path.basename(filePath)}.mp4`);
      await fs.writeFile(copy, bytes);
      assert.equal((await audioHashes(copy)).frames, (await audioHashes(filePath)).frames);
    } finally {
      await server.close();
    }
  }
});

test("format=fmp4 sends a file it can't fragment as is", async () => {
  const filePath = path.join(dir, "fragment.opus");
  await promisify(execFile)("ffmpeg", [
    ...["-hide_banner", "-loglevel", "error", "-nostdin", "-y"],
    ...["-f", "lavfi", "-i", "sine=frequency=440:duration=1", "-c:a", "libopus", filePath],
  ]);
  const server = await createMockHttpServer((req, res) =>
    streamSubsonicAudio(req, res, filePath, { format: "fmp4", maxBitRate: 0 }),
  );
  try {
    const response = await fetch(server.url);
    assert.ok(Buffer.from(await response.arrayBuffer()).equals(await fs.readFile(filePath)));
  } finally {
    await server.close();
  }
});

test("concurrent requests for one file share a single FLAC conversion", async () => {
  const source = await alacFile("concurrent.m4a");
  const copies = await Promise.all([flacCopy(source, "flac"), flacCopy(source, "flac")]);
  assert.equal(copies[0], copies[1]);
  assert.equal((await fs.readFile(copies[0])).subarray(0, 4).toString(), "fLaC");
});

test("the FLAC cache drops the least recently used copies past its limit", async () => {
  const older = await flacCopy(await alacFile("older.m4a"), "flac");
  const newer = await flacCopy(await alacFile("newer.m4a"), "flac", 1);
  await assert.rejects(fs.stat(older));
  assert.ok((await fs.stat(newer)).isFile());
});
