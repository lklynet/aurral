import path from "node:path";
import { db } from "../../config/db-sqlite.ts";
import { syncLibraryRollups } from "../../config/library-rollups.ts";
import { albumMediaCondition } from "../libraryQueryService.ts";
import { isVariousArtistsCredit } from "../../../lib/artistCredit.ts";
import { removeLibrarySearchDocument } from "../librarySearchIndex.ts";
import type {
  LibraryAlbumsRow,
  LibraryAlbumTracksRow,
  LibraryMediaFilesRow,
} from "../../db/rows.ts";
import {
  getLibraryMediaFileStmt,
  invalidateLibraryCache,
  normalizeText,
  now,
  stringify,
} from "./core.ts";
import { touchLibraryAlbum } from "./entities.ts";

const upsertLibraryMediaFileStmt = db.prepare<
  [
    number,
    number | null,
    string,
    string,
    string | null,
    number,
    number | null,
    number | null,
    string | null,
    string | null,
    number,
    number,
    number | null,
    string | null,
    number,
    number,
  ],
  LibraryMediaFilesRow
>(
  `INSERT INTO library_media_files
    (track_id, album_id, source, path, format, size, mtime_ms, duration_ms, quality_json, artist_tag, release_tagged, available, last_seen_scan_id, friend_library_id, created_at, updated_at)
   VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
   ON CONFLICT(source, path) DO UPDATE SET
     track_id = excluded.track_id,
     album_id = COALESCE(excluded.album_id, library_media_files.album_id),
     source = excluded.source,
     format = excluded.format,
     size = excluded.size,
     mtime_ms = excluded.mtime_ms,
     duration_ms = excluded.duration_ms,
     quality_json = COALESCE(excluded.quality_json, library_media_files.quality_json),
     artist_tag = excluded.artist_tag,
     release_tagged = excluded.release_tagged,
     available = excluded.available,
     last_seen_scan_id = excluded.last_seen_scan_id,
     friend_library_id = COALESCE(excluded.friend_library_id, library_media_files.friend_library_id),
     updated_at = excluded.updated_at
   RETURNING *`,
);

export function moveLibraryMediaFilePath(source: string, fromPath: string, toPath: string) {
  const from = normalizeText(fromPath);
  const to = normalizeText(toPath);
  const fileSource = normalizeText(source);
  if (!from || !to || from === to) return false;
  const moved = db.transaction(() => {
    const file = getLibraryMediaFileStmt.get(fileSource, from);
    if (!file) return false;
    const occupied = getLibraryMediaFileStmt.get(fileSource, to);
    if (occupied) {
      db.prepare<[number]>("DELETE FROM library_media_files WHERE id = ?").run(occupied.id);
    }
    db.prepare<[string, number, number]>(
      "UPDATE library_media_files SET path = ?, updated_at = ? WHERE id = ?",
    ).run(to, now(), file.id);
    syncLibraryRollups(db);
    return true;
  })();
  if (moved) invalidateLibraryCache();
  return moved;
}

export function removeLibraryTrackIfNoAvailableMedia(trackId: number | string) {
  const normalizedTrackId = Number(trackId);
  if (!Number.isSafeInteger(normalizedTrackId)) return false;
  const removed = db.transaction(() => {
    const mediaFiles = db
      .prepare<[number], Pick<LibraryMediaFilesRow, "album_id" | "available">>(
        "SELECT album_id, available FROM library_media_files WHERE track_id = ?",
      )
      .all(normalizedTrackId);
    if (!mediaFiles.length || mediaFiles.some((file) => file.available === 1)) return false;

    const albumIds = new Set([
      ...db
        .prepare<[number], Pick<LibraryAlbumTracksRow, "album_id">>(
          "SELECT album_id FROM library_album_tracks WHERE track_id = ?",
        )
        .all(normalizedTrackId)
        .map((row) => row.album_id),
      ...mediaFiles.map((file) => file.album_id).filter((albumId) => albumId != null),
    ]);
    const artistIds = new Set(
      db
        .prepare<number[], Pick<LibraryAlbumsRow, "artist_id">>(
          `SELECT artist_id
         FROM library_albums
         WHERE id IN (${[...albumIds].map(() => "?").join(",") || "NULL"})`,
        )
        .all(...albumIds)
        .map((row) => row.artist_id),
    );

    removeLibrarySearchDocument("track", normalizedTrackId);
    db.prepare<[number]>("DELETE FROM library_media_files WHERE track_id = ?").run(
      normalizedTrackId,
    );
    db.prepare<[number]>("DELETE FROM library_album_tracks WHERE track_id = ?").run(
      normalizedTrackId,
    );
    db.prepare<[number]>("DELETE FROM library_tracks WHERE id = ?").run(normalizedTrackId);

    for (const albumId of albumIds) {
      const result = db
        .prepare<[number, number, number]>(
          `DELETE FROM library_albums
         WHERE id = ?
           AND NOT EXISTS (SELECT 1 FROM library_album_tracks WHERE album_id = ?)
           AND NOT EXISTS (SELECT 1 FROM library_management WHERE entity_kind = 'album' AND entity_id = ?)`,
        )
        .run(albumId, albumId, albumId);
      if (result.changes > 0) removeLibrarySearchDocument("album", albumId);
      else touchLibraryAlbum(albumId);
    }
    for (const artistId of artistIds) {
      const result = db
        .prepare<[number, number, number]>(
          `DELETE FROM library_artists
         WHERE id = ?
           AND NOT EXISTS (SELECT 1 FROM library_albums WHERE artist_id = ?)
           AND NOT EXISTS (SELECT 1 FROM library_management WHERE entity_kind = 'artist' AND entity_id = ?)`,
        )
        .run(artistId, artistId, artistId);
      if (result.changes > 0) removeLibrarySearchDocument("artist", artistId);
    }
    syncLibraryRollups(db);
    return true;
  })();
  if (removed) invalidateLibraryCache();
  return removed;
}

