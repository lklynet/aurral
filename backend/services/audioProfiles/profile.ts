import { at } from "./at.ts";

type Beat = {
  time: number;
  level: number;
  band: number[];
  contour: number[];
  tone: number[];
  pulse: number[];
};

function percentile(values: number[], p: number) {
  return at(
    values.sort((a, b) => a - b),
    Math.floor(values.length * p),
  );
}

function normalize(values: number[]) {
  const scale = 1 / Math.max(1e-10, Math.hypot(...values));
  return values.map((x) => x * scale);
}

// Keep the same beat layout while converting existing full-song analyses.
const stride = 39;
const dimensions = 24;
const featureCount = dimensions * 2;
export const profileBytes = featureCount * 4;
const byte = (x: number) => Math.min(255, Math.max(0, Math.round(x)));
const decibels = (x: number) => (x - 200) / 2;

export function profileFromBeats(beats: Beat[]) {
  const reference = percentile(
    beats.map((b) => b.level),
    0.88,
  );
  const attack = percentile(
    beats.flatMap((b) => b.pulse),
    0.8,
  );
  const data = Buffer.alloc(beats.length * stride);
  for (const [i, b] of beats.entries()) {
    const offset = i * stride;
    data[offset + 4] = Number(at(b.pulse, 0) > 0.6 * attack);
    data.set(
      [b.level, ...b.band, ...b.contour].map((x) => byte(200 + (x - reference) * 2)),
      offset + 5,
    );
    data.set(
      [...normalize(b.tone), ...normalize(b.pulse)].map((x) => byte(x * 255)),
      offset + 23,
    );
  }
  const lengths = beats.slice(1).map((b, i) => b.time - at(beats, i).time);
  const bpm = 60 / percentile(lengths, 0.5);
  const features = summarizeBeats(data);
  return features && Number.isFinite(bpm) ? { bpm, data: features } : null;
}

function beatFeatures(data: Buffer, offset: number, level: number, values: Float64Array) {
  for (let j = 0; j < 13; j++) values[j] = Math.max(-80, (data[offset + 6 + j] ?? 0) - level);
  values[13] = level - 200;
  values[14] = data[offset + 4] ?? 0;
  let tone = 0;
  for (let j = 0; j < 12; j++) tone += data[offset + 23 + j] ?? 0;
  values[15] = tone;
  for (let j = 0; j < 4; j++) {
    values[16 + j] = data[offset + 35 + j] ?? 0;
    values[20 + j] = (data[offset + 19 + j] ?? 0) - level;
  }
}

export function summarizeBeats(data: Buffer) {
  const beats = data.length / stride;
  if (!Number.isInteger(beats) || beats < 12) return null;
  const values = new Float64Array(dimensions);
  const sums = new Float64Array(values.length);
  const squares = new Float64Array(values.length);
  let count = 0;
  for (let i = Math.ceil(beats * 0.04); i <= beats * 0.96; i++) {
    const offset = i * stride;
    const level = data[offset + 5] ?? 0;
    if (decibels(level) < -24) continue;
    beatFeatures(data, offset, level, values);
    for (let j = 0; j < values.length; j++) {
      const value = values[j] ?? 0;
      sums[j] = (sums[j] ?? 0) + value;
      squares[j] = (squares[j] ?? 0) + value * value;
    }
    count++;
  }
  if (count < 12) return null;
  const mean = sums.map((sum) => sum / count);
  const spread = squares.map((sum, j) => Math.sqrt(Math.max(0, sum / count - at(mean, j) ** 2)));
  const features = Buffer.alloc(profileBytes);
  [...mean, ...spread].forEach((value, i) => features.writeFloatLE(value, i * 4));
  return features;
}

export function readFeatures(data: Buffer) {
  if (data.length !== profileBytes) return null;
  return Array.from({ length: featureCount }, (_, i) => data.readFloatLE(i * 4));
}

export type RawBeatBuffers = {
  count: number;
  times: Float64Array;
  levels: Float32Array;
  bands: Float32Array;
  tones: Float32Array;
  pulses: Float32Array;
  contours: Float32Array;
  sortScratch: Float64Array;
  values: Float64Array;
  sums: Float64Array;
  squares: Float64Array;
};

