import { db, getLibraryExportRevision, getLibraryRevision } from "../../config/db-sqlite.ts";
import { readLibraryMetadata } from "../libraryMetadata.ts";
import { isAlbumMonitored } from "../albumOwnership.ts";
import type { LibraryAlbumsRow, LibraryArtistsRow, LibraryMediaFilesRow } from "../../db/rows.ts";
import { isOwnKey } from "../../../lib/ownKey.ts";
import { getManagementMap } from "../libraryManagementStore.ts";
import { selectCanonicalFile } from "../canonicalFileSelector.ts";
import {
  albumMediaCondition,
  appendMediaScope,
  buildLibraryFromRows,
  CANONICAL_FROM,
  CANONICAL_SELECT,
  createStatementCache,
  getPageTotal,
  getScopedLibrary,
  libraryArtistOrder,
  MAX_ARTIST_PROJECTION_PAGE_SIZE,
  normalizeLookupValues,
  normalizePositiveIds,
  normalizeSource,
  parseSources,
  registerLibraryQueryCache,
  TRACK_OWNERSHIP_BATCH_SIZE,
  type LibraryAvailability,
  type LibraryCanonicalRow,
  type LibraryScope,
} from "./core.ts";
import { recentMediaFilter } from "./pageSql.ts";
import {
  ALBUM_REFERENCE_COLUMNS,
  resolveLibraryReferenceIds,
  TRACK_REFERENCE_COLUMNS,
} from "./scoped.ts";

const orNull = (value: string | null | undefined) => value || null;

export function getLibraryArtistMbids({
  source = null,
  availableOnly = false,
  mbids = [],
}: LibraryScope & { mbids?: (string | number | null | undefined)[] } = {}): Set<string | null> {
  const references = normalizeLookupValues(mbids);
  if (!references.length) return new Set();
  const sourceFilter = normalizeSource(source);
  const parameters: unknown[] = [...references];
  const conditions: string[] = [`artist.mbid IN (${references.map(() => "?").join(",")})`];
  appendMediaScope(conditions, parameters, sourceFilter, availableOnly);
  const rows = db
    .prepare<unknown[], { mbid: string | null }>(
      `SELECT DISTINCT artist.mbid AS mbid
     ${CANONICAL_FROM}
     WHERE ${conditions.join(" AND ")}`,
    )
    .all(...parameters);
  return new Set(rows.map((row) => row.mbid).filter(Boolean));
}

const libraryArtistProjection = (
  row: LibraryArtistProjectionRow,
  artistManagement: ReturnType<typeof getManagementMap>,
) => {
  const metadata = readLibraryMetadata(row.metadata_json) ?? {};
  const management = artistManagement.get(Number(row.id)) ?? null;
  const fallbackAdded = row.created_at ? new Date(row.created_at).toISOString() : null;
  return {
    id: String(row.id),
    managed: Boolean(management),
    monitorMode: management?.monitorMode ?? null,
    mbid: orNull(row.mbid),
    artistName: row.name,
    name: row.name,
    sortName: row.sort_name || row.name,
    images: Array.isArray(metadata.images) ? metadata.images : [],
    addedAt: metadata.added || fallbackAdded,
    monitored: metadata.monitored === true,
    statistics: {
      albumCount: Number(row.album_count || 0),
      trackCount: Number(row.track_count || 0),
      sizeOnDisk: Number(row.size_on_disk || 0),
    },
    sources: [...new Set(parseSources(row.sources))].sort(),
    available: Boolean(row.available),
  };
};

const libraryArtistKeyProjection = (row: LibraryArtistKeyRow) => {
  const foreignArtistId = row.metadata_json?.includes("foreignArtistId")
    ? readLibraryMetadata(row.metadata_json)?.foreignArtistId
    : undefined;
  return {
    id: String(row.id),
    mbid: orNull(row.mbid),
    foreignArtistId: foreignArtistId || row.mbid || row.identity_key,
    name: row.name,
    artistName: row.name,
  };
};

export function getLibraryArtistNames() {
  return db
    .prepare<[], Pick<LibraryArtistsRow, "name" | "mbid">>("SELECT name, mbid FROM library_artists")
    .all();
}

export function getLibraryArtistKeyProjection() {
  return db
    .prepare<[], LibraryArtistKeyRow>(
      "SELECT id, identity_key, mbid, name, metadata_json FROM library_artists",
    )
    .all()
    .map(libraryArtistKeyProjection);
}

