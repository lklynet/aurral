import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { requireFixture } from "../playlists/fixtures.ts";

const execFileAsync = promisify(execFile);
const VORBIS_COMMENT = 4;
const FFMPEG_VORBIS_NAMES = {
  album_artist: "ALBUMARTIST",
  track: "TRACKNUMBER",
  disc: "DISCNUMBER",
  comment: "DESCRIPTION",
};
const encodedTones = new Map<number, Promise<ReturnType<typeof readFlacBlocks>>>();
let fixturesWritten = 0;

function readFlacBlocks(data: NonSharedBuffer) {
  const blocks: { type: number; body: Buffer<ArrayBuffer> }[] = [];
  let offset = 4;
  for (let last = false; !last;) {
    last = (requireFixture(data[offset]) & 0x80) !== 0;
    const length = data.readUIntBE(offset + 1, 3);
    blocks.push({
      type: requireFixture(data[offset]) & 0x7f,
      body: data.subarray(offset + 4, offset + 4 + length),
    });
    offset += 4 + length;
  }
  return { blocks, frames: data.subarray(offset) };
}

function encodeTone(seconds: number) {
  if (!encodedTones.has(seconds)) {
    encodedTones.set(
      seconds,
      (async () => {
        const folder = await mkdtemp(path.join(tmpdir(), "aurral-flac-fixture-"));
        const filePath = path.join(folder, "tone.flac");
        try {
          await execFileAsync("ffmpeg", [
            "-hide_banner",
            "-loglevel",
            "error",
            "-nostdin",
            "-f",
            "lavfi",
            "-i",
            `sine=frequency=440:duration=${seconds}`,
            filePath,
          ]);
          return readFlacBlocks(await readFile(filePath));
        } finally {
          await rm(folder, { recursive: true, force: true });
        }
      })(),
    );
  }
  return encodedTones.get(seconds)!;
}

function vorbisComment(vendor: string, comments: string[]) {
  const field = (text: string) => {
    const bytes = Buffer.from(text, "utf8");
    const length = Buffer.alloc(4);
    length.writeUInt32LE(bytes.length);
    return [length, bytes];
  };
  const count = Buffer.alloc(4);
  count.writeUInt32LE(comments.length);
  return Buffer.concat([...field(vendor), count, ...comments.flatMap(field)]);
}

export function flacHeader(tags: string[]) {
  const comment = vorbisComment("", tags);
  const streamInfo = Buffer.alloc(34);
  streamInfo.writeUInt16BE(4096, 0);
  streamInfo.writeUInt16BE(4096, 2);
  streamInfo.writeUInt32BE((44100 << 12) | (1 << 9) | (15 << 4), 10);
  const header = Buffer.alloc(4);
  header[0] = 0x84;
  header.writeUIntBE(comment.length, 1, 3);
  return Buffer.concat([
    Buffer.from("fLaC"),
    Buffer.from([0, 0, 0, 34]),
    streamInfo,
    header,
    comment,
  ]);
}

export async function writeFlacFixture(
  filePath: string,
  tags: Record<string, string | number> = {},
  { seconds = 0.2 }: { seconds?: number } = {},
) {
  const { blocks, frames } = await encodeTone(seconds);
  const comments = Object.entries(tags)
    .filter(([, value]) => `${value}` !== "")
    .map(
      ([key, value]) =>
        `${Object.hasOwn(FFMPEG_VORBIS_NAMES, key) ? FFMPEG_VORBIS_NAMES[key as keyof typeof FFMPEG_VORBIS_NAMES] : key}=${value}`,
    );
  const uniqueVendor = `Aurral test fixture ${(fixturesWritten += 1)}`;
  const tagged = blocks.map((block) =>
    block.type === VORBIS_COMMENT
      ? { ...block, body: vorbisComment(uniqueVendor, comments) }
      : block,
  );
  const encoded = tagged.flatMap(({ type, body }, index) => {
    const header = Buffer.alloc(4);
    header[0] = type | (index === tagged.length - 1 ? 0x80 : 0);
    header.writeUIntBE(body.length, 1, 3);
    return [header, body];
  });
  await mkdir(path.dirname(filePath), { recursive: true });
  await writeFile(filePath, Buffer.concat([Buffer.from("fLaC"), ...encoded, frames]));
  return filePath;
}

export async function writeAudioFixture(
  filePath: string,
  {
    codec = "flac",
    input = codec === "flac" ? "sine=f=440:r=44100" : "anullsrc",
    seconds = 1,
    tags = {},
    overwrite = false,
  }: {
    codec?: "flac" | "mp3";
    input?: string;
    seconds?: number;
    tags?: Record<string, string | number>;
    overwrite?: boolean;
  } = {},
) {
  await mkdir(path.dirname(filePath), { recursive: true });
  await execFileAsync("ffmpeg", [
    "-hide_banner",
    "-loglevel",
    "error",
    ...(overwrite ? ["-y"] : []),
    "-f",
    "lavfi",
    "-i",
    input,
    "-t",
    String(seconds),
    ...(codec === "flac" ? ["-c:a", "flac"] : ["-c:a", "libmp3lame", "-b:a", "128k"]),
    ...Object.entries(tags).flatMap(([key, value]) => ["-metadata", `${key}=${value}`]),
    filePath,
  ]);
  return filePath;
}
