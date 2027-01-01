import { createHash } from "node:crypto";
import { db } from "../../config/db-sqlite.ts";
import { syncLibraryRollups } from "../../config/library-rollups.ts";
import {
  syncAlbumGenreIndex,
  syncArtistGenreIndex,
  syncTrackGenreIndex,
} from "../../config/library-genre-index.ts";
import { emitPluginEvent } from "../plugins/pluginEvents.ts";
import {
  clearLibraryManagement,
  invalidateLibraryManagementCache,
} from "../libraryManagementStore.ts";
import { flowPlaylistConfig } from "../playlists/flowPlaylistConfig.ts";
import { artistMbidsFromTag, isVariousArtistsCredit } from "../../../lib/artistCredit.ts";
import { isRecord } from "../../../lib/isRecord.ts";
import { readIsrc } from "../trackMatching/nativeMatcher.ts";
import { isSameSongAtPlace } from "../trackMatching/songIdentity.ts";
import { readRawLibraryMetadata } from "../libraryMetadata.ts";
import {
  removeLibrarySearchDocument,
  syncLibrarySearchAlbum,
  syncLibrarySearchArtist,
  syncLibrarySearchTrack,
} from "../librarySearchIndex.ts";
import type {
  LibraryAlbumCreditsRow,
  LibraryAlbumsRow,
  LibraryAlbumTracksRow,
  LibraryArtistsRow,
  LibraryMediaFilesRow,
  LibraryTracksRow,
} from "../../db/rows.ts";
import {
  albumNames,
  artistNameKeys,
  artistNames,
  buildFallbackIdentityKey,
  buildIdentityKey,
  bumpResolvedArtistsVersion,
  getScanResolvedArtists,
  indexScanResolvedArtist,
  invalidateLibraryCache,
  isNameKey,
  isSameLibraryName,
  isSameSong,
  isScanSearchSynced,
  markScanSearchSynced,
  queueBatchSearchTrack,
  MBID_GLOB,
  MBID_PATTERN,
  moveLibraryArtistMarks,
  moveLibraryMarks,
  moveQueuedLibrarySong,
  normalizeText,
  now,
  removeScanResolvedArtist,
  resolveManualIdentityKey,
  stringify,
  trackNames,
} from "./core.ts";

type ArtistIdentity = Pick<LibraryArtistsRow, "id" | "identity_key">;

const runInTransaction = <T>(fn: () => T): T => (db.inTransaction ? fn() : db.transaction(fn)());
const hasGenreMetadataField = (metadata: Record<string, unknown> | null) =>
  metadata !== null && ("genres" in metadata || "genre" in metadata);

const selectArtistByIdStmt = db.prepare<[number], LibraryArtistsRow>(
  "SELECT * FROM library_artists WHERE id = ?",
);
const selectArtistByKeyStmt = db.prepare<[string], LibraryArtistsRow>(
  "SELECT * FROM library_artists WHERE identity_key = ?",
);
const selectArtistIdentityByKeyStmt = db.prepare<[string], ArtistIdentity>(
  "SELECT id, identity_key FROM library_artists WHERE identity_key = ?",
);
const selectFallbackArtistStmt = db.prepare<[string | null], ArtistIdentity>(
  "SELECT id, identity_key FROM library_artists WHERE identity_key = ? AND mbid IS NULL",
);
const selectExactResolvedArtistStmt = db.prepare<[string, string], LibraryArtistsRow>(
  `SELECT * FROM library_artists
   WHERE lower(mbid) GLOB ? AND name = ? COLLATE NOCASE
   ORDER BY id
   LIMIT 2`,
);
const selectResolvedArtistsForLookupStmt = db.prepare<[string], LibraryArtistsRow>(
  "SELECT * FROM library_artists WHERE lower(mbid) GLOB ?",
);
const rekeyFallbackArtistStmt = db.prepare<[string, number, number]>(
  "UPDATE library_artists SET identity_key = ?, updated_at = ? WHERE id = ?",
);
const upsertLibraryArtistStmt = db.prepare<
  [string, string | null, string, string | null, string | null, number, number],
  LibraryArtistsRow
>(
  `INSERT INTO library_artists (identity_key, mbid, name, sort_name, metadata_json, created_at, updated_at)
   VALUES (?, ?, ?, ?, ?, ?, ?)
   ON CONFLICT(identity_key) DO UPDATE SET
     mbid = COALESCE(excluded.mbid, library_artists.mbid),
     name = excluded.name,
     sort_name = COALESCE(excluded.sort_name, library_artists.sort_name),
     metadata_json = COALESCE(excluded.metadata_json, library_artists.metadata_json),
     updated_at = excluded.updated_at
   RETURNING *`,
);

function mergeArtistManagement(fallbackId: number, resolvedId: number) {
  const copied =
    db
      .prepare<[number, number]>(
        `INSERT OR IGNORE INTO library_management
          (entity_kind, entity_id, monitor_mode, monitor_rules, created_at, updated_at, last_missing_search_at)
        SELECT entity_kind, ?, monitor_mode, monitor_rules, created_at, updated_at, last_missing_search_at
        FROM library_management WHERE entity_kind = 'artist' AND entity_id = ?`,
      )
      .run(resolvedId, fallbackId).changes > 0;
  const removed =
    db
      .prepare<[number]>(
        "DELETE FROM library_management WHERE entity_kind = 'artist' AND entity_id = ?",
      )
      .run(fallbackId).changes > 0;
  if (copied || removed) invalidateLibraryManagementCache();
  return copied || removed;
}

function syncMergedArtistSearch(fallbackId: number, movedAlbums: { id: number }[]) {
  removeLibrarySearchDocument("artist", fallbackId);
  for (const album of movedAlbums) {
    syncLibrarySearchAlbum(album.id);
    for (const track of selectAlbumTrackIdsStmt.all(album.id)) {
      syncLibrarySearchTrack(track.track_id);
    }
  }
}

function mergeLibraryArtistInto(
  fallback: ArtistIdentity | null | undefined,
  resolved: ArtistIdentity | null | undefined,
  { syncSearch = true }: { syncSearch?: boolean } = {},
) {
  if (!fallback || !resolved || fallback.id === resolved.id) return false;
  const movedAlbums = syncSearch
    ? db
        .prepare<[number], Pick<LibraryAlbumsRow, "id">>(
          "SELECT id FROM library_albums WHERE artist_id = ?",
        )
        .all(fallback.id)
    : [];
  const marksChanged = moveLibraryArtistMarks(fallback.identity_key, resolved.identity_key);
  const calendarChanged =
    db
      .prepare<[number, number]>(
        "UPDATE OR IGNORE library_release_calendar SET artist_id = ? WHERE artist_id = ?",
      )
      .run(resolved.id, fallback.id).changes > 0;
  const albumsChanged =
    db
      .prepare<[number, number]>("UPDATE library_albums SET artist_id = ? WHERE artist_id = ?")
      .run(resolved.id, fallback.id).changes > 0;
  const managementChanged = mergeArtistManagement(fallback.id, resolved.id);
  const artistDeleted =
    db.prepare<[number]>("DELETE FROM library_artists WHERE id = ?").run(fallback.id).changes > 0;
  removeScanResolvedArtist(fallback.id);
  if (syncSearch) syncMergedArtistSearch(fallback.id, movedAlbums);
  return marksChanged || calendarChanged || albumsChanged || managementChanged || artistDeleted;
}

const albumTitles = (json: string) => {
  const titles: unknown = JSON.parse(json);
  return Array.isArray(titles)
    ? titles.filter((title): title is string => typeof title === "string")
    : [];
};