export function getLibraryArtistsSignature() {
  return String(getLibraryExportRevision());
}

export function sampleLibraryArtistsForDiscovery({
  recentLimit = 12,
  randomLimit = 28,
}: { recentLimit?: number; randomLimit?: number } = {}) {
  const recent = db
    .prepare<[number], Pick<LibraryArtistsRow, "id" | "mbid" | "name">>(
      "SELECT id, mbid, name FROM library_artists ORDER BY created_at DESC, id DESC LIMIT ?",
    )
    .all(Math.max(0, recentLimit));
  const recentIds = new Set(recent.map((row) => row.id));
  const random = db
    .prepare<[number], Pick<LibraryArtistsRow, "id" | "mbid" | "name">>(
      "SELECT id, mbid, name FROM library_artists ORDER BY RANDOM() LIMIT ?",
    )
    .all(Math.max(0, randomLimit) + recentIds.size)
    .filter((row) => !recentIds.has(row.id))
    .slice(0, Math.max(0, randomLimit));
  const toSeed = (profileBucket: string) => (row: Pick<LibraryArtistsRow, "mbid" | "name">) => ({
    mbid: orNull(row.mbid),
    artistName: row.name,
    source: "library",
    profileBucket,
  });
  return {
    recent: recent.map(toSeed("recent_additions")),
    random: random.map(toSeed("library_sample")),
  };
}

type LibraryArtistProjectionOptions = {
  page?: number | string;
  pageSize?: number | string;
  offset?: number | string | null;
  reference?: unknown;
  artistIds?: number[] | null;
};

type LibraryArtistKeyRow = Pick<
  LibraryArtistsRow,
  "id" | "identity_key" | "mbid" | "name" | "metadata_json"
>;

type LibraryArtistProjectionRow = Pick<
  LibraryArtistsRow,
  "id" | "identity_key" | "mbid" | "name" | "sort_name" | "metadata_json" | "created_at"
> & {
  album_count: number;
  track_count: number;
  size_on_disk: number;
  sources: string | null;
  available: number;
};

function buildArtistReferenceCondition(references: string[]) {
  const list = references.map(() => "?").join(",");
  const lowerList = references.map(() => "lower(?)").join(",");
  return {
    sql: `(
      artist.id IN (${list}) OR
      artist.mbid IN (${list}) OR
      artist.identity_key IN (${list}) OR
      CAST(CASE WHEN json_valid(artist.metadata_json) THEN json_extract(artist.metadata_json, '$.id') END AS TEXT) IN (${list}) OR
      CAST(CASE WHEN json_valid(artist.metadata_json) THEN json_extract(artist.metadata_json, '$.foreignArtistId') END AS TEXT) IN (${list}) OR
      lower(artist.name) IN (${lowerList})
    )`,
    parameters: [
      ...references,
      ...references,
      ...references,
      ...references,
      ...references,
      ...references,
    ],
  };
}

function resolveArtistProjectionPagination(options: LibraryArtistProjectionOptions) {
  const normalizedPage = Math.max(1, Number.parseInt(String(options.page ?? 1), 10) || 1);
  const normalizedPageSize = Math.min(
    MAX_ARTIST_PROJECTION_PAGE_SIZE,
    Math.max(1, Number.parseInt(String(options.pageSize ?? 100), 10) || 100),
  );
  const normalizedOffset =
    options.offset == null
      ? (normalizedPage - 1) * normalizedPageSize
      : Math.max(0, Number.parseInt(String(options.offset), 10) || 0);
  return { normalizedPageSize, normalizedOffset };
}

