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

import { execFile, spawn } from "node:child_process";
import { stat } from "node:fs/promises";
import { availableParallelism } from "node:os";
import { promisify } from "node:util";
import { logger } from "../logger.ts";

const DECODE_TIMEOUT_MS = 120_000;
const CACHE_LIMIT = 512;
const MAX_REASON_LENGTH = 200;
const SPLIT_MIN_DURATION_MS = 90_000;
const SPLIT_OVERLAP_SEC = 2;
const CUT_OFF_TOLERANCE_MS = 2_000;
const execFileAsync = promisify(execFile);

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

type AudioIntegrityOptions = {
  durationMs?: number | null;
  allowSplit?: boolean;
};

type DecodeSlice = {
  startSec?: number;
  durationSec?: number;
};

let activeDecodes = 0;

function readProgressTimeUs(text: string, currentMax: number) {
  let max = currentMax;
  for (const line of text.split(/\r?\n/)) {
    if (!line.startsWith("out_time_us=")) continue;
    const value = Number(line.slice("out_time_us=".length));
    if (Number.isFinite(value) && value > max) max = value;
  }
  return max;
}

function decodeWithFfmpeg(filePath: string, slice?: DecodeSlice) {
  return new Promise<DecodeRun>((resolve) => {
    const args = [
      "-nostdin",
      "-v",
      "error",
      "-nostats",
      "-progress",
      "pipe:1",
      "-err_detect",
      "crccheck",
      ...(slice?.startSec != null ? ["-ss", String(slice.startSec)] : []),
      "-i",
      filePath,
      ...(slice?.durationSec != null ? ["-t", String(slice.durationSec)] : []),
      "-map",
      "0:a:0?",
      "-f",
      "null",
      "-",
    ];
    const child = spawn("ffmpeg", args, { stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
    let stdoutBuffer = "";
    let decodedUs = 0;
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
      stdoutBuffer += String(chunk);
      const lastNewline = stdoutBuffer.lastIndexOf("\n");
      if (lastNewline < 0) return;
      decodedUs = readProgressTimeUs(stdoutBuffer.slice(0, lastNewline), decodedUs);
      stdoutBuffer = stdoutBuffer.slice(lastNewline + 1);
    });
    child.stderr.on("data", (chunk: Buffer) => {
      if (stderr.length < 4000) stderr += String(chunk);
    });
    timer = setTimeout(() => {
      child.kill("SIGKILL");
      finish({
        code: null,
        stderr,
        decodedUs: readProgressTimeUs(stdoutBuffer, decodedUs),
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
        decodedUs: readProgressTimeUs(stdoutBuffer, decodedUs),
        unavailable: false,
        timedOut: false,
      }),
    );
  });
}

export function isCleanSplitDecode(first: DecodeRun, second: DecodeRun, durationMs: number) {
  if (first.unavailable || second.unavailable || first.timedOut || second.timedOut) return false;
  if (first.code !== 0 || second.code !== 0) return false;
  if (first.stderr.trim() || second.stderr.trim()) return false;
  const durationSec = durationMs / 1000;
  const midSec = durationSec / 2;
  return (
    first.decodedUs >= (midSec + 1) * 1_000_000 &&
    second.decodedUs >= (durationSec - midSec) * 1_000_000
  );
}

export function classifyDecodeRun(run: DecodeRun, durationMs?: number | null): AudioIntegrity {
  if (run.unavailable) {
    // ffmpeg is part of the image, but a missing or unrunnable one must not
    // reject every download.
    return { status: "unchecked", reason: "ffmpeg is unavailable" };
  }
  if (run.timedOut) return { status: "unchecked", reason: "decoding took too long to finish" };
  if (run.stderr.trim()) {
    return {
      status: run.decodedUs > 0 ? "corrupt" : "unchecked",
      reason: firstErrorLine(run.stderr),
    };
  }
  if (run.code !== 0 || run.decodedUs <= 0) {
    return { status: "unchecked", reason: "the decoder stopped without reading the whole file" };
  }
  // A cut-off file keeps the full length in its header, and ffmpeg ends without an error.
  const decodedMs = run.decodedUs / 1000;
  if (durationMs && decodedMs < durationMs - CUT_OFF_TOLERANCE_MS) {
    const [decoded, stated] = [decodedMs, durationMs].map((ms) => Math.round(ms / 1000));
    return { status: "corrupt", reason: `the audio stops after ${decoded} of ${stated} seconds` };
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

function canSplitDecode(durationMs: number | null | undefined, allowSplit: boolean) {
  return (
    allowSplit &&
    typeof durationMs === "number" &&
    Number.isFinite(durationMs) &&
    durationMs >= SPLIT_MIN_DURATION_MS &&
    activeDecodes === 1 &&
    availableParallelism() > 1
  );
}

async function trySplitDecode(
  filePath: string,
  durationMs: number,
): Promise<AudioIntegrity | null> {
  const midSec = durationMs / 2000;
  const [first, second] = await Promise.all([
    decodeWithFfmpeg(filePath, { durationSec: midSec + SPLIT_OVERLAP_SEC }),
    decodeWithFfmpeg(filePath, { startSec: Math.max(0, midSec - SPLIT_OVERLAP_SEC) }),
  ]);
  const aborted = [first, second].find((run) => run.unavailable || run.timedOut);
  if (aborted) return classifyDecodeRun(aborted);
  return isCleanSplitDecode(first, second, durationMs) ? { status: "clean" } : null;
}

async function decodeFile(
  filePath: string,
  { durationMs, allowSplit = true }: AudioIntegrityOptions,
): Promise<AudioIntegrity> {
  activeDecodes += 1;
  try {
    if (canSplitDecode(durationMs, allowSplit) && durationMs != null) {
      const splitResult = await trySplitDecode(filePath, durationMs);
      if (splitResult) return splitResult;
    }
    return classifyDecodeRun(await decodeWithFfmpeg(filePath), durationMs);
  } finally {
    activeDecodes -= 1;
  }
}

export async function checkAudioIntegrity(
  filePath: string,
  options: AudioIntegrityOptions = {},
): Promise<AudioIntegrity> {
  const key = await fileCacheKey(filePath);
  if (!key) return { status: "unchecked", reason: "file is not on disk" };
  const cached = checked.get(key);
  if (cached) return cached;

  const result = await decodeFile(filePath, options);
  if (result.status === "unchecked") {
    logger.debug("matcher", "audio integrity check skipped", { filePath, reason: result.reason });
  }
  remember(key, result);
  return result;
}

// Only count contiguous near-silence that touches the start or end. Quiet
// passages in the middle of a recording still belong to its running time.
export async function measureBoundarySilenceMs(filePath: string, durationMs: number) {
  const run = await execFileAsync(
    "ffmpeg",
    [
      "-nostdin",
      "-hide_banner",
      "-nostats",
      "-loglevel",
      "info",
      "-i",
      filePath,
      "-map",
      "0:a:0",
      "-af",
      "silencedetect=n=-60dB:d=0.25",
      "-f",
      "null",
      "-",
    ],
    { timeout: 12_000, maxBuffer: 256 * 1024, windowsHide: true },
  ).catch(() => null);
  if (!run) return 0;
  const edgeToleranceMs = 50;
  let paddingMs = 0;
  for (const [, end, length] of run.stderr.matchAll(
    /silence_end: ([\d.]+)\s+\| silence_duration: ([\d.]+)/gu,
  )) {
    const endMs = Number(end) * 1000;
    const lengthMs = Number(length) * 1000;
    if (endMs - lengthMs <= edgeToleranceMs || Math.abs(endMs - durationMs) <= edgeToleranceMs) {
      paddingMs += lengthMs;
    }
  }
  return Math.round(paddingMs);
}
