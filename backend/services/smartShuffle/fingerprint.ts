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

function normalize(values: number[], weight = 1) {
  const scale = Math.sqrt(weight) / Math.max(1e-10, Math.hypot(...values));
  return values.map((x) => x * scale);
}

const stride = 39;
const byte = (x: number) => Math.min(255, Math.max(0, Math.round(x)));
const decibels = (x: number) => (x - 200) / 2;

export function packBeats(beats: Beat[]) {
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
    data.writeFloatLE(b.time, offset);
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
  return Number.isFinite(bpm) ? { bpm, data } : null;
}

const pitchWeight = 0.38;
const minSimilarity = 0.9;
const bandPower = Array.from({ length: 256 }, (_, b) => 10 ** (decibels(b) / 27));
const energy = Array.from({ length: 256 }, (_, b) =>
  normalize(
    [-18, -12, -6, 0, 6].map((d) => 10 ** -(((decibels(b) - d) / 7) ** 2)),
    0.025,
  ),
);

export function readBeats(data: Buffer) {
  const beats = Array.from({ length: data.length / stride }, (_, i) => {
    const offset = i * stride;
    const band = Array.from(data.subarray(offset + 6, offset + 19));
    const contour = Array.from(data.subarray(offset + 19, offset + 23));
    const tone = Array.from(data.subarray(offset + 23, offset + 35));
    const pulse = Array.from(data.subarray(offset + 35, offset + 39));
    const mean = tone.reduce((a, b) => a + b) / 12;
    const vector = Float32Array.of(
      ...normalize(
        tone.map((x) => Math.max(0, x - 0.48 * mean)),
        pitchWeight,
      ),
      ...normalize(pulse, 0.3),
      ...normalize(
        band.map((x) => at(bandPower, x)),
        0.22,
      ),
      ...contour.flatMap((x) => at(energy, x)),
    );
    return {
      time: data.readFloatLE(offset),
      level: decibels(at(data, offset + 5)),
      band: band.map(decibels),
      contour: contour.map(decibels),
      vector,
      harmony: normalize(tone.map((x) => Math.max(0, x - mean))),
    };
  });
  const bars = [];
  for (let i = 8; i < beats.length - 11; i++) {
    if (!data[i * stride + 4]) continue;
    const start = at(beats, i).time;
    const period = (at(beats, i + 4).time - start) / 4;
    if (period <= 0.28 || period >= 0.88) continue;
    const bar = beats.slice(i, i + 4);
    if (bar.some((b, k) => b.level <= -10 || Math.abs(b.time - start - k * period) >= 0.024))
      continue;
    let accent = 0;
    for (let j = -8; j < 8; j++)
      for (let k = 9; k < 12; k++)
        accent += (at(at(beats, i + j).band, k) * (j % 2 === 0 ? 1 : -1)) / 24;
    bars.push({ i, start, period, accent });
  }
  return { beats, bars };
}

type Song = ReturnType<typeof readBeats>;
export type Match = { exit: number; enter: number; overlap: number; score: number };

function dot(a: Float32Array | number[], b: Float32Array | number[]) {
  let value = 0;
  for (let i = 0; i < a.length; i++) value += (a[i] ?? 0) * (b[i] ?? 0);
  return value;
}

function beatSimilarity(a: Float32Array, b: Float32Array) {
  let score = 0;
  for (let i = 0; i < 12; i++) score += (a[i] ?? 0) * (b[i] ?? 0);
  // The remaining normalized features can add at most 1 - pitchWeight, plus float rounding.
  if (score + (1 - pitchWeight) + 1e-6 < minSimilarity) return 0;
  for (let i = 12; i < a.length; i++) score += (a[i] ?? 0) * (b[i] ?? 0);
  return score;
}

function rank(a: Song["beats"], b: Song["beats"], i: number, j: number, ratio: number) {
  let sim = 0,
    harmony = 0,
    level = 0,
    contour = 0,
    drift = 0;
  for (let k = 0; k < 4; k++) {
    const x = at(a, i + k),
      y = at(b, j + k);
    const score = beatSimilarity(x.vector, y.vector);
    if (score < minSimilarity) return 0;
    sim += score / 4;
    harmony += dot(x.harmony, y.harmony) / 4;
    level += (x.level - y.level) / 4;
    for (let h = 0; h < 4; h++) contour += Math.abs(at(x.contour, h) - at(y.contour, h)) / 16;
    drift = Math.max(
      drift,
      Math.abs(at(a, i + k + 1).time - at(a, i).time - (at(b, j + k + 1).time - at(b, j).time)),
    );
  }
  if (harmony < 0.61 || Math.abs(level) > 3.5 || drift > 0.031) return 0;
  let prev = 0,
    next = 0,
    timbre = 0;
  for (let k = 0; k < 4; k++) {
    prev += dot(at(a, i + k - 4).vector, at(b, j + k - 4).vector) / 4;
    next += dot(at(a, i + k + 4).vector, at(b, j + k + 4).vector) / 4;
  }
  if (Math.min(prev, next) < 0.7) return 0;
  for (let h = 0; h < 13; h++) {
    let diff = 0;
    for (let k = 0; k < 4; k++) diff += at(at(a, i + k).band, h) - at(at(b, j + k).band, h);
    timbre += Math.abs(diff) / 52;
  }
  if (timbre > 5.5) return 0;
  return (
    1 -
    (0.25 * (1 - sim) +
      0.3 * (1 - harmony) +
      0.14 * (2 - prev - next) +
      0.022 * timbre +
      0.017 * contour +
      0.012 * Math.abs(level) +
      Math.abs(Math.log(ratio)) * 2 +
      drift * 1.2)
  );
}

export function matchSongs(a: Song, b: Song) {
  const candidates = new Map<number, Match>();
  for (const x of a.bars)
    for (const y of b.bars) {
      const ratio = x.period / y.period;
      if (ratio < 0.985 || ratio > 1.01512 || x.accent * y.accent < -1.5) continue;
      const score = rank(a.beats, b.beats, x.i, y.i, ratio);
      if (score <= 0.72) continue;
      const key = Math.floor(x.i / 8) * b.beats.length + Math.floor(y.i / 8);
      if ((candidates.get(key)?.score ?? 0) >= score) continue;
      const overlap = 4 * Math.sqrt(x.period * y.period);
      candidates.set(key, {
        exit: x.start + 2 * x.period - overlap / 2,
        enter: y.start + 2 * y.period - overlap / 2,
        overlap,
        score,
      });
    }
  return distinctMatches([...candidates.values()]);
}

function distinctMatches(candidates: Match[]) {
  const matches: Match[] = [];
  candidates.sort((a, b) => b.score - a.score);
  for (const direction of [1, -1]) {
    const reset = candidates.find((m) => (m.exit - m.enter) * direction >= 24);
    if (reset) matches.push(reset);
  }
  for (const match of candidates) {
    if (
      matches.some((m) => Math.abs(m.exit - match.exit) < 8 || Math.abs(m.enter - match.enter) < 8)
    )
      continue;
    matches.push(match);
    if (matches.length === 12) return matches;
  }
  for (const match of candidates) {
    if (
      matches.some((m) => Math.abs(m.exit - match.exit) < 4 && Math.abs(m.enter - match.enter) < 4)
    )
      continue;
    matches.push(match);
    if (matches.length >= 12) break;
  }
  return matches;
}
