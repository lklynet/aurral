import { afterAll, beforeEach, test, vi } from "vite-plus/test";
import assert from "node:assert/strict";
import { cleanupIsolatedState, setupIsolatedBackend } from "../helpers/backendTestHarness.ts";

const [state, { db }, { holdSpotifyRequests, waitForSpotifyTurn }] = await setupIsolatedBackend(
  "spotify-pace",
  () => import("../../backend/config/db-sqlite.ts"),
  () => import("../../backend/services/spotify/spotifyPace.ts"),
);

let start = 0;

beforeEach(() => {
  db.exec("DELETE FROM spotify_request_pace");
  vi.useFakeTimers({ toFake: ["setTimeout", "Date"] });
  start = Date.now();
  return () => vi.useRealTimers();
});

afterAll(() => cleanupIsolatedState(state));

async function timesOf(count: number, options: { background?: boolean; userId?: number } = {}) {
  const times: number[] = [];
  let done = false;
  const running = (async () => {
    for (let i = 0; i < count; i += 1) {
      assert.equal(await waitForSpotifyTurn(options.userId ?? 1, options), true);
      times.push(Date.now() - start);
    }
  })().finally(() => (done = true));
  while (!done) await vi.advanceTimersByTimeAsync(500);
  await running;
  return times;
}

test("clicks go out half a second apart until the burst is used, then every two seconds", async () => {
  const times = await timesOf(200);
  const gaps = times.slice(1).map((time, i) => time - (times[i] ?? 0));
  assert.deepEqual(new Set(gaps.slice(0, 130)), new Set([500]));
  assert.deepEqual(new Set(gaps.slice(140)), new Set([2000]));
});

test("scheduled requests go out every four seconds and leave room for clicks", async () => {
  assert.deepEqual(await timesOf(3, { background: true }), [0, 4000, 8000]);
  assert.deepEqual(await timesOf(1), [8500]);
  // A click just before the next scheduled turn pushes that turn back.
  await vi.advanceTimersByTimeAsync(3000);
  assert.deepEqual(await timesOf(1), [11_500]);
  assert.deepEqual(await timesOf(1, { background: true }), [13_500]);
});

test("each account has its own pace", async () => {
  await waitForSpotifyTurn(1);
  assert.deepEqual(await timesOf(1, { userId: 2 }), [0]);
});

test("Spotify asking to slow down holds every request of the account", async () => {
  holdSpotifyRequests(1, 10_000);
  assert.deepEqual(await timesOf(1), [10_000]);
  holdSpotifyRequests(1, 3_600_000);
  assert.equal(await waitForSpotifyTurn(1, { background: true }), false);
  assert.equal(await waitForSpotifyTurn(2), true);
});

test("a clock that goes back does not block requests", async () => {
  await waitForSpotifyTurn(1);
  vi.setSystemTime(start - 3_600_000);
  start = Date.now();
  assert.deepEqual(await timesOf(2), [0, 500]);
});
