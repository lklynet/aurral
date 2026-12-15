import { setImmediate } from "node:timers/promises";
import { asAppError } from "../../lib/errors.ts";
import { db } from "../config/db-sqlite.ts";
import type { LibraryTracksRow } from "../db/rows.ts";
import { submitRecordingFeedback } from "./apiClients/listenbrainz.ts";
import { logger } from "./logger.ts";
import { scrobbleConnectionStore } from "./scrobbleConnectionStore.ts";

const tracksByIdentity = db.prepare<[string], Pick<LibraryTracksRow, "mbid">>(
  "SELECT DISTINCT mbid FROM library_tracks WHERE identity_key IN (SELECT value FROM json_each(?))",
);

export async function forwardFavoriteFeedback(userId: number, ids: string[], score: 0 | 1) {
  const songs = ids.filter((id) => id.startsWith("song:"));
  if (!songs.length) return;
  await setImmediate();
  try {
    const connection = scrobbleConnectionStore.getConnection(userId, "listenbrainz");
    if (!connection) return;
    const keys = songs.map((id) => decodeURIComponent(id.slice("song:".length)));
    const tracks = tracksByIdentity.all(JSON.stringify(keys));
    await Promise.all(
      tracks.map(({ mbid }) =>
        submitRecordingFeedback({
          token: connection.token,
          baseUrl: connection.baseUrl,
          recordingMbid: mbid,
          score,
        }),
      ),
    );
  } catch (error) {
    logger.warn("scrobbling", "ListenBrainz did not take recording feedback", {
      userId,
      status: asAppError(error)?.response?.status,
    });
  }
}