// A lookup that found nothing waits until the artist's name or albums change,
// or a full scan asks again.
export function getUnresolvedLibraryArtists({ retry = false }: { retry?: boolean } = {}) {
  return db
    .prepare<
      [],
      Pick<LibraryArtistsRow, "id" | "name"> & { albums: string; lookedUpFor: string | null }
    >(
      `SELECT artist.id, artist.name, json_group_array(DISTINCT album.title) AS albums,
       CASE WHEN json_valid(artist.metadata_json) THEN json_extract(artist.metadata_json, '$.mbidLookup') END AS lookedUpFor
     FROM library_artists AS artist
     JOIN library_albums AS album ON album.artist_id = artist.id
     JOIN library_media_files AS media ON media.album_id = album.id AND media.available = 1
     WHERE artist.mbid IS NULL
       AND (NOT json_valid(artist.metadata_json)
         OR json_extract(artist.metadata_json, '$.mbidSource') IS NOT 'manual')
     GROUP BY artist.id
     ORDER BY artist.id`,
    )
    .all()
    .flatMap(({ lookedUpFor, ...artist }) => {
      const albums = albumTitles(artist.albums).sort();
      const basis = createHash("sha1")
        .update(JSON.stringify([artist.name, albums]))
        .digest("hex");
      return retry || lookedUpFor !== basis ? [{ ...artist, albums, basis }] : [];
    });
}

export function noteLibraryArtistLookup(artistId: number, basis: string) {
  db.prepare<[string, number]>(
    `UPDATE library_artists
     SET metadata_json = json_set(
       CASE WHEN NOT json_valid(metadata_json) THEN '{}' WHEN json_type(metadata_json) = 'object' THEN metadata_json ELSE '{}' END,
       '$.mbidLookup', ?)
     WHERE id = ?`,
  ).run(basis, artistId);
}

export function assignLibraryArtistMbid(artistId: number, mbid: string) {
  const key = buildIdentityKey("mbid", mbid);
  if (!key) return null;
  const artist = db.transaction(() => {
    const fallback = db
      .prepare<[number], ArtistIdentity>(
        "SELECT id, identity_key FROM library_artists WHERE id = ? AND mbid IS NULL",
      )
      .get(artistId);
    if (!fallback) return null;
    const resolved = db
      .prepare<[string, string, string], ArtistIdentity>(
        `SELECT id, identity_key FROM library_artists
         WHERE identity_key = ? OR mbid = ?
         ORDER BY identity_key = ? DESC, id
         LIMIT 1`,
      )
      .get(key, mbid, key);
    if (resolved) {
      mergeLibraryArtistInto(fallback, resolved, { syncSearch: true });
      syncLibraryRollups(db);
      return resolved;
    }
    moveLibraryArtistMarks(fallback.identity_key, key);
    db.prepare<[string, string, number, number]>(
      "UPDATE library_artists SET identity_key = ?, mbid = ?, updated_at = ? WHERE id = ?",
    ).run(key, mbid, now(), fallback.id);
    const updated = selectArtistByIdStmt.get(fallback.id);
    if (updated) {
      indexScanResolvedArtist(updated);
      syncArtistGenreIndex(db, updated);
    }
    syncLibraryRollups(db);
    return fallback;
  })();
  if (artist) invalidateLibraryCache();
  return artist;
}

export function setLibraryArtistMbid(artistId: number, mbid: string | null) {
  const result = db.transaction(() => {
    const artist = selectArtistByIdStmt.get(artistId);
    if (!artist) return { error: "not_found" };
    const metadata = readRawLibraryMetadata(artist.metadata_json);
    const fallbackKey = buildFallbackIdentityKey("artist", artist.name);
    const key = resolveManualIdentityKey("library_artists", artist.id, mbid, "mbid", fallbackKey);
    const target = mbid
      ? db
          .prepare<[number, string | null, string, string | null], LibraryArtistsRow>(
            "SELECT * FROM library_artists WHERE id != ? AND (identity_key = ? OR mbid = ?) ORDER BY identity_key = ? DESC, id LIMIT 1",
          )
          .get(artist.id, key, mbid, key)
      : null;
    if (target) {
      const targetMetadata = readRawLibraryMetadata(target.metadata_json);
      mergeLibraryArtistInto(artist, target);
      db.prepare<[string | null, number, number]>(
        "UPDATE library_artists SET metadata_json = ?, updated_at = ? WHERE id = ?",
      ).run(stringify({ ...targetMetadata, mbidSource: "manual" }), now(), target.id);
      const updatedTarget = selectArtistByIdStmt.get(target.id);
      if (updatedTarget) syncArtistGenreIndex(db, updatedTarget);
      syncLibraryRollups(db);
      return { artist: updatedTarget, mergedArtistId: artist.id };
    }
    moveLibraryArtistMarks(artist.identity_key, key);
    const { id: _addedId, foreignArtistId: _addedMbid, ...kept } = metadata;
    db.prepare<[string | null, string | null, string | null, number, number]>(
      `UPDATE library_artists
       SET identity_key = ?, mbid = ?, metadata_json = ?, updated_at = ?
       WHERE id = ?`,
    ).run(key, mbid || null, stringify({ ...kept, mbidSource: "manual" }), now(), artist.id);
    const updatedArtist = selectArtistByIdStmt.get(artist.id);
    if (updatedArtist) syncArtistGenreIndex(db, updatedArtist);
    syncLibraryRollups(db);
    return { artist: updatedArtist };
  })();
  if (result.artist) {
    bumpResolvedArtistsVersion();
    syncLibrarySearchArtist(result.artist.id);
    invalidateLibraryCache();
  }
  return result;
}

export function hasLibraryArtistByKey(identityKey: string | null) {
  const key = normalizeText(identityKey);
  return Boolean(key && selectArtistIdentityByKeyStmt.get(key));
}

function isLiveResolvedArtistForKey(row: LibraryArtistsRow, fallbackKey: string) {
  return Boolean(
    row.mbid && MBID_PATTERN.test(row.mbid) && artistNameKeys(row).includes(fallbackKey),
  );
}

function findResolvedArtistInScanIndex(
  scanIndex: Map<string, { id: number }[]>,
  fallbackKey: string | null,
  artistName: string,
) {
  if (!fallbackKey) return null;
  const candidates = scanIndex.get(fallbackKey);
  if (!candidates || candidates.length === 0) return null;
  const liveRows: LibraryArtistsRow[] = [];
  for (const entry of candidates) {
    const row = selectArtistByIdStmt.get(entry.id);
    if (!row) {
      removeScanResolvedArtist(entry.id);
      continue;
    }
    if (isLiveResolvedArtistForKey(row, fallbackKey)) liveRows.push(row);
  }
  const lowerName = artistName.toLowerCase();
  const exact = liveRows.filter((row) => row.name.toLowerCase() === lowerName);
  if (exact.length === 1) return exact[0] ?? null;
  return liveRows.length === 1 ? (liveRows[0] ?? null) : null;
}

function findResolvedArtistByName(fallbackKey: string | null, artistName: string) {
  const scanIndex = getScanResolvedArtists();
  if (scanIndex) return findResolvedArtistInScanIndex(scanIndex, fallbackKey, artistName);
  const exact = selectExactResolvedArtistStmt.all(MBID_GLOB, artistName);
  if (exact.length === 1) return exact[0] ?? null;
  const matches = selectResolvedArtistsForLookupStmt
    .all(MBID_GLOB)
    .filter((row) => fallbackKey !== null && artistNameKeys(row).includes(fallbackKey));
  return matches.length === 1 ? (matches[0] ?? null) : null;
}

function reconcileFallbackArtistForMbid(
  key: string,
  fallbackKey: string | null,
  timestamp: number,
  syncSearch: boolean,
) {
  const resolved = selectArtistIdentityByKeyStmt.get(key);
  const fallback = fallbackKey === key ? null : selectFallbackArtistStmt.get(fallbackKey);
  if (!fallback) return false;
  if (!resolved) {
    const marksMoved = moveLibraryArtistMarks(fallback.identity_key, key);
    const rekeyed = rekeyFallbackArtistStmt.run(key, timestamp, fallback.id).changes > 0;
    return marksMoved || rekeyed;
  }
  if (fallback.id !== resolved.id) {
    return mergeLibraryArtistInto(fallback, resolved, { syncSearch });
  }
  return false;
}

function isArtistUnchanged(
  existing: LibraryArtistsRow,
  artistMbid: string | null,
  nextName: string,
  nextSortName: string | null,
  mergedMetadataText: string | null,
) {
  return (
    (artistMbid == null || artistMbid === existing.mbid) &&
    nextName === existing.name &&
    (nextSortName == null || nextSortName === existing.sort_name) &&
    (mergedMetadataText == null || mergedMetadataText === existing.metadata_json)
  );
}

