import PQueue from "p-queue";
import { db } from "../../config/db-sqlite.ts";
import type { LibraryTracksRow } from "../../db/rows.ts";
import type { RequestUser } from "../../middleware/requestUser.ts";
import { albumIsMonitored, albumIsOwned } from "../albumOwnership.ts";
import type { JobCause } from "../downloadJobs/downloadTracker.ts";
import type { LibraryMetadata } from "../libraryMetadata.ts";
import type {
  getLibraryForAlbumReferences,
  LibraryAlbum,
  LibraryTrack,
} from "../libraryQueryService.ts";
import {
  monitoredTrackCondition,
  normalizeMonitorRules,
  type nextArtistMonitoring,
} from "../monitoring.ts";
import { isUnknownTitle } from "../trackMatching/titleText.ts";

export const metadataLookups = new PQueue({ concurrency: 4 });

export type LibraryArtistRecord = ReturnType<
  typeof getLibraryForAlbumReferences
>["artists"][number];

type AlbumMetadata = LibraryMetadata & {
  id?: string | number | null;
  foreignAlbumId?: string | null;
  path?: string | null;
  added?: string | null;
  librarySource?: string | null;
  edition?: string | null;
  requestedRelease?: string | null;
  trackListComplete?: boolean;
  trackList?: { release?: string | null; rule?: number | null } | null;
  secondaryTypes?: string[];
  genres?: string[];
  images?: unknown[] | null;
};

export type LibraryAlbumRecord = Omit<LibraryAlbum, "metadata"> & {
  metadata: AlbumMetadata | null;
};
export type LibraryTrackRecord = Omit<LibraryTrack, "metadata"> & {
  metadata: LibraryMetadata | null;
};
export type LibraryCollection = {
  artists: LibraryArtistRecord[];
  albums: LibraryAlbumRecord[];
  tracks: LibraryTrackRecord[];
};
export type LibraryFailure = { error: string; statusCode: number; code?: string };
export type LibraryDeletion =
  | { success: true; remains?: boolean }
  | { success: false; error: string; statusCode?: number; code?: string | null };
export type LibraryUser = Pick<RequestUser, "id" | "username" | "role" | "permissions"> | null;
export type MonitoringInput = { monitored?: unknown; useDefault?: unknown; rules?: unknown };
export type ArtistAddOptions = {
  user?: LibraryUser;
  monitoring?: MonitoringInput | null;
  albumOnly?: boolean;
};
export type AlbumAddOptions = {
  user?: LibraryUser;
  monitorMode?: string | null;
  monitored?: boolean;
  requestGroupId?: string | null;
  trackIds?: number[];
  skipCancelledTracks?: boolean;
  edition?: string | null;
  releaseMbid?: string | null;
  cause?: JobCause;
};
export type MonitoredAcquireGuard = {
  artistMbid: string | null | undefined;
  monitoringToken: string | null;
};
export type CodedError = Error & { statusCode?: number; code?: string };
export type MonitoringRequest = Parameters<typeof nextArtistMonitoring>[1];
type MonitoringRequestError =
  | Extract<ReturnType<typeof normalizeMonitorRules>, { error: string }>["error"]
  | "monitoring.monitored must be true or false";
export type MonitoringRequestResult =
  | { error: MonitoringRequestError; statusCode: number; code: "invalid_monitor_rules" }
  | { request: MonitoringRequest | null };

export const ALBUM_OWNED_BY_DIFFERENT_ARTIST_ERROR =
  "Album identity already belongs to a different artist";

export const albumConflict = (error: string): LibraryFailure => ({
  error,
  statusCode: 409,
  code: "album_owner_conflict",
});

export const isLibraryFailure = <T extends object>(
  result: T,
): result is Extract<T, { error: string }> =>
  "error" in result && typeof result.error === "string" && result.error.length > 0;

export function throwLibraryError<T extends object>(
  result: T,
): asserts result is Exclude<T, { error: string }> {
  if (!isLibraryFailure(result)) return;
  const error: CodedError = new Error(result.error);
  Object.assign(error, result);
  throw error;
}

export function resolveMonitoringRequest(
  monitoring: MonitoringInput | null | undefined,
): MonitoringRequestResult {
  if (monitoring == null) return { request: null };
  if (typeof monitoring !== "object" || typeof monitoring.monitored !== "boolean") {
    return {
      error: "monitoring.monitored must be true or false",
      statusCode: 400,
      code: "invalid_monitor_rules",
    };
  }
  if (!monitoring.monitored) return { request: null };
  if (monitoring.useDefault !== false) return { request: { useDefault: true, rules: null } };
  const normalized = normalizeMonitorRules(monitoring.rules);
  return "error" in normalized
    ? normalized
    : { request: { useDefault: false, rules: normalized.rules } };
}

export function parsePositiveIntId(
  value: unknown,
  label: "Album ID" | "Track ID",
): { id: number } | LibraryFailure {
  const reference = String(value ?? "").trim();
  const id = Number(reference);
  if (!/^\d+$/.test(reference) || !Number.isSafeInteger(id) || id <= 0) {
    return {
      error: `${label} must be a positive integer`,
      statusCode: 400,
      code: "invalid_canonical_id",
    };
  }
  return { id };
}

export const albumMonitoringUpdates = new Map<number, Promise<unknown>>();
export const artistMonitoringUpdates = new Map<number, Promise<unknown>>();
export const trackMonitoringUpdates = new Map<number, Promise<unknown>>();

