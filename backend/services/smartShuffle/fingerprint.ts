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
  const values = new Float64Array(24);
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
  return [...mean, ...spread];
}

const pitchWeight = 0.38;
const pitchSqrt = Math.sqrt(pitchWeight);
const pulseSqrt = Math.sqrt(0.3);
const bandSqrt = Math.sqrt(0.22);
const minSimilarity = 0.9;
// Remaining normalized features can add at most 1 - pitchWeight, plus float rounding.
const minPitchSimilarity = minSimilarity - (1 - pitchWeight) - 1e-6;

const dbTable = new Float32Array(256);
const bandPower = new Float32Array(256);
const energyFlat = new Float32Array(256 * 5);
const energyCenters = [-18, -12, -6, 0, 6];

for (let b = 0; b < 256; b++) {
  const d = decibels(b);
  dbTable[b] = d;
  bandPower[b] = 10 ** (d / 27);
  const weights = normalize(
    energyCenters.map((center) => 10 ** -(((d - center) / 7) ** 2)),
    0.025,
  );
  for (let k = 0; k < 5; k++) energyFlat[b * 5 + k] = at(weights, k);
}

type BeatBuffers = {
  times: Float32Array;
  levels: Float32Array;
  bands: Float32Array;
  contours: Float32Array;
  pitchVec: Float32Array;
  restVec: Float32Array;
  harmony: Float32Array;
};

function unpackToneVectors(
  data: Buffer,
  off: number,
  pitchVec: Float32Array,
  harmony: Float32Array,
  pOff: number,
) {
  let toneSum = 0;
  for (let k = 0; k < 12; k++) toneSum += data[off + 23 + k] ?? 0;
  const mean = toneSum / 12;
  const mean48 = 0.48 * mean;

  let toneSumSq = 0;
  let harmonySumSq = 0;
  for (let k = 0; k < 12; k++) {
    const tv = data[off + 23 + k] ?? 0;
    const p = tv > mean48 ? tv - mean48 : 0;
    pitchVec[pOff + k] = p;
    toneSumSq += p * p;
    const h = tv > mean ? tv - mean : 0;
    harmony[pOff + k] = h;
    harmonySumSq += h * h;
  }
  const toneScale = pitchSqrt / Math.max(1e-10, Math.sqrt(toneSumSq));
  const harmonyScale = 1 / Math.max(1e-10, Math.sqrt(harmonySumSq));
  for (let k = 0; k < 12; k++) {
    pitchVec[pOff + k] = (pitchVec[pOff + k] ?? 0) * toneScale;
    harmony[pOff + k] = (harmony[pOff + k] ?? 0) * harmonyScale;
  }
}

function unpackBandAndContour(data: Buffer, off: number, restVec: Float32Array, rOff: number) {
  let bandSumSq = 0;
  for (let k = 0; k < 13; k++) {
    const bp = bandPower[data[off + 6 + k] ?? 0] ?? 0;
    bandSumSq += bp * bp;
  }
  const bandScale = bandSqrt / Math.max(1e-10, Math.sqrt(bandSumSq));
  for (let k = 0; k < 13; k++) {
    restVec[rOff + 4 + k] = (bandPower[data[off + 6 + k] ?? 0] ?? 0) * bandScale;
  }
  for (let k = 0; k < 4; k++) {
    const eOff = (data[off + 19 + k] ?? 0) * 5;
    const dst = rOff + 17 + k * 5;
    for (let u = 0; u < 5; u++) restVec[dst + u] = energyFlat[eOff + u] ?? 0;
  }
}

function unpackRestVector(data: Buffer, off: number, restVec: Float32Array, rOff: number) {
  let pulseSumSq = 0;
  for (let k = 0; k < 4; k++) {
    const pu = data[off + 35 + k] ?? 0;
    pulseSumSq += pu * pu;
  }
  const pulseScale = pulseSqrt / Math.max(1e-10, Math.sqrt(pulseSumSq));
  for (let k = 0; k < 4; k++) restVec[rOff + k] = (data[off + 35 + k] ?? 0) * pulseScale;
  unpackBandAndContour(data, off, restVec, rOff);
}

function unpackBeatScalars(data: Buffer, i: number, out: BeatBuffers) {
  const off = i * stride;
  out.times[i] = data.readFloatLE(off);
  out.levels[i] = dbTable[data[off + 5] ?? 0] ?? 0;
  const bOff = i * 13;
  for (let k = 0; k < 13; k++) out.bands[bOff + k] = dbTable[data[off + 6 + k] ?? 0] ?? 0;
  const cOff = i * 4;
  for (let k = 0; k < 4; k++) out.contours[cOff + k] = dbTable[data[off + 19 + k] ?? 0] ?? 0;
}

function barAccentAt(bands: Float32Array, i: number) {
  let accent = 0;
  for (let j = -8; j < 8; j++) {
    const sign = (j & 1) === 0 ? 1 : -1;
    const bo = (i + j) * 13;
    accent += (((bands[bo + 9] ?? 0) + (bands[bo + 10] ?? 0) + (bands[bo + 11] ?? 0)) * sign) / 24;
  }
  return accent;
}

