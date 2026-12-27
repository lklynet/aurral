import { UUID_REGEX } from "../../lib/uuid.ts";
import { asAppError } from "../../lib/errors.ts";
import { db } from "../config/db-sqlite.ts";
import { syncLibraryRollups } from "../config/library-rollups.ts";
import { syncCatalogMbidGenreIndex } from "../config/library-genre-index.ts";
import type { LibraryCatalogGenresRow } from "../db/rows.ts";
import {
  CATALOG_GENRE_POLICY_VERSION,
  PLACEHOLDER_ARTIST_MBIDS,
  isPlaceholderArtist,
  normalizeCatalogGenres,
} from "./genrePolicy.ts";
import { invalidateLibraryQueryCache, rebuildLibraryGenreStats } from "./libraryQueryService.ts";
import { MBID_GLOB } from "./libraryStore/core.ts";
import { logger, safeLogDiagnostic } from "./logger.ts";
import { websocketService } from "./websocketService.ts";
import {
  getCachedAlbumByMbidSync,
  getCachedArtistsByMbid,
  isMetadataNotFoundError,
  lookupCatalogGenres,
} from "./providers/metadataProvider.ts";

export type CatalogGenreKind = "artist" | "album";
export type CatalogGenreStatus = "ok" | "empty" | "not_found";

export type CatalogGenreEntry = {
  kind: CatalogGenreKind;
  mbid: string;
  genres: readonly string[];
  status?: CatalogGenreStatus;
};

const MAX_SYNC_BATCHES_PER_RUN = 10;
const BATCH_SIZE = 100;
const RETRY_DELAY_MS = 5 * 60_000;

const selectCatalogRowStmt = db.prepare<
  [string, string],
  Pick<LibraryCatalogGenresRow, "genres_json" | "status" | "policy_version">
>(
  "SELECT genres_json, status, policy_version FROM library_catalog_genres WHERE entity_kind = ? AND mbid = ?",
);

const upsertCatalogRowStmt = db.prepare<[string, string, string, string, number, number]>(
  `INSERT INTO library_catalog_genres
     (entity_kind, mbid, genres_json, status, policy_version, updated_at)
   VALUES (?, ?, ?, ?, ?, ?)
   ON CONFLICT(entity_kind, mbid) DO UPDATE SET
     genres_json = excluded.genres_json,
     status = excluded.status,
     policy_version = excluded.policy_version,
     updated_at = excluded.updated_at`,
);

const placeholderListSql = [...PLACEHOLDER_ARTIST_MBIDS]
  .map((id) => `'${id.toLowerCase()}'`)
  .join(", ");

const validUuidSql = (expr: string) =>
  `${expr} IS NOT NULL AND length(${expr}) = 36 AND lower(${expr}) GLOB '${MBID_GLOB}'`;

const localMediaExistsForAlbum = `EXISTS (
  SELECT 1 FROM library_album_tracks AS link
  JOIN library_media_files AS media
    ON media.track_id = link.track_id
    AND (media.album_id = link.album_id OR media.album_id IS NULL)
  WHERE link.album_id = album.id AND media.source != 'friend'
) OR EXISTS (
  SELECT 1 FROM library_management AS mgmt
  WHERE mgmt.entity_kind = 'album' AND mgmt.entity_id = album.id
)`;

const localMediaExistsForArtist = `EXISTS (
  SELECT 1 FROM library_albums AS album
  WHERE album.artist_id = artist.id AND (${localMediaExistsForAlbum})
) OR EXISTS (
  SELECT 1 FROM library_management AS mgmt
  WHERE mgmt.entity_kind = 'artist' AND mgmt.entity_id = artist.id
)`;

const pendingAlbumsStmt = db.prepare<[number, number], { mbid: string }>(`
  SELECT DISTINCT lower(album.release_group_mbid) AS mbid
  FROM library_albums AS album
  LEFT JOIN library_catalog_genres AS cg
    ON cg.entity_kind = 'album' AND cg.mbid = lower(album.release_group_mbid)
  WHERE ${validUuidSql("album.release_group_mbid")}
    AND (cg.mbid IS NULL OR cg.policy_version < ?)
    AND (${localMediaExistsForAlbum})
  ORDER BY mbid
  LIMIT ?
`);

const pendingArtistsStmt = db.prepare<[number, number, number], { mbid: string }>(`
  SELECT mbid FROM (
    SELECT lower(artist.mbid) AS mbid
    FROM library_artists AS artist
    LEFT JOIN library_catalog_genres AS cg
      ON cg.entity_kind = 'artist' AND cg.mbid = lower(artist.mbid)
    WHERE ${validUuidSql("artist.mbid")}
      AND lower(artist.mbid) NOT IN (${placeholderListSql})
      AND (cg.mbid IS NULL OR cg.policy_version < ?)
      AND (${localMediaExistsForArtist})
    UNION
    SELECT lower(track.artist_mbid) AS mbid
    FROM library_tracks AS track
    LEFT JOIN library_catalog_genres AS cg
      ON cg.entity_kind = 'artist' AND cg.mbid = lower(track.artist_mbid)
    WHERE ${validUuidSql("track.artist_mbid")}
      AND lower(track.artist_mbid) NOT IN (${placeholderListSql})
      AND (cg.mbid IS NULL OR cg.policy_version < ?)
      AND EXISTS (
        SELECT 1 FROM library_media_files AS media
        WHERE media.track_id = track.id AND media.source != 'friend'
      )
  )
  ORDER BY mbid
  LIMIT ?
`);

