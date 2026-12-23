import assert from "node:assert/strict";
import { createRealPowerFft as original } from "../../backend/services/audioProfiles/fft.ts";
import { createRealPowerFft, lpcFloat64 } from "./wasm.mjs";

let seed = 1;
function next() {
  seed = (Math.imul(1664525, seed) + 1013904223) | 0;
  return seed;
}

// Cover every FLAC predictor order, including the unspecialized path.
// Use the scalar recurrence as a reference, with negative sums and shifts.
for (let order = 1; order <= 32; order++) {
  for (const shift of [0, 1, 9, 15]) {
    const coeff = Int32Array.from({ length: order }, () => next() >> 17);
    const samples = Int32Array.from({ length: 512 }, next);
    const expected = samples.slice();
    for (let i = order; i < samples.length; i++) {
      let sum = 0;
      for (let j = 0; j < order; j++) sum += coeff[j] * expected[i - j - 1];
      expected[i] += Math.floor(sum / 2 ** shift);
    }
    lpcFloat64(samples, coeff, samples.length, order, shift);
    assert.deepEqual(samples, expected);
  }
}

const short = createRealPowerFft(1024, 513);
const long = createRealPowerFft(1024, 409);
const expectedShort = original(1024, 513);
const expectedLong = original(1024, 409);
const signal = Float32Array.from({ length: 4096 }, () => next() / 2 ** 31);
function compare(actual, expected) {
  assert.equal(actual.length, expected.length);
  for (let i = 0; i < actual.length; i++) {
    assert.ok(Math.abs(actual[i] - expected[i]) <= 1e-12 + 1e-6 * expected[i]);
  }
}
for (let start = 0; start <= 2048; start += 64) {
  const a = short(signal, start);
  const b = long(signal, start + 1024);
  // The analyzer reads the short spectrum after the long transform runs.
  compare(a, expectedShort(signal, start));
  compare(b, expectedLong(signal, start + 1024));
}
console.log("All 32 predictor orders and both FFT outputs passed.");