function barMeanLevel(
  times: Float32Array,
  levels: Float32Array,
  i: number,
  start: number,
  period: number,
) {
  let sum = 0;
  for (let k = 0; k < 4; k++) {
    const lv = levels[i + k] ?? 0;
    if (lv <= -10 || Math.abs((times[i + k] ?? 0) - start - k * period) >= 0.024) return null;
    sum += lv;
  }
  return sum * 0.25;
}

function collectBars(data: Buffer, count: number, out: BeatBuffers) {
  const rawBars: { i: number; start: number; period: number; accent: number; meanLevel: number }[] =
    [];
  for (let i = 8; i < count - 11; i++) {
    if (!data[i * stride + 4]) continue;
    const start = out.times[i] ?? 0;
    const period = ((out.times[i + 4] ?? 0) - start) / 4;
    if (period <= 0.28 || period >= 0.88) continue;
    const meanLevel = barMeanLevel(out.times, out.levels, i, start, period);
    if (meanLevel === null) continue;
    rawBars.push({ i, start, period, accent: barAccentAt(out.bands, i), meanLevel });
  }
  rawBars.sort((a, b) => a.period - b.period);

  const barCount = rawBars.length;
  const barI = new Int32Array(barCount);
  const barStart = new Float32Array(barCount);
  const barPeriod = new Float64Array(barCount);
  const barAccent = new Float32Array(barCount);
  const barLevel = new Float32Array(barCount);
  const barPitch0 = new Float32Array(barCount * 12);

  for (let idx = 0; idx < barCount; idx++) {
    const bar = at(rawBars, idx);
    barI[idx] = bar.i;
    barStart[idx] = bar.start;
    barPeriod[idx] = bar.period;
    barAccent[idx] = bar.accent;
    barLevel[idx] = bar.meanLevel;
    const srcOff = bar.i * 12;
    const dstOff = idx * 12;
    for (let k = 0; k < 12; k++) barPitch0[dstOff + k] = out.pitchVec[srcOff + k] ?? 0;
  }
  return { barCount, barI, barStart, barPeriod, barAccent, barLevel, barPitch0 };
}

export function readBeats(data: Buffer) {
  const count = (data.length / stride) | 0;
  const buffers: BeatBuffers = {
    times: new Float32Array(count),
    levels: new Float32Array(count),
    bands: new Float32Array(count * 13),
    contours: new Float32Array(count * 4),
    pitchVec: new Float32Array(count * 12),
    restVec: new Float32Array(count * 37),
    harmony: new Float32Array(count * 12),
  };

  for (let i = 0; i < count; i++) {
    const off = i * stride;
    unpackBeatScalars(data, i, buffers);
    unpackToneVectors(data, off, buffers.pitchVec, buffers.harmony, i * 12);
    unpackRestVector(data, off, buffers.restVec, i * 37);
  }

  return { count, ...buffers, ...collectBars(data, count, buffers) };
}

type Song = ReturnType<typeof readBeats>;
export type Match = { exit: number; enter: number; overlap: number; score: number };

function dotRange(a: Float32Array, aOff: number, b: Float32Array, bOff: number, len: number) {
  let sum = 0;
  for (let k = 0; k < len; k++) sum += (a[aOff + k] ?? 0) * (b[bOff + k] ?? 0);
  return sum;
}

function barSimilarity(a: Song, b: Song, i: number, j: number, pitchScore0: number) {
  let s0 = pitchScore0 + dotRange(a.restVec, i * 37, b.restVec, j * 37, 37);
  if (s0 < minSimilarity) return 0;
  let sim = s0;
  for (let k = 1; k < 4; k++) {
    const ai = i + k;
    const bj = j + k;
    const pitch = dotRange(a.pitchVec, ai * 12, b.pitchVec, bj * 12, 12);
    if (pitch < minPitchSimilarity) return 0;
    const sc = pitch + dotRange(a.restVec, ai * 37, b.restVec, bj * 37, 37);
    if (sc < minSimilarity) return 0;
    sim += sc;
  }
  return sim * 0.25;
}

function barHarmonyContourDrift(a: Song, b: Song, i: number, j: number) {
  const aStart = a.times[i] ?? 0;
  const bStart = b.times[j] ?? 0;
  let harmonyScore = 0;
  let contour = 0;
  let drift = 0;
  for (let k = 0; k < 4; k++) {
    const ai = i + k;
    const bj = j + k;
    harmonyScore += dotRange(a.harmony, ai * 12, b.harmony, bj * 12, 12);
    const ac = ai * 4;
    const bc = bj * 4;
    for (let h = 0; h < 4; h++)
      contour += Math.abs((a.contours[ac + h] ?? 0) - (b.contours[bc + h] ?? 0));
    const d = Math.abs((a.times[ai + 1] ?? 0) - aStart - ((b.times[bj + 1] ?? 0) - bStart));
    if (d > drift) drift = d;
  }
  return { harmonyScore: harmonyScore * 0.25, contour: contour * 0.0625, drift };
}