function buildLibraryArtistProjectionQuery(options: LibraryArtistProjectionOptions = {}) {
  const { normalizedPageSize, normalizedOffset } = resolveArtistProjectionPagination(options);
  const references = normalizeLookupValues(options.reference == null ? [] : [options.reference]);
  const parameters: unknown[] = [];
  const where: string[] = [];
  if (references.length) {
    const refClause = buildArtistReferenceCondition(references);
    where.push(refClause.sql);
    parameters.push(...refClause.parameters);
  }
  const ids = Array.isArray(options.artistIds) ? options.artistIds : null;
  if (ids) {
    where.push(`artist.id IN (${ids.map(() => "?").join(",") || "NULL"})`);
    parameters.push(...ids);
  }
  const whereSql = where.length ? `WHERE ${where.join(" AND ")}` : "";
  const paginated = !references.length && !ids;
  if (paginated) parameters.push(normalizedPageSize, normalizedOffset);
  return {
    parameters,
    sql: `
    WITH artist_page AS MATERIALIZED (
      SELECT artist.id, artist.sort_name, artist.name
      FROM library_artists AS artist
      ${whereSql}
      ORDER BY artist.sort_name COLLATE NOCASE, artist.name COLLATE NOCASE, artist.id
      ${paginated ? "LIMIT ? OFFSET ?" : ""}
    ), stats AS MATERIALIZED (
      SELECT
        artist.id,
        COUNT(DISTINCT album.id) AS album_count,
        COUNT(DISTINCT album_track.track_id) AS track_count,
        COALESCE(SUM(CASE WHEN media.available = 1 AND media.source != 'friend' THEN media.size ELSE 0 END), 0) AS size_on_disk,
        GROUP_CONCAT(DISTINCT media.source) AS sources,
        MAX(CASE WHEN media.available = 1 THEN 1 ELSE 0 END) AS available
      FROM artist_page AS artist
      LEFT JOIN library_albums AS album ON album.artist_id = artist.id
      LEFT JOIN library_album_tracks AS album_track ON album_track.album_id = album.id
      LEFT JOIN library_media_files AS media ON media.track_id = album_track.track_id
        AND (media.album_id = album_track.album_id OR media.album_id IS NULL)
      GROUP BY artist.id
    )
    SELECT
      artist.id,
      artist.identity_key,
      artist.mbid,
      artist.name,
      artist.sort_name,
      artist.metadata_json,
      artist.created_at,
      stats.album_count,
      stats.track_count,
      stats.size_on_disk,
      stats.sources,
      stats.available
    FROM stats
    JOIN library_artists AS artist ON artist.id = stats.id
    ORDER BY artist.sort_name COLLATE NOCASE, artist.name COLLATE NOCASE, artist.id
  `,
  };
}

const artistProjectionCache = registerLibraryQueryCache(
  new Map<string, ReturnType<typeof libraryArtistProjection>[]>(),
);
const artistProjectionStmt = createStatementCache<unknown[], LibraryArtistProjectionRow>(16);
let artistProjectionVersion: number | undefined;

export function getLibraryArtistProjection(options: LibraryArtistProjectionOptions = {}) {
  const canCache =
    !db.inTransaction && options.reference == null && !Array.isArray(options.artistIds);
  let cacheKey = "";
  if (canCache) {
    const version = getLibraryRevision();
    if (version !== artistProjectionVersion) {
      artistProjectionCache.clear();
      artistProjectionVersion = version;
    }
    const { normalizedPageSize, normalizedOffset } = resolveArtistProjectionPagination(options);
    cacheKey = `${normalizedPageSize}:${normalizedOffset}`;
    const cached = artistProjectionCache.get(cacheKey);
    if (cached) return cached;
  }
  const query = buildLibraryArtistProjectionQuery(options);
  const rows = artistProjectionStmt(query.sql).all(...query.parameters);
  const artistManagement = getManagementMap("artist");
  const result = rows.map((row) => libraryArtistProjection(row, artistManagement));
  if (canCache) {
    if (artistProjectionCache.size >= 8) artistProjectionCache.clear();
    artistProjectionCache.set(cacheKey, result);
  }
  return result;
}

