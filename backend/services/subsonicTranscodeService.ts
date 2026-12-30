import { trackAudioTransfer } from "./playbackActivity.ts";
import { createWriteStream } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { spawn } from "node:child_process";
import type { Readable } from "node:stream";
import { finished } from "node:stream/promises";
import { parseFile } from "./musicMetadata.ts";
import * as v from "valibot";
import type { IncomingMessage, ServerResponse } from "node:http";
import { asAppError } from "../../lib/errors.ts";
import { sendAudioFile } from "./audioFileStream.ts";
import { convertedAudioCache } from "./convertedAudioCache.ts";
import { respondToUnavailableFile } from "./fileResponses.ts";
import { flacCopy } from "./flacCache.ts";
import { logger } from "./logger.ts";

const transcodes = convertedAudioCache("transcode-cache");

const OUTPUT_FORMATS = {
  mp3: { codec: "libmp3lame", container: "mp3", contentType: "audio/mpeg", maxBitrate: 320 },
  opus: { codec: "libopus", container: "ogg", contentType: "audio/ogg", maxBitrate: 510 },
  aac: { codec: "aac", container: "adts", contentType: "audio/aac", maxBitrate: 512 },
  flac: { codec: "flac", container: "flac", contentType: "audio/flac", maxBitrate: 0 },
};

export const streamFormat = v.pipe(
  v.string(),
  v.toLowerCase(),
  v.picklist(["", "raw", "mp3", "opus", "aac", "flac", "mp4"]),
);
export const streamBitRate = v.pipe(
  v.string(),
  v.regex(/^\d*$/),
  v.transform(Number),
  v.check((kbps) => Number.isSafeInteger(kbps) && (kbps === 0 || kbps >= 8)),
);
export const streamOffset = v.pipe(
  v.string(),
  v.transform(Number),
  v.check((seconds) => Number.isFinite(seconds) && seconds >= 0),
);
export const streamQuery = v.object({
  format: v.optional(streamFormat, ""),
  maxBitRate: v.optional(streamBitRate, ""),
  timeOffset: v.optional(streamOffset, ""),
});

type StreamOptions = {
  format: v.InferOutput<typeof streamFormat>;
  maxBitRate: number;
  timeOffset?: number;
};

const isMissing = (error: unknown) => {
  const code = asAppError(error)?.code;
  return code === "ENOENT" || code === "ENOTDIR";
};

async function shouldStreamRawForBitrate(
  filePath: string,
  maxBitRate: number,
): Promise<"raw" | "missing" | "transcode"> {
  try {
    const sourceBitrate =
      (await parseFile(filePath, { skipCovers: true })).format.bitrate ||
      (await parseFile(filePath, { skipCovers: true, duration: true })).format.bitrate;
    return sourceBitrate && maxBitRate * 1000 >= sourceBitrate ? "raw" : "transcode";
  } catch (error) {
    return isMissing(error) ? "missing" : "transcode";
  }
}

async function isRegularAudioFile(filePath: string): Promise<boolean> {
  try {
    return (await fs.stat(filePath)).isFile();
  } catch (error) {
    if (isMissing(error)) return false;
    throw error;
  }
}

function buildFfmpegPlan(
  filePath: string,
  format: keyof typeof OUTPUT_FORMATS,
  maxBitRate: number,
  timeOffset: number,
) {
  const output = OUTPUT_FORMATS[format];
  const bitrate = output.maxBitrate ? Math.min(maxBitRate || 192, output.maxBitrate) : 0;
  const args = ["-hide_banner", "-loglevel", "error", "-nostdin"];
  if (timeOffset) args.push("-ss", String(timeOffset));
  args.push("-i", filePath, "-map", "0:a:0", "-vn", "-c:a", output.codec);
  if (bitrate) args.push("-b:a", `${bitrate}k`);
  args.push("-f", output.container, "pipe:1");
  return {
    args,
    contentType: output.contentType,
    // A stream from partway in is a seek, not a copy worth keeping.
    cacheSuffix: timeOffset ? null : `${bitrate}.${format}`,
  };
}

type FfmpegPlan = ReturnType<typeof buildFfmpegPlan>;

async function resolveInitialAudioDisposition(
  filePath: string,
  format: StreamOptions["format"],
  maxBitRate: StreamOptions["maxBitRate"],
) {
  if (!format && !maxBitRate) return "raw" as const;
  if (!format) {
    const bitrateDecision = await shouldStreamRawForBitrate(filePath, maxBitRate);
    if (bitrateDecision !== "transcode") return bitrateDecision;
  }
  return (await isRegularAudioFile(filePath)) ? "continue" : "missing";
}

