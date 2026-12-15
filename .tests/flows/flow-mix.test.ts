import assert from "node:assert/strict";
import { test } from "vite-plus/test";
import {
  normalizeFlowMix,
  normalizePluginCounts,
  splitEvenly,
  splitFlowTotal,
  sumPluginCounts,
} from "../../lib/flows.ts";

test("plugin counts keep positive whole numbers, capped like the native steppers", () => {
  assert.deepEqual(normalizePluginCounts({ alpha: 12.6, off: 0, negative: -4, junk: "x", "": 5 }), {
    alpha: 13,
  });
  assert.deepEqual(normalizePluginCounts(null), {});
  assert.deepEqual(normalizePluginCounts([1, 2]), {});
  assert.deepEqual(normalizePluginCounts({ alpha: 250 }), { alpha: 100 });
});

test("sumPluginCounts adds only positive entries", () => {
  assert.equal(sumPluginCounts({ alpha: 3, zero: 0, negative: -2 }), 3);
  assert.equal(sumPluginCounts(undefined), 0);
});

test("splitEvenly spreads the remainder one track at a time", () => {
  assert.deepEqual(splitEvenly(5, 2), [3, 2]);
  assert.deepEqual(splitEvenly(4, 4), [1, 1, 1, 1]);
  assert.deepEqual(splitEvenly(1, 3), [1, 0, 0]);
  assert.deepEqual(splitEvenly(0, 3), []);
});

test("saved source counts read back the same, including a one-track source", () => {
  const cases = [
    { discover: 100, mix: 0, trending: 100, focus: 1, newReleases: 0, plugins: 0 },
    { discover: 7, mix: 2, trending: 0, focus: 1, newReleases: 0, plugins: 0 },
    { discover: 20, mix: 0, trending: 0, focus: 10, newReleases: 0, plugins: 0 },
    { discover: 34, mix: 33, trending: 33, focus: 0, newReleases: 0, plugins: 100 },
  ];
  for (const counts of cases) {
    const total = Object.values(counts).reduce((sum, count) => sum + count, 0);
    assert.deepEqual(splitFlowTotal(normalizeFlowMix(counts), total), counts);
  }
});

test("a mix saved before plugin sources existed reads back with plugins at zero", () => {
  const normalized = normalizeFlowMix({ discover: 50, mix: 50 });
  assert.equal(normalized.plugins, 0);
  assert.deepEqual(splitFlowTotal(normalized, 10), {
    discover: 5,
    mix: 5,
    trending: 0,
    focus: 0,
    newReleases: 0,
    plugins: 0,
  });
});

test("a zero plugin share never takes a track from the native sources", () => {
  const counts = { discover: 50, mix: 50, trending: 0, focus: 0, newReleases: 0, plugins: 0 };
  assert.deepEqual(splitFlowTotal(normalizeFlowMix(counts), 5), {
    discover: 3,
    mix: 2,
    trending: 0,
    focus: 0,
    newReleases: 0,
    plugins: 0,
  });
});