export function getRecentlyAddedLibraryArtists({
  availableOnly = false,
  limit = 20,
}: { availableOnly?: LibraryAvailability; limit?: number } = {}) {
  const rows = db
    .prepare<[number], { id: number; added_at: number }>(
      `WITH identified AS MATERIALIZED (
       SELECT
         artist.id,
         artist.created_at,
         artist.mbid,
         artist.identity_key,
         CASE
           WHEN NULLIF(trim(artist.mbid), '') IS NOT NULL
             THEN 'id:' || lower(trim(artist.mbid))
           WHEN json_valid(artist.metadata_json)
             AND NULLIF(trim(CAST(json_extract(artist.metadata_json, '$.foreignArtistId') AS TEXT)), '') IS NOT NULL
             THEN 'id:' || lower(trim(CAST(json_extract(artist.metadata_json, '$.foreignArtistId') AS TEXT)))
           WHEN json_valid(artist.metadata_json)
             AND NULLIF(trim(CAST(json_extract(artist.metadata_json, '$.id') AS TEXT)), '') IS NOT NULL
             THEN 'provider:'
               || lower(COALESCE(NULLIF(trim(CAST(json_extract(artist.metadata_json, '$.librarySource') AS TEXT)), ''), 'unknown'))
               || ':' || lower(trim(CAST(json_extract(artist.metadata_json, '$.id') AS TEXT)))
           ELSE 'identity:' || lower(trim(artist.identity_key))
         END AS canonical_key
       FROM library_artists AS artist
     ), first_added AS MATERIALIZED (
       SELECT canonical_key, MIN(created_at) AS added_at
       FROM identified
       GROUP BY canonical_key
     ), candidates AS MATERIALIZED (
       SELECT
         artist.id,
         artist.created_at,
         artist.mbid,
         artist.canonical_key,
         first_added.added_at
       FROM identified AS artist
       JOIN first_added ON first_added.canonical_key = artist.canonical_key
       WHERE EXISTS (
         SELECT 1
         FROM library_albums AS album
         JOIN library_album_tracks AS album_track ON album_track.album_id = album.id
         JOIN library_media_files AS media INDEXED BY idx_library_media_files_track_album_source_available_created
           ON media.track_id = album_track.track_id
         WHERE album.artist_id = artist.id
           AND ${albumMediaCondition("media", "album_track")}${recentMediaFilter(null, availableOnly, "media")}
       )
     ), ranked AS (
       SELECT
         id,
         added_at,
         ROW_NUMBER() OVER (
           PARTITION BY canonical_key
           ORDER BY CASE WHEN mbid IS NULL THEN 1 ELSE 0 END, created_at, id
         ) AS duplicate_rank
       FROM candidates
     )
     SELECT id, added_at
     FROM ranked
     WHERE duplicate_rank = 1
     ORDER BY added_at DESC, id DESC
     LIMIT ?`,
    )
    .all(limit);
  const addedAtById = new Map(
    rows.map((row) => [String(row.id), new Date(row.added_at).toISOString()]),
  );
  const artistsById = new Map(
    getLibraryArtistProjection({ artistIds: rows.map((row) => row.id) }).map((artist) => [
      artist.id,
      artist,
    ]),
  );
  return rows
    .map((row) => artistsById.get(String(row.id)))
    .filter((artist) => artist !== undefined)
    .map((artist) => ({ ...artist, addedAt: addedAtById.get(artist.id) }));
}

export function* iterateLibraryArtistProjection({
  pageSize = 100,
}: { pageSize?: number | string } = {}) {
  for (let page = 1; ; page += 1) {
    const artists = getLibraryArtistProjection({ page, pageSize });
    yield* artists;
    if (artists.length < Math.min(100, Math.max(1, Number.parseInt(String(pageSize), 10) || 100)))
      break;
  }
}

type LibraryDateAlbumRow = Pick<
  LibraryAlbumsRow,
  | "id"
  | "identity_key"
  | "mbid"
  | "release_group_mbid"
  | "artist_id"
  | "title"
  | "release_date"
  | "metadata_json"
> & {
  artist_mbid: LibraryArtistsRow["mbid"];
  artist_name: LibraryArtistsRow["name"];
  track_count: number;
  available_track_count: number;
  size_on_disk: number;
  sources: string | null;
  available: number | null;
};

const libraryDateAlbumProjection = (row: LibraryDateAlbumRow) => {
  const metadata = readLibraryMetadata(row.metadata_json) ?? {};
  const sources = parseSources(row.sources);
  const management = getManagementMap("album").get(Number(row.id)) ?? null;
  const trackCount = Number(row.track_count || 0);
  const availableTrackCount = Number(row.available_track_count || 0);
  const percentOfTracks = trackCount > 0 ? Math.round((availableTrackCount / trackCount) * 100) : 0;
  return {
    id: String(row.id),
    artistId: String(row.artist_id),
    artistName: row.artist_name,
    artistMbid: orNull(row.artist_mbid),
    mbid: orNull(row.mbid),
    releaseGroupMbid: orNull(row.release_group_mbid),
    albumName: row.title,
    title: row.title,
    releaseDate: row.release_date,
    monitored: isAlbumMonitored(management),
    managed: Boolean(management),
    monitorMode: management?.monitorMode ?? null,
    source: sources.length === 1 ? sources[0] : null,
    sources,
    available: Boolean(row.available),
    albumType: orNull(metadata.albumType) ?? orNull(metadata.releaseType),
    trackCount,
    availableTrackCount,
    statistics: {
      trackCount,
      trackFileCount: availableTrackCount,
      sizeOnDisk: Number(row.size_on_disk || 0),
      percentOfTracks,
    },
  };
};

