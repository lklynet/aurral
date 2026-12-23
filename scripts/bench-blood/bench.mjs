import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { fixtures } from "./fixtures.mjs";
import { createAnalyzer } from "../../backend/services/audioProfiles/analysis.ts";

const root = new URL("../../backend/services/audioProfiles/", import.meta.url).href;
const wasm = new URL("./wasm.mjs", import.meta.url).href;

// Keep the normal analyzer and its dependencies untouched. Load a second
// module graph for each variant, swapping just the named function in memory.
async function variant(name) {
  const swaps = new Map();
  if (name.includes("fft")) swaps.set("fft.ts", "createRealPowerFft");
  if (name.includes("lpc")) swaps.set("flacDecoder.ts", "lpcFloat64");
  const tag = "?" + name;
  const hooks = registerHooks({
    resolve(specifier, context, next) {
      const r = next(specifier, context);
      if (
        context.parentURL?.endsWith(tag) &&
        r.url.startsWith(root) &&
        (swaps.has(r.url.slice(root.length)) || r.url === root + "fastDecode.ts")
      ) {
        return { ...r, url: r.url + tag };
      }
      return r;
    },
    load(url, context, next) {
      const r = next(url, context);
      if (!url.startsWith(root) || !url.endsWith(tag)) return r;
      const file = url.slice(root.length, -tag.length);
      const fn = swaps.get(file);
      if (!fn) return r;
      const source = String(r.source);
      const declaration = (fn === "createRealPowerFft" ? "export " : "") + "function " + fn + "(";
      assert.ok(source.includes(declaration));
      swaps.delete(file);
      return {
        ...r,
        source: source.replace(
          declaration,
          `import { ${fn} } from "${wasm}"; export { ${fn} };\nfunction original(`,
        ),
      };
    },
  });
  try {
    const mod = await import(root + "analysis.ts" + tag);
    assert.equal(swaps.size, 0);
    return mod.createAnalyzer();
  } finally {
    hooks.deregister();
  }
}

const signal = new AbortController().signal;
const baseline = createAnalyzer();
const fft = await variant("fft");
const lpc = await variant("lpc");
const both = await variant("fft-lpc");
const variants = { baseline, fft, lpc, both };
const rounds = 16;

async function measure(item, round) {
  const order = item.format.endsWith("flac") ? Object.keys(variants) : ["baseline", "fft"];
  if (round % 2) order.reverse();
  for (const name of order) {
    const analyze = variants[name];
    const cpu = process.threadCpuUsage();
    const start = performance.now();
    const reply = await analyze(item.file, signal, 24000);
    const wall = performance.now() - start;
    const { user, system } = process.threadCpuUsage(cpu);
    assert.equal(reply?.cpuMs, 0, "unexpected ffmpeg fallback on " + item.file);
    assert.deepEqual(reply.result, item.expected, name + " on " + item.file);
    if (round >= 0) item.stats.push({ name, round, wall, cpu: (user + system) / 1000 });
  }
}

function median(item, name, field) {
  const values = item.stats
    .filter((s) => s.name === name)
    .map((s) => s[field])
    .sort((a, b) => a - b);
  assert.equal(values.length, rounds);
  return (values[rounds / 2 - 1] + values[rounds / 2]) / 2;
}

function report(inputs, field) {
  const rows = [];
  for (const [format, items] of Object.entries(Object.groupBy(inputs, (item) => item.format))) {
    const mean = (name) =>
      items.reduce((sum, item) => sum + median(item, name, field), 0) / items.length;
    const base = mean("baseline");
    const row = { format, baseline: base.toFixed(2) };
    for (const name of format.endsWith("flac") ? ["fft", "lpc", "both"] : ["fft"]) {
      const ms = mean(name);
      row[name] = ms.toFixed(2) + " (" + ((ms / base - 1) * 100).toFixed(1) + "%)";
    }
    rows.push(row);
  }
  console.log(field === "wall" ? "Elapsed ms per file" : "Thread CPU ms per file");
  console.table(rows);
}

try {
  const inputs = fixtures();
  for (const item of inputs) {
    const reply = await baseline(item.file, signal, 24000);
    assert.equal(reply?.cpuMs, 0, item.file);
    assert.equal(reply.result?.data.length, 192, item.file);
    item.expected = reply.result;
    item.stats = [];
  }
  for (let round = -4; round < rounds; round++) {
    for (const item of inputs) await measure(item, round);
  }
  console.log("BPM and profile bytes matched on all " + inputs.length + " files.");
  report(inputs, "wall");
  report(inputs, "cpu");
  const result = inputs.map(({ track, format, stats }) => ({ track, format, stats }));
  writeFileSync(
    new URL("../../.scratch/blood/results.json", import.meta.url),
    JSON.stringify(result, null, 2) + "\n",
  );
} finally {
  for (const a of Object.values(variants)) await a.free();
}
