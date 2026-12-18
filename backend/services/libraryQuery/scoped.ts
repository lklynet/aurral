import { isVariousArtistsCredit } from "../../../lib/artistCredit.ts";
import { db, getLibraryRevision } from "../../config/db-sqlite.ts";
import type { LibraryArtistsRow, LibraryMediaFilesRow } from "../../db/rows.ts";
import { getManagementMaps, refreshLibraryManagementCache } from "../libraryManagementStore.ts";
import {
  albumMediaCondition,
  appendMediaScope,
  buildLibraryFromRows,
  CANONICAL_FROM,
  CANONICAL_SELECT,
  getScopedLibrary,
  libraryArtistOrder,
  libraryCache,
  normalizeLookupValues,
  normalizePositiveIds,
  normalizeSource,
  registerLibraryQueryCache,
  SOURCES,
  type LibraryAlbum,
  type LibraryCanonicalRow,
  type LibraryRowArtist,
  type LibraryScope,
  type LibraryTrack,
} from "./core.ts";

export const ALBUM_REFERENCE_COLUMNS = [
  "identity_key",
  "mbid",
  "release_group_mbid",
  "CAST(CASE WHEN json_valid(metadata_json) THEN json_extract(metadata_json, '$.id') END AS TEXT)",
];

export const TRACK_REFERENCE_COLUMNS = [
  "identity_key",
  "mbid",
  "CAST(CASE WHEN json_valid(metadata_json) THEN json_extract(metadata_json, '$.id') END AS TEXT)",
];

export const artistAlbumIdsSql = (column: "id" | "mbid", placeholders: string) => `
  SELECT owned.id FROM library_albums AS owned
  JOIN library_artists AS owner ON owner.id = owned.artist_id
  WHERE owner.${column} IN (${placeholders})
  UNION
  SELECT credit.album_id FROM library_album_credits AS credit
  JOIN library_artists AS credited ON credited.mbid = credit.artist_mbid
  WHERE credited.${column} IN (${placeholders})`;

type ArtistLibraryScope = LibraryScope & { includeSharedAlbums?: boolean };

function getLibraryForArtistColumn(
  column: "id" | "mbid",
  values: unknown[],
  { source, availableOnly, includeSharedAlbums = false }: ArtistLibraryScope,
) {
  if (!values.length) return { artists: [], albums: [], tracks: [] };
  const placeholders = values.map(() => "?").join(",");
  return getScopedLibrary({
    source,
    availableOnly,
    conditions: [
      includeSharedAlbums
        ? `album.id IN (${artistAlbumIdsSql(column, placeholders)})`
        : `artist.${column} IN (${placeholders})`,
    ],
    parameters: includeSharedAlbums ? [...values, ...values] : values,
  });
}

export function getLibraryForArtists({
  mbids = [],
  ...scope
}: ArtistLibraryScope & { mbids?: unknown[] } = {}) {
  return getLibraryForArtistColumn("mbid", normalizeLookupValues(mbids), scope);
}

function matchLibraryReferences(table: string, references: string[], columns: string[]) {
  const requested = references.map(() => "(?, ?)").join(", ");
  const idCandidate = `(
    SELECT direct.id
    FROM ${table} AS direct
    WHERE direct.id = requested.record_id
    LIMIT 1
  )`;
  const aliasCandidates = columns.map(
    (column) => `(
    SELECT alias.id
    FROM ${table} AS alias
    WHERE ${column} = requested.reference
    ORDER BY alias.id
    LIMIT 1
  )`,
  );
  const sql = `
    WITH requested(reference, record_id) AS (VALUES ${requested})
    SELECT reference, COALESCE(${[idCandidate, ...aliasCandidates].join(",")}) AS id
    FROM requested`;
  const parameters = references.flatMap((reference) => {
    const numericId = /^\d+$/.test(reference) ? Number(reference) : null;
    const validId =
      numericId !== null && Number.isSafeInteger(numericId) && numericId > 0 ? numericId : null;
    return [reference, validId];
  });
  return { sql, parameters };
}

export function resolveLibraryReferenceIds(table: string, references: string[], columns: string[]) {
  const { sql, parameters } = matchLibraryReferences(table, references, columns);
  return db
    .prepare<unknown[], { id: number }>(
      `SELECT id FROM ${table} WHERE id IN (SELECT matched.id FROM (${sql}) AS matched)`,
    )
    .all(...parameters)
    .map((row) => row.id);
}