const MISSING_OWNED_MEDIA_CONDITION = `NOT EXISTS (
  SELECT 1
  FROM library_album_tracks AS owned_relation
  JOIN library_media_files AS owned_media
    ON owned_media.track_id = owned_relation.track_id
    AND (owned_media.album_id = owned_relation.album_id OR owned_media.album_id IS NULL)
  WHERE owned_relation.album_id = album.id
    AND owned_media.available = 1
)`;

export function getLibraryAlbumsByReleaseDate(
  options: {
    from?: string | null;
    to?: string | null;
    limit?: number | string;
    missingOnly?: boolean;
    artistIds?: unknown[];
  } = {},
) {
  const fromDate = String(options.from || "").trim();
  if (!fromDate) return [];
  const toDate = String(options.to || "").trim();
  const conditions = ["album.release_date >= ?"];
  const parameters: (string | number)[] = [fromDate];
  if (toDate) {
    conditions.push("album.release_date <= ?");
    parameters.push(toDate);
  }
  if (Array.isArray(options.artistIds) && options.artistIds.length > 0) {
    const libraryArtistIds = normalizePositiveIds(options.artistIds);
    if (!libraryArtistIds.length) return [];
    conditions.push("album.artist_id IN (SELECT CAST(value AS INTEGER) FROM json_each(?))");
    parameters.push(JSON.stringify(libraryArtistIds));
  }
  if (options.missingOnly === true) conditions.push(MISSING_OWNED_MEDIA_CONDITION);
  parameters.push(
    Math.min(1000, Math.max(1, Number.parseInt(String(options.limit ?? 100), 10) || 100)),
  );
  return db
    .prepare<unknown[], LibraryDateAlbumRow>(`
    WITH date_albums AS MATERIALIZED (
      SELECT
        album.id,
        album.identity_key,
        album.mbid,
        album.release_group_mbid,
        album.artist_id,
        album.title,
        album.release_date,
        album.metadata_json,
        artist.mbid AS artist_mbid,
        artist.name AS artist_name
      FROM library_albums AS album
      JOIN library_artists AS artist ON artist.id = album.artist_id
      WHERE ${conditions.join(" AND ")}
      ORDER BY album.release_date DESC, album.id DESC
      LIMIT ?
    )
    SELECT
      album.*,
      COUNT(DISTINCT album_track.track_id) AS track_count,
      COUNT(DISTINCT CASE WHEN media.available = 1 THEN album_track.track_id END) AS available_track_count,
      COALESCE(SUM(CASE WHEN media.available = 1 AND media.source != 'friend' THEN media.size ELSE 0 END), 0) AS size_on_disk,
      GROUP_CONCAT(DISTINCT media.source) AS sources,
      MAX(media.available) AS available
    FROM date_albums AS album
    LEFT JOIN library_album_tracks AS album_track ON album_track.album_id = album.id
    LEFT JOIN library_media_files AS media
      ON media.track_id = album_track.track_id
      AND (media.album_id = album_track.album_id OR media.album_id IS NULL)
    GROUP BY album.id
    ORDER BY album.release_date DESC, album.id DESC
  `)
    .all(...parameters)
    .map(libraryDateAlbumProjection);
}

export function getLibraryIndexLastModified() {
  const row = db
    .prepare<[], { last_modified: number | null }>(
      `SELECT MAX(updated_at) AS last_modified FROM (
       SELECT MAX(updated_at) AS updated_at FROM library_artists
       UNION ALL SELECT MAX(updated_at) FROM library_albums
       UNION ALL SELECT MAX(updated_at) FROM library_tracks
       UNION ALL SELECT MAX(updated_at) FROM library_media_files
       UNION ALL SELECT MAX(completed_at) FROM library_scan_runs WHERE source = 'library-tidy'
     )`,
    )
    .get();
  return Number(row?.last_modified) || null;
}

const libraryTrackTitleStmt = db
  .prepare<[number], string>("SELECT title FROM library_tracks WHERE id = ?")
  .pluck();

export function getLibraryTrackTitle(trackId: number) {
  return libraryTrackTitleStmt.get(trackId) ?? null;
}

