import assert from "node:assert/strict";
import { afterAll, test } from "vite-plus/test";

import { buildArtistReferenceCondition } from "../../backend/services/libraryQuery/projections.ts";
import { cleanupIsolatedState, setupIsolatedBackend } from "../helpers/backendTestHarness.ts";

const [isolatedState, { db }, query] = await setupIsolatedBackend(
  "artist-reference-index",
  () => import("../../backend/config/db-sqlite.ts"),
  () => import("../../backend/services/libraryQueryService.ts"),
);

afterAll(async () => {
  await cleanupIsolatedState(isolatedState);
});

test("artist name reference condition can use the NOCASE index instead of scanning", () => {
  const { sql, parameters } = buildArtistReferenceCondition(["the beatles"]);
  assert.equal(parameters.length, 6);
  const namePredicate = sql
    .trim()
    .replace(/^\(/, "")
    .replace(/\)$/, "")
    .split(/\s+OR\s+/)
    .at(-1)
    ?.trim();
  assert.ok(namePredicate, `name predicate missing: ${sql}`);
  const plan = db
    .prepare<[string], { detail: string }>(
      `EXPLAIN QUERY PLAN SELECT artist.id FROM library_artists AS artist WHERE ${namePredicate}`,
    )
    .all("the beatles");
  const details = plan.map(({ detail }) => detail);
  assert.ok(
    details.some(
      (detail) =>
        detail.includes("SEARCH artist USING") && detail.includes("idx_library_artists_name"),
    ),
    `expected an index seek on idx_library_artists_name: ${details.join("; ")}`,
  );
  assert.ok(
    !details.some((detail) => detail.includes("SCAN artist")),
    `artist should not be scanned: ${details.join("; ")}`,
  );
  assert.match(namePredicate, /artist\.name COLLATE NOCASE IN \(\?\)/);
});

test("artist name reference matches case-insensitively via the NOCASE index", () => {
  db.prepare(
    "INSERT INTO library_artists (identity_key, name, created_at, updated_at) VALUES (?, ?, 1, 1)",
  ).run("artist:beatles", "The Beatles");
  for (const reference of ["the beatles", "THE BEATLES", "The Beatles", "tHe bEaTlEs"]) {
    const rows = query.getLibraryArtistProjection({ reference });
    assert.equal(rows.length, 1, `reference ${reference} should match one artist`);
    assert.equal(rows[0]?.name, "The Beatles");
  }
});
