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
// prints nothing at `-v error`; anything it does print came from the decoder.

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

type DecodeRun = { code: number | null; stderr: string; unavailable: boolean; timedOut: boolean };

function decodeWithFfmpeg(filePath: string) {
  return new Promise<DecodeRun>((resolve) => {
    const child = spawn(
      "ffmpeg",
      [
        "-nostdin",
        "-v",
        "error",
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
      { stdio: ["ignore", "ignore", "pipe"], windowsHide: true },
    );
    let stderr = "";
    let timer: ReturnType<typeof setTimeout> | undefined;
    let settled = false;
    const finish = (run: DecodeRun) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolve(run);
    };
    child.stderr.on("data", (chunk: Buffer) => {
      if (stderr.length < 4000) stderr += String(chunk);
    });
    timer = setTimeout(() => {
      child.kill("SIGKILL");
      finish({ code: null, stderr, unavailable: false, timedOut: true });
    }, DECODE_TIMEOUT_MS);
    child.on("error", () => finish({ code: null, stderr, unavailable: true, timedOut: false }));
    child.on("close", (code) => finish({ code, stderr, unavailable: false, timedOut: false }));
  });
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

  const run = await decodeWithFfmpeg(filePath);
  let result: AudioIntegrity;
  if (run.unavailable) {
    // ffmpeg is part of the image, but a missing or unrunnable one must not
    // reject every download.
    logger.debug("matcher", "audio integrity check skipped: ffmpeg is unavailable", { filePath });
    result = { status: "unchecked", reason: "ffmpeg is unavailable" };
  } else if (run.timedOut) {
    logger.debug("matcher", "audio integrity check timed out", { filePath });
    result = { status: "unchecked", reason: "decoding took too long to finish" };
  } else if (run.stderr.trim().length > 0 || (run.code !== null && run.code !== 0)) {
    result = { status: "corrupt", reason: firstErrorLine(run.stderr) };
  } else {
    result = { status: "clean" };
  }
  remember(key, result);
  return result;
}