export function getLibraryForArtistReferences({
  references: requestedReferences = [],
  ...scope
}: ArtistLibraryScope & { references?: unknown[] } = {}) {
  const references = normalizeLookupValues(requestedReferences);
  if (!references.length) return { artists: [], albums: [], tracks: [] };
  const ids = resolveLibraryReferenceIds("library_artists", references, [
    "identity_key",
    "mbid",
    "CAST(CASE WHEN json_valid(metadata_json) THEN json_extract(metadata_json, '$.id') END AS TEXT)",
    "CAST(CASE WHEN json_valid(metadata_json) THEN json_extract(metadata_json, '$.foreignArtistId') END AS TEXT)",
    "name COLLATE NOCASE",
  ]);
  return getLibraryForArtistColumn("id", ids, scope);
}

export function getLibraryForAlbumIds({
  source = null,
  availableOnly = false,
  ids = [],
}: LibraryScope & { ids?: unknown[] } = {}) {
  const values = normalizePositiveIds(ids);
  if (!values.length) return { artists: [], albums: [], tracks: [] };
  return getScopedLibrary({
    source,
    availableOnly,
    conditions: [`album.id IN (${values.map(() => "?").join(",")})`],
    parameters: values,
  });
}

export function getLibraryForTrackIds({
  source = null,
  availableOnly = false,
  ids = [],
  albumId = null,
}: LibraryScope & { ids?: unknown[]; albumId?: string | number | null } = {}) {
  const values = normalizePositiveIds(ids);
  if (!values.length) return { artists: [], albums: [], tracks: [] };
  const conditions = [`track.id IN (${values.map(() => "?").join(",")})`];
  const parameters: unknown[] = [...values];
  if (albumId !== null && String(albumId).trim()) {
    conditions.push("album.id = ?");
    parameters.push(Number(albumId));
  }
  return getScopedLibrary({ source, availableOnly, conditions, parameters });
}

const libraryArtistIdentityStmt = db.prepare<
  [number],
  Pick<LibraryArtistsRow, "id" | "mbid" | "name"> & { revision: number }
>(
  `SELECT id, mbid, name, COALESCE((SELECT revision FROM library_revision WHERE id = 1), 0) AS revision
   FROM library_artists WHERE id = ?`,
);

export function getLibraryArtistIdentity(artistId: number) {
  if (!Number.isSafeInteger(artistId) || artistId <= 0) return null;
  return libraryArtistIdentityStmt.get(artistId) ?? null;
}

const externalPerformerTrackCache = registerLibraryQueryCache(new Map<string, number[]>());
let externalPerformerCacheRevision: number | undefined;

function buildPerformerTrackBranches(mbid: string, name: string) {
  const branches: string[] = [];
  const parameters: unknown[] = [];
  if (mbid) {
    branches.push("SELECT track_id AS id FROM library_track_artists WHERE artist_mbid = ?");
    parameters.push(mbid);
  }
  if (name) {
    branches.push(
      mbid
        ? "SELECT id FROM library_tracks WHERE +artist_mbid IS NULL AND artist_name = ? COLLATE NOCASE"
        : "SELECT id FROM library_tracks WHERE artist_name = ? COLLATE NOCASE",
    );
    parameters.push(name);
  }
  return { branches, parameters };
}

const positiveArtistId = (artistId: number | null) =>
  artistId != null && Number.isSafeInteger(artistId) && artistId > 0 ? artistId : null;

function queryExternalPerformerTrackIds(
  branches: readonly string[],
  parameters: readonly unknown[],
  ownerId: number | null,
) {
  return db
    .prepare<unknown[], { track_id: number }>(
      `SELECT DISTINCT album_track.track_id AS track_id
       FROM (${branches.join(" UNION ")}) AS matched
       JOIN library_album_tracks AS album_track ON album_track.track_id = matched.id
       JOIN library_albums AS album ON album.id = album_track.album_id
       ${ownerId !== null ? "WHERE album.artist_id <> ?" : ""}`,
    )
    .all(...parameters, ...(ownerId !== null ? [ownerId] : []))
    .map((row) => row.track_id);
}

