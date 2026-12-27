import type Database from "better-sqlite3";
import { genreKey } from "../../../lib/genreKey.ts";
import type { LibraryEntityGenresRow } from "../../db/rows.ts";

export type SqlPredicate = { sql: string; parameters: unknown[] };

const hasGenreSource = (
  kind: "artists" | "albums" | "tracks",
  idExpr: string,
  source: "catalog" | "file",
) =>
  `EXISTS (SELECT 1 FROM library_entity_genres AS g
    WHERE g.entity_kind = '${kind}' AND g.entity_id = ${idExpr} AND g.source = '${source}')`;

const hasGenreSourceKey = (
  kind: "artists" | "albums" | "tracks",
  idExpr: string,
  source: "catalog" | "file",
  keyExpr: string,
) =>
  `EXISTS (SELECT 1 FROM library_entity_genres AS g
    WHERE g.entity_kind = '${kind}' AND g.entity_id = ${idExpr} AND g.source = '${source}' AND g.genre_key = ${keyExpr})`;

export function effectiveTrackTierCaseSql(
  albumExpr: string,
  artistExpr: string,
  trackExpr: string,
) {
  return `CASE
    WHEN ${hasGenreSource("albums", albumExpr, "catalog")} THEN 1
    WHEN ${hasGenreSource("artists", artistExpr, "catalog")} THEN 2
    WHEN ${hasGenreSource("tracks", trackExpr, "catalog")} THEN 3
    WHEN ${hasGenreSource("albums", albumExpr, "file")} THEN 4
    WHEN ${hasGenreSource("artists", artistExpr, "file")} THEN 5
    ELSE 6
  END`;
}

export function effectiveTrackMatchesGenreKeyExpr(
  albumExpr: string,
  artistExpr: string,
  trackExpr: string,
  keyExpr: string,
) {
  return `CASE
    WHEN ${hasGenreSource("albums", albumExpr, "catalog")} THEN ${hasGenreSourceKey("albums", albumExpr, "catalog", keyExpr)}
    WHEN ${hasGenreSource("artists", artistExpr, "catalog")} THEN ${hasGenreSourceKey("artists", artistExpr, "catalog", keyExpr)}
    WHEN ${hasGenreSource("tracks", trackExpr, "catalog")} THEN ${hasGenreSourceKey("tracks", trackExpr, "catalog", keyExpr)}
    WHEN ${hasGenreSource("albums", albumExpr, "file")} THEN ${hasGenreSourceKey("albums", albumExpr, "file", keyExpr)}
    WHEN ${hasGenreSource("artists", artistExpr, "file")} THEN ${hasGenreSourceKey("artists", artistExpr, "file", keyExpr)}
    ELSE ${hasGenreSourceKey("tracks", trackExpr, "file", keyExpr)}
  END`;
}

const sourceGenreKeysSql = (
  kind: "artists" | "albums" | "tracks",
  idExpr: string,
  source: "catalog" | "file",
) =>
  `(SELECT group_concat(genre_key, '|' ORDER BY rank, genre_key)
    FROM library_entity_genres
    WHERE entity_kind = '${kind}' AND entity_id = ${idExpr} AND source = '${source}')`;

export function effectiveTrackGenreKeysExpr(
  albumExpr: string,
  artistExpr: string,
  trackExpr: string,
) {
  return `CASE
    WHEN ${hasGenreSource("albums", albumExpr, "catalog")} THEN ${sourceGenreKeysSql("albums", albumExpr, "catalog")}
    WHEN ${hasGenreSource("artists", artistExpr, "catalog")} THEN ${sourceGenreKeysSql("artists", artistExpr, "catalog")}
    WHEN ${hasGenreSource("tracks", trackExpr, "catalog")} THEN ${sourceGenreKeysSql("tracks", trackExpr, "catalog")}
    WHEN ${hasGenreSource("albums", albumExpr, "file")} THEN ${sourceGenreKeysSql("albums", albumExpr, "file")}
    WHEN ${hasGenreSource("artists", artistExpr, "file")} THEN ${sourceGenreKeysSql("artists", artistExpr, "file")}
    ELSE ${sourceGenreKeysSql("tracks", trackExpr, "file")}
  END`;
}

