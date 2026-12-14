import { setTimeout } from "node:timers/promises";
import { decodeAudio, sampleRate } from "../audioAnalysis.ts";
import { at } from "./at.ts";
import { autocorrelate, createRealPowerFft } from "./fft.ts";
import { packBeats } from "./fingerprint.ts";

const rate = sampleRate * 2;
const pacedSamplesPerSecond = rate * 64;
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

function centerOdf(odf: Float64Array, nFrames: number) {
  let hasEnergy = false;
  let mean = 0;
  for (let i = 0; i < nFrames; i++) {
    const v = odf[i] ?? 0;
    if (v > 0) hasEnergy = true;
    mean += v;
  }
  if (!hasEnergy) return null;
  mean /= nFrames;
  const centered = new Float64Array(nFrames);
  let variance = 0;
  for (let i = 0; i < nFrames; i++) {
    const d = (odf[i] ?? 0) - mean;
    centered[i] = d;
    variance += d * d;
  }
  return { centered, std: Math.sqrt(variance / nFrames) || 1 };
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

function buildTransitionPenalty(targetPeriod: number, minGap: number, maxGap: number) {
  const penalty = new Float64Array(maxGap + 1);
  for (let g = minGap; g <= maxGap; g++) {
    const lr = Math.log(g / targetPeriod);
    penalty[g] = 100 * lr * lr;
  }
  return penalty;
}

function backtrackBeats(
  score: Float64Array,
  prev: Int32Array,
  nFrames: number,
  targetPeriod: number,
) {
  const endLo = Math.max(0, nFrames - Math.floor(targetPeriod));
  let bestEnd = endLo;
  for (let i = endLo + 1; i < nFrames; i++) {
    if ((score[i] ?? 0) > (score[bestEnd] ?? 0)) bestEnd = i;
  }
  const frames: number[] = [];
  for (let cur = bestEnd; cur >= 0; cur = prev[cur] ?? -1) frames.push(cur);
  return frames.reverse();
}

function dpBeatFrames(centered: Float64Array, std: number, nFrames: number, targetPeriod: number) {
  const odfN = new Float64Array(nFrames);
  for (let i = 0; i < nFrames; i++) odfN[i] = (centered[i] ?? 0) / std;

  const score = Float64Array.from(odfN);
  const prev = new Int32Array(nFrames).fill(-1);
  const minGap = Math.max(1, Math.floor(targetPeriod * 0.5));
  const maxGap = Math.ceil(targetPeriod * 2);
  const penalty = buildTransitionPenalty(targetPeriod, minGap, maxGap);

  for (let i = 1; i < nFrames; i++) {
    const lo = Math.max(0, i - maxGap);
    const hi = Math.max(0, i - minGap);
    const o = odfN[i] ?? 0;
    let best = score[i] ?? 0;
    let bestPrev = -1;
    for (let j = lo; j < hi; j++) {
      const candidate = (score[j] ?? 0) + o - (penalty[i - j] ?? 0);
      if (candidate > best) {
        best = candidate;
        bestPrev = j;
      }
    }
    score[i] = best;
    prev[i] = bestPrev;
  }
  return backtrackBeats(score, prev, nFrames, targetPeriod);
}

function trackBeatsFromOdf(odf: Float64Array, nFrames: number) {
  if (nFrames < 2) return null;
  const stats = centerOdf(odf, nFrames);
  if (!stats) return null;

  const targetPeriod = (fps * 60) / estimateTempo(stats.centered, nFrames);
  const frames = dpBeatFrames(stats.centered, stats.std, nFrames, targetPeriod);

  const beatIntervalSec = targetPeriod / fps;
  let beatTimes = frames.map((f) => f / fps);
  const firstBeat = beatTimes[0];
  if (firstBeat !== undefined && firstBeat > beatIntervalSec * 0.25) {
    const extra: number[] = [];
    for (let t = firstBeat - beatIntervalSec; t > -beatIntervalSec * 0.5; t -= beatIntervalSec) {
      extra.unshift(Math.max(0, t));
    }
    beatTimes = [...extra, ...beatTimes];
  }
  if (beatTimes.length < 28) return null;

  const beatSet = new Set(frames);
  let onBeat = 0;
  let total = 0;
  for (let i = 0; i < nFrames; i++) {
    const v = odf[i] ?? 0;
    total += v;
    if (beatSet.has(i)) onBeat += v;
  }
  if (total <= 0 || onBeat / total < 0.04) return null;

  // Frame i of the 50 Hz ODF measures the rise between frame i-1 and frame i (midpoint at i/50 - 0.01s).
  return Float64Array.from(beatTimes, (t) => Math.round((t - 0.01) * 1000) / 1000);
}

function smooth(values: Float64Array, width: number) {
  const weights = Array.from({ length: 15 }, (_, i) => Math.exp(-0.5 * ((i - 7) / width) ** 2));
  const sum = weights.reduce((a, b) => a + b);
  return values.map(
    (_, i) =>
      weights.reduce(
        (v, w, j) => v + w * at(values, Math.min(values.length - 1, Math.max(0, i + j - 7))),
        0,
      ) / sum,
  );
}

function align(times: Float64Array, hits: Float32Array, flux: Float32Array, frames: number) {
  const accent = at(hits.subarray(0, frames).slice().sort(), Math.floor(frames * 0.9)) + 1e-9;
  const rise = at(flux.subarray(0, frames).slice().sort(), Math.floor(frames * 0.9)) + 1e-9;
  const rawScore = (k: number) =>
    k >= 0 && k < frames ? (hits[k] ?? 0) / accent + (0.36 * (flux[k] ?? 0)) / rise : 0;

  const offset = times.map((t) => {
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
      if (denom < -1e-9) {
        posK += Math.max(-0.5, Math.min(0.5, (0.5 * (yL - yR)) / denom));
      }
    }
    return (posK - 0.5) / fps - t;
  });

  const adjusted = smooth(offset, 1.7).map((d, i) => at(times, i) + d);
  return smooth(adjusted, 1.6).map((t, i) =>
    i < 4 || i >= times.length - 4 ? at(adjusted, i) : t,
  );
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

function measureBeatPulseAndContour(
  time: number,
  end: number,
  hits: Float32Array,
  level: Float32Array,
  frames: number,
) {
  const pulse: number[] = [];
  const contour: number[] = [];
  for (let j = 0; j < 4; j++) {
    const tSub = time + ((end - time) * j) / 4;
    const baseK = Math.round(tSub * fps + 0.5);
    let peak = 0;
    for (let d = -3; d <= 3; d++) {
      const k = baseK + d;
      if (k < 0 || k >= frames) continue;
      const dt100 = ((k - 0.5) / fps - tSub) * 100;
      peak = Math.max(peak, (hits[k] ?? 0) * Math.exp(-0.045 * dt100 * dt100));
    }
    pulse.push(peak);
    const cPos = Math.min(frames - 1, Math.max(0, (tSub + 0.05) * fps));
    const c0 = Math.floor(cPos);
    const c1 = Math.min(frames - 1, c0 + 1);
    const frac = cPos - c0;
    contour.push((level[c0] ?? 0) * (1 - frac) + (level[c1] ?? 0) * frac);
  }
  return { pulse, contour };
}

function summarizeBeat(
  time: number,
  end: number,
  bands: Float32Array,
  tonesFlat: Float32Array,
  hits: Float32Array,
  level: Float32Array,
  frames: number,
  tonesCount: number,
) {
  const band = Array<number>(13).fill(0);
  const tone = Array<number>(12).fill(0);
  const start = Math.max(0, Math.min(frames - 1, Math.round(time * fps)));
  const stop = Math.min(frames, Math.max(start + 1, Math.round(end * fps)));
  const invSpan = 1 / (stop - start);
  for (let k = start; k < stop; k++) {
    const ko = k * 13;
    for (let j = 0; j < 13; j++) band[j] = at(band, j) + (bands[ko + j] ?? 0) * invSpan;
  }
  const tStart = Math.max(0, Math.min(tonesCount - 1, Math.round(time * chromaFps)));
  const tStop = Math.min(tonesCount, Math.max(tStart + 1, Math.round(end * chromaFps)));
  for (let k = tStart; k < tStop; k++) {
    const to = k * 12;
    for (let j = 0; j < 12; j++) tone[j] = at(tone, j) + (tonesFlat[to + j] ?? 0);
  }
  const { pulse, contour } = measureBeatPulseAndContour(time, end, hits, level, frames);
  return {
    time,
    level: db(band.slice(0, 12).reduce((a, b) => a + b)),
    band: band.map(db),
    tone,
    pulse,
    contour,
  };
}

export function createShuffleAnalyzer() {
  const seconds = 480;
  const maxSamples = seconds * rate;
  const maxFrames = Math.floor(maxSamples / hop) + 1;
  const maxTones = Math.ceil(maxFrames / chromaStep);

  const mono = new Float32Array(maxSamples + pad * 2);
  const sideBlocks = new Float32Array(Math.ceil(maxSamples / 32) + 16);
  const dec4 = new Float32Array((maxSamples >>> 2) + 2048);
  const tile8 = new Float32Array(4096 + 32);

  const bands = new Float32Array(maxFrames * 13);
  const hits = new Float32Array(maxFrames);
  const flux = new Float32Array(maxFrames);
  const level = new Float32Array(maxFrames);
  const odf = new Float64Array(maxFrames);
  const tonesFlat = new Float32Array(maxTones * 12);
  const prevSqrt = new Float32Array(12);

  const shortFft = createRealPowerFft(1024, 513);
  const longFft = createRealPowerFft(1024, pitchBins + 9);

  const spill = Buffer.allocUnsafe(16);
  const spillI16 = new Int16Array(spill.buffer, spill.byteOffset, 8);
  const inv = 1 / 65536;
  const swScale = 0.1875 / 1024;
  const blockStep = hop / 32;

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

    const rawTimes = trackBeatsFromOdf(odf, frames);
    if (!rawTimes) return null;
    const times = align(rawTimes, hits, flux, frames);
    const beats = Array.from(times.slice(0, -1), (time, i) =>
      summarizeBeat(time, at(times, i + 1), bands, tonesFlat, hits, level, frames, tonesCount),
    );
    return packBeats(beats);
  }

  function mixPairs(arr: Int16Array, start: number, end: number, mOff: number) {
    let acc = 0;
    for (let i = start; i < end; i++) {
      const l = arr[i * 2] ?? 0;
      const r = arr[i * 2 + 1] ?? 0;
      mono[mOff + i] = (l + r) * inv;
      const d = (l - r) * inv;
      acc += d * d;
    }
    return acc;
  }

  return async (path: string, signal: AbortSignal, slow = false) =>
    decodeAudio(
      path,
      2,
      rate,
      async (stream) => {
        let samples = 0;
        let tailBytes = 0;
        let blockAcc = 0;
        let blockRem = 0;
        let blockIdx = 0;

        function processInt16(arr: Int16Array, rawPairs: number) {
          const lenPairs = Math.min(rawPairs, maxSamples - samples);
          if (lenPairs <= 0) return;
          let i = 0;
          const mOff = pad + samples;
          if (blockRem > 0) {
            const need = Math.min(32 - blockRem, lenPairs);
            blockAcc += mixPairs(arr, 0, need, mOff);
            i = need;
            blockRem += need;
            if (blockRem === 32) {
              sideBlocks[blockIdx++] = blockAcc;
              blockAcc = 0;
              blockRem = 0;
            }
          }
          const fullEnd = lenPairs - ((lenPairs - i) & 31);
          for (; i < fullEnd; i += 32) {
            sideBlocks[blockIdx++] = mixPairs(arr, i, i + 32, mOff);
          }
          if (i < lenPairs) {
            blockAcc += mixPairs(arr, i, lenPairs, mOff);
            blockRem += lenPairs - i;
          }
          samples += lenPairs;
        }

        const start = performance.now();
        for await (const chunk of stream) {
          if (!Buffer.isBuffer(chunk)) throw new Error("Invalid PCM data");
          let pos = 0;
          if (tailBytes > 0) {
            const take = Math.min(4 - tailBytes, chunk.length);
            chunk.copy(spill, tailBytes, 0, take);
            tailBytes += take;
            pos = take;
            if (tailBytes === 4) {
              processInt16(spillI16, 1);
              tailBytes = 0;
            }
          }
          const pairs = (chunk.length - pos) >>> 2;
          if (pairs > 0) {
            if (((chunk.byteOffset + pos) & 1) === 0) {
              processInt16(new Int16Array(chunk.buffer, chunk.byteOffset + pos, pairs * 2), pairs);
            } else {
              const aligned = Buffer.from(chunk.subarray(pos, pos + pairs * 4));
              processInt16(new Int16Array(aligned.buffer, aligned.byteOffset, pairs * 2), pairs);
            }
            pos += pairs * 4;
          }
          if (pos < chunk.length) {
            chunk.copy(spill, 0, pos);
            tailBytes = chunk.length - pos;
          }
          if (slow) {
            const ahead = (samples * 1000) / pacedSamplesPerSecond - (performance.now() - start);
            if (ahead >= 50) await setTimeout(ahead, undefined, { signal });
          }
        }

        if (blockRem > 0) sideBlocks[blockIdx++] = blockAcc;
        mono.fill(0, 0, pad);
        mono.fill(0, pad + samples, pad + samples + pad);
        signal.throwIfAborted();
        return describe(samples, blockIdx);
      },
      { seconds, signal, format: "s16le" },
    );
}
