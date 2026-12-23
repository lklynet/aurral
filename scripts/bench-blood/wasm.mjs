import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const bytes = readFileSync(new URL("../../.scratch/blood/audio.wasm", import.meta.url));
const module = new WebAssembly.Module(bytes);
assert.deepEqual(WebAssembly.Module.imports(module), []);
const wasm = new WebAssembly.Instance(module).exports;
wasm.__wasm_call_ctors();

// Allocate once before creating views. The kernels use only stack scratch space.
const base = wasm.blood_alloc(300_000, 16);
assert.ok(base);
const memory = wasm.memory.buffer;
const samples = new Int32Array(memory, base, 65536);
const coeff = new Int32Array(memory, base + samples.byteLength, 32);
const table = new Float64Array(memory, coeff.byteOffset + coeff.byteLength, 2560);
const reverse = new Uint32Array(memory, table.byteOffset + table.byteLength, 256);
const input = new Float32Array(memory, reverse.byteOffset + reverse.byteLength, 1024);
const output = new Float32Array(memory, input.byteOffset + input.byteLength, 513 + 409);

for (let i = 0; i < 1024; i++) {
  table[i] = (0.5 - 0.5 * Math.cos((2 * Math.PI * i) / 1023)) / 1024;
}
for (let i = 0; i < 768; i++) {
  const angle = (-2 * Math.PI * i) / 1024;
  table[1024 + 2 * i] = Math.cos(angle);
  table[1025 + 2 * i] = Math.sin(angle);
}
for (let i = 0; i < 256; i++) {
  let j = 0;
  for (let bit = 0; bit < 8; bit++) j = (j << 1) | ((i >> bit) & 1);
  reverse[i] = 2 * j;
}

export function createRealPowerFft(size, bins) {
  assert.equal(size, 1024);
  assert.ok(bins === 513 || bins === 409);
  const result = bins === 513 ? output.subarray(0, 513) : output.subarray(513);
  return (signal, start) => {
    input.set(signal.subarray(start, start + size));
    wasm.audio_power(
      input.byteOffset,
      size,
      table.byteOffset,
      table.length,
      reverse.byteOffset,
      reverse.length,
      result.byteOffset,
      bins,
    );
    return result;
  };
}

export function lpcFloat64(out, qlp, blockSize, order, shift) {
  const block = samples.subarray(0, blockSize);
  block.set(out.subarray(0, blockSize));
  coeff.set(qlp.subarray(0, order));
  wasm.audio_restore(block.byteOffset, blockSize, coeff.byteOffset, order, shift);
  out.set(block);
}
