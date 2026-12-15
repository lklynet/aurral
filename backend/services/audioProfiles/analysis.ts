import { decodeAudio, sampleRate } from "../audioAnalysis.ts";
import { at } from "./at.ts";
import { createFastDecoder } from "./fastDecode.ts";
import { autocorrelate, createRealPowerFft } from "./fft.ts";
import { ANALYSIS_RATE, PcmSink } from "./pcmResampler.ts";
import { profileFromRawBeats, type RawBeatBuffers } from "./profile.ts";

const rate = sampleRate * 2;
const fastSeconds = 10;
const fallbackSeconds = 12;
const maxSeconds = 16;
const f64 = (a: Float64Array, i: number) => a[i] ?? 0;
const f32 = (a: Float32Array, i: number) => a[i] ?? 0;
const i32 = (a: Int32Array, i: number) => a[i] ?? 0;
const fps = 50;
const hop = rate / fps;
const chromaStep = 4;
const chromaFps = fps / chromaStep;
const pad = 2048;
const log10Scale = 10 / Math.LN10;
const db = (power: number) => Math.log(power + 1e-12) * log10Scale;

const bounds = [0, 50, 85, 125, 190, 310, 480, 740, 1150, 1800, 3000, 5000, 8010].map((hz) =>
  Math.round((hz * 1024) / rate),
);

function halfbandCoeffs(halfOrder: number) {
  const mid = halfOrder * 2 - 1;
  const coeffs: number[] = [];
  let sum = 0.5;
  for (let k = 1; k <= mid; k += 2) {
    const v =
      (Math.sin(Math.PI * 0.5 * k) / (Math.PI * k)) *
      (0.54 + 0.46 * Math.cos((Math.PI * k) / (mid + 1)));
    coeffs.push(v);
    sum += 2 * v;
  }
  const scale = 0.5 / (sum - 0.5);
  return coeffs.map((v) => v * scale);
}

const hb1 = halfbandCoeffs(2);
const hb2 = halfbandCoeffs(3);
const hb1a = at(hb1, 0);
const hb1b = at(hb1, 1);
const hb2a = at(hb2, 0);
const hb2b = at(hb2, 1);
const hb2c = at(hb2, 2);

function halfbandGain(coeffs: number[], omega: number) {
  let gain = 0.5;
  for (let i = 0; i < coeffs.length; i++) {
    gain += 2 * at(coeffs, i) * Math.cos((i * 2 + 1) * omega);
  }
  return gain;
}

const pitchBins = 400;
const pitchNoteIdx = new Uint8Array(pitchBins * 4);
const pitchNoteWt = new Float32Array(pitchBins * 4);
const pitchComp = new Float32Array(pitchBins + 16);

for (let bin = 0; bin < pitchComp.length; bin++) {
  const hz = (bin * rate) / 4096;
  const gain =
    halfbandGain(hb1, (2 * Math.PI * hz) / rate) *
    halfbandGain(hb2, (2 * Math.PI * hz) / (rate / 2));
  pitchComp[bin] = gain > 0.1 ? 1 / (gain * gain) : 0;
}

for (let bin = 14; bin < pitchBins; bin++) {
  const midi = 69 + 12 * Math.log2((bin * rate) / 4096 / 440);
  const pairs: [number, number][] = [];
  for (let note = 0; note < 12; note++) {
    pairs.push([note, Math.exp(-0.5 * ((((midi - note + 126) % 12) - 6) / 0.41) ** 2)]);
  }
  pairs.sort((a, b) => b[1] - a[1]);
  for (let k = 0; k < 4; k++) {
    const pair = at(pairs, k);
    pitchNoteIdx[bin * 4 + k] = pair[0];
    pitchNoteWt[bin * 4 + k] = pair[1];
  }
}

function makeGaussianWeights(width: number) {
  const weights = new Float64Array(15);
  let sum = 0;
  for (let i = 0; i < 15; i++) {
    const w = Math.exp(-0.5 * ((i - 7) / width) ** 2);
    weights[i] = w;
    sum += w;
  }
  for (let i = 0; i < 15; i++) weights[i] = (weights[i] ?? 0) / sum;
  return weights;
}

const smoothWeights17 = makeGaussianWeights(1.7);
const smoothWeights16 = makeGaussianWeights(1.6);

