import { spawn } from "node:child_process";
import { once } from "node:events";
import type { Readable } from "node:stream";
import trackBeats from "@audio/beat-track";
import Meyda from "meyda";
import type { Segment } from "./infiniteJukebox/types.ts";
import { jukeboxPlan } from "./infiniteJukebox.ts";

type BeatPlan = NonNullable<ReturnType<typeof jukeboxPlan>>;

export const sampleRate = 8000;
const frameSize = 512;
const hopSize = 80;
Meyda.sampleRate = sampleRate;
Meyda.bufferSize = 2048;

function loudness(samples: Float32Array) {
  let loudStart = -100;
  let loudMax = -100;
  const width = sampleRate / 20;
  for (let i = 0; i + width <= samples.length; i += width) {
    let energy = 0;
    for (const sample of samples.subarray(i, i + width)) energy += sample * sample;
    const db = 10 * Math.log10(energy / width + 1e-10);
    if (i === 0) loudStart = db;
    loudMax = Math.max(loudMax, db);
  }
  return { loudness_start: loudStart, loudness_max: loudMax };
}

function describeBeats(samples: Float32Array, times: Float64Array, confidence: number) {
  const beats: Segment[] = [];
  for (const [i, time] of times.entries()) {
    const next = times[i + 1];
    if (!next) break;
    const start = Math.round(time * sampleRate);
    const frame = samples.subarray(start, start + Meyda.bufferSize);
    if (frame.length < Meyda.bufferSize) break;
    const features = Meyda.extract(["chroma", "mfcc"], frame);
    if (!features?.chroma || !features.mfcc) throw new Error("Missing beat features");
    beats.push({
      start: time,
      confidence,
      duration: next - time,
      timbre: features.mfcc.slice(1),
      pitches: features.chroma,
      ...loudness(samples.subarray(start, Math.round(next * sampleRate))),
    });
  }
  return beats;
}

function analyzeRepeat(samples: Float32Array): BeatPlan | null {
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
  const segments = describeBeats(samples, times, confidence);
  const grid = segments.map(({ start, duration }) => ({ start, duration }));
  const duration = samples.length / sampleRate;
  const bars = grid.flatMap(({ start }, i) =>
    i % 4 === 0 ? [{ start, duration: (grid[i + 4]?.start ?? duration) - start }] : [],
  );
  return jukeboxPlan(
    { beats: grid, bars, segments, tatums: grid, sections: [{ start: 0, duration }] },
    bpm,
  );
}

const windowSeconds = 480;
const stepSeconds = 360;
const bytesPerSecond = sampleRate * Float32Array.BYTES_PER_ELEMENT;

function extendPlan(previous: BeatPlan | null, samples: Float32Array, offset: number) {
  const first = samples.findIndex((sample) => sample !== 0);
  if (first < 0) return previous;
  const silence = Math.floor(first / sampleRate);
  const plan = analyzeRepeat(samples.subarray(silence * sampleRate));
  if (!plan) return previous;
  const start = offset + silence;
  const beats = plan.beats.map((t) => t + start);
  const lastBranch = plan.lastBranch + start;
  const jumps = plan.jumps.map((j) => ({ ...j, enter: j.enter + start, exit: j.exit + start }));
  if (!previous) return { ...plan, beats, lastBranch, jumps };
  const lastExit = previous.jumps.at(-1)?.exit ?? 0;
  if (lastBranch <= lastExit) return previous;
  for (const jump of jumps) if (jump.exit > lastExit) previous.jumps.push(jump);
  previous.beats = [...new Set([...previous.beats, ...beats])].sort((a, b) => a - b);
  previous.lastBranch = lastBranch;
  return previous;
}

async function analyzeStream(stream: Readable) {
  const samples = new Float32Array(windowSeconds * sampleRate);
  const bytes = Buffer.from(samples.buffer);
  let offset = 0;
  let used = 0;
  let plan: BeatPlan | null = null;
  for await (const chunk of stream) {
    if (!Buffer.isBuffer(chunk)) throw new Error("Invalid PCM data");
    let position = 0;
    while (position < chunk.length) {
      if (used === bytes.length) {
        plan = extendPlan(plan, samples, offset);
        bytes.copyWithin(0, stepSeconds * bytesPerSecond);
        used -= stepSeconds * bytesPerSecond;
        offset += stepSeconds;
      }
      const copied = chunk.copy(bytes, used, position);
      position += copied;
      used += copied;
    }
  }
  return extendPlan(plan, samples.subarray(0, used / Float32Array.BYTES_PER_ELEMENT), offset);
}

export async function analyzeSmartRepeatFile(filePath: string) {
  const child = spawn(
    "ffmpeg",
    [
      "-nostdin",
      "-v",
      "error",
      "-xerror",
      "-protocol_whitelist",
      "file,pipe",
      "-i",
      filePath,
      "-map",
      "0:a:0",
      "-ac",
      "1",
      "-ar",
      String(sampleRate),
      "-f",
      "f32le",
      "pipe:1",
    ],
    { stdio: ["ignore", "pipe", "ignore"] },
  );
  const timer = setTimeout(() => child.kill("SIGKILL"), 5 * 60_000);
  try {
    const [, plan] = await Promise.all([once(child, "close"), analyzeStream(child.stdout)]);
    if (child.exitCode !== 0) throw new Error("Smart Repeat audio decoding failed");
    return plan;
  } finally {
    clearTimeout(timer);
    if (child.exitCode === null) child.kill("SIGKILL");
  }
}
