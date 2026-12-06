import { db } from "../../config/db-sqlite.ts";
import type { LibraryMediaFilesRow } from "../../db/rows.ts";
import { refreshLibraryManagementCache } from "../libraryManagementStore.ts";
import {
  albumMediaCondition,
  buildLibraryFromRows,
  CANONICAL_FROM,
  CANONICAL_SELECT,
  getScopedLibrary,
  libraryArtistOrder,
  libraryCache,
  mediaSourcePredicate,
  normalizeLookupValues,
  normalizeSource,
  SOURCES,
  type LibraryAlbum,
  type LibraryCanonicalRow,
  type LibraryRowArtist,
  type LibraryScope,
  type LibraryTrack,
} from "./core.ts";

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
    return [reference, Number.isSafeInteger(numericId) && numericId! > 0 ? numericId : null];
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
  const values = [
    ...new Set(
      (Array.isArray(ids) ? ids : [])
        .map((value) => Number(value))
        .filter((value) => Number.isSafeInteger(value) && value > 0),
    ),
  ];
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
  const values = [
    ...new Set(
      (Array.isArray(ids) ? ids : [])
        .map((value) => Number(value))
        .filter((value) => Number.isSafeInteger(value) && value > 0),
    ),
  ];
  if (!values.length) return { artists: [], albums: [], tracks: [] };
  const conditions = [`track.id IN (${values.map(() => "?").join(",")})`];
  const parameters = [...values];
  if (albumId !== null && albumId !== undefined && String(albumId).trim()) {
    conditions.push("album.id = ?");
    parameters.push(Number(albumId));
  }
  return getScopedLibrary({ source, availableOnly, conditions, parameters });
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
  const mbidValues = normalizeLookupValues(mbids);
  const titleValues = normalizeLookupValues(titles);
  const pathValues = normalizeLookupValues(paths);
  const titleKeyPrefixValues = normalizeLookupValues(titleKeyPrefixes);
  const placeholders = (values: unknown[]) => values.map(() => "?").join(",");
  const sources = [...SOURCES];
  const trackIds = chunked(pathValues).flatMap((chunk) =>
    db
      .prepare<unknown[], Pick<LibraryMediaFilesRow, "track_id">>(
        `SELECT DISTINCT track_id FROM library_media_files
         WHERE source IN (${placeholders(sources)}) AND path IN (${placeholders(chunk)})`,
      )
      .all(...sources, ...chunk)
      .map((row) => row.track_id),
  );
  const clauses = [
    ...chunked(trackIds).map((chunk) => ({
      sql: `track.id IN (${placeholders(chunk)})`,
      chunk: chunk.map(String),
    })),
    ...chunked(mbidValues).map((chunk) => ({
      sql: `track.mbid IN (${placeholders(chunk)})`,
      chunk,
    })),
    ...chunked(titleValues).map((chunk) => ({
      sql: `track.title COLLATE NOCASE IN (${placeholders(chunk)})`,
      chunk,
    })),
    ...(titleKeyPrefixValues.length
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
            chunk: [JSON.stringify(titleKeyPrefixValues)],
          },
        ]
      : []),
  ];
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

const ALBUM_REFERENCE_COLUMNS = [
  "identity_key",
  "mbid",
  "release_group_mbid",
  "CAST(CASE WHEN json_valid(metadata_json) THEN json_extract(metadata_json, '$.id') END AS TEXT)",
];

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
  const sourceClause = mediaSourcePredicate(sourceFilter, "media");
  if (sourceClause.sql) {
    mediaConditions.push(sourceClause.sql);
    parameters.push(...sourceClause.parameters);
  }
  if (availableOnly === true) mediaConditions.push("media.available = 1");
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

export function getLibrary({
  source = null,
  availableOnly = false,
  favoriteKeys = null,
}: LibraryScope & {
  favoriteKeys?: { kind: string; key: string | null | undefined }[] | null;
} = {}) {
  refreshLibraryManagementCache();
  const sourceFilter = normalizeSource(source);
  const cacheKey = `${sourceFilter || "all"}:${availableOnly === true ? "available" : "all"}`;
  const favoriteTargets = Array.isArray(favoriteKeys)
    ? favoriteKeys.filter(
        (target) =>
          target &&
          ["artist", "album", "song"].includes(target.kind) &&
          String(target.key || "").trim(),
      )
    : null;
  if (favoriteTargets && favoriteTargets.length === 0) {
    return { artists: [], albums: [], tracks: [] };
  }
  if (!favoriteTargets) {
    const cached = libraryCache.get(cacheKey);
    if (cached) return cached;
  }
  const conditions: string[] = [];
  const parameters: unknown[] = [];
  const sourceClause = mediaSourcePredicate(sourceFilter, "media");
  if (sourceClause.sql) {
    conditions.push(sourceClause.sql);
    parameters.push(...sourceClause.parameters);
  }
  if (availableOnly === true) conditions.push("media.available = 1");
  if (favoriteTargets) {
    const targetQueries: string[] = [];
    const add = (query: string, kind: string) => {
      const keys = favoriteTargets
        .filter((target) => target.kind === kind)
        .map((target) => String(target.key).trim());
      if (!keys.length) return;
      targetQueries.push(query.replace("?", keys.map(() => "?").join(",")));
      parameters.push(...keys);
    };
    add("SELECT id FROM library_tracks WHERE identity_key IN (?)", "song");
    add(
      "SELECT album_track.track_id FROM library_album_tracks AS album_track " +
        "JOIN library_albums AS album ON album.id = album_track.album_id " +
        "WHERE album.identity_key IN (?)",
      "album",
    );
    add(
      "SELECT album_track.track_id FROM library_album_tracks AS album_track " +
        "JOIN library_albums AS album ON album.id = album_track.album_id " +
        "JOIN library_artists AS artist ON artist.id = album.artist_id " +
        "WHERE artist.identity_key IN (?)",
      "artist",
    );
    if (!targetQueries.length) return { artists: [], albums: [], tracks: [] };
    conditions.push(`track.id IN (${targetQueries.join(" UNION ")})`);
    conditions.push("media.id IS NOT NULL");
  }

  const rows = db
    .prepare<unknown[], LibraryCanonicalRow>(
      `${CANONICAL_SELECT}
    ${CANONICAL_FROM}
    ${conditions.length ? `WHERE ${conditions.join(" AND ")}` : ""}
    ORDER BY artist.sort_name COLLATE NOCASE, artist.name COLLATE NOCASE,
      album.title COLLATE NOCASE, album_track.disc_number, album_track.track_number,
      track.title COLLATE NOCASE, media.path COLLATE NOCASE`,
    )
    .iterate(...parameters);
  const library = buildLibraryFromRows(rows);
  if (!favoriteTargets) libraryCache.set(cacheKey, library);
  return library;
}
