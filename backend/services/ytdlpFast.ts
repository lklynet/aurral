import { spawn } from "node:child_process";
import fsPromises from "node:fs/promises";
import path from "node:path";
import { asAppError } from "../../lib/errors.ts";
import { logger } from "./logger.ts";
import type { SourceAudioMetadata } from "./trackMatching/postDownloadValidator.ts";
import {
  isRateLimitMessage,
  isSessionErrorMessage,
  killProcessGroup,
  type DirectAudio,
  type YtdlpInfo,
} from "./ytdlpProcess.ts";

const FFMPEG_TIMEOUT_MS = 120_000;
const RANGE_FOUR_CHUNKS_BYTES = 1_000_000;
const RANGE_TWO_CHUNKS_BYTES = 256_000;
const RANGE_CHUNK_TIMEOUT_MS = 10_000;

const cleanText = (value: string | null | undefined) => String(value ?? "").trim();

function readExplicitArtists(info: YtdlpInfo) {
  const fromList = (info.artists ?? []).map(cleanText).filter(Boolean);
  if (fromList.length > 0) return fromList;
  const single = cleanText(info.artist);
  return single ? [single] : [];
}

export function toYoutubeSourceMetadata(info: YtdlpInfo, isSong = false): SourceAudioMetadata {
  const videoTitle = cleanText(info.title) || null;
  const track = cleanText(info.track) || null;
  const channel = cleanText(info.channel) || cleanText(info.uploader) || null;
  let artists = readExplicitArtists(info);
  if (artists.length === 0 && isSong && channel) artists = [channel];
  return {
    title: track || videoTitle,
    artists,
    album: cleanText(info.album) || null,
    videoTitle,
    channel,
  };
}

// YouTube serves format 140 as fragmented DASH MP4 (`moof` boxes), which
// music-metadata refuses to tag and players struggle to seek. One stream-copy
// remux un-fragments it and drops any container metadata before validation.
async function remuxDownloadedAudio({
  rawPath,
  outPath,
  ext,
  signal,
  timeoutMs = FFMPEG_TIMEOUT_MS,
}: {
  rawPath: string;
  outPath: string;
  ext: string;
  signal?: AbortSignal;
  timeoutMs?: number;
}) {
  const copyAudio = ext.toLowerCase() === "m4a";
  const args = [
    "-nostdin",
    "-v",
    "error",
    "-y",
    "-i",
    rawPath,
    "-map",
    "0:a:0",
    "-vn",
    "-dn",
    ...(copyAudio ? ["-c:a", "copy"] : ["-c:a", "aac", "-b:a", "192k"]),
    "-f",
    "mp4",
    "-movflags",
    "+faststart",
    "-map_metadata",
    "-1",
    outPath,
  ];
  try {
    await new Promise<void>((resolve, reject) => {
      const isolated = process.platform !== "win32";
      const child = spawn("ffmpeg", args, {
        stdio: ["ignore", "ignore", "pipe"],
        detached: isolated,
        windowsHide: true,
      });
      let stderr = "";
      let settled = false;
      let terminationError: Error | null = null;
      const timer = setTimeout(() => {
        terminationError = Object.assign(new Error(`ffmpeg timed out after ${timeoutMs}ms`), {
          code: "DOWNLOAD_TIMEOUT",
        });
        killProcessGroup(child);
      }, timeoutMs);
      const abort = () => {
        if (terminationError) return;
        const reason: unknown = signal?.reason;
        terminationError = reason instanceof Error ? reason : new Error("yt-dlp stopped");
        clearTimeout(timer);
        killProcessGroup(child);
      };
      signal?.addEventListener("abort", abort, { once: true });
      if (signal?.aborted) abort();
      const finish = (error?: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal?.removeEventListener("abort", abort);
        if (error) reject(error);
        else resolve();
      };
      child.stderr.on("data", (chunk: Buffer) => {
        if (stderr.length < 2000) stderr += chunk.toString();
      });
      child.on("error", (error) => finish(error));
      child.on("close", (code) => {
        if (terminationError && code !== 0) {
          killProcessGroup(child);
          finish(terminationError);
          return;
        }
        if (code !== 0) {
          finish(new Error(stderr.trim() || `ffmpeg exited with code ${code}`));
          return;
        }
        finish();
      });
    });
  } finally {
    await fsPromises.rm(rawPath, { force: true }).catch(() => undefined);
  }
}

