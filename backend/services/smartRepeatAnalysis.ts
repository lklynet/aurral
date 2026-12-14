import { spawn } from "node:child_process";
import { once } from "node:events";
import type { Readable } from "node:stream";
import { analyze, sampleRate } from "../../lib/musicAnalysis.ts";
import { jumpPoints, match } from "../../lib/beatMatch.ts";
import type { Jump, RepeatPlan } from "../../lib/smartRepeat.ts";

function analyzeRepeat(samples: Float32Array): RepeatPlan | null {
  const track = analyze("", samples);
  if (!track) return null;
  const { points, bpm } = jumpPoints(samples, track);
  const jumps: Jump[] = [];
  for (const exit of points) {
    if (exit.at < (samples.length / sampleRate) * 0.5) continue;
    const options: Jump[] = [];
    for (const enter of points) {
      if (exit.at - enter.at < 24) break;
      const fit = match(exit, enter);
      if (fit.score >= 0.76 && fit.harmony >= 0.74 && fit.rhythm >= 0.8 && fit.accent >= 0.76) {
        options.push({ exit: exit.at, enter: enter.at, score: fit.score });
      }
    }
    jumps.push(...options.sort((a, b) => b.score - a.score).slice(0, 4));
  }
  return jumps.length ? { overlap: 240 / bpm, jumps } : null;
}

const windowSeconds = 480;
const stepSeconds = 360;
const bytesPerSecond = sampleRate * Float32Array.BYTES_PER_ELEMENT;

function windowPlan(samples: Float32Array, offset: number) {
  const plan = analyzeRepeat(samples);
  if (!plan) return null;
  for (const jump of plan.jumps) {
    jump.enter += offset;
    jump.exit += offset;
  }
  return plan;
}

async function analyzeStream(stream: Readable) {
  const samples = new Float32Array(windowSeconds * sampleRate);
  const bytes = Buffer.from(samples.buffer);
  let offset = 0;
  let used = 0;
  let plan: RepeatPlan | null = null;
  for await (const chunk of stream) {
    if (!Buffer.isBuffer(chunk)) throw new Error("Invalid PCM data");
    let position = 0;
    while (position < chunk.length) {
      if (used === bytes.length) {
        plan = windowPlan(samples, offset) ?? plan;
        bytes.copyWithin(0, stepSeconds * bytesPerSecond);
        used -= stepSeconds * bytesPerSecond;
        offset += stepSeconds;
      }
      const copied = chunk.copy(bytes, used, position);
      position += copied;
      used += copied;
    }
  }
  const duration = offset + used / bytesPerSecond;
  const last = windowPlan(samples.subarray(0, used / Float32Array.BYTES_PER_ELEMENT), offset);
  return latestPlan(plan, last, duration);
}

function latestPlan(plan: RepeatPlan | null, last: RepeatPlan | null, duration: number) {
  const best = (last?.jumps.at(-1)?.exit ?? 0) > (plan?.jumps.at(-1)?.exit ?? 0) ? last : plan;
  if (!best) return null;
  const jumps = best.jumps.filter((jump) => jump.exit >= duration / 2);
  return jumps.length ? { overlap: best.overlap, jumps } : null;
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
