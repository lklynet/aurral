import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterAll, test } from "vite-plus/test";
import { gaplessInfo } from "../backend/services/gaplessInfo.ts";

// Not a multiple of any codec's frame size, so trimming has to be exact.
const SAMPLES = 50_001;
const dir = await fs.mkdtemp(path.join(os.tmpdir(), "aurral-gapless-"));
const source = path.join(dir, "source.wav");

afterAll(() => fs.rm(dir, { recursive: true, force: true }));

const ffmpeg = (...args: string[]) =>
  promisify(execFile)("ffmpeg", ["-hide_banner", "-loglevel", "error", "-nostdin", "-y", ...args]);

await ffmpeg(
  ...["-f", "lavfi", "-i", "anoisesrc=sample_rate=44100:duration=2:seed=3"],
  ...["-af", `atrim=end_sample=${SAMPLES}`, "-ac", "2", source],
);

async function encode(name: string, ...args: string[]) {
  const filePath = path.join(dir, name);
  await ffmpeg("-i", source, ...args, filePath);
  return filePath;
}

const box = (type: string, ...parts: Buffer[]) => {
  const body = Buffer.concat(parts);
  const header = Buffer.alloc(8);
  header.writeUInt32BE(8 + body.length);
  header.write(type, 4, "latin1");
  return Buffer.concat([header, body]);
};
const fullBox = (type: string, ...parts: Buffer[]) => box(type, Buffer.alloc(4), ...parts);

// Swaps the edit list for an iTunSMPB atom, the way older iTunes files carry priming.
// ffmpeg writes moov after mdat for -f ipod, so growing moov moves no sample data.
async function withITunSMPB(filePath: string, delay: number, padding: number, samples: number) {
  const bytes = await fs.readFile(filePath);
  const moov = bytes.indexOf("moov") - 4;
  assert.ok(moov > bytes.indexOf("mdat"), "moov must follow mdat");
  bytes.write("free", bytes.indexOf("edts", moov), "latin1");
  const hex = (value: number, width: number) =>
    value.toString(16).toUpperCase().padStart(width, "0");
  const text = ` 00000000 ${hex(delay, 8)} ${hex(padding, 8)} ${hex(samples, 16)} 00000000`;
  const item = box(
    "----",
    fullBox("mean", Buffer.from("com.apple.iTunes")),
    fullBox("name", Buffer.from("iTunSMPB")),
    box("data", Buffer.from([0, 0, 0, 1, 0, 0, 0, 0]), Buffer.from(text)),
  );
  const ilst = bytes.indexOf("ilst", moov) - 4;
  const ilstEnd = ilst + bytes.readUInt32BE(ilst);
  for (const type of ["moov", "udta", "meta", "ilst"]) {
    const at = type === "moov" ? moov : bytes.indexOf(type, moov) - 4;
    bytes.writeUInt32BE(bytes.readUInt32BE(at) + item.length, at);
  }
  const patched = path.join(dir, `smpb-${path.basename(filePath)}`);
  await fs.writeFile(
    patched,
    Buffer.concat([bytes.subarray(0, ilstEnd), item, bytes.subarray(ilstEnd)]),
  );
  return patched;
}

test("an MP3 with a LAME tag reports encoder and decoder delay and its exact length", async () => {
  const filePath = await encode("track.mp3", "-c:a", "libmp3lame", "-b:a", "128k");
  assert.deepEqual(await gaplessInfo(filePath), {
    codec: "mp3",
    sampleRate: 44100,
    delay: 576 + 529,
    samples: SAMPLES,
  });
});

test("an AAC file reports the priming from its edit list", async () => {
  const filePath = await encode("track.m4a", "-c:a", "aac", "-b:a", "128k", "-f", "ipod");
  assert.deepEqual(await gaplessInfo(filePath), {
    codec: "mp4a.40.2",
    sampleRate: 44100,
    delay: 1024,
    samples: SAMPLES,
  });
});

test("an AAC file above 65535 Hz reports its real sample rate", async () => {
  const filePath = await encode("hires.m4a", "-ar", "96000", "-c:a", "aac", "-f", "ipod");
  const info = await gaplessInfo(filePath);
  assert.equal(info?.sampleRate, 96000);
  assert.equal(info?.delay, 1024);
});

test("an AAC file without an edit list falls back to iTunSMPB", async () => {
  const filePath = await withITunSMPB(
    await encode("itunes.m4a", "-c:a", "aac", "-f", "ipod"),
    2112,
    450,
    SAMPLES,
  );
  assert.deepEqual(await gaplessInfo(filePath), {
    codec: "mp4a.40.2",
    sampleRate: 44100,
    delay: 2112,
    samples: SAMPLES,
  });
});

test("FLAC and ALAC have no delay", async () => {
  const flac = await encode("track.flac", "-c:a", "flac");
  const alac = await encode("alac.m4a", "-c:a", "alac", "-f", "ipod");
  for (const [filePath, codec] of [
    [flac, "fLaC"],
    [alac, "alac"],
  ] as const) {
    assert.deepEqual(await gaplessInfo(filePath), {
      codec,
      sampleRate: 44100,
      delay: 0,
      samples: SAMPLES,
    });
  }
});

test("a file Aurral can't place exactly reports nothing", async () => {
  const opus = await encode("track.opus", "-c:a", "libopus");
  const noTag = await encode("bare.mp3", "-c:a", "libmp3lame", "-write_xing", "0");
  const fragmented = await encode(
    "fragmented.mp4",
    ...["-c:a", "aac", "-movflags", "frag_keyframe+empty_moov+default_base_moof", "-f", "mp4"],
  );
  const aacWithoutPriming = path.join(dir, "no-priming.m4a");
  const bytes = await fs.readFile(await encode("priming.m4a", "-c:a", "aac", "-f", "ipod"));
  bytes.write("free", bytes.indexOf("edts"), "latin1");
  await fs.writeFile(aacWithoutPriming, bytes);
  const garbage = path.join(dir, "garbage.flac");
  await fs.writeFile(garbage, "fLaC but not really");
  for (const filePath of [
    opus,
    noTag,
    fragmented,
    aacWithoutPriming,
    garbage,
    path.join(dir, "missing.mp3"),
  ]) {
    assert.equal(await gaplessInfo(filePath), null, path.basename(filePath));
  }
});

test("a changed file is read again", async () => {
  const filePath = path.join(dir, "changing.flac");
  await fs.copyFile(await encode("first.flac", "-c:a", "flac"), filePath);
  assert.equal((await gaplessInfo(filePath))?.samples, SAMPLES);
  await ffmpeg("-i", source, "-af", "atrim=end_sample=1000", "-c:a", "flac", filePath);
  assert.equal((await gaplessInfo(filePath))?.samples, 1000);
});
