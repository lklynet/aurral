import assert from "node:assert/strict";
import { afterAll, test, vi } from "vite-plus/test";

import { cleanupIsolatedState, setupIsolatedBackend } from "../helpers/backendTestHarness.ts";

const [isolatedState, { db }, { getLibraryArtistProjection }] = await setupIsolatedBackend(
  "provider-id-index",
  () => import("../../backend/config/db-sqlite.ts"),
  () => import("../../backend/services/libraryQueryService.ts"),
);

afterAll(async () => {
  await cleanupIsolatedState(isolatedState);
});

const providerId =
  "CAST(CASE WHEN json_valid(metadata_json) THEN json_extract(metadata_json, '$.id') END AS TEXT)";

test("album and track provider id lookups use an index instead of scanning", () => {
  for (const table of ["library_albums", "library_tracks"]) {
    const plan = db
      .prepare<[string], { detail: string }>(
        `EXPLAIN QUERY PLAN SELECT id FROM ${table} WHERE ${providerId} = ?`,
      )
      .all("123");
    assert.ok(
      plan.some(({ detail }) => detail.includes(`idx_${table}_provider_id`)),
      `${table}: ${plan.map(({ detail }) => detail).join("; ")}`,
    );
  }
});

test("looking up one artist by any reference uses indexes instead of scanning every artist", () => {
  db.prepare(
    "INSERT INTO library_artists (identity_key, name, created_at, updated_at) VALUES (?, ?, 1, 1)",
  ).run("artist:beatles", "The Beatles");
  const prepare = vi.spyOn(db, "prepare");
  assert.equal(getLibraryArtistProjection({ reference: "tHe bEaTlEs" })[0]?.name, "The Beatles");
  const sql = prepare.mock.calls
    .map(([statement]) => statement)
    .find((statement) => /^\s*SELECT\b[^]*foreignArtistId/.test(statement));
  prepare.mockRestore();
  assert.ok(sql);
  const plan = db
    .prepare<string[], { detail: string }>(`EXPLAIN QUERY PLAN ${sql}`)
    .all(...Array<string>(sql.split("?").length - 1).fill("x"))
    .map(({ detail }) => detail);
  assert.ok(!plan.some((detail) => detail.startsWith("SCAN artist")), plan.join("; "));
});