function cachedExternalPerformerTrackIds(
  cacheKey: string,
  revision: number,
  compute: () => number[],
) {
  if (revision !== externalPerformerCacheRevision) {
    externalPerformerTrackCache.clear();
    externalPerformerCacheRevision = revision;
  }
  const cached = externalPerformerTrackCache.get(cacheKey);
  if (cached !== undefined) return cached;
  const result = compute();
  if (externalPerformerTrackCache.size >= 128) {
    const oldest = externalPerformerTrackCache.keys().next().value;
    if (oldest !== undefined) externalPerformerTrackCache.delete(oldest);
  }
  externalPerformerTrackCache.set(cacheKey, result);
  return result;
}

export function getExternalPerformerTrackIds(options: {
  artistId?: number | null;
  mbid?: string | null;
  name?: string | null;
  revision?: number;
}): number[] {
  const normalizedMbid = String(options.mbid ?? "")
    .trim()
    .toLowerCase();
  const normalizedName = String(options.name ?? "").trim();
  if (isVariousArtistsCredit(normalizedName || null, normalizedMbid || null)) return [];
  const { branches, parameters } = buildPerformerTrackBranches(normalizedMbid, normalizedName);
  if (!branches.length) return [];

  const ownerId = positiveArtistId(options.artistId ?? null);
  const run = () => queryExternalPerformerTrackIds(branches, parameters, ownerId);
  if (db.inTransaction) return run();
  const cacheKey = `${ownerId ?? ""}:${normalizedMbid}:${normalizedName.toLocaleLowerCase()}`;
  return cachedExternalPerformerTrackIds(cacheKey, options.revision ?? getLibraryRevision(), run);
}

export function getLibraryForPerformerTracks({
  artistId = null,
  mbid = null,
  name = null,
  revision,
  source = null,
  availableOnly = false,
}: LibraryScope & {
  artistId?: number | null;
  mbid?: string | null;
  name?: string | null;
  revision?: number;
}) {
  const ids = getExternalPerformerTrackIds({ artistId, mbid, name, revision });
  if (!ids.length) return { artists: [], albums: [], tracks: [] };
  return getLibraryForTrackIds({ ids, source, availableOnly });
}

// SQLite caps bound parameters per statement; keep each IN list comfortably below it.
const LOOKUP_CHUNK_SIZE = 500;

const chunked = <T>(values: T[]): T[][] => {
  const chunks: T[][] = [];
  for (let index = 0; index < values.length; index += LOOKUP_CHUNK_SIZE) {
    chunks.push(values.slice(index, index + LOOKUP_CHUNK_SIZE));
  }
  return chunks;
};

const placeholders = (values: readonly unknown[]) => values.map(() => "?").join(",");

function buildTrackMatchClauses({
  mbids = [],
  titles = [],
  paths = [],
  titleKeyPrefixes = [],
}: {
  mbids?: unknown[];
  titles?: unknown[];
  paths?: unknown[];
  titleKeyPrefixes?: unknown[];
}) {
  const sources = [...SOURCES];
  const trackIds = chunked(normalizeLookupValues(paths)).flatMap((chunk) =>
    db
      .prepare<unknown[], Pick<LibraryMediaFilesRow, "track_id">>(
        `SELECT DISTINCT track_id FROM library_media_files
         WHERE source IN (${placeholders(sources)}) AND path IN (${placeholders(chunk)})`,
      )
      .all(...sources, ...chunk)
      .map((row) => row.track_id),
  );
  const prefixValues = normalizeLookupValues(titleKeyPrefixes);
  return [
    ...chunked(trackIds).map((chunk) => ({
      sql: `track.id IN (${placeholders(chunk)})`,
      chunk: chunk.map(String),
    })),
    ...chunked(normalizeLookupValues(mbids)).map((chunk) => ({
      sql: `track.mbid IN (${placeholders(chunk)})`,
      chunk,
    })),
    ...chunked(normalizeLookupValues(titles)).map((chunk) => ({
      sql: `track.title COLLATE NOCASE IN (${placeholders(chunk)})`,
      chunk,
    })),
    ...(prefixValues.length
      ? [
          {
            sql: `track.id IN (
              WITH wanted(key) AS (SELECT value FROM json_each(?))
              SELECT document.entity_id
              FROM wanted
              CROSS JOIN library_search_documents AS document
              WHERE document.entity_kind = 'track'
                AND document.title_key >= wanted.key
                AND document.title_key < (wanted.key || char(1114111))
            )`,
            chunk: [JSON.stringify(prefixValues)],
          },
        ]
      : []),
  ];
}

