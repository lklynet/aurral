import { audioContentType } from "./audioFileStream.ts";
import createCache from "./apiClients/simpleCache.ts";
import { pauseYoutube, youtubeLimited } from "./apiClients/youtubeLimit.ts";
import { getDownloadClient } from "./download/downloadClientSettings.ts";
import { findBox, toPlainMp4 } from "./plainMp4.ts";
import { fetchAudioRange, fetchWholeAudio } from "./ytdlpFast.ts";
import { clearAudioLinks, linkExpiresAt, type DirectAudio } from "./ytdlpProcess.ts";
import {
  deniedVideos,
  firstFound,
  resolvePreviewHere,
  resolvePreviewUrlHere,
  type FastYtdlpPrepareTrack,
} from "./ytdlpPrepare.ts";
import { parseYoutubeVideoUrl } from "./ytdlpClient.ts";

const HEAD = 64 * 1024;
const BLOCK = 1024 * 1024;
const MAX_REDIRECTS = 3;
const MAX_WHOLE_SONG = 16 * 1024 * 1024;
const WHOLE_SONG_TIMEOUT = 30_000;
type Resolution = {
  purpose: "hover" | "preview";
  promise: ReturnType<typeof resolvePreviewHere>;
};
const resolutions = createCache<Resolution>(300, 256);
type Bytes = Uint8Array<ArrayBuffer>;
const blocks = createCache<Bytes>(300, 32);
const wholeSongs = createCache<Bytes>(300, 8);
type Transfer = { controller: AbortController; readers: number; bytes: Promise<Bytes> };
const pending = new Map<string, Transfer>();

export function clearPreviews() {
  clearAudioLinks();
  resolutions.flushAll();
  blocks.flushAll();
  wholeSongs.flushAll();
}

function resolve(
  track: FastYtdlpPrepareTrack,
  purpose: Resolution["purpose"],
  expired?: DirectAudio,
) {
  const key = JSON.stringify([track, deniedVideos(track)]);
  const cached = expired ? undefined : resolutions.get(key);
  if (cached && (purpose === "hover" || cached.purpose === "preview")) return cached.promise;
  const id = expired?.info.id ?? undefined;
  const lookup = () => resolvePreviewHere(track, id, purpose);
  const work = cached ? firstFound([cached.promise, lookup()]) : lookup();
  return remember(key, purpose, work);
}