function resolveUpsertArtistName(
  existing: LibraryArtistsRow | undefined,
  artistName: string,
  artistSortName: string | null,
  overwriteName: boolean,
) {
  const preserveName =
    existing != null &&
    !overwriteName &&
    Boolean(existing.mbid) &&
    Boolean(existing.name) &&
    !/^unknown(?:\s+artist)?$/i.test(existing.name);
  return {
    nextName: preserveName ? existing.name : artistName,
    nextSortName: preserveName ? null : artistSortName,
  };
}

function syncArtistSearchOnce(artistId: number, force = false) {
  if (!force && isScanSearchSynced("artist", artistId)) return;
  syncLibrarySearchArtist(artistId);
  markScanSearchSynced("artist", artistId);
}

function finalizeUpsertedArtist(
  existing: LibraryArtistsRow | undefined,
  upserted: LibraryArtistsRow,
  metadata: Record<string, unknown> | null,
  syncSearch: boolean,
) {
  const identityChanged =
    !existing || existing.mbid !== upserted.mbid || existing.name !== upserted.name;
  if (identityChanged) indexScanResolvedArtist(upserted);
  if (identityChanged || hasGenreMetadataField(metadata)) {
    syncArtistGenreIndex(db, upserted, undefined, !existing);
  }
  if (syncSearch) syncArtistSearchOnce(upserted.id, !existing || existing.name !== upserted.name);
}

function reconcileArtistBeforeUpsert(
  key: string,
  artistName: string,
  artistMbid: string | null,
  timestamp: number,
  syncSearch: boolean,
) {
  const fallbackKey = buildFallbackIdentityKey("artist", artistName);
  if (artistMbid) {
    return {
      resolved: null,
      changed: reconcileFallbackArtistForMbid(key, fallbackKey, timestamp, syncSearch),
    };
  }
  if (key !== fallbackKey) return { resolved: null, changed: false };
  const resolved = findResolvedArtistByName(fallbackKey, artistName);
  if (!resolved) return { resolved: null, changed: false };
  const changed = mergeLibraryArtistInto(selectFallbackArtistStmt.get(fallbackKey), resolved, {
    syncSearch,
  });
  if (syncSearch) syncArtistSearchOnce(resolved.id, true);
  return { resolved, changed };
}

export function upsertLibraryArtist(options: {
  identityKey: string | null;
  mbid?: string | null;
  name: string;
  sortName?: string | null;
  metadata?: Record<string, unknown> | null;
  syncSearch?: boolean;
  overwriteName?: boolean;
}) {
  const timestamp = now();
  const key = normalizeText(options.identityKey);
  const artistName = normalizeText(options.name);
  const artistMbid = options.mbid || null;
  const artistSortName = options.sortName || null;
  const metadata = options.metadata ?? null;
  const syncSearch = options.syncSearch ?? true;
  const overwriteName = options.overwriteName ?? false;
  const metadataText = metadata && stringify(metadata);
  if (!key || !artistName) throw new Error("Library artist identityKey and name are required");

  const { row, changed } = runInTransaction(() => {
    const reconciled = reconcileArtistBeforeUpsert(
      key,
      artistName,
      artistMbid,
      timestamp,
      syncSearch,
    );
    if (reconciled.resolved) return { row: reconciled.resolved, changed: reconciled.changed };
    const existing = selectArtistByKeyStmt.get(key);
    const { nextName, nextSortName } = resolveUpsertArtistName(
      existing,
      artistName,
      artistSortName,
      overwriteName,
    );
    const mergedMetadataText =
      existing && metadata
        ? stringify({ ...readRawLibraryMetadata(existing.metadata_json), ...metadata })
        : metadataText;
    if (
      existing &&
      isArtistUnchanged(existing, artistMbid, nextName, nextSortName, mergedMetadataText)
    ) {
      if (syncSearch) syncArtistSearchOnce(existing.id);
      return { row: existing, changed: reconciled.changed };
    }
    const upserted = upsertLibraryArtistStmt.get(
      key,
      artistMbid,
      nextName,
      nextSortName,
      mergedMetadataText,
      timestamp,
      timestamp,
    );
    if (!upserted) throw new Error(`Failed to upsert library artist: ${key}`);
    finalizeUpsertedArtist(existing, upserted, metadata, syncSearch);
    return { row: upserted, changed: true };
  });
  if (changed) invalidateLibraryCache();
  return row;
}

const albumCreditsStmt = db.prepare<[number], Pick<LibraryAlbumCreditsRow, "artist_mbid">>(
  "SELECT artist_mbid FROM library_album_credits WHERE album_id = ? ORDER BY artist_mbid",
);
const deleteAlbumCreditsStmt = db.prepare<[number]>(
  "DELETE FROM library_album_credits WHERE album_id = ?",
);
const insertAlbumCreditStmt = db.prepare<[number, string]>(
  "INSERT INTO library_album_credits (album_id, artist_mbid) VALUES (?, ?)",
);

export function setLibraryAlbumCredits(albumId: number, artistMbids: string[]) {
  const unique = [...new Set(artistMbids)].sort();
  const credits = unique.length > 1 ? unique : [];
  const stored = albumCreditsStmt.all(albumId).map((row) => row.artist_mbid);
  if (stored.join() === credits.join()) return;
  runInTransaction(() => {
    deleteAlbumCreditsStmt.run(albumId);
    for (const mbid of credits) insertAlbumCreditStmt.run(albumId, mbid);
  });
  invalidateLibraryCache();
}

const selectAlbumTrackIdsStmt = db.prepare<[number], Pick<LibraryAlbumTracksRow, "track_id">>(
  "SELECT track_id FROM library_album_tracks WHERE album_id = ?",
);
const reparentLibraryAlbumStmt = db.prepare<[number, number, number, number]>(
  "UPDATE library_albums SET artist_id = ?, updated_at = ? WHERE id = ? AND artist_id <> ?",
);

export function syncLibrarySearchAlbumAndTracks(albumId: number) {
  if (!syncLibrarySearchAlbum(albumId)) return;
  for (const track of selectAlbumTrackIdsStmt.all(albumId)) {
    syncLibrarySearchTrack(track.track_id);
  }
}

export function reparentLibraryAlbum(albumId: number, artistId: number) {
  const changed = reparentLibraryAlbumStmt.run(artistId, now(), albumId, artistId).changes > 0;
  if (changed) {
    syncLibrarySearchAlbumAndTracks(albumId);
    invalidateLibraryCache();
  }
  return changed;
}

const selectAlbumByKeyStmt = db.prepare<[string], LibraryAlbumsRow>(
  "SELECT * FROM library_albums WHERE identity_key = ?",
);
const upsertLibraryAlbumStmt = db.prepare<
  [
    string,
    string | null,
    string | null,
    number,
    string,
    string | null,
    string | null,
    string | null,
    number,
    number,
  ],
  LibraryAlbumsRow
>(
  `INSERT INTO library_albums
    (identity_key, mbid, release_group_mbid, artist_id, title, album_artist, release_date, metadata_json, created_at, updated_at)
   VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
   ON CONFLICT(identity_key) DO UPDATE SET
     mbid = COALESCE(excluded.mbid, library_albums.mbid),
     release_group_mbid = COALESCE(excluded.release_group_mbid, library_albums.release_group_mbid),
     artist_id = excluded.artist_id,
     title = excluded.title,
     album_artist = COALESCE(excluded.album_artist, library_albums.album_artist),
     release_date = COALESCE(excluded.release_date, library_albums.release_date),
     metadata_json = COALESCE(excluded.metadata_json, library_albums.metadata_json),
     updated_at = excluded.updated_at
   RETURNING *`,
);

