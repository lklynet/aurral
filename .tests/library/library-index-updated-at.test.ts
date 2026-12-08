import assert from "node:assert/strict";
import { afterAll, test } from "vite-plus/test";

import { cleanupIsolatedState, setupIsolatedBackend } from "../helpers/backendTestHarness.ts";

const [isolatedState, { db }] = await setupIsolatedBackend(
  "library-index-updated-at",
  () => import("../../backend/config/db-sqlite.ts"),
);

afterAll(async () => {
  await cleanupIsolatedState(isolatedState);
});

test("the library change time reads the newest updated_at from an index instead of scanning", () => {
  for (const table of [
    "library_artists",
    "library_albums",
    "library_tracks",
    "library_media_files",
  ]) {
    const plan = db
      .prepare<[], { detail: string }>(`EXPLAIN QUERY PLAN SELECT MAX(updated_at) FROM ${table}`)
      .all();
    assert.ok(
      plan.some(({ detail }) => detail.includes(`idx_${table}_updated_at`)),
      `${table}: ${plan.map(({ detail }) => detail).join("; ")}`,
    );
  }
});