export function getLibraryForTrackMatches({
  source = null,
  availableOnly = false,
  mbids = [],
  titles = [],
  paths = [],
  titleKeyPrefixes = [],
}: LibraryScope & {
  mbids?: unknown[];
  titles?: unknown[];
  paths?: unknown[];
  titleKeyPrefixes?: unknown[];
} = {}) {
  const clauses = buildTrackMatchClauses({ mbids, titles, paths, titleKeyPrefixes });
  if (!clauses.length) return { artists: [], albums: [], tracks: [] };
  const addMissingById = <T extends { id: number }>(target: Map<number, T>, entities: T[]) => {
    for (const entity of entities) {
      if (!target.has(entity.id)) target.set(entity.id, entity);
    }
  };
  // Any-size input resolves in ceil(n / chunk) statements; a track matched by more than one
  // clause is only kept once, and an album matched across statements keeps every matched track.
  const merged = {
    artists: new Map<number, LibraryRowArtist>(),
    albums: new Map<number, LibraryAlbum>(),
    tracks: new Map<number, LibraryTrack>(),
  };
  for (let index = 0; index < clauses.length; index += 2) {
    const group = clauses.slice(index, index + 2);
    const library = getScopedLibrary({
      source,
      availableOnly,
      conditions: [`(${group.map((clause) => clause.sql).join(" OR ")})`],
      parameters: group.flatMap((clause) => clause.chunk),
    });
    addMissingById(merged.artists, library.artists);
    addMissingById(merged.tracks, library.tracks);
    for (const album of library.albums) {
      const existing = merged.albums.get(album.id);
      if (existing) existing.trackIds = [...new Set([...existing.trackIds, ...album.trackIds])];
      else merged.albums.set(album.id, album);
    }
  }
  return {
    artists: [...merged.artists.values()],
    albums: [...merged.albums.values()],
    tracks: [...merged.tracks.values()],
  };
}

export function getLibraryAlbumIdsByReference(requestedReferences: unknown[]) {
  const ids = new Map<string, string>();
  for (const references of chunked(normalizeLookupValues(requestedReferences))) {
    const { sql, parameters } = matchLibraryReferences(
      "library_albums",
      references,
      ALBUM_REFERENCE_COLUMNS,
    );
    for (const row of db
      .prepare<unknown[], { reference: string; id: number | null }>(sql)
      .all(...parameters)) {
      if (row.id != null) ids.set(row.reference, String(row.id));
    }
  }
  return ids;
}

export function getLibraryForAlbumReferences({
  source = null,
  availableOnly = false,
  references: requestedReferences = [],
  includeOtherCopies = false,
}: LibraryScope & { references?: unknown[]; includeOtherCopies?: boolean } = {}) {
  const references = normalizeLookupValues(requestedReferences);
  if (!references.length) return { artists: [], albums: [], tracks: [] };
  const ids = resolveLibraryReferenceIds("library_albums", references, ALBUM_REFERENCE_COLUMNS);
  if (!ids.length) return { artists: [], albums: [], tracks: [] };
  const sourceFilter = normalizeSource(source);
  const mediaConditions = [
    "media.track_id = album_track.track_id",
    albumMediaCondition("media", "album_track"),
  ];
  const parameters: unknown[] = [];
  appendMediaScope(mediaConditions, parameters, sourceFilter, availableOnly);
  parameters.push(...ids);
  const mediaJoin = sourceFilter || availableOnly === true ? "JOIN" : "LEFT JOIN";
  const albumIn = `IN (${ids.map(() => "?").join(",")})`;
  const rows = db
    .prepare<unknown[], LibraryCanonicalRow>(
      `${CANONICAL_SELECT}
     FROM library_tracks AS track
     JOIN library_album_tracks AS album_track ON album_track.track_id = track.id
     JOIN library_albums AS album ON album.id = album_track.album_id
     JOIN library_artists AS artist ON artist.id = album.artist_id
     ${mediaJoin} library_media_files AS media ON ${mediaConditions.join(" AND ")}
     WHERE ${
       includeOtherCopies
         ? `track.id IN (SELECT track_id FROM library_album_tracks WHERE album_id ${albumIn})`
         : `album.id ${albumIn}`
     }
     ${libraryArtistOrder}`,
    )
    .iterate(...parameters);
  return buildLibraryFromRows(rows);
}