function isAlbumUnchanged(
  existing: LibraryAlbumsRow,
  next: {
    albumMbid: string | null;
    albumReleaseGroupMbid: string | null;
    artistId: number;
    albumTitle: string;
    albumArtistName: string | null;
    albumReleaseDate: string | null;
    mergedMetadataText: string | null;
  },
) {
  return (
    (next.albumMbid == null || next.albumMbid === existing.mbid) &&
    (next.albumReleaseGroupMbid == null ||
      next.albumReleaseGroupMbid === existing.release_group_mbid) &&
    next.artistId === existing.artist_id &&
    next.albumTitle === existing.title &&
    (next.albumArtistName == null || next.albumArtistName === existing.album_artist) &&
    (next.albumReleaseDate == null || next.albumReleaseDate === existing.release_date) &&
    (next.mergedMetadataText == null || next.mergedMetadataText === existing.metadata_json)
  );
}

function emitAlbumAddedEvent(row: LibraryAlbumsRow) {
  const parsedYear = Number(String(row.release_date ?? "").slice(0, 4));
  const artistRow = selectArtistByIdStmt.get(row.artist_id);
  emitPluginEvent("album.added", {
    album: {
      id: row.id,
      title: row.title,
      artist: row.album_artist ?? artistRow?.name ?? null,
      mbid: row.mbid,
      releaseGroupMbid: row.release_group_mbid,
      year: Number.isInteger(parsedYear) && parsedYear > 0 ? parsedYear : null,
    },
  });
}

function normalizeAlbumUpsertInput(options: {
  identityKey: string | null;
  mbid?: string | null;
  releaseGroupMbid?: string | null;
  artistId: number | string;
  title: string;
  albumArtist?: string | null;
  releaseDate?: string | null;
  metadata?: Record<string, unknown> | null;
  syncSearch?: boolean;
}) {
  const key = normalizeText(options.identityKey);
  const albumTitle = normalizeText(options.title);
  const numericArtistId = Number(options.artistId);
  if (!key || !Number.isSafeInteger(numericArtistId) || !albumTitle) {
    throw new Error("Library album identityKey, artistId, and title are required");
  }
  const metadata = options.metadata ?? null;
  return {
    key,
    albumTitle,
    numericArtistId,
    albumMbid: options.mbid || null,
    albumReleaseGroupMbid: options.releaseGroupMbid || null,
    albumArtistName: options.albumArtist || null,
    albumReleaseDate: options.releaseDate || null,
    metadata,
    syncSearch: options.syncSearch ?? true,
    metadataText: metadata && stringify(metadata),
  };
}

function syncAlbumSearchOnce(albumId: number, force = false) {
  if (!force && isScanSearchSynced("album", albumId)) return;
  syncLibrarySearchAlbumAndTracks(albumId);
  markScanSearchSynced("album", albumId);
}

function finalizeUpsertedAlbum(
  existing: LibraryAlbumsRow | undefined,
  upserted: LibraryAlbumsRow,
  metadata: Record<string, unknown> | null,
  syncSearch: boolean,
) {
  if (
    !existing ||
    existing.release_group_mbid !== upserted.release_group_mbid ||
    hasGenreMetadataField(metadata)
  ) {
    syncAlbumGenreIndex(db, upserted, undefined, !existing);
  }
  if (!syncSearch) return;
  const searchFieldsChanged =
    !existing ||
    existing.title !== upserted.title ||
    existing.album_artist !== upserted.album_artist ||
    existing.artist_id !== upserted.artist_id;
  syncAlbumSearchOnce(upserted.id, searchFieldsChanged);
}

// Files tagged with the original name keep saying it. The Library already knows
// that name, so the row stays under the one it has.
const keepName = ([current = "", ...others]: string[], incoming: string) =>
  others.some((name) => isSameLibraryName(name, incoming)) ? current : incoming;

const artistsNamedStmt = db.prepare<[string], Pick<LibraryArtistsRow, "name" | "metadata_json">>(
  "SELECT name, metadata_json FROM library_artists WHERE name = ? COLLATE NOCASE",
);

function keepCreditName(current: string | null, incoming: string | null) {
  if (!current || !incoming || current === incoming) return incoming;
  const known = artistsNamedStmt
    .all(current)
    .some((artist) => keepName(artistNames(artist), incoming) !== incoming);
  return known ? current : incoming;
}

function keepAlbumNames(
  existing: LibraryAlbumsRow,
  given: { albumTitle: string; albumArtistName: string | null },
) {
  return {
    albumTitle: keepName(albumNames(existing), given.albumTitle),
    albumArtistName: keepCreditName(existing.album_artist, given.albumArtistName),
  };
}

export function upsertLibraryAlbum(options: {
  identityKey: string | null;
  mbid?: string | null;
  releaseGroupMbid?: string | null;
  artistId: number | string;
  title: string;
  albumArtist?: string | null;
  releaseDate?: string | null;
  metadata?: Record<string, unknown> | null;
  syncSearch?: boolean;
}) {
  const timestamp = now();
  const {
    key,
    numericArtistId,
    albumMbid,
    albumReleaseGroupMbid,
    albumReleaseDate,
    metadata,
    syncSearch,
    metadataText,
    ...given
  } = normalizeAlbumUpsertInput(options);

  const { row, changed, created } = runInTransaction(() => {
    const existing = selectAlbumByKeyStmt.get(key);
    const { albumTitle, albumArtistName } = existing ? keepAlbumNames(existing, given) : given;
    const mergedMetadataText =
      existing && metadata
        ? stringify({ ...readRawLibraryMetadata(existing.metadata_json), ...metadata })
        : metadataText;
    if (
      existing &&
      isAlbumUnchanged(existing, {
        albumMbid,
        albumReleaseGroupMbid,
        artistId: numericArtistId,
        albumTitle,
        albumArtistName,
        albumReleaseDate,
        mergedMetadataText,
      })
    ) {
      if (syncSearch) syncAlbumSearchOnce(existing.id);
      return { row: existing, changed: false, created: false };
    }
    const upserted = upsertLibraryAlbumStmt.get(
      key,
      albumMbid,
      albumReleaseGroupMbid,
      numericArtistId,
      albumTitle,
      albumArtistName,
      albumReleaseDate,
      mergedMetadataText,
      timestamp,
      timestamp,
    );
    if (!upserted) throw new Error(`Failed to upsert library album: ${key}`);
    finalizeUpsertedAlbum(existing, upserted, metadata, syncSearch);
    return { row: upserted, changed: true, created: !existing };
  });
  if (changed) invalidateLibraryCache();
  if (created) emitAlbumAddedEvent(row);
  return row;
}

const selectTrackByKeyStmt = db.prepare<[string], LibraryTracksRow>(
  "SELECT * FROM library_tracks WHERE identity_key = ?",
);
const upsertLibraryTrackStmt = db.prepare<
  [
    string,
    string | null,
    string,
    string | null,
    string | null,
    string | null,
    string | null,
    number,
    number,
    number,
  ],
  LibraryTracksRow
>(
  `INSERT INTO library_tracks (identity_key, mbid, title, artist_name, artist_mbid, artist_mbids_json, metadata_json, monitored, created_at, updated_at)
   VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
   ON CONFLICT(identity_key) DO UPDATE SET
     mbid = COALESCE(excluded.mbid, library_tracks.mbid),
     title = excluded.title,
     artist_name = COALESCE(excluded.artist_name, library_tracks.artist_name),
     artist_mbid = COALESCE(excluded.artist_mbid, library_tracks.artist_mbid),
     artist_mbids_json = COALESCE(excluded.artist_mbids_json, library_tracks.artist_mbids_json),
     metadata_json = COALESCE(excluded.metadata_json, library_tracks.metadata_json),
     updated_at = excluded.updated_at
   RETURNING *`,
);

function isTrackUnchanged(
  existing: LibraryTracksRow,
  next: {
    trackMbid: string | null;
    trackTitle: string;
    trackArtistName: string | null;
    trackArtistMbid: string | null;
    trackArtistMbidsJson: string | null;
    metadataText: string | null;
  },
) {
  return (
    (next.trackMbid == null || next.trackMbid === existing.mbid) &&
    next.trackTitle === existing.title &&
    (next.trackArtistName == null || next.trackArtistName === existing.artist_name) &&
    (next.trackArtistMbid == null || next.trackArtistMbid === existing.artist_mbid) &&
    (next.trackArtistMbidsJson == null ||
      next.trackArtistMbidsJson === existing.artist_mbids_json) &&
    (next.metadataText == null || next.metadataText === existing.metadata_json)
  );
}

