import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import nodeFs from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterAll, test, vi } from "vite-plus/test";
import { resolveAurralDataDir } from "../../backend/config/data-dir.ts";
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

test("GET and HEAD return 503 when audio storage is disconnected", async (t) => {
  const file = path.join(dir, "disconnected.mp3");
  const unavailable = Object.assign(new Error("Transport endpoint is not connected"), {
    code: "ENOTCONN",
  });
  const stat = fs.stat.bind(fs);
  vi.spyOn(fs, "stat").mockImplementation((filePath, options) =>
    filePath === file ? Promise.reject(unavailable) : stat(filePath, options),
  );
  const server = await createMockHttpServer(async (req, res) => {
    try {
      const format = req.url === "/raw" ? "raw" : "mp4";
      if (!(await streamSubsonicAudio(req, res, file, { format, maxBitRate: 0 }))) {
        res.writeHead(404).end();
      }
    } catch {
      res.writeHead(500).end();
    }
  });
  t.onTestFinished(server.close);
  const sendStat = vi.spyOn(nodeFs, "stat");
  for (const method of ["GET", "HEAD"]) {
    sendStat.mockImplementationOnce((_file, options, callback) => {
      const done = typeof options === "function" ? options : callback;
      if (done) done(unavailable, undefined);
    });
    for (const endpoint of ["/transcode", "/raw"]) {
      const response = await fetch(server.url + endpoint, { method });
      assert.equal(response.status, 503);
      assert.equal(await response.text(), method === "GET" ? "File storage unavailable" : "");
    }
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

const transcodeCache = path.join(resolveAurralDataDir(), "transcode-cache");
const keptTranscodes = () => fs.readdir(transcodeCache).catch(() => []);

test("a transcode played to its end is kept, and seeks from the copy next time", async () => {
  const filePath = await writeFlacFixture(path.join(dir, "kept.flac"), {}, { seconds: 2 });
  const server = await createMockHttpServer((req, res) =>
    streamSubsonicAudio(req, res, filePath, { format: "mp3", maxBitRate: 128 }),
  );
  try {
    const first = await fetch(server.url);
    assert.equal(first.headers.get("content-type"), "audio/mpeg");
    const bytes = Buffer.from(await first.arrayBuffer());

    const range = await fetch(server.url, { headers: { Range: "bytes=100-299" } });
    assert.equal(range.status, 206);
    assert.equal(range.headers.get("content-type"), "audio/mpeg");
    assert.equal(range.headers.get("content-range"), `bytes 100-299/${bytes.length}`);
    assert.deepEqual(Buffer.from(await range.arrayBuffer()), bytes.subarray(100, 300));

    // A replaced file is a new version, so its old copy isn't played.
    await writeFlacFixture(filePath, {}, { seconds: 1 });
    const replaced = await fetch(server.url, { headers: { Range: "bytes=100-299" } });
    assert.equal(replaced.status, 200);
    assert.ok((await replaced.arrayBuffer()).byteLength < bytes.length);
  } finally {
    await server.close();
  }
});

test("a transcode that fails, starts partway in, or loses its listener isn't kept", async () => {
  const filePath = await writeFlacFixture(path.join(dir, "left.flac"), {}, { seconds: 600 });
  const before = await keptTranscodes();
  let timeOffset = 0;
  let served: Promise<unknown> = Promise.resolve();
  const server = await createMockHttpServer((req, res) => {
    served = streamSubsonicAudio(req, res, filePath, {
      format: "mp3",
      maxBitRate: 320,
      timeOffset,
    });
    return served;
  });
  try {
    const leaving = new AbortController();
    const response = await fetch(server.url, { signal: leaving.signal });
    await response.body!.getReader().read();
    leaving.abort();
    await served;
    assert.deepEqual(await keptTranscodes(), before);

    timeOffset = 599;
    await (await fetch(server.url)).arrayBuffer();
    assert.deepEqual(await keptTranscodes(), before);

    timeOffset = 0;
    await fs.writeFile(filePath, "invalid audio");
    for (let attempt = 0; attempt < 2; attempt += 1) {
      assert.equal((await fetch(server.url)).status, 500);
    }
    assert.deepEqual(await keptTranscodes(), before);
  } finally {
    await server.close();
  }
});