const FAVORITE_TARGET_SQL = [
  { kind: "song", sql: "SELECT id FROM library_tracks WHERE identity_key IN (?)" },
  {
    kind: "album",
    sql:
      "SELECT album_track.track_id FROM library_album_tracks AS album_track " +
      "JOIN library_albums AS album ON album.id = album_track.album_id " +
      "WHERE album.identity_key IN (?)",
  },
  {
    kind: "artist",
    sql:
      "SELECT album_track.track_id FROM library_album_tracks AS album_track " +
      "JOIN library_albums AS album ON album.id = album_track.album_id " +
      "JOIN library_artists AS artist ON artist.id = album.artist_id " +
      "WHERE artist.identity_key IN (?)",
  },
] as const;

function appendFavoriteTargetsCondition(
  favoriteTargets: { kind: string; key: string }[],
  conditions: string[],
  parameters: unknown[],
) {
  const targetQueries: string[] = [];
  for (const { kind, sql } of FAVORITE_TARGET_SQL) {
    const keys = favoriteTargets
      .filter((target) => target.kind === kind)
      .map((target) => target.key);
    if (!keys.length) continue;
    targetQueries.push(sql.replace("?", keys.map(() => "?").join(",")));
    parameters.push(...keys);
  }
  if (!targetQueries.length) return false;
  conditions.push(`track.id IN (${targetQueries.join(" UNION ")})`, "media.id IS NOT NULL");
  return true;
}

function normalizeFavoriteTargets(
  favoriteKeys: { kind: string; key: string | null | undefined }[] | null | undefined,
) {
  if (!Array.isArray(favoriteKeys)) return null;
  return favoriteKeys.flatMap((target) => {
    const key = String(target.key || "").trim();
    return ["artist", "album", "song"].includes(target.kind) && key
      ? [{ kind: target.kind, key }]
      : [];
  });
}

function runCanonicalLibraryQuery(
  conditions: string[],
  parameters: unknown[],
  management?: ReturnType<typeof getManagementMaps>,
) {
  const whereSql = conditions.length ? `WHERE ${conditions.join(" AND ")}` : "";
  return buildLibraryFromRows(
    db
      .prepare<unknown[], LibraryCanonicalRow>(
        `${CANONICAL_SELECT}
    ${CANONICAL_FROM}
    ${whereSql}
    ${libraryArtistOrder}`,
      )
      .iterate(...parameters),
    management,
  );
}

export function getLibrary(
  options: LibraryScope & {
    favoriteKeys?: { kind: string; key: string | null | undefined }[] | null;
    management?: ReturnType<typeof getManagementMaps>;
  } = {},
) {
  const sourceFilter = normalizeSource(options.source ?? null);
  const availableOnly = options.availableOnly ?? false;
  const favoriteTargets = normalizeFavoriteTargets(options.favoriteKeys);
  if (favoriteTargets) {
    const conditions: string[] = [];
    const parameters: unknown[] = [];
    appendMediaScope(conditions, parameters, sourceFilter, availableOnly);
    if (!appendFavoriteTargetsCondition(favoriteTargets, conditions, parameters)) {
      return { artists: [], albums: [], tracks: [] };
    }
    return runCanonicalLibraryQuery(conditions, parameters, options.management);
  }
  refreshLibraryManagementCache();
  const cacheKey = `${sourceFilter || "all"}:${availableOnly === true ? "available" : "all"}`;
  const cached = libraryCache.get(cacheKey);
  if (cached) return cached;
  const conditions: string[] = [];
  const parameters: unknown[] = [];
  appendMediaScope(conditions, parameters, sourceFilter, availableOnly);
  const library = runCanonicalLibraryQuery(conditions, parameters);
  libraryCache.set(cacheKey, library);
  return library;
}