export function effectiveTrackGenreJoin(
  albumExpr = "album.id",
  artistExpr = "album.artist_id",
  trackExpr = "track.id",
  alias = "effectiveGenre",
) {
  const tier = effectiveTrackTierCaseSql(albumExpr, artistExpr, trackExpr);
  return `LEFT JOIN library_entity_genres AS ${alias}
    ON ${alias}.entity_kind = (
      CASE ${tier}
        WHEN 1 THEN 'albums'
        WHEN 2 THEN 'artists'
        WHEN 3 THEN 'tracks'
        WHEN 4 THEN 'albums'
        WHEN 5 THEN 'artists'
        ELSE 'tracks'
      END
    )
    AND ${alias}.entity_id = (
      CASE ${tier}
        WHEN 1 THEN ${albumExpr}
        WHEN 2 THEN ${artistExpr}
        WHEN 3 THEN ${trackExpr}
        WHEN 4 THEN ${albumExpr}
        WHEN 5 THEN ${artistExpr}
        ELSE ${trackExpr}
      END
    )
    AND ${alias}.source = (CASE WHEN ${tier} <= 3 THEN 'catalog' ELSE 'file' END)`;
}

export function effectiveTrackMatchesGenrePredicate(
  albumExpr: string,
  artistExpr: string,
  trackExpr: string,
  genre: string,
): SqlPredicate {
  const key = genreKey(genre);
  if (!key) return { sql: "0 = 1", parameters: [] };
  const candidate = `(${albumExpr} IN (SELECT entity_id FROM library_entity_genres WHERE entity_kind = 'albums' AND genre_key = ?)
    OR ${artistExpr} IN (SELECT entity_id FROM library_entity_genres WHERE entity_kind = 'artists' AND genre_key = ?)
    OR ${trackExpr} IN (SELECT entity_id FROM library_entity_genres WHERE entity_kind = 'tracks' AND genre_key = ?))`;
  return {
    sql: `(${candidate} AND ${effectiveTrackMatchesGenreKeyExpr(albumExpr, artistExpr, trackExpr, "?")})`,
    parameters: [key, key, key, key, key, key, key, key, key],
  };
}

export function effectiveAlbumMatchesGenrePredicate(
  albumExpr: string,
  artistExpr: string,
  genre: string,
  trackMediaScope?: { sql: string; parameters: unknown[] } | null,
): SqlPredicate {
  const key = genreKey(genre);
  if (!key) return { sql: "0 = 1", parameters: [] };
  const mediaJoin = trackMediaScope
    ? `AND EXISTS (SELECT 1 FROM library_media_files AS genre_media
        WHERE genre_media.track_id = genre_link.track_id
          AND (genre_media.album_id = genre_link.album_id OR genre_media.album_id IS NULL)
          AND ${trackMediaScope.sql})`
    : "";
  const mediaParams = trackMediaScope ? trackMediaScope.parameters : [];
  const trackFallback = `EXISTS (
    SELECT 1 FROM library_album_tracks AS genre_link
    WHERE genre_link.album_id = ${albumExpr}
      ${mediaJoin}
      AND CASE
        WHEN ${hasGenreSource("tracks", "genre_link.track_id", "catalog")} THEN ${hasGenreSourceKey("tracks", "genre_link.track_id", "catalog", "?")}
        WHEN ${hasGenreSource("albums", albumExpr, "file")} THEN ${hasGenreSourceKey("albums", albumExpr, "file", "?")}
        WHEN ${hasGenreSource("artists", artistExpr, "file")} THEN ${hasGenreSourceKey("artists", artistExpr, "file", "?")}
        ELSE ${hasGenreSourceKey("tracks", "genre_link.track_id", "file", "?")}
      END
  )`;
  const filelessFallback = `(NOT EXISTS (
      SELECT 1 FROM library_album_tracks AS genre_link
      WHERE genre_link.album_id = ${albumExpr} ${mediaJoin}
    ) AND CASE
      WHEN ${hasGenreSource("albums", albumExpr, "file")} THEN ${hasGenreSourceKey("albums", albumExpr, "file", "?")}
      ELSE ${hasGenreSourceKey("artists", artistExpr, "file", "?")}
    END)`;
  const candidate = `(${albumExpr} IN (SELECT entity_id FROM library_entity_genres WHERE entity_kind = 'albums' AND genre_key = ?)
    OR ${artistExpr} IN (SELECT entity_id FROM library_entity_genres WHERE entity_kind = 'artists' AND genre_key = ?)
    OR ${albumExpr} IN (
      SELECT genre_link.album_id FROM library_album_tracks AS genre_link
      JOIN library_entity_genres AS g ON g.entity_kind = 'tracks' AND g.entity_id = genre_link.track_id
      WHERE g.genre_key = ?
    ))`;
  return {
    sql: `(${candidate} AND CASE
      WHEN ${hasGenreSource("albums", albumExpr, "catalog")} THEN ${hasGenreSourceKey("albums", albumExpr, "catalog", "?")}
      WHEN ${hasGenreSource("artists", artistExpr, "catalog")} THEN ${hasGenreSourceKey("artists", artistExpr, "catalog", "?")}
      ELSE (${trackFallback} OR ${filelessFallback})
    END)`,
    parameters: [
      key,
      key,
      key,
      key,
      key,
      ...mediaParams,
      key,
      key,
      key,
      key,
      ...mediaParams,
      key,
      key,
    ],
  };
}

