import { audioContentType } from "./audioFileStream.ts";
import createCache from "./apiClients/simpleCache.ts";
import { pauseYoutube, youtubeLimited } from "./apiClients/youtubeLimit.ts";
import { getDownloadClient } from "./download/downloadClientSettings.ts";
import {
  isDownloadOwnerProcess,
  requestDownloadOwner,
} from "./downloadJobs/downloadOwnerClient.ts";
import { fetchAudioRange, type ExtractedDirectAudio } from "./ytdlpFast.ts";
import {
  resolvePreviewHere,
  resolvePreviewUrlHere,
  type FastYtdlpPrepareTrack,
} from "./ytdlpPrepare.ts";
import { parseYoutubeVideoUrl } from "./ytdlpClient.ts";

const HEAD = 64 * 1024;
const BLOCK = 1024 * 1024;
const MAX_REDIRECTS = 3;
type Resolution = {
  purpose: "hover" | "preview";
  promise: ReturnType<typeof resolvePreviewHere>;
};
const resolutions = createCache<Resolution>(300, 64);
const blocks = createCache<Uint8Array<ArrayBuffer>>(300, 32);
type Transfer = {
  controller: AbortController;
  readers: number;
  bytes: Promise<Uint8Array<ArrayBuffer>>;
};
const pending = new Map<string, Transfer>();

function resolve(
  track: FastYtdlpPrepareTrack,
  purpose: Resolution["purpose"],
  expired?: ExtractedDirectAudio,
) {
  const key = JSON.stringify(track);
  const cached = expired ? undefined : resolutions.get(key);
  if (cached && (purpose === "hover" || cached.purpose === "preview")) return cached.promise;
  const id = expired?.info.id ?? undefined;
  const lookup = () =>
    isDownloadOwnerProcess()
      ? resolvePreviewHere(track, id, purpose)
      : requestDownloadOwner("resolvePreview", [track, id, purpose]);
  const work = cached ? cached.promise.then((audio) => audio ?? lookup()) : lookup();
  const promise = work
    .catch(() => null)
    .then((audio) => {
      if (!audio && resolutions.get(key)?.promise === promise) resolutions.delete(key);
      return audio;
    });
  resolutions.set(key, { purpose, promise });
  return promise;
}

function rangeFor(header: string | undefined, size: number) {
  if (!header) return { start: 0, end: size - 1 };
  const match = /^bytes=(\d*)-(\d*)$/iu.exec(header);
  if (!match || (!match[1] && !match[2])) return null;
  const start = match[1] ? Number(match[1]) : Math.max(0, size - Number(match[2]));
  const end = match[1] && match[2] ? Math.min(size - 1, Number(match[2])) : size - 1;
  return start <= end ? { start, end } : null;
}

async function fetchPreviewRange(source: string, init: RequestInit) {
  let url = new URL(source);
  for (let redirects = 0; ; redirects++) {
    if (
      url.protocol !== "https:" ||
      !url.hostname.endsWith(".googlevideo.com") ||
      url.port ||
      url.username ||
      url.password
    )
      throw new Error("Unexpected preview source");
    const response = await fetch(url, { ...init, redirect: "manual" });
    if (![301, 302, 303, 307, 308].includes(response.status)) return response;
    await response.body?.cancel();
    const location = response.headers.get("location");
    if (!location || redirects >= MAX_REDIRECTS) throw new Error("Invalid preview redirect");
    url = new URL(location, url);
  }
}

type Box = { type: string; start: number; end: number };

function* boxesIn(data: Buffer, { start, end }: Omit<Box, "type">): Generator<Box> {
  for (let at = start; at + 8 <= end;) {
    const size = data.readUInt32BE(at);
    if (size < 8) return;
    const type = data.toString("latin1", at + 4, at + 8);
    yield { type, start: at + 8, end: Math.min(at + size, end) };
    at += size;
  }
}

/**
 * YouTube's fragmented MP4 gives the track's length in `mdhd` and again in its
 * fragments. Safari and iOS add the two, so a song reads twice as long and
 * never ends. Clearing `mdhd` leaves the fragments' length and every offset.
 */
function clearTrackLength(data: Buffer) {
  const find = (parent: Omit<Box, "type"> | undefined, type: string) =>
    parent && boxesIn(data, parent).find((box) => box.type === type);
  const moov = find({ start: 0, end: data.length }, "moov");
  const mdhd = find(find(find(moov, "trak"), "mdia"), "mdhd");
  if (!mdhd || !find(moov, "mvex")) return;
  const [offset, length] = data[mdhd.start] === 1 ? [24, 8] : [16, 4];
  if (mdhd.start + offset + length > mdhd.end) return;
  data.fill(0, mdhd.start + offset, mdhd.start + offset + length);
}

type ResolveExpired = (expired: ExtractedDirectAudio) => Promise<ExtractedDirectAudio | null>;

function resolveUrl(videoUrl: string, expired?: ExtractedDirectAudio) {
  const key = `url:${videoUrl}`;
  const cached = expired ? undefined : resolutions.get(key);
  if (cached) return cached.promise;
  const id = expired?.info.id ?? undefined;
  const lookup = () =>
    isDownloadOwnerProcess()
      ? resolvePreviewUrlHere(videoUrl, id)
      : requestDownloadOwner("resolvePreviewUrl", [videoUrl, id]);
  const promise = lookup()
    .catch(() => null)
    .then((audio) => {
      if (!audio && resolutions.get(key)?.promise === promise) resolutions.delete(key);
      return audio;
    });
  resolutions.set(key, { purpose: "preview", promise });
  return promise;
}