export function getLibraryTrackPath(
  albumReference: string | null | undefined,
  trackReference: string | null | undefined,
) {
  const albumValue = String(albumReference ?? "").trim();
  const trackValue = String(trackReference ?? "").trim();
  if (!albumValue || !trackValue) return null;

  const [albumId] = resolveLibraryReferenceIds(
    "library_albums",
    [albumValue],
    ALBUM_REFERENCE_COLUMNS,
  );
  const [trackId] = resolveLibraryReferenceIds(
    "library_tracks",
    [trackValue],
    TRACK_REFERENCE_COLUMNS,
  );
  if (!albumId || !trackId) return null;

  const files = db
    .prepare<
      [number, number, number],
      Pick<LibraryMediaFilesRow, "id" | "source" | "path" | "available"> & {
        albumId: number | null;
      }
    >(
      `SELECT media.id,
            media.album_id AS albumId,
            media.source,
            media.path,
            media.available
     FROM library_media_files AS media
     JOIN library_album_tracks AS album_track
       ON album_track.album_id = ? AND album_track.track_id = media.track_id
     WHERE media.track_id = ?
       AND media.available = 1
       AND (media.album_id = ? OR media.album_id IS NULL)
     ORDER BY media.path COLLATE NOCASE`,
    )
    .all(albumId, trackId, albumId);
  return selectCanonicalFile(files, albumId, getManagementMap("album").has(albumId))?.path || null;
}

export function getLibraryTrack({
  trackId,
  source = null,
  availableOnly = false,
  albumId = null,
}: LibraryScope & { trackId?: string | number | null; albumId?: string | number | null } = {}) {
  const reference = String(trackId ?? "").trim();
  if (!reference) return { artists: [], albums: [], tracks: [] };

  const [resolvedTrackId] = resolveLibraryReferenceIds(
    "library_tracks",
    [reference],
    TRACK_REFERENCE_COLUMNS,
  );
  if (!resolvedTrackId) return { artists: [], albums: [], tracks: [] };
  const conditions = ["track.id = ?"];
  const parameters = [resolvedTrackId];
  if (albumId !== null && String(albumId).trim()) {
    conditions.push("album.id = ?");
    parameters.push(Number(albumId));
  }
  return getScopedLibrary({ source, availableOnly, conditions, parameters });
}

function appendAlbumOwnershipScope(
  conditions: string[],
  parameters: unknown[],
  {
    albumMbid,
    releaseMbid,
    albumName,
  }: {
    albumMbid?: string | null;
    releaseMbid?: string | null;
    albumName?: string | null;
  },
) {
  const mbids = [
    ...new Set(
      [albumMbid, releaseMbid]
        .map((value) =>
          String(value || "")
            .trim()
            .toLowerCase(),
        )
        .filter(Boolean),
    ),
  ];
  const title = String(albumName || "").trim();
  if (mbids.length) {
    const albumClauses: string[] = [];
    for (const id of mbids) {
      albumClauses.push("lower(album.release_group_mbid) = ?", "lower(album.mbid) = ?");
      parameters.push(id, id);
    }
    if (title) {
      albumClauses.push(
        "(COALESCE(album.release_group_mbid, '') = '' AND COALESCE(album.mbid, '') = '' AND album.title = ? COLLATE NOCASE)",
      );
      parameters.push(title);
    }
    conditions.push(`(${albumClauses.join(" OR ")})`);
  } else if (title) {
    conditions.push("album.title = ? COLLATE NOCASE");
    parameters.push(title);
  }
}

export function getLibraryTrackOwnership(
  options: LibraryScope & {
    trackMbid?: string | null;
    artistName?: string | null;
    trackName?: string | null;
    albumMbid?: string | null;
    releaseMbid?: string | null;
    albumName?: string | null;
  } = {},
) {
  const sourceFilter = normalizeSource(options.source ?? null);
  const conditions: string[] = [];
  const parameters: unknown[] = [];
  appendMediaScope(conditions, parameters, sourceFilter, true);

  const mbid = String(options.trackMbid || "").trim();
  if (mbid) {
    conditions.push("track.mbid = ?");
    parameters.push(mbid);
  } else {
    const artist = String(options.artistName || "").trim();
    const title = String(options.trackName || "").trim();
    if (!artist || !title) return false;
    conditions.push(
      "track.title = ? COLLATE NOCASE",
      "(track.artist_name = ? COLLATE NOCASE OR artist.name = ? COLLATE NOCASE)",
    );
    parameters.push(title, artist, artist);
  }
  appendAlbumOwnershipScope(conditions, parameters, options);

  return Boolean(
    db
      .prepare<unknown[], { owned: number }>(
        `SELECT EXISTS (
       SELECT 1
       ${CANONICAL_FROM}
       WHERE ${conditions.join(" AND ")}
     ) AS owned`,
      )
      .get(...parameters)?.owned,
  );
}