function smoothInto(src: Float64Array, len: number, weights: Float64Array, dst: Float64Array) {
  const last = len - 1;
  for (let i = 0; i < len; i++) {
    let acc = 0;
    for (let j = 0; j < 15; j++) {
      const clamped = Math.max(0, Math.min(last, i + j - 7));
      acc += f64(weights, j) * f64(src, clamped);
    }
    dst[i] = acc;
  }
}

function centerOdf(odf: Float64Array, nFrames: number, centered: Float64Array) {
  let hasEnergy = false;
  let mean = 0;
  for (let i = 0; i < nFrames; i++) {
    const v = odf[i] ?? 0;
    if (v > 0) hasEnergy = true;
    mean += v;
  }
  if (!hasEnergy) return null;
  mean /= nFrames;
  let variance = 0;
  for (let i = 0; i < nFrames; i++) {
    const d = (odf[i] ?? 0) - mean;
    centered[i] = d;
    variance += d * d;
  }
  return Math.sqrt(variance / nFrames) || 1;
}

function estimateTempo(centered: Float64Array, nFrames: number) {
  const minBpm = 60;
  const maxBpm = 200;
  const maxLag = Math.min(nFrames - 1, Math.ceil((4 * fps * 60) / minBpm) + 4);
  const acf = autocorrelate(centered, nFrames, maxLag);
  const atAcf = (t: number) => {
    const k = Math.floor(t);
    const f = t - k;
    return k + 1 > maxLag ? 0 : (acf[k] ?? 0) * (1 - f) + (acf[k + 1] ?? 0) * f;
  };
  const beta = 0.5 * fps;
  let bestBpm = 120;
  let bestScore = -1;
  for (let bpm = minBpm; bpm <= maxBpm; bpm++) {
    const period = (fps * 60) / bpm;
    let score = 0;
    for (let a = 1; a <= 4; a++) {
      for (let b = 1 - a; b <= a - 1; b++) score += atAcf(a * period + b) / (2 * a - 1);
    }
    score = ((Math.max(0, score) * period) / beta) * Math.exp(-0.5 * ((period / beta) ** 2 - 1));
    if (score > bestScore) {
      bestScore = score;
      bestBpm = bpm;
    }
  }
  return bestScore > 0 ? bestBpm : 120;
}

function addBinToChroma(tonesFlat: Float32Array, tOff: number, bin: number, peak: number) {
  const val = Math.sqrt(peak);
  const pOff = bin * 4;
  for (let m = 0; m < 4; m++) {
    const note = pitchNoteIdx[pOff + m] ?? 0;
    tonesFlat[tOff + note] = (tonesFlat[tOff + note] ?? 0) + val * (pitchNoteWt[pOff + m] ?? 0);
  }
}

function accumulateChroma(lp: Float32Array, tonesFlat: Float32Array, tOff: number) {
  for (let bin = 6; bin < pitchBins + 9; bin++) {
    lp[bin] = (lp[bin] ?? 0) * (pitchComp[bin] ?? 0);
  }
  let sum = 0;
  for (let k = 6; k <= 22; k++) sum += lp[k] ?? 0;
  for (let bin = 14; bin < pitchBins; bin++) {
    const peak = (lp[bin] ?? 0) - (1.3 * sum) / 17;
    if (peak > 0) addBinToChroma(tonesFlat, tOff, bin, peak);
    sum += (lp[bin + 9] ?? 0) - (lp[bin - 8] ?? 0);
  }
}

function decimateStage1Tile(
  mono: Float32Array,
  tile8: Float32Array,
  start8: number,
  needed8: number,
  n8: number,
) {
  for (let j = 0; j < needed8; j++) {
    const i8 = start8 - 5 + j;
    if (i8 < 0 || i8 >= n8) {
      tile8[j] = 0;
      continue;
    }
    const p = pad + (i8 << 1);
    tile8[j] =
      0.5 * (mono[p] ?? 0) +
      hb1a * ((mono[p - 1] ?? 0) + (mono[p + 1] ?? 0)) +
      hb1b * ((mono[p - 3] ?? 0) + (mono[p + 3] ?? 0));
  }
}

function decimateStage2Tile(
  tile8: Float32Array,
  dec4: Float32Array,
  dstStart: number,
  count4: number,
) {
  for (let k = 0; k < count4; k++) {
    const q = 5 + (k << 1);
    dec4[dstStart + k] =
      0.5 * (tile8[q] ?? 0) +
      hb2a * ((tile8[q - 1] ?? 0) + (tile8[q + 1] ?? 0)) +
      hb2b * ((tile8[q - 3] ?? 0) + (tile8[q + 3] ?? 0)) +
      hb2c * ((tile8[q - 5] ?? 0) + (tile8[q + 5] ?? 0));
  }
}