export function effectiveArtistMatchesGenrePredicate(
  artistExpr: string,
  genre: string,
  trackMediaScope?: { sql: string; parameters: unknown[] } | null,
): SqlPredicate {
  const key = genreKey(genre);
  if (!key) return { sql: "0 = 1", parameters: [] };
  const albumPred = effectiveAlbumMatchesGenrePredicate(
    "genre_album.id",
    artistExpr,
    genre,
    trackMediaScope,
  );
  const albumMediaCondition = trackMediaScope
    ? `AND EXISTS (
        SELECT 1 FROM library_album_tracks AS genre_album_track
        JOIN library_media_files AS genre_media
          ON genre_media.track_id = genre_album_track.track_id
          AND (genre_media.album_id = genre_album_track.album_id OR genre_media.album_id IS NULL)
        WHERE genre_album_track.album_id = genre_album.id
          AND ${trackMediaScope.sql}
      )`
    : "";
  const albumMediaParams = trackMediaScope ? trackMediaScope.parameters : [];
  const directFallback = !trackMediaScope
    ? ` OR (NOT EXISTS (SELECT 1 FROM library_albums AS genre_album WHERE genre_album.artist_id = ${artistExpr})
        AND EXISTS (SELECT 1 FROM library_entity_genres AS g WHERE g.entity_kind = 'artists' AND g.entity_id = ${artistExpr} AND g.genre_key = ?))`
    : "";
  return {
    sql: `(EXISTS (
      SELECT 1 FROM library_albums AS genre_album
      WHERE genre_album.artist_id = ${artistExpr}
        ${albumMediaCondition}
        AND ${albumPred.sql}
    )${directFallback})`,
    parameters: [...albumMediaParams, ...albumPred.parameters, ...(!trackMediaScope ? [key] : [])],
  };
}

export function effectivePlayableGenresCteSql(
  mediaWhereSql: string,
  { requireAlbum = false }: { requireAlbum?: boolean } = {},
) {
  const joinKind = requireAlbum ? "JOIN" : "LEFT JOIN";
  return `WITH eligible_media AS MATERIALIZED (
    SELECT track_id, album_id
    FROM library_media_files
    WHERE ${mediaWhereSql}
  ),
  eligible_pairs AS MATERIALIZED (
    SELECT DISTINCT
      album.id AS album_id,
      album.artist_id AS artist_id,
      media.track_id AS track_id
    FROM eligible_media AS media
    ${joinKind} library_album_tracks AS album_track
      ON album_track.track_id = media.track_id
      AND (media.album_id = album_track.album_id OR media.album_id IS NULL)
    ${joinKind} library_albums AS album ON album.id = album_track.album_id
  ),
  tiered_pairs AS MATERIALIZED (
    SELECT
      p.album_id,
      p.artist_id,
      p.track_id,
      ${effectiveTrackTierCaseSql("p.album_id", "p.artist_id", "p.track_id")} AS tier
    FROM eligible_pairs AS p
  ),
  effective_genres AS (
    SELECT p.album_id, p.artist_id, p.track_id, g.genre_key
    FROM tiered_pairs AS p
    JOIN library_entity_genres AS g
      ON g.entity_kind = 'albums' AND g.entity_id = p.album_id AND g.source = 'catalog'
    WHERE p.tier = 1
    UNION ALL
    SELECT p.album_id, p.artist_id, p.track_id, g.genre_key
    FROM tiered_pairs AS p
    JOIN library_entity_genres AS g
      ON g.entity_kind = 'artists' AND g.entity_id = p.artist_id AND g.source = 'catalog'
    WHERE p.tier = 2
    UNION ALL
    SELECT p.album_id, p.artist_id, p.track_id, g.genre_key
    FROM tiered_pairs AS p
    JOIN library_entity_genres AS g
      ON g.entity_kind = 'tracks' AND g.entity_id = p.track_id AND g.source = 'catalog'
    WHERE p.tier = 3
    UNION ALL
    SELECT p.album_id, p.artist_id, p.track_id, g.genre_key
    FROM tiered_pairs AS p
    JOIN library_entity_genres AS g
      ON g.entity_kind = 'albums' AND g.entity_id = p.album_id AND g.source = 'file'
    WHERE p.tier = 4
    UNION ALL
    SELECT p.album_id, p.artist_id, p.track_id, g.genre_key
    FROM tiered_pairs AS p
    JOIN library_entity_genres AS g
      ON g.entity_kind = 'artists' AND g.entity_id = p.artist_id AND g.source = 'file'
    WHERE p.tier = 5
    UNION ALL
    SELECT p.album_id, p.artist_id, p.track_id, g.genre_key
    FROM tiered_pairs AS p
    JOIN library_entity_genres AS g
      ON g.entity_kind = 'tracks' AND g.entity_id = p.track_id AND g.source = 'file'
    WHERE p.tier = 6
  )`;
}

