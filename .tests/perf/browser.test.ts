import { expect, test } from "vite-plus/test";
import { journeys, browserBatches } from "./browser.ts";
import { scenarios } from "./scenarios.ts";
import { assetNames } from "./assets.ts";
import { genreIndexName, searchIndexName } from "./seed.ts";
import { memoryName, parseRun } from "../../scripts/perf-report.mts";

test("larger samples run all journeys once across independent browser fixtures", () => {
  for (const count of [1, 3, 5, 7, 10, 15]) {
    const batches = browserBatches(journeys, count);
    expect(batches.flat()).toEqual(journeys);
    for (const batch of batches) expect(batch.length * count).toBeLessThanOrEqual(50);
  }
});

test("all measurement names are unique and accepted by the PR renderer", () => {
  const names = [
    ...[...scenarios, ...journeys].map(({ name }) => name),
    ...assetNames,
    searchIndexName,
    genreIndexName,
    "server startup",
    memoryName,
  ];
  expect(new Set(names).size).toBe(names.length);
  const metrics = Object.fromEntries(names.map((name) => [name, { kind: "time", samples: [1] }]));
  expect(() =>
    parseRun({ version: 1, seed: { artists: 1, albums: 1, tracks: 1 }, metrics }),
  ).not.toThrow();
});