function percentileSlice(src: ArrayLike<number>, len: number, p: number, scratch: Float64Array) {
  for (let i = 0; i < len; i++) scratch[i] = src[i] ?? 0;
  const view = scratch.subarray(0, len);
  view.sort();
  return view[Math.floor(len * p)] ?? 0;
}

function normHypot(arr: Float32Array, off: number, len: number) {
  let sumSq = 0;
  for (let i = 0; i < len; i++) {
    const v = arr[off + i] ?? 0;
    sumSq += v * v;
  }
  return 1 / Math.max(1e-10, Math.sqrt(sumSq));
}

function fillRawBeatValues(
  buf: RawBeatBuffers,
  i: number,
  reference: number,
  attack: number,
  levelByte: number,
) {
  const { bands, tones, pulses, contours, values } = buf;
  const bOff = i * 13;
  for (let j = 0; j < 13; j++) {
    const bandByte = byte(200 + ((bands[bOff + j] ?? 0) - reference) * 2);
    values[j] = Math.max(-80, bandByte - levelByte);
  }
  values[13] = levelByte - 200;
  const pOff = i * 4;
  values[14] = (pulses[pOff] ?? 0) > 0.6 * attack ? 1 : 0;
  const tOff = i * 12;
  const tScale = normHypot(tones, tOff, 12) * 255;
  let toneSum = 0;
  for (let j = 0; j < 12; j++) toneSum += byte((tones[tOff + j] ?? 0) * tScale);
  values[15] = toneSum;
  const pScale = normHypot(pulses, pOff, 4) * 255;
  for (let j = 0; j < 4; j++) {
    values[16 + j] = byte((pulses[pOff + j] ?? 0) * pScale);
    values[20 + j] = byte(200 + ((contours[pOff + j] ?? 0) - reference) * 2) - levelByte;
  }
}

const f64 = (a: Float64Array, i: number) => a[i] ?? 0;
const f32 = (a: Float32Array, i: number) => a[i] ?? 0;

function medianBpm(times: Float64Array, beats: number, scratch: Float64Array) {
  const lenCount = beats - 1;
  for (let i = 0; i < lenCount; i++) scratch[i] = f64(times, i + 1) - f64(times, i);
  const lenView = scratch.subarray(0, lenCount);
  lenView.sort();
  return 60 / f64(lenView, Math.floor(lenCount * 0.5));
}

export function profileFromRawBeats(buf: RawBeatBuffers) {
  const { count: beats, times, levels, pulses, sortScratch, values, sums, squares } = buf;
  if (beats < 12) return null;
  const reference = percentileSlice(levels, beats, 0.88, sortScratch);
  const attack = percentileSlice(pulses, beats * 4, 0.8, sortScratch);
  sums.fill(0);
  squares.fill(0);

  let used = 0;
  const lo = Math.ceil(beats * 0.04);
  const hi = Math.floor(beats * 0.96);
  for (let i = lo; i <= hi; i++) {
    const levelByte = byte(200 + (f32(levels, i) - reference) * 2);
    if (decibels(levelByte) < -24) continue;
    fillRawBeatValues(buf, i, reference, attack, levelByte);
    for (let j = 0; j < dimensions; j++) {
      const value = f64(values, j);
      sums[j] = f64(sums, j) + value;
      squares[j] = f64(squares, j) + value * value;
    }
    used++;
  }
  if (used < 12) return null;

  const bpm = medianBpm(times, beats, sortScratch);
  if (!Number.isFinite(bpm)) return null;

  const features = Buffer.allocUnsafe(profileBytes);
  for (let j = 0; j < dimensions; j++) {
    const mean = f64(sums, j) / used;
    const spread = Math.sqrt(Math.max(0, f64(squares, j) / used - mean * mean));
    features.writeFloatLE(mean, j * 4);
    features.writeFloatLE(spread, (dimensions + j) * 4);
  }
  return { bpm, data: features };
}
