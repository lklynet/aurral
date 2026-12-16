import { spawn } from "node:child_process";
import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import { create as contentDisposition } from "content-disposition";
import * as v from "valibot";
import { sendAudioFile } from "./audioFileStream.ts";
import { selectCanonicalFile } from "./canonicalFileSelector.ts";
import { parseFriendMediaPath } from "./friendLibraries/friendLibraryStore.ts";
import {
  getLibraryAlbumIdsByReference,
  getLibraryForAlbumReferences,
  getLibraryTrack,
} from "./libraryQueryService.ts";
import { parseFile } from "./musicMetadata.ts";
import {
  buildFfmpegPlan,
  shouldStreamRawForBitrate,
  streamBitRate,
} from "./subsonicTranscodeService.ts";
import { planZip, streamZip, zipStream } from "./zip.ts";

export const downloadQuery = v.object({
  format: v.optional(v.picklist(["", "raw", "mp3", "opus"]), ""),
  maxBitRate: v.optional(streamBitRate, ""),
});

type Options = v.InferOutput<typeof downloadQuery>;
type Plan = ReturnType<typeof buildFfmpegPlan>;

const safeName = (name: string) =>
  name
    .replace(/[\\/:*?"<>|\p{Cc}]/gu, "_")
    .replace(/^[\s.]+|[\s.]+$/g, "") || "Untitled";

function localFiles({ albums, artists, tracks }: ReturnType<typeof getLibraryForAlbumReferences>) {
  const [album] = albums;
  if (!album) return null;
  const artist = artists.find((item) => item.id === album.artistId);
  const files = tracks.flatMap((track) => {
    const relation = track.albums.find((item) => item.albumId === album.id);
    if (!relation) return [];
    const file = selectCanonicalFile(
      track.files.filter(
        (item) => item.available && item.source !== "friend" && !parseFriendMediaPath(item.path),
      ),
      album.id,
      album.managed,
    );
    if (!file) return [];
    return [{ ...relation, path: file.path }];
  });
  if (!files.length) return null;
  files.sort((a, b) => a.discNumber - b.discNumber || a.trackNumber - b.trackNumber);
  const artistName = artist?.name || album.albumArtist || "Unknown Artist";
  const name = safeName(`${artistName} - ${album.title}`);
  return { name, files };
}

export function resolveDownloadableAlbum(albumId: string) {
  return localFiles(getLibraryForAlbumReferences({ references: [albumId], availableOnly: true }));
}

export function resolveDownloadableTrack(albumReference: string, trackId: string) {
  const albumId = getLibraryAlbumIdsByReference([albumReference]).get(albumReference);
  if (!albumId) return null;
  return localFiles(getLibraryTrack({ albumId, trackId, availableOnly: true }));
}

type Download = NonNullable<ReturnType<typeof resolveDownloadableAlbum>>;

export const MAX_CONCURRENT_DOWNLOAD_TRANSCODES = 2;
let active = 0;
const waiting = new Set<() => void>();

function acquire(signal: AbortSignal) {
  signal.throwIfAborted();
  return new Promise<void>((resolve, reject) => {
    const start = () => {
      signal.removeEventListener("abort", cancel);
      waiting.delete(start);
      active++;
      resolve();
    };
    const cancel = () => {
      waiting.delete(start);
      reject(signal.reason);
    };
    if (active < MAX_CONCURRENT_DOWNLOAD_TRANSCODES) return start();
    waiting.add(start);
    signal.addEventListener("abort", cancel, { once: true });
  });
}

export async function* withDownloadSlot(signal: AbortSignal, open: () => AsyncIterable<Buffer>) {
  await acquire(signal);
  try {
    signal.throwIfAborted();
    yield* open();
  } finally {
    active--;
    waiting.values().next().value?.();
  }
}

async function* transcode(plan: Plan, signal: AbortSignal): AsyncGenerator<Buffer> {
  const child = spawn("ffmpeg", plan.args, { stdio: ["ignore", "pipe", "ignore"], signal });
  let failure: Error | undefined;
  child.on("error", (error) => {
    failure = error;
  });
  const closed = new Promise<number | null>((resolve) => child.once("close", resolve));
  try {
    for await (const chunk of child.stdout) {
      if (Buffer.isBuffer(chunk)) yield chunk;
    }
    const code = await closed;
    if (failure) throw failure;
    if (code !== 0) throw new Error("Download conversion failed");
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await closed;
  }
}

async function matchesFormat(file: string, format: "mp3" | "opus") {
  const extension = path.extname(file).toLowerCase();
  if (extension === `.${format}`) return true;
  if (format !== "opus" || ![".ogg", ".oga"].includes(extension)) return false;
  const metadata = await parseFile(file, { skipCovers: true }).catch(() => null);
  return metadata?.format.codec === "Opus";
}

async function conversion(file: string, { format, maxBitRate }: Options) {
  if (!format || format === "raw") return null;
  if (await matchesFormat(file, format)) {
    if (!maxBitRate || (await shouldStreamRawForBitrate(file, maxBitRate)) === "raw") return null;
  }
  return buildFfmpegPlan(file, format, maxBitRate, 0);
}

async function prepareFiles(download: Download, options: Options, signal: AbortSignal) {
  const multiDisc = new Set(download.files.map((file) => file.discNumber)).size > 1;
  const used = new Set<string>();
  const files = [];
  for (const file of download.files) {
    signal.throwIfAborted();
    const plan = await conversion(file.path, options);
    const parsed = path.parse(file.path);
    const extension = plan ? `.${options.format}` : parsed.ext.replace(/[\\:*?"<>|\p{Cc}]/gu, "_");
    const folder = multiDisc ? `Disc ${file.discNumber}/` : "";
    const base = `${folder}${safeName(parsed.name)}`;
    let name = base + extension;
    for (let copy = 2; used.has(name.toLowerCase()); copy++) {
      name = `${base} (${copy})${extension}`;
    }
    used.add(name.toLowerCase());
    files.push({
      path: file.path,
      name: download.files.length === 1 ? name : `${download.name}/${name}`,
      plan,
      open: () =>
        plan
          ? withDownloadSlot(signal, () => transcode(plan, signal))
          : createReadStream(file.path, { signal }),
    });
  }
  return files;
}

type Files = Awaited<ReturnType<typeof prepareFiles>>;

function attachment(res: ServerResponse, name: string) {
  res.setHeader("Content-Disposition", contentDisposition(name));
  res.setHeader("Cache-Control", "private, no-store, no-transform");
  res.setHeader("X-Accel-Buffering", "no");
}

async function sendFiles(req: IncomingMessage, res: ServerResponse, name: string, files: Files) {
  const [single] = files;
  if (single && files.length === 1) {
    if (!(await stat(single.path)).isFile()) return false;
    attachment(res, single.name);
    if (!single.plan) return sendAudioFile(req, res, single.path);
    res.setHeader("Content-Type", single.plan.contentType);
    if (req.method === "HEAD") res.end();
    else await pipeline(single.open(), res);
    return true;
  }
  return sendAlbumZip(req, res, name, files);
}

async function sendAlbumZip(req: IncomingMessage, res: ServerResponse, name: string, files: Files) {
  const original = files.some((file) => file.plan) ? null : await planZip(files);
  if (!original) {
    for (const file of files) {
      if (!(await stat(file.path)).isFile()) return false;
    }
  }
  attachment(res, `${name}.zip`);
  res.setHeader("Content-Type", "application/zip");
  if (original) res.setHeader("Content-Length", original.totalSize);
  if (req.method === "HEAD") res.end();
  else await pipeline(original ? zipStream(original) : streamZip(files), res);
  return true;
}

export async function sendDownload(
  req: IncomingMessage,
  res: ServerResponse,
  download: Download,
  options: Options,
) {
  const controller = new AbortController();
  res.once("close", () => controller.abort());
  if (res.destroyed) return true;
  try {
    const files = await prepareFiles(download, options, controller.signal);
    return await sendFiles(req, res, download.name, files);
  } catch (error) {
    if (res.destroyed) return true;
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return false;
    throw error;
  }
}