// A link is good for hours, and a refused one is replaced as soon as YouTube says so.
function remember(key: string, purpose: Resolution["purpose"], work: Resolution["promise"]) {
  const promise = work
    .catch(() => null)
    .then((audio) => {
      if (resolutions.get(key)?.promise !== promise) return audio;
      if (audio) {
        entry.purpose = "preview";
        resolutions.set(key, entry, (linkExpiresAt(audio.url) - Date.now()) / 1000);
      } else resolutions.delete(key);
      return audio;
    });
  const entry = { purpose, promise };
  resolutions.set(key, entry);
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

/**
 * YouTube's fragmented MP4 gives the track's length in `mdhd` and again in its
 * fragments. Safari and iOS add the two, so a song reads twice as long and
 * never ends. Clearing `mdhd` leaves the fragments' length and every offset.
 */
function clearTrackLength(data: Buffer) {
  const moov = findBox(data, { start: 0, end: data.length }, "moov");
  const mdhd = findBox(data, moov, "trak", "mdia", "mdhd");
  if (!mdhd || !findBox(data, moov, "mvex")) return;
  const [offset, length] = data[mdhd.start] === 1 ? [24, 8] : [16, 4];
  if (mdhd.start + offset + length > mdhd.end) return;
  data.fill(0, mdhd.start + offset, mdhd.start + offset + length);
}

type ResolveExpired = (expired: DirectAudio) => Promise<DirectAudio | null>;

function resolveUrl(videoUrl: string, expired?: DirectAudio) {
  const key = `url:${videoUrl}`;
  const cached = expired ? undefined : resolutions.get(key);
  if (cached) return cached.promise;
  const id = expired?.info.id ?? undefined;
  return remember(key, "preview", resolvePreviewUrlHere(videoUrl, id));
}

async function withFreshLink<Result>(
  refreshExpired: ResolveExpired,
  audio: DirectAudio,
  signal: AbortSignal,
  load: (source: DirectAudio) => Promise<Result>,
) {
  try {
    return await load(audio);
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
    const result = await load(fresh);
    Object.assign(audio, fresh);
    return result;
  }
}

/** Listeners who want the same bytes share one transfer, which stops once they all leave. */
async function share(
  cache: typeof blocks,
  key: string,
  signal: AbortSignal,
  load: (signal: AbortSignal) => Promise<Bytes>,
  timeoutMs = 8000,
) {
  signal.throwIfAborted();
  const cached = cache.get(key);
  if (cached) return cached;
  let transfer = pending.get(key);
  if (!transfer) {
    if (pending.size >= 12 || youtubeLimited()) throw new Error("Preview source busy");
    const controller = new AbortController();
    const bytes = load(AbortSignal.any([controller.signal, AbortSignal.timeout(timeoutMs)]))
      .then((data) => {
        cache.set(key, data);
        return data;
      })
      .catch((error) => {
        if (error instanceof Error && error.message.includes("HTTP Error 429")) pauseYoutube();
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

const fileKey = ({ info, filesize }: DirectAudio) => [info.id, info.ext, filesize];

const getBlock = (
  refreshExpired: ResolveExpired,
  audio: DirectAudio,
  offset: number,
  signal: AbortSignal,
) =>
  share(blocks, JSON.stringify([...fileKey(audio), offset]), signal, async (either) => {
    const data = Buffer.alloc(Math.min(offset === 0 ? HEAD : BLOCK, audio.filesize - offset));
    await withFreshLink(refreshExpired, audio, either, (source) =>
      fetchAudioRange(source, offset, data, either, fetchPreviewRange),
    );
    if (offset === 0 && audio.info.ext === "m4a") clearTrackLength(data);
    return data;
  });

const getWholeSong = (refreshExpired: ResolveExpired, audio: DirectAudio, signal: AbortSignal) =>
  share(
    wholeSongs,
    JSON.stringify([...fileKey(audio), "whole"]),
    signal,
    async (either) => {
      const data = await withFreshLink(refreshExpired, audio, either, (source) =>
        fetchWholeAudio(
          source,
          { signal: either, timeoutMs: WHOLE_SONG_TIMEOUT },
          fetchPreviewRange,
        ),
      );
      try {
        return toPlainMp4(data);
      } catch {
        clearTrackLength(data);
        return data;
      }
    },
    WHOLE_SONG_TIMEOUT,
  );

// Safari, every iOS browser and apps that use Apple's player. Chrome also says AppleWebKit.
// The iOS app reads a song's index itself, as CFNetwork, before Apple's player asks for the parts
// it lists, so both have to get the same file.
const isApplePlayer = (request: Request) =>
  /AppleCoreMedia|AppleWebKit(?!.*Chrom(?:e|ium)\/)|CFNetwork/u.test(
    request.headers.get("User-Agent") ?? "",
  );

// Apple's player needs all of a fragmented song before it starts, so it gets a plain one.
const wantsWholeSong = (audio: DirectAudio, request: Request) =>
  audio.info.ext === "m4a" && audio.filesize <= MAX_WHOLE_SONG && isApplePlayer(request);

export async function previewStream(
  track: FastYtdlpPrepareTrack,
  request: Request,
  prepare?: "resolve" | "buffer",
) {
  if (request.signal.aborted) return null;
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
    if (prepare === "buffer") {
      if (wantsWholeSong(audio, request)) await getWholeSong(refreshExpired, audio, request.signal);
      else await getBlock(refreshExpired, audio, 0, request.signal);
    }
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
  audio: DirectAudio,
  request: Request,
  contentType: string,
) {
  const whole =
    request.method !== "HEAD" && wantsWholeSong(audio, request)
      ? await getWholeSong(refreshExpired, audio, request.signal)
      : null;
  const size = whole?.length ?? audio.filesize;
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
    const slice = whole
      ? whole.subarray(position, Math.min(position + BLOCK, end + 1))
      : (await getBlock(refreshExpired, audio, offset, signal)).subarray(
          position - offset,
          end - offset + 1,
        );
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
