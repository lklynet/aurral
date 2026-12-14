export const sampleRate = 8000;
export const phraseBeats = 32;
const fps = 200;
const frameSize = sampleRate / fps;

export function attacks(samples: Float32Array) {
  const flux = new Float32Array(Math.floor(samples.length / frameSize));
  let bass = 0;
  let previous = 0;
  for (let i = 0; i < flux.length; i++) {
    let power = 0;
    for (let j = 0; j < frameSize; j++) {
      const sample = samples[i * frameSize + j] ?? 0;
      bass += 0.1 * (sample - bass);
      power += sample ** 2 + 4 * bass ** 2;
    }
    const level = Math.sqrt(power / frameSize);
    flux[i] = Math.max(0, level - previous);
    previous = Math.max(level, previous * 0.85);
  }

  const peaks = [];
  for (let i = 8; i < flux.length - 8; i++) {
    const weight = flux[i] ?? 0;
    if (weight > 0 && weight === Math.max(...flux.subarray(i - 8, i + 9))) {
      peaks.push({ time: i / fps, weight });
    }
  }
  return peaks;
}

function beatGrid(samples: Float32Array) {
  const peaks = attacks(samples);
  if (peaks.length < 32) return null;
  const bins = new Float64Array(32);
  const total = peaks.reduce((sum, p) => sum + p.weight, 0);
  let best = { bpm: 0, strength: 0 };
  for (let step = 9000; step <= 16000; step++) {
    const bpm = step / 100;
    bins.fill(0);
    for (const { time, weight } of peaks) {
      const i = Math.round((time * bpm * 32) / 60) % 32;
      bins[i] = (bins[i] ?? 0) + weight;
    }
    for (const [i, center] of bins.entries()) {
      const score = center + 0.65 * ((bins[(i + 31) % 32] ?? 0) + (bins[(i + 1) % 32] ?? 0));
      if (score > best.strength) best = { bpm, strength: score };
    }
  }
  if (best.strength / total < 0.1) return null;

  const bpm = Math.abs(best.bpm - Math.round(best.bpm)) <= 0.025 ? Math.round(best.bpm) : best.bpm;
  return { bpm, start: phraseStart(samples, bpm) };
}

function beatEnvelope(samples: Float32Array, bpm: number) {
  const beat = (60 * sampleRate) / bpm;
  const envelope = new Float64Array(Math.ceil((samples.length * 64) / beat));
  const attacks = new Float64Array(envelope.length);
  let bass = 0;
  for (let i = 0; i < samples.length; i++) {
    const sample = samples[i] ?? 0;
    bass += 0.08 * (sample - bass);
    const slot = Math.floor((i * 64) / beat);
    attacks[slot] =
      (attacks[slot] ?? 0) + Math.abs(sample - bass) + Math.abs(sample - (samples[i - 1] ?? 0));
    envelope[slot] = (envelope[slot] ?? 0) + Math.abs(bass);
  }
  const pulse = new Float64Array(64);
  for (const [i, value] of attacks.entries()) {
    pulse[i % 64] = (pulse[i % 64] ?? 0) + value - (attacks[i - 4] ?? 0);
  }
  const phase = (pulse.indexOf(Math.max(...pulse)) + 64 - 4) % 64;
  return { phase, envelope };
}

function phraseStart(samples: Float32Array, bpm: number) {
  const { phase, envelope } = beatEnvelope(samples, bpm);
  const changes = new Float64Array(phraseBeats);
  for (let i = phase; i < envelope.length - 64; i += 64) {
    let change = 0;
    for (let k = i; k < i + 64; k++) {
      change += Math.abs((envelope[k] ?? 0) - (envelope[k - 256] ?? 0));
    }
    const index = Math.floor(i / 64) % phraseBeats;
    changes[index] = (changes[index] ?? 0) + change;
  }
  const novelty = changes.map((_, i) =>
    [0, 1, 2, 3].reduce((sum, k) => sum + (changes[(i + k) % phraseBeats] ?? 0), 0),
  );
  return ((novelty.indexOf(Math.max(...novelty)) + phase / 64) * 60) / bpm;
}

const window = Float64Array.from(
  { length: 1024 },
  (_, i) => 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / 1024),
);
const tones = Float64Array.from(
  { length: 60 },
  (_, i) => 2 * Math.cos((2 * Math.PI * 440 * 2 ** ((i - 33) / 12)) / sampleRate),
);

function chroma(samples: Float32Array, beats: number) {
  const band = beats === 1 ? tones.subarray(12) : tones.subarray(0, 48);
  const notes = new Float64Array(12);
  const frame = new Float64Array(window.length);
  for (let step = 0; step < beats * 2; step++) {
    const start = Math.round(((step + 0.25) * samples.length) / (beats * 2));
    for (let i = 0; i < frame.length; i++) frame[i] = (samples[start + i] ?? 0) * (window[i] ?? 0);
    for (const [note, coeff] of band.entries()) {
      let prev = 0;
      let prev2 = 0;
      for (let i = 0; i < frame.length; i++) {
        const value = (frame[i] ?? 0) + coeff * prev - prev2;
        prev2 = prev;
        prev = value;
      }
      const magnitude = Math.sqrt(prev ** 2 + prev2 ** 2 - coeff * prev * prev2);
      notes[note % 12] = (notes[note % 12] ?? 0) + magnitude;
    }
  }
  const mean = notes.reduce((a, b) => a + b, 0) / 12;
  const prominent = notes.map((n) => Math.max(0, n - mean));
  const norm = Math.hypot(...prominent) || 1;
  return prominent.map((n) => n / norm);
}

export function describe(samples: Float32Array, beats = phraseBeats) {
  let power = 0;
  let treble = 0;
  for (let i = 1; i < samples.length; i++) {
    const sample = samples[i] ?? 0;
    power += sample ** 2;
    treble += (sample - (samples[i - 1] ?? 0)) ** 2;
  }
  return {
    notes: chroma(samples, beats),
    level: Math.sqrt(power / samples.length),
    brightness: Math.sqrt(treble / (power || 1)),
  };
}

export function analyze(file: string, samples: Float32Array) {
  const grid = beatGrid(samples);
  if (!grid) return null;
  const period = (phraseBeats * 60) / grid.bpm;
  const count = Math.floor((samples.length / sampleRate - grid.start) / period);
  if (count < 3) return null;
  const position = (i: number) => Math.round((grid.start + i * period) * sampleRate);
  const phrases = Array.from({ length: count }, (_, i) =>
    describe(samples.subarray(position(i), position(i + 1))),
  );
  const peak = Math.max(...phrases.map((p) => p.level));
  for (const phrase of phrases) phrase.level /= peak || 1;
  return { file, ...grid, period, phrases, gain: Math.min(4, 0.16 / peak) };
}

export type Track = NonNullable<ReturnType<typeof analyze>>;