export function removeLibraryArtistIfEmpty(artistId: number | string) {
  const normalizedArtistId = Number(artistId);
  if (!Number.isSafeInteger(normalizedArtistId)) return false;
  const removed =
    db
      .prepare<[number, number]>(
        `DELETE FROM library_artists
     WHERE id = ?
       AND NOT EXISTS (SELECT 1 FROM library_albums WHERE artist_id = ?)`,
      )
      .run(normalizedArtistId, normalizedArtistId).changes > 0;
  if (removed) {
    removeLibrarySearchDocument("artist", normalizedArtistId);
    invalidateLibraryCache();
  }
  return removed;
}

export function removeLibraryAlbumTracksWithoutAvailableMedia(albumId: number) {
  const normalizedAlbumId = Number(albumId);
  if (!Number.isSafeInteger(normalizedAlbumId)) return { albumRemoved: false };
  const result = db
    .transaction(() => {
      const trackIds = db
        .prepare<[number], { id: number }>(
          `SELECT link.track_id AS id
       FROM library_album_tracks link
       WHERE link.album_id = ?
         AND NOT EXISTS (
           SELECT 1 FROM library_media_files file
           WHERE file.track_id = link.track_id AND file.available = 1
             AND ${albumMediaCondition("file", "link")}
         )`,
        )
        .all(normalizedAlbumId)
        .map((row) => row.id);

      for (const trackId of trackIds) {
        db.prepare<[number, number]>(
          "DELETE FROM library_album_tracks WHERE album_id = ? AND track_id = ?",
        ).run(normalizedAlbumId, trackId);
        const linkedElsewhere = db
          .prepare<[number], { 1: number }>(
            "SELECT 1 FROM library_album_tracks WHERE track_id = ? LIMIT 1",
          )
          .get(trackId);
        if (linkedElsewhere) {
          db.prepare<[number, number]>(
            "DELETE FROM library_media_files WHERE track_id = ? AND album_id = ?",
          ).run(trackId, normalizedAlbumId);
          continue;
        }
        removeLibrarySearchDocument("track", trackId);
        db.prepare<[number]>("DELETE FROM library_media_files WHERE track_id = ?").run(trackId);
        db.prepare<[number]>("DELETE FROM library_tracks WHERE id = ?").run(trackId);
      }

      const albumRemoved =
        db
          .prepare<[number, number]>(
            `DELETE FROM library_albums
       WHERE id = ?
         AND NOT EXISTS (SELECT 1 FROM library_album_tracks WHERE album_id = ?)`,
          )
          .run(normalizedAlbumId, normalizedAlbumId).changes > 0;
      if (albumRemoved) {
        db.prepare<[number]>(
          "DELETE FROM library_media_files WHERE album_id = ? AND available = 0",
        ).run(normalizedAlbumId);
        removeLibrarySearchDocument("album", normalizedAlbumId);
      } else {
        touchLibraryAlbum(normalizedAlbumId);
      }
      return { albumRemoved, changed: albumRemoved || trackIds.length > 0 };
    })
    .immediate();
  if (result.changed) invalidateLibraryCache();
  return { albumRemoved: result.albumRemoved };
}