export type IndexedEntityGenres = {
  catalog: string[];
  file: string[];
};

export const indexedGenresSelectSql = (
  kind: "artists" | "albums" | "tracks",
  idExpr: string,
  source: "catalog" | "file",
) =>
  `(SELECT group_concat(name, char(31) ORDER BY rank, name)
    FROM library_entity_genres
    WHERE entity_kind = '${kind}' AND entity_id = ${idExpr} AND source = '${source}')`;

export const parseIndexedGenresColumn = (value: string | null | undefined): string[] =>
  value ? value.split("\u001f").filter(Boolean) : [];

export const toIndexedEntityGenres = (
  catalog: string | null | undefined,
  file: string | null | undefined,
): IndexedEntityGenres => ({
  catalog: parseIndexedGenresColumn(catalog),
  file: parseIndexedGenresColumn(file),
});

const firstNonEmpty = (lists: readonly (string[] | undefined)[]) =>
  lists.find((list) => list && list.length > 0) ?? [];

export function resolveEffectiveTrackGenresFromIndexed(
  album: IndexedEntityGenres | null | undefined,
  artist: IndexedEntityGenres | null | undefined,
  track: IndexedEntityGenres | null | undefined,
): string[] {
  return firstNonEmpty([
    album?.catalog,
    artist?.catalog,
    track?.catalog,
    album?.file,
    artist?.file,
    track?.file,
  ]);
}

export function resolveEffectiveAlbumGenresFromIndexed(
  album: IndexedEntityGenres | null | undefined,
  artist: IndexedEntityGenres | null | undefined,
  tracks: readonly (IndexedEntityGenres | null | undefined)[],
): string[] {
  if (album?.catalog.length) return album.catalog;
  if (artist?.catalog.length) return artist.catalog;
  const out: string[] = [];
  const seen = new Set<string>();
  const append = (list: readonly string[] | undefined) => {
    for (const name of list ?? []) {
      const key = genreKey(name);
      if (!key || seen.has(key)) continue;
      seen.add(key);
      out.push(name);
    }
  };
  for (const track of tracks) {
    append(resolveEffectiveTrackGenresFromIndexed(album, artist, track));
  }
  if (out.length) return out;
  append(album?.file);
  if (out.length) return out;
  append(artist?.file);
  return out;
}

export type DirectEntityGenreMap = {
  catalog: Map<number, string[]>;
  file: Map<number, string[]>;
};

const SQL_CHUNK = 500;

export function loadDirectEntityGenres(
  db: Database.Database,
  kind: "artists" | "albums" | "tracks",
  ids: Iterable<number>,
): DirectEntityGenreMap {
  const catalog = new Map<number, string[]>();
  const file = new Map<number, string[]>();
  const unique = [...new Set([...ids].filter((id) => Number.isSafeInteger(id) && id > 0))];
  for (let start = 0; start < unique.length; start += SQL_CHUNK) {
    const chunk = unique.slice(start, start + SQL_CHUNK);
    const rows = db
      .prepare<(string | number)[], Pick<LibraryEntityGenresRow, "entity_id" | "name" | "source">>(
        `SELECT entity_id, name, source FROM library_entity_genres
         WHERE entity_kind = ? AND entity_id IN (${chunk.map(() => "?").join(",")})
         ORDER BY entity_id, source, rank, name`,
      )
      .all(kind, ...chunk);
    for (const row of rows) {
      const target = row.source === "catalog" ? catalog : file;
      const list = target.get(row.entity_id);
      if (list) list.push(row.name);
      else target.set(row.entity_id, [row.name]);
    }
  }
  return { catalog, file };
}

export type DirectGenresBundle = {
  artists: DirectEntityGenreMap;
  albums: DirectEntityGenreMap;
  tracks: DirectEntityGenreMap;
};

