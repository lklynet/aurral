import assert from "node:assert/strict";
import { test, vi } from "vite-plus/test";
import {
  discoverGenres,
  readStoredDiscoveryData,
  writeStoredDiscoveryData,
} from "../../frontend/src/utils/discoverUtils.ts";

test("a genre link selects the matching recommendation once, regardless of casing", () => {
  assert.deepEqual(discoverGenres(["pop", "rock", "indie rock"], "Rock"), [
    "Rock",
    "pop",
    "indie rock",
  ]);
  assert.deepEqual(discoverGenres(["pop"], "Jazz"), ["Jazz", "pop"]);
});

test("Discover only restores picks saved for the current listener", () => {
  const values = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => values.set(key, value),
  });
  try {
    const artist = { id: "1", name: "Slowdive", tags: [], matchedTags: [] };
    values.set("discoverData", JSON.stringify({ recommendations: [artist] }));
    assert.equal(readStoredDiscoveryData(7), null);
    values.set("discoverData:7", JSON.stringify({ recommendations: [artist] }));
    const data = readStoredDiscoveryData(7);
    assert.ok(data);
    assert.deepEqual(data.recommendations, [artist]);
    writeStoredDiscoveryData(data, 8);
    assert.deepEqual(readStoredDiscoveryData(8), data);
    assert.equal(readStoredDiscoveryData(9), null);
  } finally {
    vi.unstubAllGlobals();
  }
});