type UpsertMediaFileInput = {
  trackId: number;
  albumId?: number | null;
  source: string;
  path: string;
  format?: string | null;
  size?: number;
  mtimeMs?: number | null;
  durationMs?: number | null;
  quality?: unknown;
  artistTag?: string | null;
  releaseTagged?: boolean;
  available?: boolean;
  scanId?: number;
  friendLibraryId?: string | null;
};

const toFiniteOrNull = (value: number | null | undefined) =>
  Number.isFinite(Number(value)) ? Number(value) : null;

const toPositiveIntOrNull = (value: number | null | undefined) => {
  const n = Number(value);
  return Number.isSafeInteger(n) && n > 0 ? n : null;
};

const toSafeIntOrNull = (value: number | undefined) => {
  const n = Number(value);
  return Number.isSafeInteger(n) ? n : null;
};

function normalizeMediaFileInput(options: UpsertMediaFileInput) {
  const filePath = normalizeText(options.path);
  const fileSource = normalizeText(options.source);
  const trackId = Number(options.trackId);
  if (!Number.isSafeInteger(trackId) || !fileSource || !filePath) {
    throw new Error("Library media file trackId, source, and path are required");
  }
  return {
    trackId,
    albumId: toPositiveIntOrNull(options.albumId),
    fileSource,
    filePath,
    format: options.format || null,
    size: Number(options.size) || 0,
    mtimeMs: toFiniteOrNull(options.mtimeMs),
    durationMs: toFiniteOrNull(options.durationMs),
    qualityText: stringify(options.quality),
    artistTag: normalizeText(options.artistTag) || null,
    releaseTagged: Number(Boolean(options.releaseTagged)),
    available: (options.available ?? true) === true ? 1 : 0,
    scanId: toSafeIntOrNull(options.scanId),
    friendLibraryId: normalizeText(options.friendLibraryId) || null,
  };
}

function sameOptionalValue<T>(next: T | null, existing: T | null) {
  return next == null || next === existing;
}

function isMediaFileUnchanged(
  existing: LibraryMediaFilesRow,
  next: ReturnType<typeof normalizeMediaFileInput>,
) {
  return (
    next.trackId === existing.track_id &&
    sameOptionalValue(next.albumId, existing.album_id) &&
    next.format === existing.format &&
    next.size === existing.size &&
    next.mtimeMs === existing.mtime_ms &&
    next.durationMs === existing.duration_ms &&
    sameOptionalValue(next.qualityText, existing.quality_json) &&
    next.artistTag === existing.artist_tag &&
    next.releaseTagged === existing.release_tagged &&
    next.available === existing.available &&
    next.friendLibraryId === existing.friend_library_id
  );
}

export function upsertLibraryMediaFile(options: UpsertMediaFileInput) {
  const next = normalizeMediaFileInput(options);
  const existing = getLibraryMediaFileStmt.get(next.fileSource, next.filePath);
  if (existing && isMediaFileUnchanged(existing, next)) return existing;
  const timestamp = now();
  const upserted = upsertLibraryMediaFileStmt.get(
    next.trackId,
    next.albumId,
    next.fileSource,
    next.filePath,
    next.format,
    next.size,
    next.mtimeMs,
    next.durationMs,
    next.qualityText,
    next.artistTag,
    next.releaseTagged,
    next.available,
    next.scanId,
    next.friendLibraryId,
    timestamp,
    timestamp,
  );
  invalidateLibraryCache();
  return upserted;
}

// A full rescan records the files it read and found unchanged, which
// upserting them leaves as they were, so one that stops partway resumes past
// them. A changed file records its scan in last_seen_scan_id instead.
const markLibraryMediaFilesReadStmt = db.prepare<[number, string]>(
  `INSERT INTO library_scan_reads (media_file_id, scan_id)
   SELECT value, ? FROM json_each(?) WHERE true
   ON CONFLICT (media_file_id) DO UPDATE SET scan_id = excluded.scan_id`,
);
const libraryMediaFilesReadSinceStmt = db
  .prepare<[number], number>("SELECT media_file_id FROM library_scan_reads WHERE scan_id > ?")
  .pluck();

export function markLibraryMediaFilesRead(ids: number[], scanId: number) {
  if (ids.length > 0) markLibraryMediaFilesReadStmt.run(scanId, JSON.stringify(ids));
}

export const libraryMediaFilesReadSince = (scanId: number) =>
  new Set(libraryMediaFilesReadSinceStmt.all(scanId));

