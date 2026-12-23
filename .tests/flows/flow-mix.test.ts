import assert from "node:assert/strict";
import { test } from "vite-plus/test";
import { normalizeFlowMix, splitFlowTotal } from "../../lib/flows.ts";

test("saved source counts read back the same, including a one-track source", () => {
  const none = { discover: 0, mix: 0, trending: 0, focus: 0, newReleases: 0, favorites: 0 };
  const cases = [
    { ...none, discover: 100, trending: 100, focus: 1 },
    { ...none, discover: 7, mix: 2, focus: 1 },
    { ...none, discover: 20, focus: 10 },
    { ...none, discover: 4, favorites: 36 },
    { ...none, mix: 3, newReleases: 1, favorites: 1 },
  ];
  for (const counts of cases) {
    const total = Object.values(counts).reduce((sum, count) => sum + count, 0);
    assert.deepEqual(splitFlowTotal(normalizeFlowMix(counts), total), counts);
  }
  assert.equal(normalizeFlowMix(null).favorites, 0);
  assert.deepEqual(splitFlowTotal({ favorites: 9, discover: 1 }, 25), {
    ...none,
    discover: 3,
    favorites: 22,
  });
});