type UpsertLibraryTrackOptions = {
  identityKey: string | null;
  mbid?: string | null;
  title: string;
  artistName?: string | null;
  artistMbid?: string | null;
  artistMbids?: readonly (string | null | undefined)[] | null;
  metadata?: Record<string, unknown> | null;
  monitored?: boolean;
  syncSearch?: boolean;
};

const normalizeTrackArtistName = (artistName: string | null | undefined) =>
  artistName && !isVariousArtistsCredit(artistName) ? artistName : null;

function normalizeUpsertTrackInput(options: UpsertLibraryTrackOptions) {
  const key = normalizeText(options.identityKey);
  const trackTitle = normalizeText(options.title);
  if (!key || !trackTitle) throw new Error("Library track identityKey and title are required");
  const normalizedArtistMbids = artistMbidsFromTag(
    options.artistMbids ?? options.artistMbid ?? null,
  );
  return {
    key,
    trackTitle,
    trackMbid: options.mbid || null,
    trackArtistName: normalizeTrackArtistName(options.artistName),
    trackArtistMbid: normalizedArtistMbids[0] ?? null,
    trackArtistMbidsJson: normalizedArtistMbids.length
      ? JSON.stringify(normalizedArtistMbids)
      : null,
    metadataText: stringify(options.metadata),
    monitored: options.monitored !== false,
    syncSearch: options.syncSearch !== false,
  };
}

function keepTrackNames(
  existing: LibraryTracksRow,
  input: ReturnType<typeof normalizeUpsertTrackInput>,
) {
  const names = trackNames(existing);
  const [, nativeTitle] = names;
  return {
    ...input,
    trackArtistName: keepCreditName(existing.artist_name, input.trackArtistName),
    ...(nativeTitle && {
      trackTitle: keepName(names, input.trackTitle),
      metadataText:
        input.metadataText &&
        stringify({ nativeTitle, ...readRawLibraryMetadata(input.metadataText) }),
    }),
  };
}

export function upsertLibraryTrack(options: UpsertLibraryTrackOptions) {
  const timestamp = now();
  const given = normalizeUpsertTrackInput(options);

  const { row, changed } = runInTransaction(() => {
    const existing = selectTrackByKeyStmt.get(given.key);
    const input = existing ? keepTrackNames(existing, given) : given;
    if (existing && isTrackUnchanged(existing, input)) {
      if (input.syncSearch && !queueBatchSearchTrack(existing.id)) {
        syncLibrarySearchTrack(existing.id);
      }
      return { row: existing, changed: false };
    }
    const upserted = upsertLibraryTrackStmt.get(
      input.key,
      input.trackMbid,
      input.trackTitle,
      input.trackArtistName,
      input.trackArtistMbid,
      input.trackArtistMbidsJson,
      input.metadataText,
      input.monitored ? 1 : 0,
      timestamp,
      timestamp,
    );
    if (!upserted) throw new Error(`Failed to upsert library track: ${input.key}`);
    syncTrackGenreIndex(db, upserted, undefined, !existing);
    if (input.syncSearch && !queueBatchSearchTrack(upserted.id)) {
      syncLibrarySearchTrack(upserted.id);
    }
    return { row: upserted, changed: true };
  });
  if (changed) invalidateLibraryCache();
  return row;
}

const touchLibraryAlbumStmt = db.prepare<[number, number]>(
  "UPDATE library_albums SET updated_at = ? WHERE id = ?",
);
const selectAlbumTrackLinkStmt = db.prepare<
  [number, number],
  Pick<LibraryAlbumTracksRow, "disc_number" | "track_number">
>(
  "SELECT disc_number, track_number FROM library_album_tracks WHERE album_id = ? AND track_id = ? LIMIT 2",
);
const updateAlbumTrackPositionStmt = db.prepare<[number, number, number, number, string]>(
  `UPDATE library_album_tracks AS link SET disc_number = ?, track_number = ?
   WHERE album_id = ? AND track_id = ? AND NOT EXISTS (
     SELECT 1 FROM library_media_files AS media
     WHERE media.track_id = link.track_id AND media.album_id = link.album_id
       AND media.available = 1 AND media.path != ?
   )`,
);
const markAlbumTrackSavedStmt = db.prepare<{
  albumId: number;
  trackId: number;
}>(
  `UPDATE library_album_tracks SET saved = 1
   WHERE album_id = @albumId AND track_id = @trackId AND saved = 0`,
);
const insertAlbumTrackLinkStmt = db.prepare<[number, number, number, number, number, number]>(
  `INSERT OR IGNORE INTO library_album_tracks
    (album_id, track_id, disc_number, track_number, monitored, created_at)
   VALUES (?, ?, ?, ?, ?, ?)`,
);
const selectTrackDefaultMonitoredStmt = db
  .prepare<[number], number>("SELECT monitored FROM library_tracks WHERE id = ?")
  .pluck();
const findAlbumByReleaseMbidStmt = db.prepare<[string], LibraryAlbumsRow>(
  `SELECT * FROM library_albums
   WHERE mbid = ? AND release_group_mbid IS NOT NULL AND release_group_mbid != mbid
   ORDER BY id LIMIT 1`,
);

// library_album_tracks has no updated_at and rows are deleted outright, so relation changes ride
// on the album's timestamp to stay visible in getLibraryIndexLastModified.
export const touchLibraryAlbum = (albumId: number) => {
  touchLibraryAlbumStmt.run(now(), Number(albumId));
};

type AlbumTrackLink = {
  albumId: number;
  trackId: number;
  discNumber?: number;
  trackNumber?: number;
  monitored?: boolean;
  position?: "append" | "keep" | { fromFile: string };
  // A person put the song on the album, so it stays there without its file.
  saved?: true;
  syncSearch?: boolean;
};

function writeAlbumTrackLink({
  albumId,
  trackId,
  discNumber = 1,
  trackNumber = 0,
  monitored,
  position = "append",
}: AlbumTrackLink) {
  if (position !== "append") {
    const [linked, repeated] = selectAlbumTrackLinkStmt.all(albumId, trackId);
    // A release may repeat a recording and two files may disagree on its position.
    if (linked) {
      if (position === "keep" || repeated) return false;
      if (linked.disc_number === discNumber && linked.track_number === trackNumber) return false;
      return (
        updateAlbumTrackPositionStmt.run(
          discNumber,
          trackNumber,
          albumId,
          trackId,
          position.fromFile,
        ).changes > 0
      );
    }
  }
  const linkMonitored =
    typeof monitored === "boolean"
      ? Number(monitored)
      : (selectTrackDefaultMonitoredStmt.get(trackId) ?? 1);
  return (
    insertAlbumTrackLinkStmt.run(albumId, trackId, discNumber, trackNumber, linkMonitored, now())
      .changes > 0
  );
}

export function linkLibraryAlbumTrack(link: AlbumTrackLink) {
  const changed = runInTransaction(() => {
    const written = writeAlbumTrackLink(link);
    if (link.saved) markAlbumTrackSavedStmt.run({ albumId: link.albumId, trackId: link.trackId });
    if (written) touchLibraryAlbum(link.albumId);
    if (link.syncSearch !== false && !queueBatchSearchTrack(link.trackId)) {
      syncLibrarySearchTrack(link.trackId);
    }
    return written;
  });
  if (changed) invalidateLibraryCache();
}

// A scan stores a file's release ID in its album's mbid. A release ID used
// as a release group names that album, not a new one.
export function findLibraryAlbumByReleaseMbid(mbid: string | null | undefined) {
  const releaseMbid = normalizeText(mbid);
  if (!releaseMbid) return null;
  return findAlbumByReleaseMbidStmt.get(releaseMbid) || null;
}