async function downloadBlock(
  refreshExpired: ResolveExpired,
  audio: ExtractedDirectAudio,
  offset: number,
  signal: AbortSignal,
) {
  const data = Buffer.alloc(Math.min(offset === 0 ? HEAD : BLOCK, audio.filesize - offset));
  const load = (source: ExtractedDirectAudio) =>
    fetchAudioRange(source, offset, data, signal, fetchPreviewRange);
  try {
    await load(audio);
  } catch (error) {
    if (signal.aborted || !(error instanceof Error) || !error.message.includes("HTTP Error 403"))
      throw error;
    const fresh = await refreshExpired(audio);
    if (
      !fresh ||
      fresh.info.id !== audio.info.id ||
      fresh.filesize !== audio.filesize ||
      fresh.info.ext !== audio.info.ext
    )
      throw error;
    await load(fresh);
    Object.assign(audio, fresh);
  }
  if (offset === 0 && audio.info.ext === "m4a") clearTrackLength(data);
  return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
}

async function getBlock(
  refreshExpired: ResolveExpired,
  audio: ExtractedDirectAudio,
  offset: number,
  signal: AbortSignal,
) {
  signal.throwIfAborted();
  const key = JSON.stringify([audio.info.id, audio.info.ext, audio.filesize, offset]);
  const cached = blocks.get(key);
  if (cached) return cached;
  let transfer = pending.get(key);
  if (!transfer) {
    if (pending.size >= 12 || youtubeLimited()) throw new Error("Preview source busy");
    const controller = new AbortController();
    const bytes = downloadBlock(
      refreshExpired,
      audio,
      offset,
      AbortSignal.any([controller.signal, AbortSignal.timeout(8000)]),
    )
      .then((data) => {
        blocks.set(key, data);
        return data;
      })
      .catch((error) => {
        if (error instanceof Error && error.message.includes("HTTP Error 429")) {
          pauseYoutube();
          if (!isDownloadOwnerProcess())
            void requestDownloadOwner("pauseYoutube", []).catch(() => undefined);
        }
        throw error;
      })
      .finally(() => {
        if (pending.get(key)?.controller === controller) pending.delete(key);
      });
    transfer = { controller, readers: 0, bytes };
    pending.set(key, transfer);
  }
  const shared = transfer;
  shared.readers++;
  const leave = () => {
    if (--shared.readers === 0 && pending.get(key) === shared) {
      pending.delete(key);
      shared.controller.abort();
    }
  };
  signal.addEventListener("abort", leave, { once: true });
  try {
    return await shared.bytes;
  } finally {
    signal.removeEventListener("abort", leave);
    if (!signal.aborted) leave();
  }
}

export async function previewStream(
  track: FastYtdlpPrepareTrack,
  request: Request,
  prepare?: "resolve" | "buffer",
) {
  if (!getDownloadClient("ytdlp").isEnabled() || youtubeLimited()) return null;
  const audio = await resolve(track, prepare === "resolve" ? "hover" : "preview");
  if (
    !audio ||
    !audio.info.id ||
    !audio.info.ext ||
    !["m4a", "webm", "mp3"].includes(audio.info.ext)
  )
    return null;
  const refreshExpired: ResolveExpired = (expired) => resolve(track, "preview", expired);
  if (prepare) {
    if (prepare === "buffer") await getBlock(refreshExpired, audio, 0, request.signal);
    return new Response(null, { status: 204 });
  }
  return streamAudio(refreshExpired, audio, request, audioContentType(audio.info.ext));
}

export async function previewYoutubeUrlStream(videoUrl: string, request: Request) {
  if (!getDownloadClient("ytdlp").isEnabled() || youtubeLimited()) return null;
  const parsed = parseYoutubeVideoUrl(videoUrl);
  if (!parsed) return null;
  const audio = await resolveUrl(parsed.url);
  if (
    !audio ||
    !audio.info.id ||
    !audio.info.ext ||
    !["m4a", "webm", "mp3"].includes(audio.info.ext)
  ) {
    return null;
  }
  const refreshExpired: ResolveExpired = (expired) => resolveUrl(parsed.url, expired);
  return streamAudio(refreshExpired, audio, request, audioContentType(audio.info.ext));
}

async function streamAudio(
  refreshExpired: ResolveExpired,
  audio: ExtractedDirectAudio,
  request: Request,
  contentType: string,
) {
  const size = audio.filesize;
  const range = request.headers.get("Range");
  const bounds = rangeFor(range ?? undefined, size);
  if (!bounds)
    return new Response(null, { status: 416, headers: { "Content-Range": `bytes */${size}` } });
  const { start, end } = bounds;
  const headers = {
    "Content-Type": contentType,
    "Content-Length": String(end - start + 1),
    "Accept-Ranges": "bytes",
    ...(range && { "Content-Range": `bytes ${start}-${end}/${size}` }),
  };
  const init = { status: range ? 206 : 200, headers };
  if (request.method === "HEAD") return new Response(null, init);
  const stop = new AbortController();
  const signal = AbortSignal.any([request.signal, stop.signal]);
  let position = start;
  const next = async () => {
    const offset = position < HEAD ? 0 : HEAD + Math.floor((position - HEAD) / BLOCK) * BLOCK;
    const data = await getBlock(refreshExpired, audio, offset, signal);
    const slice = data.subarray(position - offset, end - offset + 1);
    position += slice.length;
    return slice;
  };
  let first: Uint8Array | null = await next();
  return new Response(
    new ReadableStream({
      async pull(controller) {
        controller.enqueue(first ?? (await next()));
        first = null;
        if (position > end) controller.close();
      },
      cancel() {
        stop.abort();
      },
    }),
    init,
  );
}
