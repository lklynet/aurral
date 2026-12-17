import { MBID_PATTERN } from "../../../lib/mbid.ts";
import { db } from "../../config/db-sqlite.ts";
import type { LibraryTracksRow } from "../../db/rows.ts";
import {
  listenbrainzCreatePlaylist,
  type ListenbrainzJspfTrackInput,
} from "../apiClients/listenbrainz.ts";
import { downloadTracker } from "../downloadJobs/downloadTracker.ts";
import { scrobbleConnectionStore } from "../scrobbleConnectionStore.ts";
import type { StaticPlaylist } from "./flowPlaylistConfig.ts";
import type { PlaylistTrack } from "./playlistTracks.ts";

type CodedError = Error & { statusCode?: number };

const libraryTrackMbidByIdsStmt = db.prepare<[string], Pick<LibraryTracksRow, "id" | "mbid">>(
  "SELECT id, mbid FROM library_tracks WHERE id IN (SELECT value FROM json_each(?)) AND mbid IS NOT NULL",
);

function createError(message: string, statusCode: number): CodedError {
  return Object.assign(new Error(message), { statusCode });
}

function validMbid(value: string | null | undefined) {
  const normalized = String(value || "")
    .trim()
    .toLowerCase();
  return MBID_PATTERN.test(normalized) ? normalized : null;
}

function loadLibraryMbids(tracks: readonly PlaylistTrack[]) {
  const ids = [
    ...new Set(
      tracks
        .map((track) => track.libraryTrackId)
        .filter((id): id is number => typeof id === "number" && id > 0),
    ),
  ];
  const byId = new Map<number, string>();
  if (!ids.length) return byId;
  for (const row of libraryTrackMbidByIdsStmt.all(JSON.stringify(ids))) {
    const id = validMbid(row.mbid);
    if (id) byId.set(row.id, id);
  }
  return byId;
}

function resolveRecordingMbid(
  track: PlaylistTrack,
  libraryMbids: ReadonlyMap<number, string>,
): string | null {
  const direct = validMbid(track.trackMbid);
  if (direct) return direct;
  if (track.libraryTrackId) {
    const fromLibrary = libraryMbids.get(track.libraryTrackId);
    if (fromLibrary) return fromLibrary;
  }
  if (track.canonicalJobId) {
    return validMbid(downloadTracker.getJob(track.canonicalJobId)?.trackMbid);
  }
  return null;
}

function collectPublishableTracks(tracks: readonly PlaylistTrack[]) {
  const libraryMbids = loadLibraryMbids(tracks);
  const publishable: ListenbrainzJspfTrackInput[] = [];
  let skippedCount = 0;
  for (const track of tracks) {
    const recordingMbid = resolveRecordingMbid(track, libraryMbids);
    if (!recordingMbid) {
      skippedCount += 1;
      continue;
    }
    publishable.push({
      recordingMbid,
      title: track.trackName || null,
      artist: track.artistName || null,
      album: track.albumName || null,
      durationMs: typeof track.durationMs === "number" ? track.durationMs : null,
    });
  }
  return { publishable, skippedCount };
}

export async function publishStaticPlaylistToListenBrainz(
  userId: number,
  playlist: StaticPlaylist,
  options: {
    isPublic?: boolean;
    createFn?: typeof listenbrainzCreatePlaylist;
  } = {},
) {
  const connection = scrobbleConnectionStore.getConnection(userId, "listenbrainz");
  if (!connection) {
    throw createError("ListenBrainz is not connected", 401);
  }
  const { publishable, skippedCount } = collectPublishableTracks(playlist.tracks);
  if (publishable.length === 0) {
    throw createError("None of this playlist's tracks have MusicBrainz recording IDs", 400);
  }
  const createFn = options.createFn ?? listenbrainzCreatePlaylist;
  const created = await createFn({
    token: connection.token,
    baseUrl: connection.baseUrl,
    title: playlist.name,
    description: playlist.description,
    isPublic: options.isPublic ?? false,
    tracks: publishable,
  });
  return {
    playlistMbid: created.playlistMbid,
    url: created.url,
    exportedCount: publishable.length,
    skippedCount,
  };
}