function normalizeMbid(mbid: string | null | undefined): string | null {
  const cleaned = String(mbid || "")
    .trim()
    .toLowerCase();
  return UUID_REGEX.test(cleaned) ? cleaned : null;
}

function parseCatalogGenreStatus(value: string): CatalogGenreStatus {
  if (value === "ok" || value === "empty" || value === "not_found") return value;
  return "empty";
}

export function getStoredCatalogGenres(
  kind: CatalogGenreKind,
  mbid: string | null | undefined,
): { genres: string[]; status: CatalogGenreStatus } | null {
  const normalized = normalizeMbid(mbid);
  if (!normalized) return null;
  if (kind === "artist" && isPlaceholderArtist(null, normalized)) return null;
  const row = selectCatalogRowStmt.get(kind, normalized);
  if (!row || row.policy_version < CATALOG_GENRE_POLICY_VERSION) return null;
  let parsed: unknown = [];
  try {
    parsed = JSON.parse(row.genres_json);
  } catch {
    parsed = [];
  }
  const status = parseCatalogGenreStatus(row.status);
  return {
    status,
    genres: status === "ok" ? normalizeCatalogGenres(parsed) : [],
  };
}

function writeEntryInTransaction(entry: CatalogGenreEntry, timestamp: number): boolean {
  const mbid = normalizeMbid(entry.mbid);
  if (!mbid) return false;
  if (entry.kind === "artist" && isPlaceholderArtist(null, mbid)) return false;
  const normalized = entry.status === "not_found" ? [] : normalizeCatalogGenres(entry.genres);
  const status: CatalogGenreStatus = entry.status ?? (normalized.length > 0 ? "ok" : "empty");
  const genresJson = JSON.stringify(status === "ok" ? normalized : []);
  const existing = selectCatalogRowStmt.get(entry.kind, mbid);
  if (
    existing &&
    existing.genres_json === genresJson &&
    existing.status === status &&
    existing.policy_version === CATALOG_GENRE_POLICY_VERSION
  ) {
    return syncCatalogMbidGenreIndex(db, entry.kind, mbid);
  }
  upsertCatalogRowStmt.run(
    entry.kind,
    mbid,
    genresJson,
    status,
    CATALOG_GENRE_POLICY_VERSION,
    timestamp,
  );
  syncCatalogMbidGenreIndex(db, entry.kind, mbid);
  return true;
}

export function recordCatalogGenresBatch(entries: readonly CatalogGenreEntry[]): number {
  if (!entries.length) return 0;
  const timestamp = Date.now();
  const changed = db.transaction(() => {
    let updated = 0;
    for (const entry of entries) {
      if (writeEntryInTransaction(entry, timestamp)) updated += 1;
    }
    if (updated > 0) syncLibraryRollups(db);
    return updated;
  })();
  if (changed > 0) {
    invalidateLibraryQueryCache();
  }
  return changed;
}

export function recordCatalogGenres(
  kind: CatalogGenreKind,
  mbid: string | null | undefined,
  genres: readonly string[] | null | undefined,
  status?: CatalogGenreStatus,
): boolean {
  const normalized = normalizeMbid(mbid);
  if (!normalized) return false;
  return recordCatalogGenresBatch([{ kind, mbid: normalized, genres: genres ?? [], status }]) > 0;
}

export function findPendingCatalogGenreMbids(limit = MAX_SYNC_BATCHES_PER_RUN * BATCH_SIZE) {
  const albums = pendingAlbumsStmt.all(CATALOG_GENRE_POLICY_VERSION, limit).map((row) => row.mbid);
  const artists = pendingArtistsStmt
    .all(CATALOG_GENRE_POLICY_VERSION, CATALOG_GENRE_POLICY_VERSION, limit)
    .map((row) => row.mbid);
  return { albums, artists };
}

export function hasPendingCatalogGenres(): boolean {
  const pending = findPendingCatalogGenreMbids(1);
  return pending.albums.length > 0 || pending.artists.length > 0;
}

async function hydrateFromMetadataCache(albums: string[], artists: string[]) {
  const entries: CatalogGenreEntry[] = [];
  const remainingAlbums: string[] = [];
  for (const mbid of albums) {
    const cached = getCachedAlbumByMbidSync(mbid);
    if (cached) {
      entries.push({ kind: "album", mbid, genres: cached.genres });
    } else {
      remainingAlbums.push(mbid);
    }
  }
  const cachedArtists = artists.length
    ? await getCachedArtistsByMbid(artists)
    : new Map<string, { genres: string[] }>();
  const remainingArtists: string[] = [];
  for (const mbid of artists) {
    const cached = cachedArtists.get(mbid);
    if (cached) {
      entries.push({ kind: "artist", mbid, genres: cached.genres });
    } else {
      remainingArtists.push(mbid);
    }
  }
  const hydrated = recordCatalogGenresBatch(entries);
  return { hydrated, remainingAlbums, remainingArtists };
}