// An upgrade can bring a file with new identity tags. The track keeps its
// row, favorites, and monitoring, or folds into the track that already has them.
export function rekeyLibraryTrack(trackId: number, identityKey: string | null) {
  const key = normalizeText(identityKey);
  const id = Number(trackId);
  if (!key || !Number.isSafeInteger(id)) return null;
  const result = db
    .transaction(() => {
      const track = db
        .prepare<[number], LibraryTracksRow>("SELECT * FROM library_tracks WHERE id = ?")
        .get(id);
      if (!track) return null;
      if (track.identity_key === key) return { id, changed: false };
      moveLibraryMarks("song", track.identity_key, key);
      moveQueuedLibrarySong(track.identity_key, key);
      const target = selectTrackByKeyStmt.get(key);
      if (!target) {
        db.prepare<[string, number, number]>(
          "UPDATE library_tracks SET identity_key = ?, updated_at = ? WHERE id = ?",
        ).run(key, now(), id);
        return { id, changed: true };
      }
      db.prepare<[number, number, number]>(
        `INSERT OR IGNORE INTO library_album_tracks (album_id, track_id, disc_number, track_number, monitored, saved, created_at)
       SELECT link.album_id, ?, link.disc_number, link.track_number, link.monitored, link.saved, link.created_at
       FROM library_album_tracks AS link
       WHERE link.track_id = ? AND NOT EXISTS (
         SELECT 1 FROM library_album_tracks AS kept
         WHERE kept.album_id = link.album_id AND kept.track_id = ?
       )`,
      ).run(target.id, id, target.id);
      db.prepare<[number, number]>(
        `UPDATE library_album_tracks AS kept
         SET monitored = MAX(kept.monitored, merged.monitored), saved = MAX(kept.saved, merged.saved)
         FROM (
           SELECT album_id, MAX(monitored) AS monitored, MAX(saved) AS saved
           FROM library_album_tracks WHERE track_id = ? GROUP BY album_id
         ) AS merged
         WHERE kept.track_id = ? AND kept.album_id = merged.album_id`,
      ).run(id, target.id);
      db.prepare<[number, number]>(
        "UPDATE library_media_files SET track_id = ? WHERE track_id = ?",
      ).run(target.id, id);
      flowPlaylistConfig.repointLibraryTrack(id, target.id);
      if (track.monitored === 1)
        db.prepare<[number]>("UPDATE library_tracks SET monitored = 1 WHERE id = ?").run(target.id);
      if (track.artist_mbid && !target.artist_mbid) {
        db.prepare<[string, string | null, number]>(
          "UPDATE library_tracks SET artist_mbid = ?, artist_mbids_json = ? WHERE id = ?",
        ).run(track.artist_mbid, track.artist_mbids_json, target.id);
        syncTrackGenreIndex(db, { ...target, artist_mbid: track.artist_mbid });
      }
      db.prepare<[number]>("DELETE FROM library_album_tracks WHERE track_id = ?").run(id);
      db.prepare<[number]>("DELETE FROM library_tracks WHERE id = ?").run(id);
      removeLibrarySearchDocument("track", id);
      return { id: target.id, changed: true };
    })
    .immediate();
  if (result?.changed) {
    syncLibrarySearchTrack(result.id);
    invalidateLibraryCache();
  }
  return result?.id ?? null;
}

export function rekeyLibraryAlbum(albumId: number, identityKey: string | null) {
  const key = normalizeText(identityKey);
  const id = Number(albumId);
  if (!key || !Number.isSafeInteger(id)) return null;
  const result = db
    .transaction(() => {
      const album = db
        .prepare<[number], LibraryAlbumsRow>("SELECT * FROM library_albums WHERE id = ?")
        .get(id);
      if (!album) return null;
      if (album.identity_key === key) return { id, changed: false };
      moveLibraryMarks("album", album.identity_key, key);
      db.prepare<[string, string]>(
        `INSERT INTO play_album_stats (user_id, album_key, play_count, last_played_at)
       SELECT user_id, ?, play_count, last_played_at FROM play_album_stats WHERE album_key = ?
       ON CONFLICT (user_id, album_key) DO UPDATE SET
         play_count = play_album_stats.play_count + excluded.play_count,
         last_played_at = MAX(play_album_stats.last_played_at, excluded.last_played_at)`,
      ).run(key, album.identity_key);
      db.prepare<[string]>("DELETE FROM play_album_stats WHERE album_key = ?").run(
        album.identity_key,
      );
      db.prepare<[string, string]>("UPDATE play_events SET album_key = ? WHERE album_key = ?").run(
        key,
        album.identity_key,
      );
      const target = selectAlbumByKeyStmt.get(key);
      if (!target) {
        db.prepare<[string, number, number]>(
          "UPDATE library_albums SET identity_key = ?, updated_at = ? WHERE id = ?",
        ).run(key, now(), id);
        return { id, changed: true };
      }
      db.prepare<[number, number, number]>(
        `INSERT OR IGNORE INTO library_album_tracks (album_id, track_id, disc_number, track_number, monitored, saved, created_at)
       SELECT ?, link.track_id, link.disc_number, link.track_number, link.monitored, link.saved, link.created_at
       FROM library_album_tracks AS link
       WHERE link.album_id = ? AND NOT EXISTS (
         SELECT 1 FROM library_album_tracks AS kept
         WHERE kept.album_id = ? AND kept.track_id = link.track_id
           AND kept.disc_number = link.disc_number AND kept.track_number = link.track_number
       )`,
      ).run(target.id, id, target.id);
      db.prepare<[number, number]>(
        `UPDATE library_album_tracks AS kept
         SET monitored = MAX(kept.monitored, merged.monitored), saved = MAX(kept.saved, merged.saved)
         FROM (
           SELECT track_id, MAX(monitored) AS monitored, MAX(saved) AS saved
           FROM library_album_tracks WHERE album_id = ? GROUP BY track_id
         ) AS merged
         WHERE kept.album_id = ? AND kept.track_id = merged.track_id`,
      ).run(id, target.id);
      db.prepare<[number, number]>(
        "UPDATE library_media_files SET album_id = ? WHERE album_id = ?",
      ).run(target.id, id);
      flowPlaylistConfig.repointLibraryAlbum(id, target.id);
      db.prepare<[number, number]>(
        `INSERT OR IGNORE INTO library_management
        (entity_kind, entity_id, monitor_mode, created_at, updated_at, last_missing_search_at)
       SELECT entity_kind, ?, monitor_mode, created_at, updated_at, last_missing_search_at
       FROM library_management WHERE entity_kind = 'album' AND entity_id = ?`,
      ).run(target.id, id);
      db.prepare<[number]>("DELETE FROM library_album_tracks WHERE album_id = ?").run(id);
      clearLibraryManagement("album", id);
      db.prepare<[number]>("DELETE FROM library_albums WHERE id = ?").run(id);
      removeLibrarySearchDocument("album", id);
      touchLibraryAlbum(target.id);
      const trackIds = db
        .prepare<[number], number>(
          "SELECT DISTINCT track_id FROM library_album_tracks WHERE album_id = ?",
        )
        .pluck()
        .all(target.id);
      return { id: target.id, changed: true, trackIds };
    })
    .immediate();
  if (result?.changed) {
    invalidateLibraryManagementCache();
    syncLibrarySearchAlbum(result.id);
    for (const trackId of result.trackIds || []) syncLibrarySearchTrack(trackId);
    invalidateLibraryCache();
  }
  return result?.id ?? null;
}

const deleteAlbumStmt = db.prepare<[number]>("DELETE FROM library_albums WHERE id = ?");
const artistHasAlbumStmt = db.prepare<[number], { 1: number }>(
  "SELECT 1 FROM library_albums WHERE artist_id = ? LIMIT 1",
);
const artistManagedStmt = db.prepare<[number], { 1: number }>(
  "SELECT 1 FROM library_management WHERE entity_kind = 'artist' AND entity_id = ?",
);
const deleteArtistStmt = db.prepare<[number]>("DELETE FROM library_artists WHERE id = ?");

