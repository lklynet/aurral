// Decodes a downloaded file to catch damage the container cannot report.
//
// A Soulseek copy has no checksum of its own: a file damaged on the sharer's
// side arrives at the expected size, with its tags intact, and only the decoder
// notices the bad frame. music-metadata reads the headers and stops, so a file
// like this passed every check and reached the Library.
//
// `-err_detect crccheck` makes the decoder verify each frame against its stored
// checksum, and `-map 0:a` keeps the cover art and other non-audio streams out
// of the run so a broken picture cannot condemn a playable track. A clean file
// prints nothing at `-v error`.
//
// A damaged frame is only one of the ways ffmpeg can complain, and it does not
// always fail the run: `-progress` is what separates the two. A file the decoder
// reached reports the stream time it decoded before it failed, while a folder
// that would not answer - a slow mount, an ffmpeg wrapper on PATH, a path that
// vanished - reports no stream time at all. Only the first is a verdict on the
// audio; the second is not evidence and leaves the file as it was.

import { spawn } from "node:child_process";
import { stat } from "node:fs/promises";
import { logger } from "../logger.ts";

const DECODE_TIMEOUT_MS = 120_000;
const CACHE_LIMIT = 512;
const MAX_REASON_LENGTH = 200;

export type AudioIntegrity =
  | { status: "clean" }
  | { status: "corrupt"; reason: string }
  | { status: "unchecked"; reason: string };

// An album grab validates every file in the release once per track it holds, so
// the same file reaches this check many times. Decoding is the expensive part,
// so a result is kept against the file's size and modification time.
const checked = new Map<string, AudioIntegrity>();

function remember(key: string, result: AudioIntegrity) {
  if (checked.size >= CACHE_LIMIT) {
    const oldest = checked.keys().next().value;
    if (oldest !== undefined) checked.delete(oldest);
  }
  checked.set(key, result);
}

function firstErrorLine(stderr: string) {
  const line = stderr
    .split(/\r?\n/)
    .map((entry) => entry.trim())
    .find((entry) => entry.length > 0);
  return (line || "the decoder reported an error").slice(0, MAX_REASON_LENGTH);
}

export type DecodeRun = {
  code: number | null;
  stderr: string;
  decodedUs: number;
  unavailable: boolean;
  timedOut: boolean;
};

function maxDecodedUs(stdout: string) {
  let max = 0;
  for (const line of stdout.split(/\r?\n/)) {
    if (!line.startsWith("out_time_us=")) continue;
    const value = Number(line.slice("out_time_us=".length));
    if (Number.isFinite(value) && value > max) max = value;
  }
  return max;
}

function decodeWithFfmpeg(filePath: string) {
  return new Promise<DecodeRun>((resolve) => {
    const child = spawn(
      "ffmpeg",
      [
        "-nostdin",
        "-v",
        "error",
        "-nostats",
        "-progress",
        "pipe:1",
        "-err_detect",
        "crccheck",
        "-i",
        filePath,
        "-map",
        "0:a:0?",
        "-f",
        "null",
        "-",
      ],
      { stdio: ["ignore", "pipe", "pipe"], windowsHide: true },
    );
    let stdout = "";
    let stderr = "";
    let timer: ReturnType<typeof setTimeout> | undefined;
    let settled = false;
    const finish = (run: DecodeRun) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolve(run);
    };
    child.stdout.on("data", (chunk: Buffer) => {
      if (stdout.length < 4000) stdout += String(chunk);
    });
    child.stderr.on("data", (chunk: Buffer) => {
      if (stderr.length < 4000) stderr += String(chunk);
    });
    timer = setTimeout(() => {
      child.kill("SIGKILL");
      finish({
        code: null,
        stderr,
        decodedUs: maxDecodedUs(stdout),
        unavailable: false,
        timedOut: true,
      });
    }, DECODE_TIMEOUT_MS);
    child.on("error", () =>
      finish({ code: null, stderr, decodedUs: 0, unavailable: true, timedOut: false }),
    );
    child.on("close", (code) =>
      finish({
        code,
        stderr,
        decodedUs: maxDecodedUs(stdout),
        unavailable: false,
        timedOut: false,
      }),
    );
  });
}

export function classifyDecodeRun(run: DecodeRun): AudioIntegrity {
  if (run.unavailable) {
    // ffmpeg is part of the image, but a missing or unrunnable one must not
    // reject every download.
    return { status: "unchecked", reason: "ffmpeg is unavailable" };
  }
  if (run.timedOut) return { status: "unchecked", reason: "decoding took too long to finish" };
  if (run.decodedUs > 0) {
    return run.stderr.trim()
      ? { status: "corrupt", reason: firstErrorLine(run.stderr) }
      : { status: "clean" };
  }
  if (run.stderr.trim() || (run.code !== null && run.code !== 0)) {
    return { status: "unchecked", reason: firstErrorLine(run.stderr) };
  }
  return { status: "clean" };
}

// A file that does not exist here is not judged: the caller already failed it
// when it could not be parsed, and a substituted parser knows its own file.
async function fileCacheKey(filePath: string) {
  const info = await stat(filePath).catch(() => null);
  if (!info?.isFile()) return null;
  return `${filePath}\u0000${info.size}\u0000${info.mtimeMs}`;
}

export async function checkAudioIntegrity(filePath: string): Promise<AudioIntegrity> {
  const key = await fileCacheKey(filePath);
  if (!key) return { status: "unchecked", reason: "file is not on disk" };
  const cached = checked.get(key);
  if (cached) return cached;

  const result = classifyDecodeRun(await decodeWithFfmpeg(filePath));
  if (result.status === "unchecked") {
    logger.debug("matcher", "audio integrity check skipped", { filePath, reason: result.reason });
  }
  remember(key, result);
  return result;
}