export async function serializeMonitoringUpdate<T>(
  updates: Map<number, Promise<unknown>>,
  id: number,
  update: () => Promise<T>,
): Promise<T> {
  const previous = updates.get(id) ?? Promise.resolve();
  const current = previous.catch(() => {}).then(update);
  updates.set(id, current);
  try {
    return await current;
  } finally {
    if (updates.get(id) === current) updates.delete(id);
  }
}

const ownedAlbumStmt = db.prepare(
  `SELECT 1 FROM library_albums AS album WHERE album.id = ? AND ${albumIsOwned("album")}`,
);
export const isOwnedAlbum = (albumId: unknown) => Boolean(ownedAlbumStmt.get(Number(albumId)));

const monitoredAlbumStmt = db.prepare(
  `SELECT 1 FROM library_albums AS album WHERE album.id = ? AND ${albumIsMonitored("album")}`,
);
export const isMonitoredAlbum = (albumId: unknown) =>
  Boolean(monitoredAlbumStmt.get(Number(albumId)));

const monitoredTrackOnAlbumStmt = db.prepare(
  `SELECT 1 FROM library_album_tracks AS link
   WHERE link.album_id = ? AND link.track_id = ? AND ${monitoredTrackCondition("link")}
   LIMIT 1`,
);
const monitoredTrackStmt = db.prepare(
  `SELECT 1 FROM library_album_tracks AS link
   WHERE link.track_id = ? AND ${monitoredTrackCondition("link")}
   LIMIT 1`,
);
export const isMonitoredTrack = (trackId: unknown, albumId: unknown = null) =>
  albumId != null
    ? Boolean(monitoredTrackOnAlbumStmt.get(Number(albumId), Number(trackId)))
    : Boolean(monitoredTrackStmt.get(Number(trackId)));

export const setTrackMonitoredOnAlbumStmt = db.prepare(
  "UPDATE library_album_tracks SET monitored = ? WHERE album_id = ? AND track_id = ?",
);
export const setTrackMonitoredStmt = db.prepare(
  "UPDATE library_album_tracks SET monitored = ? WHERE track_id = ?",
);
export const setAlbumTracksMonitoredStmt = db.prepare(
  "UPDATE library_album_tracks SET monitored = ? WHERE album_id = ?",
);
export const setMissingAlbumTrackMonitoredStmt = db.prepare(`
  UPDATE library_album_tracks
  SET monitored = 1
  WHERE album_id = ? AND track_id = ?
    AND NOT EXISTS (
      SELECT 1 FROM library_media_files AS media
      WHERE media.track_id = library_album_tracks.track_id
        AND (media.album_id = library_album_tracks.album_id OR media.album_id IS NULL)
        AND media.available = 1
    )
`);
export const trackIdByMbidStmt = db.prepare<[string], Pick<LibraryTracksRow, "id">>(
  "SELECT id FROM library_tracks WHERE mbid = ? ORDER BY id LIMIT 1",
);
export const trackIdByMbidOnAlbumStmt = db.prepare<
  [string, string, string],
  Pick<LibraryTracksRow, "id">
>(`
  SELECT track.id FROM library_tracks AS track
  JOIN library_album_tracks AS link ON link.track_id = track.id
  JOIN library_albums AS album ON album.id = link.album_id
  WHERE track.mbid = ? AND (lower(album.release_group_mbid) = ? OR lower(album.mbid) = ?)
  ORDER BY track.id LIMIT 1
`);
export const trackIdByMbidOnAlbumTitleStmt = db.prepare<
  [string, string],
  Pick<LibraryTracksRow, "id">
>(`
  SELECT track.id FROM library_tracks AS track
  JOIN library_album_tracks AS link ON link.track_id = track.id
  JOIN library_albums AS album ON album.id = link.album_id
  WHERE track.mbid = ? AND album.title = ? COLLATE NOCASE
  ORDER BY track.id LIMIT 1
`);
export const recordingElsewhereStmt = db.prepare(`
  SELECT 1 FROM library_tracks AS track
  JOIN library_album_tracks AS link ON link.track_id = track.id
  JOIN library_albums AS album ON album.id = link.album_id
  WHERE track.mbid = ?
    AND COALESCE(album.release_group_mbid, album.mbid, '') != ?
    AND (link.monitored = 1 OR EXISTS (
      SELECT 1 FROM library_media_files AS media
      WHERE media.track_id = track.id AND media.available = 1
    ))
  LIMIT 1
`);

export const storedStringList = (value: unknown) =>
  Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === "string") : [];

// An album's jobs carry its release group or, from older versions, its stored mbid.
export const albumJobKeys = (album: Pick<LibraryAlbumRecord, "releaseGroupMbid" | "mbid">) => [
  album.releaseGroupMbid,
  album.mbid,
];

export const listsPlaceholders = (album: LibraryAlbumRecord, tracks: LibraryTrackRecord[]) =>
  tracks.some((track) => album.trackIds.includes(track.id) && isUnknownTitle(track.title));

export const trackAlbumOwnerNames = (library: LibraryCollection, track: LibraryTrackRecord) =>
  library.albums
    .filter((album) => album.trackIds.includes(track.id))
    .map((album) => library.artists.find((artist) => artist.id === album.artistId)?.name)
    .filter((name): name is string => Boolean(name));
