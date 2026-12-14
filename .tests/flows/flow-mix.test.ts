import assert from "node:assert/strict";
import { test } from "vite-plus/test";
import { normalizeFlowMix, splitFlowTotal } from "../../lib/flows.ts";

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