function deleteLibraryAlbumRow(albumId: number, artistId: number | null | undefined) {
  clearLibraryManagement("album", albumId);
  deleteAlbumStmt.run(albumId);
  removeLibrarySearchDocument("album", albumId);
  if (artistId != null && !artistHasAlbumStmt.get(artistId) && !artistManagedStmt.get(artistId)) {
    deleteArtistStmt.run(artistId);
    removeScanResolvedArtist(artistId);
    removeLibrarySearchDocument("artist", artistId);
  }
}

const unlinkAlbumTrackStmt = db.prepare<[number, number]>(
  "DELETE FROM library_album_tracks WHERE album_id = ? AND track_id = ?",
);
const trackLinkedStmt = db.prepare<[number], { 1: number }>(
  "SELECT 1 FROM library_album_tracks WHERE track_id = ? LIMIT 1",
);
const trackHasFileStmt = db.prepare<[number], { 1: number }>(
  "SELECT 1 FROM library_media_files WHERE track_id = ? LIMIT 1",
);
const deleteTrackStmt = db.prepare<[number]>("DELETE FROM library_tracks WHERE id = ?");
const moveAlbumFilesStmt = db.prepare<[number, number, number, number]>(
  "UPDATE library_media_files SET track_id = ?, updated_at = ? WHERE track_id = ? AND album_id = ?",
);

export function unlinkFilelessAlbumTrack(albumId: number, trackId: number) {
  unlinkAlbumTrackStmt.run(albumId, trackId);
  if (!trackLinkedStmt.get(trackId) && !trackHasFileStmt.get(trackId)) {
    deleteTrackStmt.run(trackId);
    removeLibrarySearchDocument("track", trackId);
  } else {
    syncLibrarySearchTrack(trackId);
  }
}

// Removes an album link an upgrade left behind, and the album, track, or
// artist it emptied.
export function unlinkLibraryAlbumTrackWithoutMedia(albumId: number, trackId: number) {
  const album = Number(albumId);
  const track = Number(trackId);
  const removed = db
    .transaction(() => {
      const hasMedia = db
        .prepare<[number, number], { 1: number }>(
          "SELECT 1 FROM library_media_files WHERE track_id = ? AND album_id = ? LIMIT 1",
        )
        .get(track, album);
      if (hasMedia) return false;
      const artistId = db
        .prepare<[number], Pick<LibraryAlbumsRow, "artist_id">>(
          "SELECT artist_id FROM library_albums WHERE id = ?",
        )
        .get(album)?.artist_id;
      if (unlinkAlbumTrackStmt.run(album, track).changes === 0) return false;
      if (!trackLinkedStmt.get(track) && !trackHasFileStmt.get(track)) {
        deleteTrackStmt.run(track);
        removeLibrarySearchDocument("track", track);
      } else {
        syncLibrarySearchTrack(track);
      }
      if (
        !db
          .prepare<[number], { 1: number }>(
            "SELECT 1 FROM library_album_tracks WHERE album_id = ? LIMIT 1",
          )
          .get(album) &&
        !db
          .prepare<[number], { 1: number }>(
            "SELECT 1 FROM library_media_files WHERE album_id = ? AND available = 1 LIMIT 1",
          )
          .get(album)
      ) {
        db.prepare<[number]>("DELETE FROM library_media_files WHERE album_id = ?").run(album);
        deleteLibraryAlbumRow(album, artistId);
      } else {
        touchLibraryAlbum(album);
      }
      return true;
    })
    .immediate();
  if (removed) {
    invalidateLibraryManagementCache();
    invalidateLibraryCache();
  }
  return removed;
}

function shouldRekeyNamedAlbum(
  album: LibraryAlbumsRow | null | undefined,
  artistId: number,
  albumKey: string | null,
  albumTitle: string,
) {
  return (
    album != null &&
    isNameKey(album.identity_key) &&
    album.identity_key !== albumKey &&
    album.artist_id === artistId &&
    isSameLibraryName(album.title, albumTitle)
  );
}

function shouldRekeyNamedTrack(
  track: LibraryTracksRow | undefined,
  media: LibraryMediaFilesRow,
  trackKey: string | null,
  title: string,
) {
  if (
    !track ||
    !isNameKey(track.identity_key) ||
    track.identity_key === trackKey ||
    !isSameLibraryName(track.title, title)
  ) {
    return false;
  }
  const shared = db
    .prepare<[number, number], { 1: number }>(
      "SELECT 1 FROM library_media_files WHERE track_id = ? AND id != ? LIMIT 1",
    )
    .get(media.track_id, media.id);
  return !shared;
}

// A file whose tags gained MusicBrainz IDs is still the album and track it
// was, so those rows take the new identity with their favorites, play counts,
// and monitoring, as an upgrade's do. Returns what the file was on, for
// releaseLibraryFileRows once the scan has filed it.
const selectAlbumByIdStmt = db.prepare<[number], LibraryAlbumsRow>(
  "SELECT * FROM library_albums WHERE id = ?",
);
const selectTrackByIdStmt = db.prepare<[number], LibraryTracksRow>(
  "SELECT * FROM library_tracks WHERE id = ?",
);
const selectAlbumIdByKeyStmt = db.prepare<[string], Pick<LibraryAlbumsRow, "id">>(
  "SELECT id FROM library_albums WHERE identity_key = ?",
);
const selectAlbumsByArtistIdStmt = db.prepare<[number], LibraryAlbumsRow>(
  "SELECT * FROM library_albums WHERE artist_id = ? ORDER BY id",
);

export function followLibraryFileIdentity(
  media: LibraryMediaFilesRow,
  {
    artistId,
    albumKey,
    albumTitle,
    trackKey,
    title,
  }: {
    artistId: number;
    albumKey: string | null;
    albumTitle: string;
    trackKey: string | null;
    title: string;
  },
) {
  const album = media.album_id ? selectAlbumByIdStmt.get(media.album_id) : null;
  const track = selectTrackByIdStmt.get(media.track_id);
  const before = {
    albumId: media.album_id,
    trackId: media.track_id,
    named: isNameKey(album?.identity_key) || isNameKey(track?.identity_key),
  };
  const currentAlbumId =
    album && shouldRekeyNamedAlbum(album, artistId, albumKey, albumTitle)
      ? (rekeyLibraryAlbum(album.id, albumKey) ?? album.id)
      : media.album_id;
  const currentTrackId =
    track && shouldRekeyNamedTrack(track, media, trackKey, title)
      ? (rekeyLibraryTrack(track.id, trackKey) ?? track.id)
      : media.track_id;
  return { ...before, currentAlbumId, currentTrackId };
}

// A file the scan filed under other rows leaves no empty link behind on the
// untagged album or track it was on. Rows with MusicBrainz IDs may be a
// wanted album's, so they keep theirs.
export function releaseLibraryFileRows(
  before: { named: boolean; albumId: number | null; trackId: number },
  after: { albumId: number; trackId: number },
) {
  if (!before.named || !before.albumId) return;
  if (before.albumId === after.albumId && before.trackId === after.trackId) return;
  unlinkLibraryAlbumTrackWithoutMedia(before.albumId, before.trackId);
  if (before.albumId !== after.albumId)
    unlinkLibraryAlbumTrackWithoutMedia(before.albumId, after.trackId);
}

export type LibraryAlbumTrack = LibraryTracksRow &
  Pick<LibraryAlbumTracksRow, "disc_number" | "track_number"> & {
    has_files: number;
    file_duration_ms: number | null;
  };

type MatchableTrack = Pick<
  LibraryAlbumTrack,
  "id" | "title" | "identity_key" | "disc_number" | "track_number"
> & { metadata_json?: string | null; file_duration_ms?: number | null };

export function trackMatchTitles(track: Pick<MatchableTrack, "title" | "metadata_json">) {
  const titles = [normalizeText(track.title)].filter(Boolean);
  const meta = readRawLibraryMetadata(track.metadata_json);
  const nativeTitle = typeof meta.nativeTitle === "string" ? normalizeText(meta.nativeTitle) : "";
  if (nativeTitle && !titles.includes(nativeTitle)) titles.push(nativeTitle);
  return titles;
}