const uniquePositiveIds = (ids: Iterable<number>) => [
  ...new Set([...ids].filter((id) => Number.isSafeInteger(id) && id > 0)),
];

const emptyDirectGenreMap = (): DirectEntityGenreMap => ({
  catalog: new Map<number, string[]>(),
  file: new Map<number, string[]>(),
});

const appendDirectGenreRow = (
  bundle: DirectGenresBundle,
  row: Pick<LibraryEntityGenresRow, "entity_kind" | "entity_id" | "name" | "source">,
) => {
  let group = bundle.tracks;
  if (row.entity_kind === "artists") group = bundle.artists;
  else if (row.entity_kind === "albums") group = bundle.albums;
  const target = row.source === "catalog" ? group.catalog : group.file;
  const list = target.get(row.entity_id);
  if (list) list.push(row.name);
  else target.set(row.entity_id, [row.name]);
};

type DirectGenreRow = Pick<
  LibraryEntityGenresRow,
  "entity_kind" | "entity_id" | "name" | "source" | "rank"
>;
const directGenreStmts = new WeakMap<
  Database.Database,
  Map<string, Database.Statement<string[], DirectGenreRow>>
>();

function getDirectGenreStmt(db: Database.Database, sql: string) {
  let cache = directGenreStmts.get(db);
  if (!cache) {
    cache = new Map<string, Database.Statement<string[], DirectGenreRow>>();
    directGenreStmts.set(db, cache);
  }
  let stmt = cache.get(sql);
  if (!stmt) {
    stmt = db.prepare<string[], DirectGenreRow>(sql);
    cache.set(sql, stmt);
  }
  return stmt;
}

export function loadDirectGenresBatch(
  db: Database.Database,
  {
    artistIds = [],
    albumIds = [],
    trackIds = [],
  }: {
    artistIds?: Iterable<number>;
    albumIds?: Iterable<number>;
    trackIds?: Iterable<number>;
  },
): DirectGenresBundle {
  const bundle: DirectGenresBundle = {
    artists: emptyDirectGenreMap(),
    albums: emptyDirectGenreMap(),
    tracks: emptyDirectGenreMap(),
  };
  const parts: readonly (readonly [string, number[]])[] = [
    ["artists", uniquePositiveIds(artistIds)],
    ["albums", uniquePositiveIds(albumIds)],
    ["tracks", uniquePositiveIds(trackIds)],
  ];
  const branches: string[] = [];
  const params: string[] = [];
  for (const [kind, ids] of parts) {
    if (!ids.length) continue;
    branches.push(
      `SELECT entity_kind, entity_id, name, source, rank FROM library_entity_genres
       WHERE entity_kind = '${kind}' AND entity_id IN (SELECT value FROM json_each(?))`,
    );
    params.push(JSON.stringify(ids));
  }
  if (!branches.length) return bundle;
  const rows = getDirectGenreStmt(
    db,
    `SELECT entity_kind, entity_id, name, source, rank FROM (${branches.join(" UNION ALL ")})
     ORDER BY entity_kind, entity_id, source, rank, name`,
  ).all(...params);
  for (const row of rows) appendDirectGenreRow(bundle, row);
  return bundle;
}

const directEntityEntry = (
  map: DirectEntityGenreMap,
  id: number | null | undefined,
): IndexedEntityGenres | null => {
  if (!id) return null;
  const catalog = map.catalog.get(id) ?? [];
  const file = map.file.get(id) ?? [];
  return catalog.length || file.length ? { catalog, file } : null;
};

export function resolveEffectiveTrackGenres(
  albumId: number | null | undefined,
  artistId: number | null | undefined,
  trackId: number | null | undefined,
  direct: {
    albums: DirectEntityGenreMap;
    artists: DirectEntityGenreMap;
    tracks: DirectEntityGenreMap;
  },
): string[] {
  return resolveEffectiveTrackGenresFromIndexed(
    directEntityEntry(direct.albums, albumId),
    directEntityEntry(direct.artists, artistId),
    directEntityEntry(direct.tracks, trackId),
  );
}

export function resolveEffectiveAlbumGenres(
  albumId: number,
  artistId: number | null | undefined,
  trackIds: readonly number[],
  direct: {
    albums: DirectEntityGenreMap;
    artists: DirectEntityGenreMap;
    tracks: DirectEntityGenreMap;
  },
): string[] {
  return resolveEffectiveAlbumGenresFromIndexed(
    directEntityEntry(direct.albums, albumId),
    directEntityEntry(direct.artists, artistId),
    trackIds.map((trackId) => directEntityEntry(direct.tracks, trackId)),
  );
}