function contextSimilarity(a: Song, b: Song, i: number, j: number) {
  let sim = 0;
  for (let k = 0; k < 4; k++) {
    const ai = i + k;
    const bj = j + k;
    sim +=
      dotRange(a.pitchVec, ai * 12, b.pitchVec, bj * 12, 12) +
      dotRange(a.restVec, ai * 37, b.restVec, bj * 37, 37);
  }
  return sim * 0.25;
}

function barTimbreDiff(a: Float32Array, i: number, b: Float32Array, j: number) {
  let timbre = 0;
  for (let h = 0; h < 13; h++) {
    let diff = 0;
    for (let k = 0; k < 4; k++) {
      diff += (a[(i + k) * 13 + h] ?? 0) - (b[(j + k) * 13 + h] ?? 0);
    }
    timbre += Math.abs(diff);
  }
  return timbre / 52;
}

function rankRest(
  a: Song,
  b: Song,
  i: number,
  j: number,
  ratio: number,
  levelDiff: number,
  pitchScore0: number,
) {
  const sim = barSimilarity(a, b, i, j, pitchScore0);
  if (!sim) return 0;
  const { harmonyScore, contour, drift } = barHarmonyContourDrift(a, b, i, j);
  if (harmonyScore < 0.61 || drift > 0.031) return 0;
  const prev = contextSimilarity(a, b, i - 4, j - 4);
  if (prev < 0.7) return 0;
  const next = contextSimilarity(a, b, i + 4, j + 4);
  if (next < 0.7) return 0;
  const timbre = barTimbreDiff(a.bands, i, b.bands, j);
  if (timbre > 5.5) return 0;
  return (
    1 -
    (0.25 * (1 - sim) +
      0.3 * (1 - harmonyScore) +
      0.14 * (2 - prev - next) +
      0.022 * timbre +
      0.017 * contour +
      0.012 * Math.abs(levelDiff) +
      Math.abs(Math.log(ratio)) * 2 +
      drift * 1.2)
  );
}

function recordCandidate(
  a: Song,
  b: Song,
  xi: number,
  yi: number,
  xp: number,
  levelDiff: number,
  pitchScore: number,
  candidates: Map<number, Match>,
) {
  const yp = b.barPeriod[yi] ?? 0;
  const ratio = xp / yp;
  if (ratio < 0.985 || ratio > 1.01512) return;

  const xIdx = a.barI[xi] ?? 0;
  const yIdx = b.barI[yi] ?? 0;
  const score = rankRest(a, b, xIdx, yIdx, ratio, levelDiff, pitchScore);
  if (score <= 0.72) return;

  const key = (xIdx >> 3) * b.count + (yIdx >> 3);
  if ((candidates.get(key)?.score ?? 0) >= score) return;
  const overlap = 4 * Math.sqrt(xp * yp);
  candidates.set(key, {
    exit: (a.barStart[xi] ?? 0) + 2 * xp - overlap / 2,
    enter: (b.barStart[yi] ?? 0) + 2 * yp - overlap / 2,
    overlap,
    score,
  });
}

function scanBarWindow(
  a: Song,
  b: Song,
  xi: number,
  xp: number,
  lo: number,
  hi: number,
  candidates: Map<number, Match>,
) {
  const xa = a.barAccent[xi] ?? 0;
  const xm = a.barLevel[xi] ?? 0;
  const ap = xi * 12;

  for (let yi = lo; yi < hi; yi++) {
    if (xa * (b.barAccent[yi] ?? 0) < -1.5) continue;
    const levelDiff = xm - (b.barLevel[yi] ?? 0);
    if (Math.abs(levelDiff) > 3.5) continue;
    const pitchScore = dotRange(a.barPitch0, ap, b.barPitch0, yi * 12, 12);
    if (pitchScore >= minPitchSimilarity) {
      recordCandidate(a, b, xi, yi, xp, levelDiff, pitchScore, candidates);
    }
  }
}

function advancePeriodBound(
  periods: Float64Array,
  index: number,
  limit: number,
  exclusive: boolean,
) {
  let i = index;
  while (i < periods.length) {
    const p = periods[i] ?? 0;
    if (exclusive ? p >= limit : p > limit) break;
    i++;
  }
  return i;
}

export function matchSongs(a: Song, b: Song) {
  const aM = a.barCount;
  const bM = b.barCount;
  if (!aM || !bM) return [];
  const candidates = new Map<number, Match>();

  let lo = 0;
  let hi = 0;
  for (let xi = 0; xi < aM; xi++) {
    const xp = a.barPeriod[xi] ?? 0;
    lo = advancePeriodBound(b.barPeriod, lo, xp / 1.01512, true);
    if (lo === bM) break;
    hi = advancePeriodBound(b.barPeriod, Math.max(hi, lo), xp / 0.985, false);
    if (lo < hi) scanBarWindow(a, b, xi, xp, lo, hi, candidates);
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
