import { db } from "../../config/db-sqlite.ts";
import type { SpotifyRequestPaceRow } from "../../db/rows.ts";

// Every install shares the allowance of one Spotify app. What someone clicks may run ahead of
// the steady pace for a while. Scheduled work never does, and leaves room for clicks.
const STEADY_MS = 2000;
const BURST_REQUESTS = 100;
const BURST_GAP_MS = 500;
const BACKGROUND_GAP_MS = 4000;
const MIN_HOLD_MS = 5000;
const MAX_HOLD_MS = 24 * 60 * 60 * 1000;
const MAX_HOLD_WAIT_MS = 30_000;

// Syncs run in their own process, so the pace of an account is kept in SQLite.
db.exec(`
  CREATE TABLE IF NOT EXISTS spotify_request_pace (
    user_id INTEGER PRIMARY KEY,
    last_at INTEGER NOT NULL DEFAULT 0,
    last_background_at INTEGER NOT NULL DEFAULT 0,
    paid_until INTEGER NOT NULL DEFAULT 0,
    held_until INTEGER NOT NULL DEFAULT 0
  );
`);

const readPace = db.prepare<[number], SpotifyRequestPaceRow>(
  "SELECT * FROM spotify_request_pace WHERE user_id = ?",
);
const savePace = db.prepare<[number, number, number, number]>(`
  INSERT INTO spotify_request_pace (user_id, last_at, last_background_at, paid_until)
  VALUES (?, ?, ?, ?)
  ON CONFLICT(user_id) DO UPDATE SET
    last_at = excluded.last_at,
    last_background_at = excluded.last_background_at,
    paid_until = excluded.paid_until
`);
const saveHold = db.prepare<[number, number]>(`
  INSERT INTO spotify_request_pace (user_id, held_until) VALUES (?, ?)
  ON CONFLICT(user_id) DO UPDATE SET held_until = max(held_until, excluded.held_until)
`);

const UNUSED = { last_at: 0, last_background_at: 0, paid_until: 0, held_until: 0 };

const takeTurn = db.transaction((userId: number, background: boolean) => {
  const now = Date.now();
  const saved = readPace.get(userId) ?? UNUSED;
  // A last request in the future means the clock went back, so the saved times say nothing.
  const pace = saved.last_at > now ? UNUSED : saved;
  const held = pace.held_until - now;
  if (held > 0) return { held, wait: held };
  const freeAt = background
    ? Math.max(pace.last_at + STEADY_MS, pace.last_background_at + BACKGROUND_GAP_MS)
    : Math.max(pace.last_at + BURST_GAP_MS, pace.paid_until - BURST_REQUESTS * STEADY_MS);
  if (freeAt > now) return { held: 0, wait: freeAt - now };
  savePace.run(
    userId,
    now,
    background ? now : pace.last_background_at,
    Math.max(pace.paid_until, now) + STEADY_MS,
  );
  return { held: 0, wait: 0 };
});

// Resolves false when Spotify asked for a longer pause than a request should wait.
export async function waitForSpotifyTurn(userId = 0, { background = false } = {}) {
  for (;;) {
    const { held, wait } = takeTurn.immediate(userId, background);
    if (held > MAX_HOLD_WAIT_MS) return false;
    if (wait === 0) return true;
    await new Promise((resolve) => setTimeout(resolve, wait));
  }
}

export function holdSpotifyRequests(userId = 0, ms = 0) {
  saveHold.run(userId, Date.now() + Math.min(Math.max(ms, MIN_HOLD_MS), MAX_HOLD_MS));
}
