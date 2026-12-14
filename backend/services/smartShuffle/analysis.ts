import { setTimeout } from "node:timers/promises";
import { at } from "./at.ts";
import FFT from "fft.js";
import { beatGrid, decodeAudio, sampleRate } from "../audioAnalysis.ts";
import { packBeats } from "./fingerprint.ts";

const rate = sampleRate * 2;
const hop = rate / 100;
const bounds = [0, 50, 85, 125, 190, 310, 480, 740, 1150, 1800, 3000, 5000, 8010].map((hz) =>
  Math.round((hz * 1024) / rate),
);
const db = (power: number) => 10 * Math.log10(power + 1e-12);

function spectrum(size: number, bins = size / 2 + 1) {
  const fft = new FFT(size);
  const window = Float32Array.from(
    { length: size },
    (_, i) => (0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (size - 1))) / size,
  );
  const input = new Float32Array(size);
  const output = new Float32Array(size * 2);
  const power = new Float32Array(bins);
  return (signal: Float32Array, center: number) => {
    for (let i = 0; i < size; i++)
      input[i] = (signal[center - size / 2 + i] ?? 0) * (window[i] ?? 0);
    fft.realTransform(output, input);
    for (let i = 0; i < power.length; i++)
      power[i] = (output[2 * i] ?? 0) ** 2 + (output[2 * i + 1] ?? 0) ** 2;
    return power;
  };
}

const pitches = Array.from({ length: 400 }, (_, bin) => {
  const midi = 69 + 12 * Math.log2((bin * rate) / 4096 / 440);
  return Array.from({ length: 12 }, (_, note) =>
    Math.exp(-0.5 * ((((midi - note + 126) % 12) - 6) / 0.41) ** 2),
  );
});