function percentileF32(src: Float32Array, len: number, p: number, scratch: Float32Array) {
  for (let i = 0; i < len; i++) scratch[i] = src[i] ?? 0;
  const view = scratch.subarray(0, len);
  view.sort();
  return view[Math.floor(len * p)] ?? 0;
}

export function createAnalyzer() {
  const maxSamples = maxSeconds * ANALYSIS_RATE;
  const maxFrames = Math.floor(maxSamples / hop) + 1;
  const maxTones = Math.ceil(maxFrames / chromaStep);
  const maxBeats = 256;

  const mono = new Float32Array(maxSamples + pad * 2);
  const sideBlocks = new Float32Array(Math.ceil(maxSamples / 32) + 16);
  const sink = new PcmSink(mono, sideBlocks, pad, maxSamples);
  const dec4 = new Float32Array((maxSamples >>> 2) + 2048);
  const tile8 = new Float32Array(4096 + 32);

  const bands = new Float32Array(maxFrames * 13);
  const hits = new Float32Array(maxFrames);
  const flux = new Float32Array(maxFrames);
  const level = new Float32Array(maxFrames);
  const odf = new Float64Array(maxFrames);
  const centered = new Float64Array(maxFrames);
  const odfN = new Float64Array(maxFrames);
  const dpScore = new Float64Array(maxFrames);
  const dpPrev = new Int32Array(maxFrames);
  const dpPenalty = new Float64Array(256);
  const sortF32 = new Float32Array(maxFrames);
  const rawBeatTimes = new Float64Array(maxBeats);
  const alignOffsets = new Float64Array(maxBeats);
  const alignSmoothed = new Float64Array(maxBeats);
  const alignAdjusted = new Float64Array(maxBeats);
  const alignFinal = new Float64Array(maxBeats);

  const rawBeats: RawBeatBuffers = {
    count: 0,
    times: alignFinal,
    levels: new Float32Array(maxBeats),
    bands: new Float32Array(maxBeats * 13),
    tones: new Float32Array(maxBeats * 12),
    pulses: new Float32Array(maxBeats * 4),
    contours: new Float32Array(maxBeats * 4),
    sortScratch: new Float64Array(maxBeats * 4),
    values: new Float64Array(24),
    sums: new Float64Array(24),
    squares: new Float64Array(24),
  };

  const tonesFlat = new Float32Array(maxTones * 12);
  const prevSqrt = new Float32Array(12);
  const shortFft = createRealPowerFft(1024, 513);
  const longFft = createRealPowerFft(1024, pitchBins + 9);

  const stereo = new Int16Array(maxSamples * 2);
  const bytes = Buffer.from(stereo.buffer);
  const swScale = 0.1875 / 1024;
  const blockStep = hop / 32;
  const fastDecoder = createFastDecoder();

  function decimate4x(samples: number) {
    const n8 = samples >>> 1;
    const n4 = n8 >>> 1;
    const off4 = 1024;
    const tileOut4 = 2048;
    for (let out4 = 0; out4 < n4; out4 += tileOut4) {
      const count4 = Math.min(tileOut4, n4 - out4);
      decimateStage1Tile(mono, tile8, out4 << 1, (count4 << 1) + 10, n8);
      decimateStage2Tile(tile8, dec4, off4 + out4, count4);
    }
    dec4.fill(0, 0, off4);
    dec4.fill(0, off4 + n4, off4 + n4 + 1024);
    return off4;
  }

  function stepBands(power: Float32Array, frame: number) {
    const bOff = frame * 13;
    let total = 0;
    let hitAcc = 0;
    let fluxAcc = 0;
    for (let b = 0; b < 12; b++) {
      let value = 0;
      const end = bounds[b + 1] ?? 0;
      for (let k = bounds[b] ?? 0; k < end; k++) value += power[k] ?? 0;
      total += value;
      bands[bOff + b] = value;
      const sq = Math.sqrt(value);
      if (frame > 0) {
        const prevVal = bands[(frame - 1) * 13 + b] ?? 0;
        const diff = sq - (prevSqrt[b] ?? 0);
        if (diff > 0) hitAcc += diff;
        if (value > prevVal) fluxAcc += db((value + 1e-6) / (prevVal + 1e-6)) / 12;
      }
      prevSqrt[b] = sq;
    }
    if (frame > 0) {
      hits[frame] = hitAcc;
      flux[frame] = fluxAcc;
      odf[frame] = hitAcc;
    }
    level[frame] = db(total);
  }

  function advanceSideSum(swSum: number, frame: number, sideBlockCount: number) {
    if (frame === 0) return swSum;
    const prevLo = (frame - 1) * blockStep - 16;
    const prevHi = (frame - 1) * blockStep + 16;
    let next = swSum;
    for (let b = 0; b < blockStep; b++) {
      const rem = prevLo + b;
      if (rem >= 0 && rem < sideBlockCount) next -= sideBlocks[rem] ?? 0;
      const add = prevHi + b;
      if (add >= 0 && add < sideBlockCount) next += sideBlocks[add] ?? 0;
    }
    return next;
  }

  function initDpState(std: number, nFrames: number, targetPeriod: number) {
    for (let i = 0; i < nFrames; i++) {
      const v = f64(centered, i) / std;
      odfN[i] = v;
      dpScore[i] = v;
      dpPrev[i] = -1;
    }
    const minGap = Math.max(1, Math.floor(targetPeriod * 0.5));
    const maxGap = Math.min(dpPenalty.length - 1, Math.ceil(targetPeriod * 2));
    for (let g = minGap; g <= maxGap; g++) {
      const lr = Math.log(g / targetPeriod);
      dpPenalty[g] = 100 * lr * lr;
    }
    return { minGap, maxGap };
  }

  function dpBeatFrames(std: number, nFrames: number, targetPeriod: number) {
    const { minGap, maxGap } = initDpState(std, nFrames, targetPeriod);
    for (let i = 1; i < nFrames; i++) {
      const lo = Math.max(0, i - maxGap);
      const hi = Math.max(0, i - minGap);
      const o = f64(odfN, i);
      let best = f64(dpScore, i);
      let bestPrev = -1;
      for (let j = lo; j < hi; j++) {
        const candidate = f64(dpScore, j) + o - f64(dpPenalty, i - j);
        if (candidate > best) {
          best = candidate;
          bestPrev = j;
        }
      }
      dpScore[i] = best;
      dpPrev[i] = bestPrev;
    }
    const endLo = Math.max(0, nFrames - Math.floor(targetPeriod));
    let bestEnd = endLo;
    for (let i = endLo + 1; i < nFrames; i++) {
      if (f64(dpScore, i) > f64(dpScore, bestEnd)) bestEnd = i;
    }
    const frames: number[] = [];
    for (let cur = bestEnd; cur >= 0; cur = i32(dpPrev, cur)) frames.push(cur);
    return frames.reverse();
  }

  function collectBeatTimes(frames: number[], beatIntervalSec: number) {
    let beatCount = 0;
    const firstSec = (frames[0] ?? 0) / fps;
    if (frames.length > 0 && firstSec > beatIntervalSec * 0.25) {
      const extra: number[] = [];
      for (let t = firstSec - beatIntervalSec; t > -beatIntervalSec * 0.5; t -= beatIntervalSec) {
        extra.unshift(Math.max(0, t));
      }
      for (const t of extra) {
        if (beatCount < maxBeats) rawBeatTimes[beatCount++] = Math.round((t - 0.01) * 1000) / 1000;
      }
    }
    for (const f of frames) {
      if (beatCount < maxBeats)
        rawBeatTimes[beatCount++] = Math.round((f / fps - 0.01) * 1000) / 1000;
    }
    return beatCount;
  }

  function trackBeats(nFrames: number) {
    if (nFrames < 2) return 0;
    const std = centerOdf(odf, nFrames, centered);
    if (std === null) return 0;
    const targetPeriod = (fps * 60) / estimateTempo(centered, nFrames);
    const frames = dpBeatFrames(std, nFrames, targetPeriod);
    const beatCount = collectBeatTimes(frames, targetPeriod / fps);
    if (beatCount < 14) return 0;

    let total = 0;
    for (let i = 0; i < nFrames; i++) total += f64(odf, i);
    let onBeat = 0;
    for (const f of frames) onBeat += f64(odf, f);
    return total > 0 && onBeat / total >= 0.04 ? beatCount : 0;
  }

  function findBeatOffset(t: number, frames: number, rawScore: (k: number) => number) {
    const baseK = Math.round(t * fps + 0.5);
    let best = -1;
    let bestK = baseK;
    for (let d = -3; d <= 3; d++) {
      const k = baseK + d;
      const dt100 = ((k - 0.5) / fps - t) * 100;
      const score = rawScore(k) * Math.exp(-0.024 * dt100 * dt100);
      if (score > best) {
        best = score;
        bestK = k;
      }
    }
    let posK = bestK;
    if (bestK > 0 && bestK + 1 < frames) {
      const yL = rawScore(bestK - 1);
      const y0 = rawScore(bestK);
      const yR = rawScore(bestK + 1);
      const denom = yL - 2 * y0 + yR;
      if (denom < -1e-9) posK += Math.max(-0.5, Math.min(0.5, (0.5 * (yL - yR)) / denom));
    }
    return (posK - 0.5) / fps - t;
  }

  function alignBeats(beatCount: number, frames: number) {
    const accent = percentileF32(hits, frames, 0.9, sortF32) + 1e-9;
    const rise = percentileF32(flux, frames, 0.9, sortF32) + 1e-9;
    const rawScore = (k: number) =>
      k >= 0 && k < frames ? f32(hits, k) / accent + (0.36 * f32(flux, k)) / rise : 0;

    for (let i = 0; i < beatCount; i++) {
      alignOffsets[i] = findBeatOffset(f64(rawBeatTimes, i), frames, rawScore);
    }
    smoothInto(alignOffsets, beatCount, smoothWeights17, alignSmoothed);
    for (let i = 0; i < beatCount; i++) {
      alignAdjusted[i] = f64(rawBeatTimes, i) + f64(alignSmoothed, i);
    }
    smoothInto(alignAdjusted, beatCount, smoothWeights16, alignFinal);
    for (let i = 0; i < 4 && i < beatCount; i++) alignFinal[i] = f64(alignAdjusted, i);
    for (let i = Math.max(0, beatCount - 4); i < beatCount; i++) {
      alignFinal[i] = f64(alignAdjusted, i);
    }
  }

  function summarizeBeatSubdivisions(idx: number, time: number, end: number, frames: number) {
    const pOff = idx * 4;
    for (let j = 0; j < 4; j++) {
      const tSub = time + ((end - time) * j) / 4;
      const baseK = Math.round(tSub * fps + 0.5);
      let peak = 0;
      for (let d = -3; d <= 3; d++) {
        const k = baseK + d;
        if (k < 0 || k >= frames) continue;
        const dt100 = ((k - 0.5) / fps - tSub) * 100;
        peak = Math.max(peak, f32(hits, k) * Math.exp(-0.045 * dt100 * dt100));
      }
      rawBeats.pulses[pOff + j] = peak;
      const cPos = Math.min(frames - 1, Math.max(0, (tSub + 0.05) * fps));
      const c0 = Math.floor(cPos);
      const c1 = Math.min(frames - 1, c0 + 1);
      const frac = cPos - c0;
      rawBeats.contours[pOff + j] = f32(level, c0) * (1 - frac) + f32(level, c1) * frac;
    }
  }

  function summarizeBeatInto(
    idx: number,
    time: number,
    end: number,
    frames: number,
    tonesCount: number,
  ) {
    const bOff = idx * 13;
    rawBeats.bands.fill(0, bOff, bOff + 13);
    const start = Math.max(0, Math.min(frames - 1, Math.round(time * fps)));
    const stop = Math.min(frames, Math.max(start + 1, Math.round(end * fps)));
    const invSpan = 1 / (stop - start);
    for (let k = start; k < stop; k++) {
      const ko = k * 13;
      for (let j = 0; j < 13; j++) {
        rawBeats.bands[bOff + j] = f32(rawBeats.bands, bOff + j) + f32(bands, ko + j) * invSpan;
      }
    }
    let levelSum = 0;
    for (let j = 0; j < 12; j++) levelSum += f32(rawBeats.bands, bOff + j);
    rawBeats.levels[idx] = db(levelSum);
    for (let j = 0; j < 13; j++) rawBeats.bands[bOff + j] = db(f32(rawBeats.bands, bOff + j));

    const tOff = idx * 12;
    rawBeats.tones.fill(0, tOff, tOff + 12);
    const tStart = Math.max(0, Math.min(tonesCount - 1, Math.round(time * chromaFps)));
    const tStop = Math.min(tonesCount, Math.max(tStart + 1, Math.round(end * chromaFps)));
    for (let k = tStart; k < tStop; k++) {
      const to = k * 12;
      for (let j = 0; j < 12; j++) {
        rawBeats.tones[tOff + j] = f32(rawBeats.tones, tOff + j) + f32(tonesFlat, to + j);
      }
    }
    summarizeBeatSubdivisions(idx, time, end, frames);
  }

  function describe(samples: number, sideBlockCount: number) {
    if (samples < rate) return null;
    const frames = Math.floor(samples / hop) + 1;
    const tonesCount = Math.ceil(frames / chromaStep);
    tonesFlat.fill(0, 0, tonesCount * 12);
    hits[0] = 0;
    flux[0] = 0;
    odf[0] = 0;

    const off4 = decimate4x(samples);
    let swSum = 0;
    for (let b = 0; b < 16 && b < sideBlockCount; b++) swSum += sideBlocks[b] ?? 0;

    let toneIdx = 0;
    for (let i = 0; i < frames; i++) {
      const center = i * hop;
      const power = shortFft(mono, pad + center - 512);
      if ((i & 3) === 0) {
        accumulateChroma(longFft(dec4, off4 + (center >>> 2) - 512), tonesFlat, toneIdx * 12);
        toneIdx++;
      }
      swSum = advanceSideSum(swSum, i, sideBlockCount);
      bands[i * 13 + 12] = Math.max(0, swSum) * swScale;
      stepBands(power, i);
    }

    const beatCount = trackBeats(frames);
    if (!beatCount) return null;
    alignBeats(beatCount, frames);
    const usable = beatCount - 1;
    for (let i = 0; i < usable; i++) {
      summarizeBeatInto(i, alignFinal[i] ?? 0, alignFinal[i + 1] ?? 0, frames, tonesCount);
    }
    rawBeats.count = usable;
    return profileFromRawBeats(rawBeats);
  }

  async function analyzeFallbackWindow(
    path: string,
    start: number,
    seconds: number,
    signal: AbortSignal,
  ) {
    return decodeAudio(
      path,
      2,
      rate,
      async (stream) => {
        let used = 0;
        for await (const chunk of stream) {
          if (!Buffer.isBuffer(chunk)) throw new Error("Invalid PCM data");
          used += chunk.copy(bytes, used);
        }
        signal.throwIfAborted();
        const frames = Math.floor(used / 4);
        sink.reset(maxSamples);
        sink.pushStereoInt16At16k(stereo, frames);
        const { samples, blocks } = sink.snapshot();
        return describe(samples, blocks);
      },
      { start, seconds, signal },
    );
  }

  async function analyzeFallback(
    path: string,
    start: number,
    durationSec: number,
    signal: AbortSignal,
  ) {
    const first = await analyzeFallbackWindow(path, start, fallbackSeconds, signal);
    if (!first || first.result || (durationSec > 0 && durationSec <= fallbackSeconds + 1)) {
      return first;
    }
    const second = await analyzeFallbackWindow(path, start, maxSeconds, signal);
    if (!second) return first;
    return {
      result: second.result,
      cpuMs: first.cpuMs === null || second.cpuMs === null ? null : first.cpuMs + second.cpuMs,
    };
  }

  const analyze = async (path: string, signal: AbortSignal, durationMs: number | null) => {
    signal.throwIfAborted();
    const durationSec = (durationMs ?? 0) / 1000;
    const start = Math.max(0, (durationSec - maxSeconds) / 3);
    sink.reset(fastSeconds * rate);
    const session = await fastDecoder.openFast(path, start, durationSec, sink);
    if (session) {
      try {
        const decoded = await session.fillTo(fastSeconds * rate);
        signal.throwIfAborted();
        if (decoded) {
          const snap1 = sink.snapshot();
          const first = describe(snap1.samples, snap1.blocks);
          if (first) return { result: first, cpuMs: 0 };
          if (snap1.samples >= fastSeconds * rate - 1024) {
            await session.fillTo(maxSeconds * rate);
            signal.throwIfAborted();
            const snap2 = sink.snapshot();
            return { result: describe(snap2.samples, snap2.blocks), cpuMs: 0 };
          }
          return { result: null, cpuMs: 0 };
        }
      } finally {
        session.close();
      }
    }
    return analyzeFallback(path, start, durationSec, signal);
  };

  return Object.assign(analyze, { free: fastDecoder.free });
}