export function getAvailableLibraryMediaPaths(source: string, scopes: string[] | null = null) {
  const mediaSource = normalizeText(source);
  const paths = new Set<string>();
  if (!Array.isArray(scopes)) {
    for (const row of db
      .prepare<[string], Pick<LibraryMediaFilesRow, "path">>(
        "SELECT path FROM library_media_files WHERE source = ? AND available = 1",
      )
      .iterate(mediaSource)) {
      paths.add(row.path);
    }
    return paths;
  }
  const readScope = db.prepare<
    [string, string, string, string, string],
    Pick<LibraryMediaFilesRow, "path">
  >(
    `SELECT path FROM library_media_files WHERE source = ? AND available = 1 AND path = ?
     UNION ALL
     SELECT path FROM library_media_files
     WHERE source = ? AND available = 1 AND path >= ? AND path < ?`,
  );
  for (const scope of new Set(scopes.map((entry) => path.resolve(entry)))) {
    const prefix = scope.endsWith(path.sep) ? scope : `${scope}${path.sep}`;
    const upperBound = `${prefix.slice(0, -1)}${String.fromCharCode(path.sep.charCodeAt(0) + 1)}`;
    for (const row of readScope.iterate(mediaSource, scope, mediaSource, prefix, upperBound)) {
      paths.add(row.path);
    }
  }
  return paths;
}

export type LibraryMediaFileState = Pick<
  LibraryMediaFilesRow,
  "id" | "path" | "available" | "size" | "mtime_ms" | "last_seen_scan_id"
>;

const getLibraryMediaFileStatesStmt = db.prepare<[string], LibraryMediaFileState>(
  "SELECT id, path, available, size, mtime_ms, last_seen_scan_id FROM library_media_files WHERE source = ?",
);

export function getLibraryMediaFileStates(source: string) {
  const states = new Map<string, LibraryMediaFileState>();
  for (const row of getLibraryMediaFileStatesStmt.iterate(normalizeText(source))) {
    states.set(row.path, row);
  }
  return states;
}

export function getLibraryMediaPaths(source: string) {
  return new Set(
    db
      .prepare<[string], Pick<LibraryMediaFilesRow, "path">>(
        "SELECT path FROM library_media_files WHERE source = ?",
      )
      .all(normalizeText(source))
      .map((row) => row.path),
  );
}

export function markLibraryMediaFilesUnavailable(source: string, paths: string[]) {
  const mediaSource = normalizeText(source);
  const missingPaths = [...new Set(paths)].map(normalizeText).filter(Boolean);
  if (!mediaSource || missingPaths.length === 0) return [];
  const update = db.prepare<[number, string, string]>(
    `UPDATE library_media_files
     SET available = 0, updated_at = ?
     WHERE source = ? AND path = ? AND available = 1`,
  );
  const changed = db.transaction(() => {
    const marked = missingPaths.filter(
      (filePath) => update.run(now(), mediaSource, filePath).changes > 0,
    );
    if (marked.length > 0) syncLibraryRollups(db);
    return marked;
  })();
  if (changed.length > 0) invalidateLibraryCache();
  return changed;
}

// A file a scan cannot find is gone. Touching its song tells clients it changed.
export function removeMissingLibraryMediaFiles(source: string, paths: string[]) {
  const mediaSource = normalizeText(source);
  const missingPaths = [...new Set(paths)].map(normalizeText).filter(Boolean);
  if (!mediaSource || missingPaths.length === 0) return [];
  const remove = db.prepare<[string, string], Pick<LibraryMediaFilesRow, "track_id">>(
    "DELETE FROM library_media_files WHERE source = ? AND path = ? RETURNING track_id",
  );
  const touchTrack = db.prepare<[number, number]>(
    "UPDATE library_tracks SET updated_at = ? WHERE id = ?",
  );
  const removed = db.transaction(() => {
    const deleted = missingPaths.filter((filePath) => {
      const rows = remove.all(mediaSource, filePath);
      for (const row of rows) touchTrack.run(now(), row.track_id);
      return rows.length > 0;
    });
    if (deleted.length > 0) syncLibraryRollups(db);
    return deleted;
  })();
  if (removed.length > 0) invalidateLibraryCache();
  return removed;
}

