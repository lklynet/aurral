import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "vite-plus/test";
import { parseFile } from "../../backend/services/musicMetadata.ts";

const id3v2Frame = (id: string, value: string) => {
  const body = Buffer.concat([Buffer.from([0]), Buffer.from(value, "latin1")]);
  const header = Buffer.alloc(10);
  header.write(id, 0, "latin1");
  header.writeUInt32BE(body.length, 4);
  return Buffer.concat([header, body]);
};

const syncsafe = (n: number) =>
  Buffer.from([(n >> 21) & 0x7f, (n >> 14) & 0x7f, (n >> 7) & 0x7f, n & 0x7f]);

// An MP3 with ID3v2 tags whose APEv2 header sits right before the ID3v1
// trailer with no items or footer, as in issue #2425.
const mp3WithBrokenApeHeader = () => {
  const frames = Buffer.concat([
    id3v2Frame("TPE1", "FamicomBit"),
    id3v2Frame("TALB", "Nine"),
    id3v2Frame("TIT2", "Shadow of the Ninja - Ending"),
  ]);
  const id3v2 = Buffer.concat([
    Buffer.from("ID3"),
    Buffer.from([3, 0, 0]),
    syncsafe(frames.length),
    frames,
  ]);
  const mpegFrame = Buffer.alloc(417);
  mpegFrame.set([0xff, 0xfb, 0x90, 0x64]);
  const audio = Buffer.concat(Array.from({ length: 40 }, () => mpegFrame));
  const ape = Buffer.alloc(32);
  ape.write("APETAGEX", 0, "latin1");
  ape.writeUInt32LE(2000, 8);
  ape.writeUInt32LE(500, 12);
  ape.writeUInt32LE(7, 16);
  ape.writeUInt32LE(0xa0000000, 20);
  const id3v1 = Buffer.alloc(128);
  id3v1.write("TAG", 0, "latin1");
  return Buffer.concat([id3v2, audio, ape, id3v1]);
};

test("a malformed APEv2 header at the end of an MP3 does not hide its ID3v2 tags (issue #2425)", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "aurral-ape-"));
  try {
    const filePath = path.join(dir, "track.mp3");
    writeFileSync(filePath, mp3WithBrokenApeHeader());
    const metadata = await parseFile(filePath, { skipCovers: true, duration: false });
    assert.equal(metadata.common.artist, "FamicomBit");
    assert.equal(metadata.common.album, "Nine");
    assert.equal(metadata.common.title, "Shadow of the Ninja - Ending");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a file that cannot be read still fails with its original error", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "aurral-ape-"));
  try {
    await assert.rejects(parseFile(path.join(dir, "missing.mp3"), { skipCovers: true }), {
      code: "ENOENT",
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
