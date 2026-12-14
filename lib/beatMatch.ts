import { attacks, describe, sampleRate, type Track } from "./musicAnalysis.ts";

const context = 12;
const overlap = 0.006;

function beatPattern(samples: Float32Array, track: Track) {
  const beat = 60 / track.bpm;
  const first = track.start % (4 * beat);
  const count = Math.floor((samples.length / sampleRate - first) / beat);
  const hits = attacks(samples);
  let cursor = 0;
  return Array.from({ length: count }, (_, i) => {
    const time = first + i * beat;
    const start = Math.round(time * sampleRate);
    const sound = describe(samples.subarray(start, start + Math.round(beat * sampleRate)), 1);
    const drums = new Float64Array(4);
    let accent = 0;
    for (let step = 0; step < 4; step++) {
      const target = time + (step * beat) / 4;
      while (cursor < hits.length) {
        const hit = hits[cursor];
        if (!hit || hit.time > target + 0.045) break;
        cursor++;
        if (hit.time < target - 0.045 || hit.weight <= (drums[step] ?? 0)) continue;
        drums[step] = hit.weight;
        if (!step) accent = hit.time;
      }
    }
    return { ...sound, level: sound.level * track.gain, drums, accent };
  });
}

export function jumpPoints(samples: Float32Array, track: Track) {
  const beats = beatPattern(samples, track);
  const points = [];
  for (let i = 4; i + 4 <= beats.length; i += 4) {
    const hit = beats[i];
    if (!hit || hit.accent < context + 0.01 || hit.accent + context > samples.length / sampleRate)
      continue;
    const strength = (hit.drums[0] ?? 0) * track.gain;
    if (strength < 0.1) continue;
    const bars = beats.slice(i - 4, i + 4);
    const level = bars.reduce((sum, b) => sum + b.level, 0) / 8;
    if (level < 0.075) continue;
    const drums = Float64Array.from(bars.flatMap((b) => Array.from(b.drums)));
    const norm = Math.hypot(...drums);
    points.push({
      at: hit.accent - overlap - 0.004,
      strength,
      level,
      brightness: bars.reduce((sum, b) => sum + b.brightness, 0) / 8,
      drums: drums.map((v) => v / norm),
      notes: bars.map((b) => b.notes),
    });
  }
  return { file: track.file, bpm: track.bpm, gain: track.gain, points };
}

export type Song = ReturnType<typeof jumpPoints>;
type Point = Song["points"][number];

function dot(a: Float64Array, b: Float64Array) {
  let sum = 0;
  for (let i = 0; i < a.length; i++) sum += (a[i] ?? 0) * (b[i] ?? 0);
  return sum;
}

export function match(a: Point, b: Point) {
  const rhythm = dot(a.drums, b.drums);
  const notes = a.notes.map((n, i) => {
    const other = b.notes[i];
    return other ? dot(n, other) : 0;
  });
  const harmony = notes.reduce((x, y) => x + y, 0) / notes.length;
  const accent = notes[4] ?? 0;
  const level = Math.abs(Math.log(a.level / b.level));
  const color = Math.abs(Math.log(a.brightness / b.brightness));
  const impact = Math.abs(Math.log(a.strength / b.strength));
  const score =
    0.46 * harmony + 0.14 * accent + 0.4 * rhythm - 0.15 * level - 0.1 * color - 0.04 * impact;
  return { harmony, rhythm, accent, score };
}
