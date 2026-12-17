import assert from "node:assert/strict";
import { testUser } from "./helpers/userFixtures.ts";
import { afterAll, test, vi } from "vite-plus/test";
import {
  applyIsolatedBackendEnv,
  cleanupIsolatedState,
  createIsolatedStateDir,
} from "./helpers/backendTestHarness.ts";

const state = await createIsolatedStateDir("listenbrainz-feedback-sync");
applyIsolatedBackendEnv(state);

const { db } = await import("../backend/config/db-sqlite.ts");
const { scrobbleConnectionStore } = await import("../backend/services/scrobbleConnectionStore.ts");
const {
  resolveSongRecordingMbids,
  syncLovedRecordingsFromListenBrainz,
  syncTrackFeedbackToListenBrainz,
} = await import("../backend/services/listenbrainzFeedbackSync.ts");

const RECORDING_A = "11111111-1111-4111-8111-111111111111";
const RECORDING_B = "22222222-2222-4222-8222-222222222222";
const RECORDING_UNOWNED = "33333333-3333-4333-8333-333333333333";

function createTestUser(username: string) {
  const result = db
    .prepare("INSERT INTO users (username, password_hash, role) VALUES (?, 'hash', 'admin')")
    .run(username);
  return Number(result.lastInsertRowid);
}

afterAll(async () => {
  await cleanupIsolatedState(state);
});

test("syncTrackFeedbackToListenBrainz no-ops when disconnected and submits deduplicated MBIDs when connected", async () => {
  const userId = createTestUser("lb-outbound");
  const calls: { recordingMbid: string; score: number; token?: string | null }[] = [];

  const disconnectedCount = await syncTrackFeedbackToListenBrainz(
    userId,
    [RECORDING_A],
    1,
    async (args) => {
      calls.push(args);
      return {};
    },
  );
  assert.equal(disconnectedCount, 0);
  assert.equal(calls.length, 0);

  scrobbleConnectionStore.saveConnection(userId, "listenbrainz", {
    token: "lb-secret-token",
    displayName: "ponzi",
  });

  const submitted = await syncTrackFeedbackToListenBrainz(
    userId,
    [RECORDING_A, RECORDING_A.toUpperCase(), "not-a-uuid", RECORDING_B],
    1,
    async (args) => {
      calls.push(args);
      return {};
    },
  );
  assert.equal(submitted, 2);
  assert.deepEqual(
    calls.map(({ recordingMbid, score, token }) => ({ recordingMbid, score, token })),
    [
      { recordingMbid: RECORDING_A, score: 1, token: "lb-secret-token" },
      { recordingMbid: RECORDING_B, score: 1, token: "lb-secret-token" },
    ],
  );
});

test("syncLovedRecordingsFromListenBrainz stars matching library tracks idempotently", async () => {
  const userId = createTestUser("lb-inbound");
  const now = Date.now();
  db.prepare(
    "INSERT INTO library_tracks (identity_key, mbid, title, artist_name, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)",
  ).run("track-key-a", RECORDING_A.toUpperCase(), "Track A", "Artist A", now, now);

  assert.deepEqual(resolveSongRecordingMbids(["track-key-a"]), [RECORDING_A]);
  assert.equal(await syncLovedRecordingsFromListenBrainz(userId), null);

  scrobbleConnectionStore.saveConnection(userId, "listenbrainz", {
    token: "lb-secret-token",
    displayName: "ponzi",
  });

  const lovedCreatedSec = 1_700_000_000;
  const fetchMock = async () => ({
    totalCount: 2,
    feedback: [
      { recordingMbid: RECORDING_A, score: 1 as const, created: lovedCreatedSec },
      { recordingMbid: RECORDING_UNOWNED, score: 1 as const, created: lovedCreatedSec + 10 },
    ],
  });

  const first = await syncLovedRecordingsFromListenBrainz(userId, fetchMock);
  assert.deepEqual(first, { fetched: 2, matched: 1, added: 1 });

  const star = db
    .prepare<[number, string], { entity_key: string; created_at: number }>(
      "SELECT entity_key, created_at FROM subsonic_stars WHERE user_id = ? AND entity_kind = ?",
    )
    .get(userId, "song");
  assert.deepEqual(star, { entity_key: "track-key-a", created_at: lovedCreatedSec * 1000 });

  const second = await syncLovedRecordingsFromListenBrainz(userId, fetchMock);
  assert.deepEqual(second, { fetched: 2, matched: 1, added: 0 });
});

test("feedback pages advance past entries without a recording ID", async () => {
  const userId = createTestUser("lb-paging");
  scrobbleConnectionStore.saveConnection(userId, "listenbrainz", {
    token: "lb-secret-token",
    displayName: "listener",
  });
  const offsets: number[] = [];
  const result = await syncLovedRecordingsFromListenBrainz(userId, async (_, opts) => {
    offsets.push(opts?.offset ?? 0);
    const feedback =
      opts?.offset === 100
        ? [{ recordingMbid: RECORDING_A, score: 1 as const, created: null }]
        : [];
    return { totalCount: 101, feedback };
  });
  assert.deepEqual(offsets, [0, 100]);
  assert.equal(result?.fetched, 1);
});

test("a mixed batch only sends feedback for newly starred songs", async () => {
  const { starMany } = await import("../backend/services/subsonicLibraryService.ts");
  const feedback = await import("../backend/services/listenbrainzFeedbackSync.ts");
  const user = testUser(createTestUser("lb-batch"));
  const insert = db.prepare(
    "INSERT INTO library_tracks (identity_key, mbid, title, artist_name, created_at, updated_at) VALUES (?, ?, ?, 'Artist', 1, 1)",
  );
  insert.run("batch-a", RECORDING_A, "A");
  insert.run("batch-b", RECORDING_B, "B");
  const options = { skipLibraryValidation: true };
  await starMany(user, ["song:batch-a"], options);
  const queued = vi.spyOn(feedback, "queueTrackFeedbackToListenBrainz");
  try {
    await starMany(user, ["song:batch-a", "song:batch-b"], options);
    assert.deepEqual(queued.mock.calls, [[user.id, [RECORDING_B], 1]]);
  } finally {
    queued.mockRestore();
  }
});