type LibraryTrackOwnershipInput = {
  trackMbid?: string | null;
  artistName?: string | null;
  trackName?: string | null;
};

type LibraryTrackOwnershipReference = {
  trackMbid: string | null;
  trackName: string | null;
  nameKey: string | null;
};

function normalizeTrackOwnershipReference(
  track: LibraryTrackOwnershipInput | null | undefined,
): LibraryTrackOwnershipReference | null {
  if (!track) return null;
  const trackMbid = orNull(track.trackMbid?.trim());
  const artistName = (track.artistName || "").trim();
  const trackName = (track.trackName || "").trim();
  const nameKey =
    artistName && trackName ? `${artistName.toLowerCase()}\u0000${trackName.toLowerCase()}` : null;
  if (!trackMbid && !nameKey) return null;
  return { trackMbid, trackName: nameKey ? trackName : null, nameKey };
}

function queryOwnershipBatch(
  batch: LibraryTrackOwnershipReference[],
  sourceFilter: string | null,
  excludedSources: readonly string[],
  ownedMbids: Set<string>,
  ownedNames: Set<string>,
  ownedUntaggedNames: Set<string>,
) {
  const conditions: string[] = [];
  const parameters: unknown[] = [];
  appendMediaScope(conditions, parameters, sourceFilter, true);
  if (excludedSources.length) {
    conditions.push(`media.source NOT IN (${excludedSources.map(() => "?").join(", ")})`);
    parameters.push(...excludedSources);
  }

  const mbids = [
    ...new Set(batch.flatMap((reference) => (reference.trackMbid ? [reference.trackMbid] : []))),
  ];
  const titles = [
    ...new Set(batch.flatMap((reference) => (reference.trackName ? [reference.trackName] : []))),
  ];
  const referenceConditions: string[] = [];
  if (mbids.length) {
    referenceConditions.push(`track.mbid IN (${mbids.map(() => "?").join(",")})`);
    parameters.push(...mbids);
  }
  if (titles.length) {
    referenceConditions.push(`track.title COLLATE NOCASE IN (${titles.map(() => "?").join(",")})`);
    parameters.push(...titles);
  }
  const rows = db
    .prepare<
      unknown[],
      {
        track_mbid: string | null;
        track_artist_name: string | null;
        artist_name: string;
        track_title: string;
      }
    >(
      `SELECT track.mbid AS track_mbid,
            track.artist_name AS track_artist_name,
            artist.name AS artist_name,
            track.title AS track_title
     ${CANONICAL_FROM}
     WHERE ${conditions.join(" AND ")}
       AND (${referenceConditions.join(" OR ")})`,
    )
    .all(...parameters);
  for (const row of rows) {
    const trackMbid = (row.track_mbid || "").trim();
    if (trackMbid) ownedMbids.add(trackMbid);
    const trackName = row.track_title.trim();
    for (const credit of [row.track_artist_name, row.artist_name]) {
      const artistName = (credit || "").trim();
      if (!artistName || !trackName) continue;
      const nameKey = `${artistName.toLowerCase()}\u0000${trackName.toLowerCase()}`;
      ownedNames.add(nameKey);
      if (!trackMbid) ownedUntaggedNames.add(nameKey);
    }
  }
}

export function getLibraryTrackOwnershipBatch(
  tracks: LibraryTrackOwnershipInput[] | null | undefined,
  {
    source = null,
    excludeSources = [],
  }: { source?: string | null; excludeSources?: readonly string[] } = {},
) {
  const sourceFilter = normalizeSource(source);
  const excludedSources = [
    ...new Set(
      excludeSources
        .map((value) => normalizeSource(value))
        .filter((value): value is string => Boolean(value)),
    ),
  ];
  const references = (Array.isArray(tracks) ? tracks : []).map(normalizeTrackOwnershipReference);
  const uniqueReferences = new Map<string, LibraryTrackOwnershipReference>();
  for (const reference of references) {
    if (!reference) continue;
    const key = `${reference.trackMbid ?? ""}\u0001${reference.nameKey ?? ""}`;
    if (!uniqueReferences.has(key)) uniqueReferences.set(key, reference);
  }

  const ownedMbids = new Set<string>();
  const ownedNames = new Set<string>();
  const ownedUntaggedNames = new Set<string>();
  const values = [...uniqueReferences.values()];
  for (let index = 0; index < values.length; index += TRACK_OWNERSHIP_BATCH_SIZE) {
    queryOwnershipBatch(
      values.slice(index, index + TRACK_OWNERSHIP_BATCH_SIZE),
      sourceFilter,
      excludedSources,
      ownedMbids,
      ownedNames,
      ownedUntaggedNames,
    );
  }

  return references.map((reference) => {
    if (!reference) return false;
    if (reference.trackMbid) {
      return Boolean(
        ownedMbids.has(reference.trackMbid) ||
        (reference.nameKey && ownedUntaggedNames.has(reference.nameKey)),
      );
    }
    return Boolean(reference.nameKey && ownedNames.has(reference.nameKey));
  });
}