async function planAudio(filePath: string, { format, maxBitRate, timeOffset }: StreamOptions) {
  if (format === "raw") return "raw";
  const initial = await resolveInitialAudioDisposition(filePath, format, maxBitRate);
  if (initial !== "continue") return initial;
  const offset = timeOffset ?? 0;
  const isFlac = path.extname(filePath).toLowerCase() === ".flac";
  if (format === "mp4") return isFlac ? "mp4" : "raw";
  if (format === "flac" && !offset) return isFlac ? "raw" : "flac";
  return buildFfmpegPlan(filePath, format || "mp3", maxBitRate, offset);
}

function sendTranscodeFailure(res: ServerResponse, error?: unknown) {
  res.statusCode = asAppError(error)?.code === "ENOENT" ? 503 : 500;
  res.setHeader("Content-Type", "text/plain; charset=utf-8");
  res.end("Audio transcoding unavailable");
  return true;
}

export async function streamSubsonicAudio(
  req: IncomingMessage,
  res: ServerResponse,
  filePath: string,
  options: StreamOptions,
) {
  const plan = await planAudio(filePath, options).catch((error: unknown) => {
    if (respondToUnavailableFile(res, error)) return null;
    throw error;
  });
  if (plan === null || res.destroyed) return true;
  if (plan === "missing") return false;
  trackAudioTransfer(res);
  if (plan === "raw") return sendAudioFile(req, res, filePath);
  if (plan === "flac" || plan === "mp4") {
    const copy = await flacCopy(filePath, plan).catch((error: unknown) => error);
    if (typeof copy !== "string") {
      if (respondToUnavailableFile(res, copy)) return true;
      logger.warn("library", "Could not convert a track for playback", {
        path: filePath,
        format: plan,
        error: asAppError(copy)?.message,
      });
      return sendTranscodeFailure(res, copy);
    }
    return sendAudioFile(req, res, copy, filePath);
  }
  return streamLossy(req, res, filePath, plan);
}

async function streamLossy(
  req: IncomingMessage,
  res: ServerResponse,
  filePath: string,
  plan: FfmpegPlan,
) {
  const copy = plan.cacheSuffix
    ? await transcodes.find(filePath, plan.cacheSuffix).catch(() => null)
    : null;
  if (copy?.cached) return sendAudioFile(req, res, copy.target, filePath);
  if (res.destroyed) return true;
  if (req.method === "HEAD") {
    res.writeHead(200, { "Content-Type": plan.contentType }).end();
    return true;
  }
  return streamTranscode(res, plan, copy?.target);
}

/** Records the stream as it plays. Only one that played to its end is kept. */
function keepTranscode(target: string, output: Readable, completed: Promise<boolean>) {
  return transcodes
    .add(target, async (partial) => {
      const file = createWriteStream(partial);
      const written = finished(file);
      written.catch(() => {});
      output.pipe(file);
      if (!(await completed)) {
        file.destroy();
        throw new Error("The transcode stopped early");
      }
      await written;
    })
    .catch(() => {});
}

async function streamTranscode(res: ServerResponse, plan: FfmpegPlan, target?: string) {
  const child = spawn("ffmpeg", plan.args, { stdio: ["ignore", "pipe", "pipe"] });
  let spawnError: NodeJS.ErrnoException | undefined;
  child.on("error", (error) => {
    spawnError = error;
  });
  const stop = () => {
    child.stdout.destroy();
    if (child.exitCode == null && child.signalCode == null) child.kill("SIGTERM");
  };
  res.once("close", stop);
  child.stderr.resume();
  res.setHeader("Content-Type", plan.contentType);
  const exited = new Promise<number | null>((resolve) => child.once("close", resolve));
  const kept =
    target &&
    keepTranscode(
      target,
      child.stdout,
      exited.then((code) => code === 0 && !res.destroyed),
    );
  child.stdout.pipe(res, { end: false });
  const code = await exited;
  res.off("close", stop);
  await kept;
  if (res.destroyed) return true;
  if (code === 0 && res.headersSent) {
    res.end();
  } else if (res.headersSent) {
    res.destroy();
  } else {
    sendTranscodeFailure(res, spawnError);
  }
  return true;
}