function chroma(power: Float32Array) {
  const notes = new Float32Array(12);
  let sum = 0;
  for (let k = 6; k <= 22; k++) sum += power[k] ?? 0;
  for (let bin = 14; bin < pitches.length; bin++) {
    const peak = (power[bin] ?? 0) - (1.3 * sum) / 17;
    if (peak > 0) {
      const value = Math.sqrt(peak);
      const weights = at(pitches, bin);
      for (let j = 0; j < 12; j++) notes[j] = (notes[j] ?? 0) + value * (weights[j] ?? 0);
    }
    sum += (power[bin + 9] ?? 0) - (power[bin - 8] ?? 0);
  }
  return notes;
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

function align(times: Float64Array, hits: Float32Array, flux: Float32Array) {
  const accent = at(hits.slice().sort(), Math.floor(hits.length * 0.9)) + 1e-9;
  const rise = at(flux.slice().sort(), Math.floor(flux.length * 0.9)) + 1e-9;
  const offset = times.map((t) => {
    let best = -1,
      position = t;
    for (let d = -5; d <= 5; d++) {
      const k = Math.round(t * 100) + d;
      const score =
        ((hits[k] ?? 0) / accent + (0.36 * (flux[k] ?? 0)) / rise) * Math.exp(-0.024 * d * d);
      if (score > best) {
        best = score;
        position = k / 100;
      }
    }
    return position - t;
  });
  const adjusted = smooth(offset, 1.7).map((d, i) => at(times, i) + d);
  return smooth(adjusted, 1.6).map((t, i) =>
    i < 4 || i >= times.length - 4 ? at(adjusted, i) : t,
  );
}

function stereoWidth(side: Float32Array, center: number) {
  let width = 0;
  const end = Math.min(side.length, center + 512);
  for (let k = Math.max(0, center - 512); k < end; k++) width += side[k] ?? 0;
  return (width * 0.1875) / 1024;
}

function measureFrames(mono: Float32Array, side: Float32Array) {
  const frames = Math.floor(mono.length / hop) + 1;
  const bands = new Float32Array(frames * 13);
  const hits = new Float32Array(frames),
    flux = new Float32Array(frames),
    level = new Float32Array(frames);
  const short = spectrum(1024),
    long = spectrum(4096, pitches.length + 9);
  const tones: Float32Array[] = [];
  for (let i = 0; i < frames; i++) {
    const center = i * hop;
    const power = short(mono, center);
    if (i % 4 === 0) tones.push(chroma(long(mono, center)));
    bands[i * 13 + 12] = stereoWidth(side, center);
    let total = 0;
    for (let b = 0; b < 12; b++) {
      let value = 0;
      const end = at(bounds, b + 1);
      for (let k = at(bounds, b); k < end; k++) value += power[k] ?? 0;
      total += value;
      bands[i * 13 + b] = value;
      if (i < 2) continue;
      const prev = at(bands, (i - 2) * 13 + b);
      hits[i - 1] = (hits[i - 1] ?? 0) + Math.max(0, Math.sqrt(value) - Math.sqrt(prev));
      if (value > prev) flux[i - 1] = (flux[i - 1] ?? 0) + db((value + 1e-6) / (prev + 1e-6)) / 12;
    }
    level[i] = db(total);
  }
  return { frames, bands, hits, flux, level, tones };
}

function describe(mono: Float32Array, side: Float32Array) {
  const half = new Float32Array(Math.floor(mono.length / 2));
  for (let i = 0; i < half.length; i++)
    half[i] = ((mono[i * 2] ?? 0) + (mono[i * 2 + 1] ?? 0)) * 0.5;
  const grid = beatGrid(half);
  if (!grid || grid.times.length < 28) return null;
  const { frames, bands, hits, flux, level, tones } = measureFrames(mono, side);
  const times = align(grid.times, hits, flux);
  const beats = Array.from(times.slice(0, -1), (time, i) => {
    const end = at(times, i + 1);
    const band = Array<number>(13).fill(0),
      tone = Array<number>(12).fill(0);
    const start = Math.max(0, Math.round(time * 100)),
      stop = Math.min(frames, Math.round(end * 100));
    for (let k = start; k < stop; k++)
      for (let j = 0; j < 13; j++)
        band[j] = at(band, j) + (bands[k * 13 + j] ?? 0) / (stop - start);
    for (
      let k = Math.max(0, Math.round(time * 25));
      k < Math.min(tones.length, Math.round(end * 25));
      k++
    )
      for (let j = 0; j < 12; j++) tone[j] = at(tone, j) + at(at(tones, k), j);
    const pulse = [],
      contour = [];
    for (let j = 0; j < 4; j++) {
      const frame = Math.round((time + ((end - time) * j) / 4) * 100);
      let peak = 0;
      for (let d = -5; d <= 5; d++)
        peak = Math.max(peak, (hits[frame + d] ?? 0) * Math.exp(-0.045 * d * d));
      pulse.push(peak);
      contour.push(at(level, Math.min(frames - 1, frame + 5)));
    }
    return {
      time,
      level: db(band.slice(0, 12).reduce((a, b) => a + b)),
      band: band.map(db),
      tone,
      pulse,
      contour,
    };
  });
  return packBeats(beats);
}

export function createShuffleAnalyzer() {
  const seconds = 480;
  const mono = new Float32Array(seconds * rate);
  const side = new Float32Array(mono.length);
  const block = new Float32Array(16384);
  const bytes = Buffer.from(block.buffer);

  function mix(offset: number, count: number) {
    for (let i = 0; i < count; i++) {
      const left = block[2 * i] ?? 0;
      mono[offset + i] = (left + (block[2 * i + 1] ?? 0)) * 0.5;
      side[offset + i] = (left - (mono[offset + i] ?? 0)) ** 2;
    }
  }

  return async (path: string, slow: boolean, signal: AbortSignal) => {
    const pcmBytesPerSecond = (slow ? 2 : 4) * 1024 ** 2;
    return decodeAudio(
      path,
      2,
      rate,
      async (stream) => {
        const start = performance.now();
        let samples = 0,
          used = 0;
        for await (const chunk of stream) {
          if (!Buffer.isBuffer(chunk)) throw new Error("Invalid PCM data");
          let position = 0;
          while (position < chunk.length) {
            const length = chunk.copy(bytes, used, position);
            position += length;
            used += length;
            if (used === bytes.length) {
              mix(samples, used / 8);
              samples += used / 8;
              used = 0;
            }
          }
          const ahead =
            ((samples * 8 + used) * 1000) / pcmBytesPerSecond - (performance.now() - start);
          if (ahead >= 50) await setTimeout(ahead, undefined, { signal });
        }
        const remaining = Math.floor(used / 8);
        mix(samples, remaining);
        samples += remaining;
        signal.throwIfAborted();
        return describe(mono.subarray(0, samples), side.subarray(0, samples));
      },
      { seconds, signal },
    );
  };
}