export function getLibraryTrackCount({ source = null, availableOnly = false }: LibraryScope = {}) {
  const sourceFilter = normalizeSource(source);
  if (availableOnly === true && sourceFilter === null) {
    return getPageTotal(
      `SELECT COUNT(DISTINCT album_track.track_id) AS total
       FROM library_media_files AS media
       JOIN library_album_tracks AS album_track
         ON album_track.track_id = media.track_id
         AND ${albumMediaCondition("media", "album_track")}
       WHERE media.available = 1`,
      [],
    );
  }
  const conditions: string[] = [];
  const parameters: unknown[] = [];
  appendMediaScope(conditions, parameters, sourceFilter, availableOnly);
  const where = conditions.length ? `WHERE ${conditions.join(" AND ")}` : "";
  return getPageTotal(
    `SELECT COUNT(DISTINCT track.id) AS total
     ${CANONICAL_FROM}
     ${where}`,
    parameters,
  );
}

export function getLibraryTrackSample({
  source = null,
  availableOnly = false,
  limit = 100,
}: LibraryScope & { limit?: number | string } = {}) {
  const sourceFilter = normalizeSource(source);
  const conditions: string[] = [];
  const parameters: unknown[] = [];
  appendMediaScope(conditions, parameters, sourceFilter, availableOnly);
  const where = conditions.length ? `WHERE ${conditions.join(" AND ")}` : "";
  const boundedLimit = Math.min(500, Math.max(1, Number.parseInt(String(limit), 10) || 100));
  const rows = db
    .prepare<unknown[], LibraryCanonicalRow>(
      `${CANONICAL_SELECT}
     ${CANONICAL_FROM}
     ${where}
     ${libraryArtistOrder}
     LIMIT ?`,
    )
    .iterate(...parameters, boundedLimit);
  return buildLibraryFromRows(rows);
}

const CANONICAL_FAVORITE_TABLES = {
  artist: "library_artists",
  album: "library_albums",
  song: "library_tracks",
};

function parseLibraryFavoriteId(value: unknown) {
  const input = String(value || "").trim();
  const separator = input.indexOf(":");
  if (separator <= 0) return null;
  const kind = input.slice(0, separator);
  if (!isOwnKey(CANONICAL_FAVORITE_TABLES, kind)) return null;
  const rawKey = input.slice(separator + 1);
  if (!rawKey) return null;
  try {
    const key = decodeURIComponent(rawKey).trim();
    return key ? { kind, key, rawKey } : null;
  } catch {
    return null;
  }
}

export function getLibraryFavoriteTargetKeys(values: unknown[] = []) {
  const targets = (Array.isArray(values) ? values : [])
    .map(parseLibraryFavoriteId)
    .filter((target): target is NonNullable<typeof target> => target !== null);
  const found = new Set<string>();
  for (const [kind, table] of Object.entries(CANONICAL_FAVORITE_TABLES)) {
    const matching = targets.filter((target) => target.kind === kind);
    const keys = [...new Set(matching.map((target) => target.key))];
    if (!keys.length) continue;
    const rows = db
      .prepare<unknown[], { identity_key: string }>(
        `SELECT identity_key FROM ${table}
       WHERE identity_key IN (${keys.map(() => "?").join(",")})`,
      )
      .all(...keys);
    for (const row of rows) {
      for (const target of matching) {
        if (target.key !== row.identity_key) continue;
        found.add(`${kind}:${target.rawKey}`);
        found.add(`${kind}:${encodeURIComponent(target.key)}`);
      }
    }
  }
  return found;
}
