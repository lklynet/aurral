import { createReadStream, createWriteStream } from "node:fs";
import { stat } from "node:fs/promises";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import zlib from "node:zlib";
import { makeZip, predictLength } from "client-zip";
import { type Entry, openPromise } from "yauzl";

const DEFLATED = 8;
const FIRST_ZIP_DATE = new Date(1980, 0, 1);

type ZipPlan = Awaited<ReturnType<typeof planZip>>;

export async function planZip(files: { name: string; path: string }[]) {
  const entries = [];
  for (const { name, path } of files) {
    const { size, mtime } = await stat(path);
    const lastModified = mtime < FIRST_ZIP_DATE ? FIRST_ZIP_DATE : mtime;
    entries.push({ name, path, size, lastModified, mode: 0o644 });
  }
  return { entries, totalSize: Number(predictLength(entries)) };
}

async function* fileContents(path: string, size: number, signal: AbortSignal) {
  let read = 0;
  for await (const chunk of createReadStream(path, { signal })) {
    if (!Buffer.isBuffer(chunk)) continue;
    read += chunk.length;
    if (read > size) break;
    yield chunk;
  }
  if (read !== size) throw new Error(`File changed while zipping: ${path}`);
}

export function zipStream({ entries }: ZipPlan) {
  // client-zip leaves the current file open when a download is cancelled.
  const closed = new AbortController();
  const files = entries.map(({ path, ...entry }) => ({
    ...entry,
    input: fileContents(path, entry.size, closed.signal),
  }));
  return Readable.from(makeZip(files), { objectMode: false }).once("close", () => closed.abort());
}

export class ZipFormatError extends Error {}

export type ZipFileEntry = Awaited<ReturnType<typeof readZipEntries>>[number];

function asZipError(error: unknown, message: string) {
  const code = error instanceof Error && "code" in error ? String(error.code) : "Z_";
  return code.startsWith("Z_") ? new ZipFormatError(message) : error;
}

async function openZip(file: string) {
  try {
    // Raw names let each caller decide what to do with an unsafe path.
    return await openPromise(file, { autoClose: false, decodeStrings: false });
  } catch (error) {
    throw asZipError(error, "The file is not a zip file.");
  }
}

export async function readZipEntries(file: string) {
  const zip = await openZip(file);
  try {
    const entries: { name: string; size: number; source: Entry }[] = [];
    for await (const source of zip.eachEntry()) {
      const name = source.fileNameRaw.toString("utf8");
      entries.push({ name, size: source.uncompressedSize, source });
    }
    return entries;
  } catch (error) {
    throw asZipError(error, "The zip file is damaged.");
  } finally {
    zip.close();
  }
}

export async function extractZipEntry(
  file: string,
  { name, source }: ZipFileEntry,
  target: string,
  { allowDeflate = false } = {},
) {
  if (source.compressionMethod !== 0 && !(allowDeflate && source.compressionMethod === DEFLATED))
    throw new ZipFormatError(`${name} is compressed. Only uncompressed zip files are supported.`);
  let crc = 0;
  const checksum = new Transform({
    transform(chunk: Buffer, _encoding, done) {
      crc = zlib.crc32(chunk, crc);
      done(null, chunk);
    },
  });
  const zip = await openZip(file);
  try {
    await pipeline(await zip.openReadStreamPromise(source), checksum, createWriteStream(target));
  } catch (error) {
    throw asZipError(error, `${name} is damaged.`);
  } finally {
    zip.close();
  }
  if (crc !== source.crc32) throw new ZipFormatError(`${name} is damaged.`);
}
