import { MBID_PATTERN } from "../../lib/mbid.ts";
import { db } from "../config/db-sqlite.ts";
import type { LibraryTracksRow } from "../db/rows.ts";
import {
  listenbrainzGetUserFeedback,
  listenbrainzSubmitFeedback,
  type ListenbrainzFeedbackScore,
} from "./apiClients/listenbrainz.ts";
import { getListenHistory } from "./listeningHistory.ts";
import { logger } from "./logger.ts";
import { scrobbleConnectionStore } from "./scrobbleConnectionStore.ts";
import { touchStars } from "./starChanges.ts";
import { keepSongsInLibrary } from "./playlists/playlistLibrary.ts";

const FEEDBACK_PAGE_SIZE = 100;
const FEEDBACK_MAX_IMPORT = 500;

const libraryTrackMbidsByKeyStmt = db.prepare<[string], Pick<LibraryTracksRow, "mbid">>(
  "SELECT mbid FROM library_tracks WHERE identity_key IN (SELECT value FROM json_each(?)) AND mbid IS NOT NULL",
);

const libraryTracksByMbidStmt = db.prepare<
  [string],
  Pick<LibraryTracksRow, "identity_key" | "mbid">
>(
  "SELECT identity_key, mbid FROM library_tracks WHERE mbid COLLATE NOCASE IN (SELECT value FROM json_each(?))",
);

const insertStarStmt = db.prepare<[number, string, string, number]>(
  "INSERT OR IGNORE INTO subsonic_stars (user_id, entity_kind, entity_key, created_at) VALUES (?, ?, ?, ?)",
);

function uniqueValidMbids(values: readonly (string | null | undefined)[]) {
  const seen = new Set<string>();
  for (const raw of values) {
    const id = String(raw || "")
      .trim()
      .toLowerCase();
    if (MBID_PATTERN.test(id)) seen.add(id);
  }
  return [...seen];
}

export function resolveSongRecordingMbids(
  songKeys: readonly string[],
  extraMbids: readonly (string | null | undefined)[] = [],
) {
  const fromLibrary = songKeys.length
    ? libraryTrackMbidsByKeyStmt.all(JSON.stringify([...new Set(songKeys)])).map((row) => row.mbid)
    : [];
  return uniqueValidMbids([...fromLibrary, ...extraMbids]);
}

export async function syncTrackFeedbackToListenBrainz(
  userId: number,
  recordingMbids: readonly (string | null | undefined)[],
  score: ListenbrainzFeedbackScore,
  submitFn: typeof listenbrainzSubmitFeedback = listenbrainzSubmitFeedback,
) {
  const mbids = uniqueValidMbids(recordingMbids);
  if (mbids.length === 0) return 0;
  const connection = scrobbleConnectionStore.getConnection(userId, "listenbrainz");
  if (!connection) return 0;

  let submitted = 0;
  for (const recordingMbid of mbids) {
    try {
      await submitFn({
        token: connection.token,
        baseUrl: connection.baseUrl,
        recordingMbid,
        score,
      });
      submitted += 1;
    } catch (error) {
      logger.debug("listenbrainz", "Could not sync recording feedback", {
        recordingMbid,
        score,
        reason: error instanceof Error ? error.message : String(error),
      });
    }
  }
  return submitted;
}

export function queueTrackFeedbackToListenBrainz(
  userId: number,
  recordingMbids: readonly (string | null | undefined)[],
  score: ListenbrainzFeedbackScore,
) {
  if (!scrobbleConnectionStore.getConnection(userId, "listenbrainz")) return;
  void syncTrackFeedbackToListenBrainz(userId, recordingMbids, score);
}

type FeedbackSyncResult = {
  fetched: number;
  matched: number;
  added: number;
};

async function collectLovedRecordings(
  username: string,
  baseUrl: string | null,
  fetchFn: typeof listenbrainzGetUserFeedback,
) {
  const lovedAtByMbid = new Map<string, number>();
  let offset = 0;
  while (offset < FEEDBACK_MAX_IMPORT) {
    const page = await fetchFn(username, {
      score: 1,
      count: FEEDBACK_PAGE_SIZE,
      offset,
      baseUrl,
      cache: false,
    });

    for (const entry of page.feedback) {
      if (entry.score === 1 && !lovedAtByMbid.has(entry.recordingMbid)) {
        lovedAtByMbid.set(entry.recordingMbid, entry.created ? entry.created * 1000 : Date.now());
      }
    }
    offset += FEEDBACK_PAGE_SIZE;
    if (offset >= page.totalCount) break;
  }
  return lovedAtByMbid;
}

export async function syncLovedRecordingsFromListenBrainz(
  userId: number,
  fetchFn: typeof listenbrainzGetUserFeedback = listenbrainzGetUserFeedback,
): Promise<FeedbackSyncResult | null> {
  const connection = scrobbleConnectionStore.getConnection(userId, "listenbrainz");
  const username = connection?.displayName || getListenHistory(userId).listenbrainz || null;
  if (!username) return null;

  const lovedAtByMbid = await collectLovedRecordings(
    username,
    connection?.baseUrl ?? null,
    fetchFn,
  );
  if (lovedAtByMbid.size === 0) return { fetched: 0, matched: 0, added: 0 };

  const tracks = libraryTracksByMbidStmt.all(JSON.stringify([...lovedAtByMbid.keys()]));
  let added = 0;
  const applyStars = db.transaction(() => {
    for (const track of tracks) {
      const mbid = track.mbid?.toLowerCase();
      const starredAt = (mbid ? lovedAtByMbid.get(mbid) : null) ?? Date.now();
      if (insertStarStmt.run(userId, "song", track.identity_key, starredAt).changes > 0) {
        added += 1;
      }
    }
    if (added > 0) {
      keepSongsInLibrary(tracks.map((track) => track.identity_key));
      touchStars(userId);
    }
  });
  applyStars();
  return { fetched: lovedAtByMbid.size, matched: tracks.length, added };
}