export interface CatalogGenreSyncResult {
  hydrated: number;
  fetched: number;
  updated: number;
  remaining: boolean;
  unsupported: boolean;
  retryAfterMs?: number;
}

function lookupStatus(genres: readonly string[] | undefined): CatalogGenreStatus {
  if (genres === undefined) return "not_found";
  return genres.length > 0 ? "ok" : "empty";
}

function buildLookupEntries(
  kind: CatalogGenreKind,
  requested: Iterable<string>,
  found: Map<string, string[]>,
): CatalogGenreEntry[] {
  const entries: CatalogGenreEntry[] = [];
  for (const mbid of requested) {
    const genres = found.get(mbid);
    entries.push({ kind, mbid, genres: genres ?? [], status: lookupStatus(genres) });
  }
  return entries;
}

function computeRetryAfterMs(error: unknown): number {
  const failure = asAppError(error);
  const headerSeconds = Number(failure?.response?.headers?.["retry-after"]);
  return Number.isFinite(headerSeconds) && headerSeconds > 0
    ? Math.min(headerSeconds * 1000, 60 * 60_000)
    : RETRY_DELAY_MS;
}

async function fetchCatalogGenreBatch(
  albumsToFetch: string[],
  artistsToFetch: string[],
  signal?: AbortSignal,
) {
  if (!albumsToFetch.length && !artistsToFetch.length) {
    return { fetched: 0, updated: 0, unsupported: false, retryAfterMs: undefined };
  }
  try {
    const lookup = await lookupCatalogGenres(
      { albums: albumsToFetch, artists: artistsToFetch },
      { signal },
    );
    const entries = [
      ...buildLookupEntries("album", lookup.requestedAlbums, lookup.albums),
      ...buildLookupEntries("artist", lookup.requestedArtists, lookup.artists),
    ];
    const updated = recordCatalogGenresBatch(entries);
    if (lookup.unsupported) {
      logger.info(
        "library",
        "Metadata origin does not expose /v1/genre-lookup yet; skipped batch genre sync",
      );
    }
    return {
      fetched: entries.length,
      updated,
      unsupported: lookup.unsupported,
      retryAfterMs: lookup.retryAfterMs,
    };
  } catch (error) {
    signal?.throwIfAborted();
    if (isMetadataNotFoundError(error)) {
      return { fetched: 0, updated: 0, unsupported: true, retryAfterMs: undefined };
    }
    logger.info("library", "Paused catalog genre sync; metadata provider unavailable", {
      reason: safeLogDiagnostic(error),
    });
    return {
      fetched: 0,
      updated: 0,
      unsupported: false,
      retryAfterMs: computeRetryAfterMs(error),
    };
  }
}

export async function syncLibraryCatalogGenres({
  signal,
  maxBatches = MAX_SYNC_BATCHES_PER_RUN,
}: {
  signal?: AbortSignal;
  maxBatches?: number;
} = {}): Promise<CatalogGenreSyncResult> {
  const cap = Math.max(1, maxBatches) * BATCH_SIZE;
  const pending = findPendingCatalogGenreMbids(cap);
  if (!pending.albums.length && !pending.artists.length) {
    return { hydrated: 0, fetched: 0, updated: 0, remaining: false, unsupported: false };
  }

  const { hydrated, remainingAlbums, remainingArtists } = await hydrateFromMetadataCache(
    pending.albums,
    pending.artists,
  );
  const albumsToFetch = remainingAlbums.slice(0, cap);
  const artistsToFetch = remainingArtists.slice(0, Math.max(0, cap - albumsToFetch.length));
  const batch = await fetchCatalogGenreBatch(albumsToFetch, artistsToFetch, signal);
  const updated = hydrated + batch.updated;

  if (updated > 0) {
    rebuildLibraryGenreStats();
    websocketService.broadcast("library", { type: "library_genres_updated" });
  }

  const remaining = !batch.unsupported && hasPendingCatalogGenres();
  return {
    hydrated,
    fetched: batch.fetched,
    updated,
    remaining,
    unsupported: batch.unsupported,
    retryAfterMs: batch.retryAfterMs,
  };
}

export async function scheduleLibraryGenreSync({
  delayMs = 2000,
  retryAttempt = 0,
}: { delayMs?: number; retryAttempt?: number } = {}) {
  if (!hasPendingCatalogGenres()) return false;
  const { enqueueSystemTask } = await import("./jobs/systemTasks.ts");
  enqueueSystemTask(
    { kind: "library-genre-sync", retryAttempt },
    { dedupeKey: "library-genre-sync", delayMs, priority: -5 },
  );
  return true;
}