function rangeChunkCount(filesize: number) {
  if (filesize >= RANGE_FOUR_CHUNKS_BYTES) return 4;
  if (filesize >= RANGE_TWO_CHUNKS_BYTES) return 2;
  return 1;
}

function buildRangeSignal(timeoutMs: number, signal?: AbortSignal) {
  const timeoutSignal = AbortSignal.timeout(Math.min(timeoutMs, RANGE_CHUNK_TIMEOUT_MS));
  return signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;
}

// Every link names a second server that has the same audio.
function audioServers(link: string) {
  const url = new URL(link);
  const second = url.searchParams.get("mn")?.split(",")[1];
  if (!second || !/^rr\d+---.+\.googlevideo\.com$/u.test(url.hostname)) return [link];
  url.hostname = `rr${url.searchParams.get("fvip") || 1}---${second}.googlevideo.com`;
  return [link, url.href];
}

// YouTube often picks a busy server that takes seconds to answer while the other is quick, so
// this asks both and drops the slower one.
async function fetchFromFastest(
  link: string,
  isUsable: (response: Response) => boolean,
  signal: AbortSignal,
  fetchRange: (url: string, signal: AbortSignal) => Promise<Response>,
) {
  const attempts = audioServers(link).map((url) => {
    const stop = new AbortController();
    const ask = async () => {
      const response = await fetchRange(url, AbortSignal.any([signal, stop.signal]));
      if (isUsable(response) && response.body) return { body: response.body, stop };
      await response.body?.cancel();
      throw new Error(`HTTP Error ${response.status}: unexpected audio range response`);
    };
    return { stop, answer: ask() };
  });
  try {
    const fastest = await Promise.any(attempts.map(({ answer }) => answer));
    for (const { stop } of attempts) if (stop !== fastest.stop) stop.abort();
    return fastest.body;
  } catch (error) {
    const errors: unknown[] = error instanceof AggregateError ? error.errors : [error];
    const saying = (text: string) =>
      errors.find((reason) => asAppError(reason)?.message.includes(text));
    throw saying("HTTP Error 429") ?? saying("HTTP Error") ?? errors[0];
  }
}

export async function fetchAudioRange(
  direct: DirectAudio,
  start: number,
  chunk: Buffer,
  signal: AbortSignal,
  fetchRange: (url: string, init: RequestInit) => Promise<Response> = fetch,
) {
  const end = start + chunk.length - 1;
  const body = await fetchFromFastest(
    direct.url,
    (response) =>
      response.status === 206
        ? response.headers.get("content-range") === `bytes ${start}-${end}/${direct.filesize}`
        : response.status === 200 && chunk.length === direct.filesize,
    signal,
    (url, either) =>
      fetchRange(url, {
        headers: { ...direct.httpHeaders, Range: `bytes=${start}-${end}` },
        signal: either,
      }),
  );
  let offset = 0;
  for await (const bytes of body) {
    if (offset + bytes.length > chunk.length) throw new Error("Oversized audio range response");
    chunk.set(bytes, offset);
    offset += bytes.length;
  }
  if (offset !== chunk.length) {
    throw new Error(`Short audio range response (${offset} of ${chunk.length} bytes)`);
  }
}

export async function fetchWholeAudio(
  direct: DirectAudio,
  { signal, timeoutMs }: { signal?: AbortSignal; timeoutMs: number },
  fetchRange?: (url: string, init: RequestInit) => Promise<Response>,
): Promise<Buffer<ArrayBuffer>> {
  const count = rangeChunkCount(direct.filesize);
  const partSize = Math.ceil(direct.filesize / count);
  const audio = Buffer.allocUnsafeSlow(direct.filesize);
  const stop = new AbortController();
  const active = signal ? AbortSignal.any([signal, stop.signal]) : stop.signal;
  try {
    await Promise.all(
      Array.from({ length: count }, async (_, index) => {
        const start = index * partSize;
        const chunk = audio.subarray(start, start + partSize);
        const load = () =>
          fetchAudioRange(direct, start, chunk, buildRangeSignal(timeoutMs, active), fetchRange);
        try {
          await load();
        } catch (error) {
          const message = asAppError(error)?.message || String(error);
          if (active.aborted || isRateLimitMessage(message) || isSessionErrorMessage(message))
            throw error;
          await load();
        }
      }),
    );
  } finally {
    stop.abort();
  }
  return audio;
}

