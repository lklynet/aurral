import { DEFAULT_PERMISSIONS } from "../../lib/permissions.ts";
import { requireFixture } from "./fixtures.ts";
import { test, afterAll } from "vite-plus/test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { setupIsolatedBackend, cleanupIsolatedState } from "../helpers/backendTestHarness.ts";

const [
  state,
  { dbOps },
  { flowPlaylistConfig },
  { downloadTracker },
  { getPlaylistStatusSnapshot, getPlaylistsContainingTrack },
] = await setupIsolatedBackend(
  "status-snapshot-process",
  () => import("../../backend/db/helpers/index.ts"),
  () => import("../../backend/services/playlists/flowPlaylistConfig.ts"),
  () => import("../../backend/services/downloadJobs/downloadTracker.ts"),
  () => import("../../backend/services/playlists/playlistStatusSnapshot.ts"),
);

afterAll(() => cleanupIsolatedState(state));

function writeFromAnotherProcess(sql: string, parameters: (string | null)[]) {
  const script = `
    import { createRequire } from 'node:module';
    const require = createRequire(new URL('./backend/config/db-sqlite.ts', 'file://' + process.cwd() + '/'));
    const Database = require('better-sqlite3');
    const db = new Database(process.argv[1]);
    db.prepare(process.argv[2]).run(...JSON.parse(process.argv[3]));
    db.close();
  `;
  const result = spawnSync(
    process.execPath,
    ["--input-type=module", "-e", script, state.dbPath, sql, JSON.stringify(parameters)],
    {
      encoding: "utf8",
    },
  );
  assert.equal(result.status, 0, result.stderr);
}

test("production snapshots refresh persisted membership and access changes without IPC", () => {
  dbOps.updateSettings({ integrations: {}, flows: [], staticPlaylists: [] });
  const original = { artistName: "Artist", trackName: "Original track" };
  const jobId = downloadTracker.addJob(original, "library");
  const playlist = flowPlaylistConfig.createStaticPlaylist({
    name: "Original",
    ownerUserId: 1,
    tracks: [{ ...original, canonicalJobId: jobId }],
  });
  const previousMode = process.env.NODE_ENV;
  process.env.NODE_ENV = "development";
  try {
    const user = { id: 1, role: "user", username: "test", permissions: DEFAULT_PERMISSIONS };
    const read = () => getPlaylistStatusSnapshot({ user });
    const containing = (trackName: string, artistName = "Artist") =>
      getPlaylistsContainingTrack(user, { artistName, trackName });
    const first = read().staticPlaylists.find((entry) => entry.id === playlist.id);
    assert.ok(first != null);
    assert.equal(first.name, "Original");
    assert.deepEqual(read().staticPlaylists, read().staticPlaylists);
    assert.deepEqual(containing("Original track"), [{ id: playlist.id, jobId }]);

    writeFromAnotherProcess("UPDATE download_jobs SET track_name = ?, status = ? WHERE id = ?", [
      "Changed track",
      "failed",
      jobId,
    ]);
    const updated = read();
    assert.deepEqual(containing("Changed track"), [{ id: playlist.id, jobId }]);
    assert.equal(updated.staticPlaylistStats[playlist.id]?.failed, 1);

    writeFromAnotherProcess("UPDATE playlists SET name = ? WHERE id = ?", [
      "Renamed elsewhere",
      playlist.id,
    ]);
    writeFromAnotherProcess(
      "UPDATE playlist_tracks SET artist_name = ?, track_name = ?, canonical_job_id = NULL WHERE playlist_id = ?",
      ["Manual artist", "Manual track", playlist.id],
    );
    writeFromAnotherProcess(
      "UPDATE playlists_revision SET revision = revision + 1 WHERE id = 1",
      [],
    );
    const renamed = requireFixture(read().staticPlaylists[0]);
    assert.equal(renamed.name, "Renamed elsewhere");
    assert.deepEqual(containing("Manual track", "Manual artist"), [
      { id: playlist.id, jobId: null },
    ]);

    writeFromAnotherProcess("DELETE FROM download_jobs WHERE id = ?", [jobId]);
    assert.deepEqual(containing("Changed track"), []);
    assert.deepEqual(containing("Manual track", "Manual artist"), [
      { id: playlist.id, jobId: null },
    ]);

    writeFromAnotherProcess("UPDATE playlists SET owner_user_id = 2 WHERE id = ?", [playlist.id]);
    writeFromAnotherProcess(
      "UPDATE playlists_revision SET revision = revision + 1 WHERE id = 1",
      [],
    );
    assert.deepEqual([...read().staticPlaylists], []);

    writeFromAnotherProcess("DELETE FROM playlists", []);
    writeFromAnotherProcess(
      "UPDATE playlists_revision SET revision = revision + 1 WHERE id = 1",
      [],
    );
    assert.deepEqual([...getPlaylistStatusSnapshot().staticPlaylists], []);
  } finally {
    process.env.NODE_ENV = previousMode;
  }
});