export function removeLibraryMediaFiles(source: string, paths: string[]) {
  const mediaSource = normalizeText(source);
  const removedPaths = [...new Set(paths)].map(normalizeText).filter(Boolean);
  let removed = 0;
  for (const filePath of removedPaths) {
    const file = getLibraryMediaFileStmt.get(mediaSource, filePath);
    if (!file) continue;
    const otherFiles = Number(
      db
        .prepare<[number, number], { count: number }>(
          "SELECT COUNT(*) AS count FROM library_media_files WHERE track_id = ? AND id != ?",
        )
        .get(file.track_id, file.id)?.count ?? 0,
    );
    const locallyManagedFriendTrack =
      mediaSource === "friend" &&
      Boolean(
        db
          .prepare<[number, number], number>(
            `SELECT CASE WHEN EXISTS (
               SELECT 1 FROM library_tracks WHERE id = ? AND monitored = 1
             ) OR EXISTS (
               SELECT 1
               FROM library_album_tracks AS album_track
               JOIN library_management AS management
                 ON management.entity_kind = 'album' AND management.entity_id = album_track.album_id
               WHERE album_track.track_id = ?
             ) THEN 1 ELSE 0 END`,
          )
          .pluck()
          .get(file.track_id, file.track_id),
      );
    if (otherFiles === 0 && !locallyManagedFriendTrack) {
      db.prepare<[number]>("UPDATE library_media_files SET available = 0 WHERE id = ?").run(
        file.id,
      );
      removeLibraryTrackIfNoAvailableMedia(file.track_id);
    } else {
      db.prepare<[number]>("DELETE FROM library_media_files WHERE id = ?").run(file.id);
    }
    removed += 1;
  }
  if (removed > 0) invalidateLibraryCache();
  return removed;
}

export function setFriendLibraryMediaAvailable(friendLibraryId: string, available: boolean) {
  const value = available ? 1 : 0;
  const result = db
    .prepare<[number, number, string, number]>(
      `UPDATE library_media_files
       SET available = ?, updated_at = ?
       WHERE source = 'friend' AND friend_library_id = ? AND available != ?`,
    )
    .run(value, now(), friendLibraryId, value);
  if (result.changes > 0) invalidateLibraryCache();
  return result.changes;
}

export function hideAllFriendLibraryMedia() {
  const result = db
    .prepare<[number]>(
      `UPDATE library_media_files
       SET available = 0, updated_at = ?
       WHERE source = 'friend' AND available != 0`,
    )
    .run(now());
  if (result.changes > 0) invalidateLibraryCache();
  return result.changes;
}

export function purgeFriendLibraryMedia(friendLibraryId: string) {
  const paths = db
    .prepare<[string], string>(
      "SELECT path FROM library_media_files WHERE source = 'friend' AND friend_library_id = ?",
    )
    .pluck()
    .all(friendLibraryId);
  return removeLibraryMediaFiles("friend", paths);
}

const indexedLibraryFileStmt = db.prepare<
  [string],
  Pick<LibraryMediaFilesRow, "path" | "quality_json" | "available"> & {
    artistName: string | null;
    artistMbid: string | null;
    trackArtistMbid: string | null;
    albumMbid: string | null;
    trackMbid: string | null;
  }
>(`
  SELECT media.path, media.quality_json, media.available,
    artist.name AS artistName, artist.mbid AS artistMbid,
    track.artist_mbid AS trackArtistMbid,
    COALESCE(NULLIF(album.release_group_mbid, ''), album.mbid) AS albumMbid,
    track.mbid AS trackMbid
  FROM library_media_files AS media
  JOIN library_tracks AS track ON track.id = media.track_id
  LEFT JOIN library_albums AS album ON album.id = COALESCE(
    media.album_id,
    (SELECT MIN(album_id) FROM library_album_tracks WHERE track_id = media.track_id)
  )
  LEFT JOIN library_artists AS artist ON artist.id = album.artist_id
  WHERE media.source IN ('aurral', 'readonly', 'flow') AND media.path = ?
  LIMIT 1
`);

// A compilation's album artist is not the artist of its tracks.
export function getIndexedLibraryFile(filePath: string) {
  const indexed = indexedLibraryFileStmt.get(normalizeText(filePath));
  if (!indexed) return null;
  const { artistName, artistMbid, trackArtistMbid, ...file } = indexed;
  const compilation = isVariousArtistsCredit(artistName, artistMbid);
  return {
    ...file,
    compilation,
    artistMbid: trackArtistMbid || (compilation ? null : artistMbid),
  };
}

export function getLibraryMediaFile({ source, path: filePath }: { source: string; path: string }) {
  return getLibraryMediaFileStmt.get(normalizeText(source), normalizeText(filePath));
}