export const albumTracksStmt = db.prepare<[number], LibraryAlbumTrack>(
  `SELECT track.*, link.disc_number, link.track_number,
     EXISTS (
       SELECT 1 FROM library_media_files AS media
       WHERE media.track_id = track.id AND (media.album_id = link.album_id OR media.album_id IS NULL)
     ) AS has_files,
     (
       SELECT MAX(media.duration_ms) FROM library_media_files AS media
       WHERE media.track_id = track.id
         AND (media.album_id = link.album_id OR media.album_id IS NULL)
         AND media.duration_ms > 0
     ) AS file_duration_ms
   FROM library_album_tracks AS link
   JOIN library_tracks AS track ON track.id = link.track_id
   WHERE link.album_id = ?
   ORDER BY link.disc_number, link.track_number, track.id`,
);

type AlbumTrackQuery = {
  title: string;
  alternateTitles?: readonly string[];
  discNumber: number;
  trackNumber: number;
  isrc?: string | null;
  durationMs?: number | null;
};

const listedIsrc = (track: MatchableTrack) => {
  const { tags } = readRawLibraryMetadata(track.metadata_json);
  return isRecord(tags) ? readIsrc(tags.isrcs) : null;
};

// A file without a recording ID is the album's song at its place, even
// spelled another way, or with its title when either has no place; the
// tagged one when an untagged copy sits beside it.
export function matchLibraryAlbumTrack<T extends MatchableTrack>(
  tracks: T[],
  query: AlbumTrackQuery,
) {
  const { title, alternateTitles = [], discNumber, trackNumber } = query;
  const titles = [title, ...alternateTitles].filter(Boolean);
  const same = [
    ...new Map(
      tracks
        .filter((track) => {
          const entryTitles = trackMatchTitles(track);
          return track.track_number > 0 && trackNumber > 0
            ? track.track_number === trackNumber &&
                (track.disc_number || 1) === (discNumber || 1) &&
                entryTitles.some((entryTitle) =>
                  titles.some(
                    (candidate) =>
                      isSameSong(entryTitle, candidate) ||
                      isSameSongAtPlace(
                        {
                          title: entryTitle,
                          durationMs: track.file_duration_ms,
                          isrc: listedIsrc(track),
                        },
                        { title: candidate, durationMs: query.durationMs, isrc: query.isrc },
                      ),
                  ),
                )
            : entryTitles.some((entryTitle) =>
                titles.some((candidate) => isSameSong(entryTitle, candidate)),
              );
        })
        .map((track) => [track.id, track]),
    ).values(),
  ];
  if (same.length === 1) return same[0];
  const tagged = same.filter((track) => !isNameKey(track.identity_key));
  return tagged.length === 1 ? tagged[0] : null;
}

type LibraryAlbumTrackMatchRow = LibraryTracksRow &
  Pick<LibraryAlbumTracksRow, "disc_number" | "track_number">;

const albumTrackMatchStmt = db.prepare<[number], LibraryAlbumTrackMatchRow>(
  `SELECT track.*, link.disc_number, link.track_number
   FROM library_album_tracks AS link
   JOIN library_tracks AS track ON track.id = link.track_id
   WHERE link.album_id = ?
   ORDER BY link.disc_number, link.track_number, track.id`,
);

const albumTrackMatchAtPositionStmt = db.prepare<
  [number, number, number],
  LibraryAlbumTrackMatchRow & { file_duration_ms: number | null }
>(
  `SELECT track.*, link.disc_number, link.track_number,
     (
       SELECT MAX(media.duration_ms) FROM library_media_files AS media
       WHERE media.track_id = track.id
         AND (media.album_id = link.album_id OR media.album_id IS NULL)
         AND media.duration_ms > 0
     ) AS file_duration_ms
   FROM library_album_tracks AS link
   JOIN library_tracks AS track ON track.id = link.track_id
   WHERE link.album_id = ?
     AND ((link.track_number = ? AND COALESCE(NULLIF(link.disc_number, 0), 1) = ?) OR link.track_number <= 0)
   ORDER BY link.disc_number, link.track_number, track.id`,
);

export function findLibraryAlbumTrack(albumKey: string | null, query: AlbumTrackQuery) {
  const album = selectAlbumIdByKeyStmt.get(normalizeText(albumKey));
  if (!album) return null;
  const candidates =
    query.trackNumber > 0
      ? albumTrackMatchAtPositionStmt.all(album.id, query.trackNumber, query.discNumber || 1)
      : albumTrackMatchStmt.all(album.id);
  return matchLibraryAlbumTrack(candidates, query);
}

// Of an artist's albums with one title, an untagged album or file belongs to
// the only one, else the only one holding its tracks, else the only one of
// those with files.
export function chooseLibraryAlbum(albums: LibraryAlbumsRow[], titles: string[]) {
  if (albums.length <= 1) return albums[0] || null;
  const holding = titles.length
    ? albums.filter((album) => {
        const tracks = albumTracksStmt.all(album.id);
        return titles.every((title) =>
          tracks.some((track) =>
            trackMatchTitles(track).some((name) => isSameLibraryName(name, title)),
          ),
        );
      })
    : [];
  const pool = holding.length ? holding : albums;
  if (pool.length === 1) return pool[0];
  const withFiles = pool.filter((album) =>
    albumTracksStmt.all(album.id).some((track) => track.has_files),
  );
  return withFiles.length === 1 ? withFiles[0] : null;
}

// A file without MusicBrainz album tags belongs to the artist's album with
// the same title, so an untagged copy never splits an album in two.
export function findLibraryAlbumByArtistTitle(
  artistId: number,
  title: string | null | undefined,
  trackTitle: string | null = null,
) {
  if (!normalizeText(title) || !Number.isSafeInteger(Number(artistId))) return null;
  const matches = selectAlbumsByArtistIdStmt
    .all(Number(artistId))
    .filter((album) => albumNames(album).some((name) => isSameLibraryName(name, title)));
  return chooseLibraryAlbum(matches, trackTitle ? [trackTitle] : []);
}

// A track becomes the matching track for one album. A track other albums
// still list stays itself there, and only this album's files move.
export function becomeAlbumTrack(
  albumId: number,
  track: Pick<LibraryTracksRow, "id">,
  match: Pick<LibraryTracksRow, "id" | "identity_key">,
) {
  unlinkAlbumTrackStmt.run(albumId, track.id);
  if (!trackLinkedStmt.get(track.id)) {
    rekeyLibraryTrack(track.id, match.identity_key);
    return;
  }
  moveAlbumFilesStmt.run(match.id, now(), track.id, albumId);
  flowPlaylistConfig.repointLibraryTrack(track.id, match.id, albumId);
  syncLibrarySearchTrack(track.id);
}

// A track takes its twin's identity only when nothing plays it under its
// own: a tagged recording with files on another album stays that recording.
export function foldLibraryAlbum(
  album: LibraryAlbumsRow,
  tracks: LibraryAlbumTrack[],
  target: LibraryAlbumsRow,
) {
  const targetTracks = albumTracksStmt.all(target.id);
  const dropped: number[] = [];
  for (const track of tracks) {
    const match = matchLibraryAlbumTrack(targetTracks, {
      title: track.title,
      discNumber: track.disc_number,
      trackNumber: track.track_number,
    });
    if (match?.id === track.id) continue;
    if (match && (isNameKey(track.identity_key) || !trackHasFileStmt.get(track.id))) {
      becomeAlbumTrack(album.id, track, match);
    } else if (!track.has_files) {
      dropped.push(track.id);
    }
  }
  db.prepare<[number, number]>(
    `DELETE FROM library_album_tracks
     WHERE album_id = ? AND track_id IN (SELECT track_id FROM library_album_tracks WHERE album_id = ?)`,
  ).run(album.id, target.id);
  rekeyLibraryAlbum(album.id, target.identity_key);
  for (const trackId of dropped) unlinkFilelessAlbumTrack(target.id, trackId);
}

export function removeEmptyLibraryAlbum(album: LibraryAlbumsRow, tracks: LibraryAlbumTrack[]) {
  for (const track of tracks) unlinkFilelessAlbumTrack(album.id, track.id);
  deleteLibraryAlbumRow(album.id, album.artist_id);
}