async function downloadRangesToFile(
  direct: DirectAudio,
  directory: string,
  options: { signal?: AbortSignal; timeoutMs: number },
): Promise<{ rawPath: string; info: YtdlpInfo }> {
  const audio = await fetchWholeAudio(direct, options);
  const rawId = cleanText(direct.info.id).replace(/[^a-zA-Z0-9_-]/g, "") || "track";
  const ext = cleanText(direct.info.ext).replace(/[^a-zA-Z0-9]/g, "") || "m4a";
  const rawPath = path.join(directory, `${rawId}.raw.${ext}`);
  await fsPromises.writeFile(rawPath, audio, { signal: options.signal });
  return { rawPath, info: direct.info };
}

function buildOutputAudioPath(directory: string, rawPath: string, info: YtdlpInfo) {
  const ext = cleanText(info.ext) || path.extname(rawPath).slice(1) || "m4a";
  const rawId = cleanText(info.id) || path.basename(rawPath).split(".")[0] || "track";
  const id = rawId.replace(/[^a-zA-Z0-9_-]/g, "") || "track";
  return { ext, outPath: path.join(directory, `${id}.m4a`) };
}

async function clearDirectoryFiles(directory: string) {
  const leftovers = await fsPromises.readdir(directory).catch(() => []);
  for (const entry of leftovers) {
    await fsPromises.rm(path.join(directory, entry), { force: true }).catch(() => undefined);
  }
}

function untilAborted<Value>(start: () => Promise<Value>, signal?: AbortSignal) {
  signal?.throwIfAborted();
  const work = start();
  if (!signal) return work;
  const aborted = Promise.withResolvers<never>();
  const abort = () => aborted.reject(signal.reason);
  signal.addEventListener("abort", abort, { once: true });
  return Promise.race([work, aborted.promise]).finally(() =>
    signal.removeEventListener("abort", abort),
  );
}

type GetAudio = (options?: { refresh?: boolean }) => Promise<DirectAudio | null>;

async function fetchAudio(
  getAudio: GetAudio,
  directory: string,
  options: { signal?: AbortSignal; timeoutMs: number },
) {
  const direct = await untilAborted(() => getAudio(), options.signal);
  if (!direct) return null;
  try {
    return await downloadRangesToFile(direct, directory, options);
  } catch (error) {
    if (options.signal?.aborted) throw error;
    if (!isSessionErrorMessage(asAppError(error)?.message || String(error))) throw error;
    // YouTube refused this link, so ask for a new one.
    const fresh = await untilAborted(() => getAudio({ refresh: true }), options.signal);
    return fresh && downloadRangesToFile(fresh, directory, options);
  }
}

// Returns null when yt-dlp itself should download the song.
export async function downloadAudioFast({
  getAudio,
  url,
  directory,
  isSong,
  signal,
  timeoutMs,
}: {
  getAudio: GetAudio;
  url: string;
  directory: string;
  isSong: boolean;
  signal?: AbortSignal;
  timeoutMs: number;
}): Promise<{ path: string; sourceMetadata: SourceAudioMetadata } | null> {
  try {
    const fetched = await fetchAudio(getAudio, directory, { signal, timeoutMs });
    if (!fetched) return null;
    const { rawPath, info } = fetched;
    const { ext, outPath } = buildOutputAudioPath(directory, rawPath, info);
    await remuxDownloadedAudio({ rawPath, outPath, ext, signal });
    const stat = await fsPromises.stat(outPath).catch(() => null);
    if (!stat?.isFile() || stat.size <= 0) return null;
    return { path: outPath, sourceMetadata: toYoutubeSourceMetadata(info, isSong) };
  } catch (error) {
    const message = asAppError(error)?.message || String(error);
    if (signal?.aborted || isRateLimitMessage(message)) throw error;
    logger.debug("ytdlp", "Downloading a song with yt-dlp itself", { url, reason: message });
    await clearDirectoryFiles(directory);
    return null;
  }
}
