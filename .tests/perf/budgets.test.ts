import { expect, test } from "vite-plus/test";
import { compareBudgets, measureBudgets, readBaseline } from "./budgets.ts";

test("server workloads stay within their committed SQL, payload and outbound call budgets", async () => {
  const problems = compareBudgets(readBaseline(), await measureBudgets());
  expect(
    problems,
    "If the change is intended, run `pnpm run perf:baseline` and commit .tests/perf/baseline.json",
  ).toEqual([]);
});

test("one expensive SQL statement cannot hide behind an unchanged query count", () => {
  const query = {
    queries: { cold: 1, warm: 1 },
    bytes: 20,
    scans: [],
    rows: { cold: 10, warm: 10 },
  };
  const worse = {
    ...query,
    rows: { cold: 10, warm: 500 },
    changes: { cold: 0, warm: 1 },
    sorts: { cold: 1, warm: 1 },
  };
  const problems = compareBudgets({ page: query }, { page: worse }).join();
  expect(problems).toContain("warm rows");
  expect(problems).toContain("warm changes");
  expect(problems).toContain("cold sorts");
  expect(compareBudgets({ page: worse }, { page: query }).join()).toContain("fell");
});

test("small changes in work, repeated scans and first responses are visible", () => {
  const page = {
    queries: { cold: 1, warm: 1 },
    rows: { cold: 5, warm: 5 },
    scans: ["library_tracks"],
    fullScans: { cold: 1, warm: 0 },
    bytes: 1024,
  };
  const worse = {
    ...page,
    queries: { cold: 1, warm: 2 },
    firstBytes: 2048,
    fullScans: { cold: 2, warm: 1 },
  };
  const problems = compareBudgets({ page }, { page: worse }).join();
  expect(problems).toContain("warm queries");
  expect(problems).toContain("cold fullScans");
  expect(problems).toContain("warm fullScans");
  expect(problems).toContain("first response bytes");
});

test("calls and scan targets are exact even when a response has random contents", () => {
  const radio = {
    queries: { cold: 20, warm: 20 },
    rows: { cold: 100, warm: 100 },
    bytes: 100,
    scans: ["library_tracks"],
    calls: { metadata: { cold: 3, warm: 0 } },
  };
  const before = { "song radio": radio };
  const varied = { ...radio, rows: { cold: 110, warm: 93 }, bytes: 119 };
  expect(compareBudgets(before, { "song radio": varied })).toEqual([]);
  const worse = { ...varied, scans: ["library_albums"], calls: { metadata: { cold: 3, warm: 1 } } };
  const problems = compareBudgets(before, { "song radio": worse }).join();
  expect(problems).toContain("warm calls to metadata");
  expect(problems).toContain("added a scan of library_albums");
  expect(problems).toContain("removed a scan of library_tracks");
  expect(compareBudgets({ old: radio }, { next: radio })).toEqual([
    "old: no longer measured",
    "next: has no baseline",
  ]);
});
