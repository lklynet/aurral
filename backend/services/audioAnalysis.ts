import { spawn } from "node:child_process";
import { once } from "node:events";
import type { Readable } from "node:stream";
import trackBeats from "@audio/beat-track";

export const sampleRate = 8000;
const frameSize = 512;
const hopSize = 80;

export function beatGrid(samples: Float32Array) {
  if (samples.length < sampleRate) return null;
  const { beats, bpm, confidence } = trackBeats(samples, {
    fs: sampleRate,
    frameSize,
    hopSize,
    tightness: 100,
  });
  if (!bpm || confidence < 0.04) return null;
  // The tracker timestamps the start of the analysis frame, before the attack.
  const times = beats.map(
    (time) => Math.round((time + (frameSize / 2 + hopSize) / sampleRate) * 1000) / 1000,
  );
  return { times, confidence, bpm };
}

export async function decodeAudio<T>(
  filePath: string,
  channels: number,
  rate: number,
  analyze: (stream: Readable) => Promise<T>,
  background?: { start: number; seconds: number; signal: AbortSignal },
) {
  const format = background ? "s16le" : "f32le";
  const resampleArgs = background
    ? ["-af", `asetnsamples=32768:pad=0,aresample=${rate}:filter_size=8:phase_shift=6`]
    : ["-ar", String(rate)];
  const child = spawn(
    "ffmpeg",
    [
      "-nostdin",
      "-v",
      background ? "info" : "error",
      ...(background
        ? ["-hide_banner", "-nostats", "-benchmark", "-threads", "1", "-filter_threads", "1"]
        : []),
      "-protocol_whitelist",
      "file,pipe",
      ...(background?.start ? ["-ss", String(background.start)] : []),
      "-i",
      filePath,
      "-map",
      "0:a:0",
      ...(background
        ? ["-vn", "-sn", "-dn", "-t", String(background.seconds), "-threads:a", "1"]
        : []),
      "-ac",
      String(channels),
      ...resampleArgs,
      "-f",
      format,
      "pipe:1",
    ],
    { stdio: ["ignore", "pipe", "pipe"], signal: background?.signal, killSignal: "SIGKILL" },
  );
  let tail = "";
  child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
    tail = (tail + chunk).slice(-1024);
  });
  const timer = setTimeout(() => child.kill("SIGKILL"), 5 * 60_000);
  try {
    const [, plan] = await Promise.all([once(child, "close"), analyze(child.stdout)]);
    const timing = /bench:\s+utime=([\d.]+)s stime=([\d.]+)s/.exec(tail);
    const cpuMs = timing ? (Number(timing[1]) + Number(timing[2])) * 1000 : null;
    return child.exitCode === 0 ? { result: plan, cpuMs } : null;
  } finally {
    clearTimeout(timer);
    if (child.exitCode === null) child.kill("SIGKILL");
  }
}
