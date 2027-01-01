import { db, getLibraryRevision } from "../../config/db-sqlite.ts";
import { ensureLibraryRollups, ROLLUPS_BUSY } from "../../config/library-rollups.ts";
import { selectCanonicalFile } from "../canonicalFileSelector.ts";
import { readLibraryMetadata } from "../libraryMetadata.ts";
import { parseLibrarySearch, searchKindMatch, type LibrarySearch } from "../librarySearchIndex.ts";
import { MATCH, matchQuality } from "../../../lib/searchText.ts";
import { getManagementMap } from "../libraryManagementStore.ts";
import type {
  LibraryAlbumsRow,
  LibraryArtistsRow,
  LibraryMediaFilesRow,
  LibraryTracksRow,
} from "../../db/rows.ts";
import {
  albumMediaCondition,
  appendMediaScope,
  createStatementCache,
  LIBRARY_VIEW,
  mediaSourcePredicate,
  normalizePositiveIds,
  normalizeSource,
  orderByIds,
  parseSources,
  registerLibraryQueryCache,
  type LibraryAlbumTrackArtist,
  type LibraryAvailability,
  type LibraryCollection,
  type LibraryRowArtist,
  type LibraryScope,
} from "./core.ts";
import {
  albumGenrePredicate,
  likeFilter,
  pageLimit,
  pageMediaExists,
  pageOffset,
  recentMediaOrder,
  text,
  TRACK_PLAY_COUNT,
  trackGenrePredicate,
  visibleAlbum,
  type LibraryArtistAggregateRow,
  type LibraryArtistPageRow,
} from "./pageSql.ts";
import {
  indexedGenresSelectSql,
  resolveEffectiveAlbumGenresFromIndexed,
  toIndexedEntityGenres,
  type IndexedEntityGenres,
} from "./effectiveGenres.ts";
import { getLibraryForAlbumIds, getLibraryForTrackIds } from "./scoped.ts";

function artistAlbumFilterClause(sourceFilter: string | null, availableOnly: LibraryAvailability) {
  const shownAlbums = availableOnly === LIBRARY_VIEW ? visibleAlbum(sourceFilter) : null;
  const filterAlbums = !shownAlbums && (Boolean(sourceFilter) || availableOnly === true);
  const albumSourceClause = filterAlbums ? mediaSourcePredicate(sourceFilter, "media") : null;
  const albumFilter = filterAlbums
    ? `AND EXISTS (
        SELECT 1
        FROM library_album_tracks AS album_track
        JOIN library_media_files AS media
          ON media.track_id = album_track.track_id
          AND ${albumMediaCondition("media", "album_track")}
        WHERE album_track.album_id = album.id
          ${albumSourceClause?.sql ? `AND ${albumSourceClause.sql}` : ""}
          ${availableOnly === true ? "AND media.available = 1" : ""}
      )`
    : "";
  return {
    shownAlbums,
    albumJoin: filterAlbums ? "JOIN" : "LEFT JOIN",
    albumFilter,
    albumSourceParams: albumSourceClause?.parameters ?? [],
  };
}

type RollupArtistStatsRow = {
  artist_id: LibraryArtistsRow["id"];
  artist_identity_key: LibraryArtistsRow["identity_key"];
  artist_mbid: LibraryArtistsRow["mbid"];
  artist_name: LibraryArtistsRow["name"];
  artist_sort_name: LibraryArtistsRow["sort_name"];
  artist_metadata_json: LibraryArtistsRow["metadata_json"];
  artist_catalog_genres: string | null;
  artist_file_genres: string | null;
  album_count: number;
  tracked_album_count: number;
  available_album_count: number;
  track_count: number;
  visible_track_count: number;
  available_track_count: number;
  size_on_disk: number;
  visible_size_on_disk: number;
  all_size_on_disk: number;
  sources: string | null;
  visible_sources: string | null;
  available_sources: string | null;
  friend_library_ids: string | null;
  available: number;
};

const rollupArtistStatsStmt = db.prepare<[string], RollupArtistStatsRow>(
  `SELECT
     artist.id AS artist_id,
     artist.identity_key AS artist_identity_key,
     artist.mbid AS artist_mbid,
     artist.name AS artist_name,
     artist.sort_name AS artist_sort_name,
     artist.metadata_json AS artist_metadata_json,
     stats.catalog_genres AS artist_catalog_genres,
     stats.file_genres AS artist_file_genres,
     COALESCE(stats.album_count, 0) AS album_count,
     COALESCE(stats.tracked_album_count, 0) AS tracked_album_count,
     COALESCE(stats.available_album_count, 0) AS available_album_count,
     COALESCE(stats.track_count, 0) AS track_count,
     COALESCE(stats.visible_track_count, 0) AS visible_track_count,
     COALESCE(stats.available_track_count, 0) AS available_track_count,
     COALESCE(stats.size_on_disk, 0) AS size_on_disk,
     COALESCE(stats.visible_size_on_disk, 0) AS visible_size_on_disk,
     COALESCE(stats.all_size_on_disk, 0) AS all_size_on_disk,
     stats.sources AS sources,
     stats.visible_sources AS visible_sources,
     stats.available_sources AS available_sources,
     stats.friend_library_ids AS friend_library_ids,
     COALESCE(stats.available, 0) AS available
   FROM json_each(?) AS wanted
   JOIN library_artists AS artist ON artist.id = wanted.value
   LEFT JOIN library_artist_stats AS stats ON stats.artist_id = artist.id`,
);

const mapArtistPageRow = (
  row: LibraryArtistPageRow,
  albumCount: number,
  availableOnly: LibraryAvailability,
  artistManagement: ReturnType<typeof getManagementMap>,
) => {
  const metadata = readLibraryMetadata(row.artist_metadata_json);
  return {
    id: row.artist_id,
    identityKey: row.artist_identity_key,
    mbid: row.artist_mbid,
    name: row.artist_name,
    sortName: row.artist_sort_name,
    metadata,
    albumIds: [] as number[],
    albumCount: Number(albumCount || 0),
    managed: artistManagement.has(row.artist_id),
    monitorMode: artistManagement.get(row.artist_id)?.monitorMode ?? null,
    sources: [] as string[],
    source: null as string | null,
    monitored: metadata?.monitored === true,
    available: availableOnly === true,
    indexedGenres: toIndexedEntityGenres(row.artist_catalog_genres, row.artist_file_genres),
  };
};

const mapArtistAggregateRow = (
  row: LibraryArtistAggregateRow,
  artistManagement: ReturnType<typeof getManagementMap>,
) => {
  const metadata = readLibraryMetadata(row.artist_metadata_json);
  const sources = parseSources(row.sources);
  const friendLibraryIds = parseSources(row.friend_library_ids ?? null);
  return {
    id: row.artist_id,
    identityKey: row.artist_identity_key,
    mbid: row.artist_mbid,
    name: row.artist_name,
    sortName: row.artist_sort_name,
    metadata,
    albumIds: [] as number[],
    albumCount: Number(row.album_count || 0),
    trackCount: Number(row.track_count || 0),
    sizeOnDisk: Number(row.size_on_disk || 0),
    managed: artistManagement.has(row.artist_id),
    monitorMode: artistManagement.get(row.artist_id)?.monitorMode ?? null,
    sources,
    source: sources.length === 1 ? (sources[0] ?? null) : null,
    ...(friendLibraryIds.length && { friendLibraryIds }),
    monitored: metadata?.monitored === true,
    available: Boolean(row.available),
    indexedGenres: toIndexedEntityGenres(row.artist_catalog_genres, row.artist_file_genres),
  };
};

function queryArtistPageWithoutStats(
  ids: number[],
  sourceFilter: string | null,
  availableOnly: LibraryAvailability,
  artistManagement: ReturnType<typeof getManagementMap>,
) {
  if (sourceFilter === null) {
    const useAvail = availableOnly === true || availableOnly === LIBRARY_VIEW;
    const artists = rollupArtistStatsStmt
      .all(JSON.stringify(ids))
      .filter((row) => availableOnly !== true || Boolean(row.available))
      .map((row) =>
        mapArtistPageRow(
          row,
          useAvail ? row.available_album_count : row.album_count,
          availableOnly,
          artistManagement,
        ),
      );
    return { artists: orderByIds(ids, artists), albums: [], tracks: [] };
  }
  const { shownAlbums, albumJoin, albumFilter, albumSourceParams } = artistAlbumFilterClause(
    sourceFilter,
    availableOnly,
  );
  const rows = db
    .prepare<unknown[], LibraryArtistPageRow>(
      `SELECT
       artist.id AS artist_id,
       artist.identity_key AS artist_identity_key,
       artist.mbid AS artist_mbid,
       artist.name AS artist_name,
       artist.sort_name AS artist_sort_name,
       artist.metadata_json AS artist_metadata_json,
       ${indexedGenresSelectSql("artists", "artist.id", "catalog")} AS artist_catalog_genres,
       ${indexedGenresSelectSql("artists", "artist.id", "file")} AS artist_file_genres,
       COUNT(DISTINCT album.id) AS album_count
     FROM library_artists AS artist
     ${albumJoin} library_albums AS album ON album.artist_id = artist.id
       ${shownAlbums ? `AND ${shownAlbums.sql}` : ""}
     WHERE artist.id IN (${ids.map(() => "?").join(",")})
       ${albumFilter}
     GROUP BY artist.id`,
    )
    .all(...(shownAlbums?.parameters ?? []), ...ids, ...albumSourceParams);
  const artists = rows.map((row) =>
    mapArtistPageRow(row, row.album_count, availableOnly, artistManagement),
  );
  return { artists: orderByIds(ids, artists), albums: [], tracks: [] };
}

function toAggregateRowFromRollup(
  row: RollupArtistStatsRow,
  availableOnly: LibraryAvailability,
): LibraryArtistAggregateRow {
  if (availableOnly === LIBRARY_VIEW) {
    return {
      ...row,
      album_count: row.available_album_count,
      track_count: row.visible_track_count,
      size_on_disk: row.visible_size_on_disk,
      sources: row.visible_sources,
    };
  }
  if (availableOnly === true) {
    return {
      ...row,
      album_count: row.available_album_count,
      track_count: row.available_track_count,
      sources: row.available_sources,
    };
  }
  return {
    ...row,
    album_count: row.tracked_album_count,
    size_on_disk: row.all_size_on_disk,
  };
}

const includeRollupArtistWithStats = (
  row: RollupArtistStatsRow,
  availableOnly: LibraryAvailability,
) => {
  if (availableOnly === true) return Boolean(row.available);
  if (availableOnly === false) return row.track_count > 0;
  return true;
};

function queryArtistPageWithStats(
  ids: number[],
  sourceFilter: string | null,
  availableOnly: LibraryAvailability,
  artistManagement: ReturnType<typeof getManagementMap>,
) {
  if (sourceFilter === null) {
    const artists = rollupArtistStatsStmt
      .all(JSON.stringify(ids))
      .filter((row) => includeRollupArtistWithStats(row, availableOnly))
      .map((row) =>
        mapArtistAggregateRow(toAggregateRowFromRollup(row, availableOnly), artistManagement),
      );
    return { artists: orderByIds(ids, artists), albums: [], tracks: [] };
  }
  const shownAlbums = availableOnly === LIBRARY_VIEW ? visibleAlbum(sourceFilter) : null;
  const aggregateParameters: unknown[] = [...(shownAlbums?.parameters ?? [])];
  const mediaConditions = [
    "media.track_id = album_track.track_id",
    albumMediaCondition("media", "album_track"),
  ];
  appendMediaScope(mediaConditions, aggregateParameters, sourceFilter, availableOnly);
  const mediaJoin = sourceFilter || availableOnly === true ? "JOIN" : "LEFT JOIN";
  aggregateParameters.push(...ids);
  const albumJoin = shownAlbums
    ? `LEFT JOIN library_albums AS album ON album.artist_id = artist.id AND ${shownAlbums.sql}
     LEFT JOIN library_album_tracks AS album_track ON album_track.album_id = album.id`
    : `JOIN library_albums AS album ON album.artist_id = artist.id
     JOIN library_album_tracks AS album_track ON album_track.album_id = album.id`;
  const rows = db
    .prepare<unknown[], LibraryArtistAggregateRow>(
      `WITH stats AS MATERIALIZED (
       SELECT
         artist.id AS artist_id,
         COUNT(DISTINCT album_track.album_id) AS album_count,
         COUNT(DISTINCT album_track.track_id) AS track_count,
         COALESCE(SUM(CASE WHEN media.source != 'friend' THEN media.size ELSE 0 END), 0) AS size_on_disk,
         GROUP_CONCAT(DISTINCT media.source) AS sources,
         GROUP_CONCAT(DISTINCT CASE WHEN media.available = 1 THEN media.friend_library_id END) AS friend_library_ids,
         MAX(media.available) AS available
       FROM library_artists AS artist
       ${albumJoin}
       ${mediaJoin} library_media_files AS media ON ${mediaConditions.join(" AND ")}
       WHERE artist.id IN (${ids.map(() => "?").join(",")})
       GROUP BY artist.id
     )
     SELECT
       artist.id AS artist_id,
       artist.identity_key AS artist_identity_key,
       artist.mbid AS artist_mbid,
       artist.name AS artist_name,
       artist.sort_name AS artist_sort_name,
       artist.metadata_json AS artist_metadata_json,
       ${indexedGenresSelectSql("artists", "artist.id", "catalog")} AS artist_catalog_genres,
       ${indexedGenresSelectSql("artists", "artist.id", "file")} AS artist_file_genres,
       stats.album_count,
       stats.track_count,
       stats.size_on_disk,
       stats.sources,
       stats.friend_library_ids,
       stats.available
     FROM stats
     JOIN library_artists AS artist ON artist.id = stats.artist_id`,
    )
    .all(...aggregateParameters);
  const artists = rows.map((row) => mapArtistAggregateRow(row, artistManagement));
  return { artists: orderByIds(ids, artists), albums: [], tracks: [] };
}

function queryArtistPageIds(
  sourceFilter: string | null,
  availableOnly: LibraryAvailability,
  query: string | undefined,
  rawLimit: number | string | null | undefined,
  offset: number | string | undefined,
) {
  const normalizedQuery = text(query).toLocaleLowerCase();
  const boundedLimit = rawLimit == null || rawLimit === "" ? null : pageLimit(rawLimit);
  const pageSql = boundedLimit === null ? "" : "LIMIT ? OFFSET ?";
  const pageParams = boundedLimit === null ? [] : [boundedLimit, pageOffset(offset ?? 0)];
  const media = pageMediaExists("artists", sourceFilter, availableOnly);
  const conditions = [media.sql];
  const parameters = [...media.parameters];
  if (normalizedQuery) {
    const filter = likeFilter(["artist.name"], normalizedQuery);
    conditions.push(filter.sql);
    parameters.push(...filter.parameters);
  }
  return db
    .prepare<unknown[], { id: number }>(
      `SELECT artist.id
     FROM library_artists AS artist
     WHERE ${conditions.join(" AND ")}
     ORDER BY coalesce(artist.sort_name, artist.name) COLLATE NOCASE, artist.name COLLATE NOCASE, artist.id
     ${pageSql}`,
    )
    .all(...parameters, ...pageParams)
    .map((row) => row.id);
}

const artistPageCache = registerLibraryQueryCache(
  new Map<string, ReturnType<typeof queryArtistPageWithoutStats>>(),
);
let artistPageVersion: number | undefined;

type ArtistPageOptions = LibraryScope & {
  query?: string;
  offset?: number | string;
  limit?: number | string | null;
  includeStats?: boolean;
  artistIds?: unknown[] | null;
  ensureRollups?: boolean;
};

const isUnboundedArtistPageOptions = (options: ArtistPageOptions) =>
  !Array.isArray(options.artistIds) &&
  !text(options.query) &&
  !options.includeStats &&
  (options.limit == null || options.limit === "") &&
  !pageOffset(options.offset ?? 0);

function artistPageCacheKey(
  options: ArtistPageOptions,
  sourceFilter: string | null,
  availableOnly: LibraryAvailability,
  knownRevision: number,
) {
  if (
    db.inTransaction ||
    knownRevision === ROLLUPS_BUSY ||
    !isUnboundedArtistPageOptions(options)
  ) {
    return null;
  }
  const version = knownRevision >= 0 ? knownRevision : getLibraryRevision();
  if (version !== artistPageVersion) {
    artistPageCache.clear();
    artistPageVersion = version;
  }
  return `${sourceFilter ?? "all"}:${String(availableOnly)}`;
}

export function getLibraryArtistPage(options: ArtistPageOptions = {}) {
  const revision = options.ensureRollups === false ? -1 : ensureLibraryRollups(db);
  const sourceFilter = normalizeSource(options.source ?? null);
  const availableOnly = options.availableOnly ?? false;
  const cacheKey = artistPageCacheKey(options, sourceFilter, availableOnly, revision);
  if (cacheKey) {
    const cached = artistPageCache.get(cacheKey);
    if (cached) return cached;
  }
  const artistManagement = getManagementMap("artist");
  const ids = Array.isArray(options.artistIds)
    ? normalizePositiveIds(options.artistIds)
    : queryArtistPageIds(sourceFilter, availableOnly, options.query, options.limit, options.offset);
  if (!ids.length) return { artists: [], albums: [], tracks: [] };
  if (options.includeStats) {
    return queryArtistPageWithStats(ids, sourceFilter, availableOnly, artistManagement);
  }
  const result = queryArtistPageWithoutStats(ids, sourceFilter, availableOnly, artistManagement);
  if (cacheKey) {
    if (artistPageCache.size >= 8) artistPageCache.clear();
    artistPageCache.set(cacheKey, result);
  }
  return result;
}

const hasAvailableAlbumlessMediaStmt = db.prepare<[], { found: number }>(
  "SELECT 1 AS found FROM library_media_files WHERE album_id IS NULL AND available = 1 LIMIT 1",
);

const albumTitlesByIdsStmt = db.prepare<[string], Pick<LibraryAlbumsRow, "id" | "title">>(
  "SELECT id, title FROM library_albums WHERE id IN (SELECT value FROM json_each(?))",
);

const asciiLower = (value: string) => value.replace(/[A-Z]/g, (ch) => ch.toLowerCase());

function compareSqliteNoCase(left: string, right: string) {
  if (left === right) return 0;
  return Buffer.compare(Buffer.from(asciiLower(left)), Buffer.from(asciiLower(right)));
}

const ALBUM_SUMMARY_HEADER_SELECT = `
  SELECT album.id, album.identity_key, album.mbid, album.release_group_mbid, album.artist_id,
         album.title, album.album_artist, album.release_date, album.created_at, album.metadata_json,
         stats.catalog_genres AS album_catalog_genres,
         stats.file_genres AS album_file_genres,
         COALESCE(stats.available, 0) AS stats_available,
         COALESCE(stats.available_track_count, 0) AS stats_available_track_count,
         COALESCE(stats.duration_sec, 0) AS stats_duration_sec,
         artist.identity_key AS artist_identity_key, artist.mbid AS artist_mbid,
         artist.name AS artist_name, artist.metadata_json AS artist_metadata_json,
         artist_stats.catalog_genres AS artist_catalog_genres,
         artist_stats.file_genres AS artist_file_genres
  FROM library_albums AS album
  JOIN library_artists AS artist ON artist.id = album.artist_id
  LEFT JOIN library_album_stats AS stats ON stats.album_id = album.id
  LEFT JOIN library_artist_stats AS artist_stats ON artist_stats.artist_id = artist.id`;

type AlbumSummaryHeaderRow = Pick<
  LibraryAlbumsRow,
  | "id"
  | "identity_key"
  | "mbid"
  | "release_group_mbid"
  | "artist_id"
  | "title"
  | "album_artist"
  | "release_date"
  | "created_at"
  | "metadata_json"
> & {
  album_catalog_genres: string | null;
  album_file_genres: string | null;
  stats_available: number;
  stats_available_track_count: number;
  stats_duration_sec: number;
  artist_identity_key: LibraryArtistsRow["identity_key"];
  artist_mbid: LibraryArtistsRow["mbid"];
  artist_name: LibraryArtistsRow["name"];
  artist_metadata_json: LibraryArtistsRow["metadata_json"];
  artist_catalog_genres: string | null;
  artist_file_genres: string | null;
};

const albumSummaryHeaderStmt = db.prepare<[string], AlbumSummaryHeaderRow>(
  `${ALBUM_SUMMARY_HEADER_SELECT}
   WHERE album.id IN (SELECT value FROM json_each(?))`,
);

const albumSummaryHeaderByKeysStmt = db.prepare<[string], AlbumSummaryHeaderRow>(
  `${ALBUM_SUMMARY_HEADER_SELECT}
   WHERE album.identity_key IN (SELECT value FROM json_each(?))`,
);

type AlbumSummaryTrackMediaRow = {
  album_id: number;
  track_id: number;
  disc_number: number | null;
  track_number: number | null;
  track_title: LibraryTracksRow["title"];
  track_catalog_genres: string | null;
  track_file_genres: string | null;
  media_album_id: LibraryMediaFilesRow["album_id"];
  media_source: LibraryMediaFilesRow["source"];
  media_path: LibraryMediaFilesRow["path"];
  media_duration_ms: LibraryMediaFilesRow["duration_ms"];
  media_available: LibraryMediaFilesRow["available"];
};

export type LibraryAlbumSummary = {
  id: number;
  identityKey: string;
  mbid: string | null;
  releaseGroupMbid: string | null;
  artistId: number;
  title: string;
  albumArtist: string | null;
  releaseDate: string | null;
  createdAt: number;
  metadata: Record<string, unknown> | null;
  artist: {
    id: number;
    identityKey: string;
    mbid: string | null;
    name: string;
    metadata: Record<string, unknown> | null;
  };
  songCount: number;
  durationSec: number;
  genres: string[];
};

function sortNewestAlbumEntries(
  entries: { albumId: number; createdAt: number }[],
  offset: number,
  needed: number,
) {
  const tiedIds: number[] = [];
  for (let i = 0; i < entries.length; i += 1) {
    const curr = entries[i];
    if (!curr) continue;
    const prev = entries[i - 1];
    const next = entries[i + 1];
    if (prev?.createdAt === curr.createdAt || next?.createdAt === curr.createdAt) {
      tiedIds.push(curr.albumId);
    }
  }
  const titleById = tiedIds.length
    ? new Map(albumTitlesByIdsStmt.all(JSON.stringify(tiedIds)).map((row) => [row.id, row.title]))
    : null;
  entries.sort(
    (left, right) =>
      right.createdAt - left.createdAt ||
      (titleById
        ? compareSqliteNoCase(titleById.get(left.albumId) ?? "", titleById.get(right.albumId) ?? "")
        : 0) ||
      left.albumId - right.albumId,
  );
  return entries.slice(offset, needed).map((entry) => entry.albumId);
}

function queryNewestAvailableAlbumIds(
  sourceFilter: string | null,
  offset: number,
  limit: number,
): number[] | null {
  const needed = offset + limit;
  if (needed > 1000) return null;
  if (hasAvailableAlbumlessMediaStmt.get()?.found) return null;
  const conditions = ["album_id IS NOT NULL"];
  const parameters: unknown[] = [];
  appendMediaScope(conditions, parameters, sourceFilter, true, "library_media_files");
  const rows = db
    .prepare<unknown[], { album_id: number; created_at: number }>(
      `SELECT album_id, created_at
       FROM library_media_files INDEXED BY idx_library_media_files_created_album
       WHERE ${conditions.join(" AND ")}
       ORDER BY created_at DESC`,
    )
    .iterate(...parameters);

  const entries: { albumId: number; createdAt: number }[] = [];
  const seen = new Set<number>();
  let cutoffCreatedAt: number | null = null;
  for (const row of rows) {
    if (cutoffCreatedAt !== null && row.created_at < cutoffCreatedAt) break;
    if (seen.has(row.album_id)) continue;
    seen.add(row.album_id);
    entries.push({ albumId: row.album_id, createdAt: row.created_at });
    if (entries.length === needed) cutoffCreatedAt = row.created_at;
  }
  return sortNewestAlbumEntries(entries, offset, needed);
}

function parseYearRange(
  fromYear: string | number | null | undefined,
  toYear: string | number | null | undefined,
) {
  const from = Number.parseInt(String(fromYear), 10);
  const to = Number.parseInt(String(toYear), 10);
  const bothValid = Number.isFinite(from) && Number.isFinite(to);
  return {
    lower: bothValid ? Math.min(from, to) : from,
    upper: bothValid ? Math.max(from, to) : to,
    descending: bothValid && from > to,
  };
}

function appendYearRangeFilter(
  conditions: string[],
  parameters: unknown[],
  range: ReturnType<typeof parseYearRange>,
) {
  if (Number.isFinite(range.lower)) {
    conditions.push("CAST(substr(COALESCE(album.release_date, ''), 1, 4) AS INTEGER) >= ?");
    parameters.push(range.lower);
  }
  if (Number.isFinite(range.upper)) {
    conditions.push("CAST(substr(COALESCE(album.release_date, ''), 1, 4) AS INTEGER) <= ?");
    parameters.push(range.upper);
  }
}

function albumPageOrderBy(
  type: string,
  sourceFilter: string | null,
  availableOnly: LibraryAvailability,
  descendingYears: boolean,
) {
  if (type === "random") return "random()";
  if (type === "newest")
    return `${recentMediaOrder("albums", sourceFilter, availableOnly, "asc")}, album.id`;
  if (type === "alphabeticalByArtist") {
    return "coalesce(album.album_artist, artist.name) COLLATE NOCASE, album.title COLLATE NOCASE, album.id";
  }
  if (type === "byYear") {
    return `CAST(substr(COALESCE(album.release_date, ''), 1, 4) AS INTEGER) ${descendingYears ? "DESC" : "ASC"}, album.title COLLATE NOCASE, album.id`;
  }
  if (type === "byGenre") {
    return "coalesce(artist.name, album.album_artist) COLLATE NOCASE, album.title COLLATE NOCASE, album.id";
  }
  return "album.title COLLATE NOCASE, coalesce(album.album_artist, artist.name) COLLATE NOCASE, album.id";
}

type LibraryAlbumPageOptions = LibraryScope & {
  type?: string;
  genre?: string;
  fromYear?: string | number | null;
  toYear?: string | number | null;
  query?: string;
  artistId?: string | number | null;
  offset?: number | string;
  limit?: number | string;
};

function buildAlbumPageFilters(
  options: LibraryAlbumPageOptions,
  sourceFilter: string | null,
  availableOnly: LibraryAvailability,
) {
  const normalizedQuery = text(options.query).toLocaleLowerCase();
  const normalizedGenre = text(options.genre);
  const years = parseYearRange(options.fromYear, options.toYear);
  const hasArtist = Boolean(text(options.artistId));
  const unfiltered =
    !normalizedQuery &&
    !normalizedGenre &&
    !hasArtist &&
    !Number.isFinite(years.lower) &&
    !Number.isFinite(years.upper);
  const media = pageMediaExists("albums", sourceFilter, availableOnly);
  const conditions = [media.sql];
  const parameters = [...media.parameters];
  if (normalizedQuery) {
    const filter = likeFilter(
      ["album.title", "album.album_artist", "artist.name"],
      normalizedQuery,
    );
    conditions.push(filter.sql);
    parameters.push(...filter.parameters);
  }
  if (hasArtist) {
    conditions.push("album.artist_id = ?");
    parameters.push(Number(options.artistId));
  }
  if (normalizedGenre) {
    const predicate = albumGenrePredicate(normalizedGenre, sourceFilter, availableOnly);
    conditions.push(predicate.sql);
    parameters.push(...predicate.parameters);
  }
  appendYearRangeFilter(conditions, parameters, years);
  return { conditions, parameters, years, unfiltered };
}

function queryAlphabeticalAlbumIds(
  sourceFilter: string | null,
  availableOnly: LibraryAvailability,
  offset: number,
  limit: number,
): number[] {
  const media = pageMediaExists("albums", sourceFilter, availableOnly);
  return db
    .prepare<unknown[], { id: number }>(
      `SELECT album.id
       FROM library_albums AS album INDEXED BY idx_library_albums_title
       CROSS JOIN library_artists AS artist ON artist.id = album.artist_id
       WHERE ${media.sql}
       ORDER BY album.title COLLATE NOCASE, coalesce(album.album_artist, artist.name) COLLATE NOCASE, album.id
       LIMIT ? OFFSET ?`,
    )
    .all(...media.parameters, limit, offset)
    .map((row) => row.id);
}

function queryFastUnfilteredAlbumIds(
  type: string,
  sourceFilter: string | null,
  availableOnly: LibraryAvailability,
  offset: number,
  limit: number,
): number[] | null {
  if (type === "newest" && availableOnly === true) {
    return queryNewestAvailableAlbumIds(sourceFilter, offset, limit);
  }
  if (type === "alphabeticalByName") {
    return queryAlphabeticalAlbumIds(sourceFilter, availableOnly, offset, limit);
  }
  return null;
}

function getLibraryAlbumPageIds(options: LibraryAlbumPageOptions = {}) {
  ensureLibraryRollups(db);
  const sourceFilter = normalizeSource(options.source ?? null);
  const availableOnly = options.availableOnly ?? false;
  const type = options.type ?? "alphabeticalByName";
  const boundedLimit = pageLimit(options.limit ?? 20, 20);
  if (boundedLimit === 0) return { sourceFilter, ids: [] as number[] };
  const boundedOffset = pageOffset(options.offset ?? 0);
  const { conditions, parameters, years, unfiltered } = buildAlbumPageFilters(
    options,
    sourceFilter,
    availableOnly,
  );
  if (unfiltered) {
    const fastIds = queryFastUnfilteredAlbumIds(
      type,
      sourceFilter,
      availableOnly,
      boundedOffset,
      boundedLimit,
    );
    if (fastIds !== null) return { sourceFilter, ids: fastIds };
  }

  const ids = db
    .prepare<unknown[], { id: number }>(
      `SELECT album.id
     FROM library_albums AS album
     JOIN library_artists AS artist ON artist.id = album.artist_id
     WHERE ${conditions.join(" AND ")}
     GROUP BY album.id
     ORDER BY ${albumPageOrderBy(type, sourceFilter, availableOnly, years.descending)}
     LIMIT ? OFFSET ?`,
    )
    .all(...parameters, boundedLimit, boundedOffset)
    .map((row) => row.id);
  return { sourceFilter, ids };
}

type SummaryTrackAgg = {
  discNumber: number | null;
  trackNumber: number | null;
  title: string;
  indexedGenres: IndexedEntityGenres;
  files: {
    albumId: number | null;
    source: string;
    path: string;
    durationMs: number | null;
    available: boolean;
  }[];
};

function groupSummaryMediaRows(mediaRows: AlbumSummaryTrackMediaRow[]) {
  const tracksByAlbum = new Map<number, Map<number, SummaryTrackAgg>>();
  for (const row of mediaRows) {
    let albumTracks = tracksByAlbum.get(row.album_id);
    if (!albumTracks) {
      albumTracks = new Map();
      tracksByAlbum.set(row.album_id, albumTracks);
    }
    let agg = albumTracks.get(row.track_id);
    if (!agg) {
      agg = {
        discNumber: row.disc_number,
        trackNumber: row.track_number,
        title: row.track_title,
        indexedGenres: toIndexedEntityGenres(row.track_catalog_genres, row.track_file_genres),
        files: [],
      };
      albumTracks.set(row.track_id, agg);
    }
    agg.files.push({
      albumId: row.media_album_id,
      source: row.media_source,
      path: row.media_path,
      durationMs: row.media_duration_ms,
      available: Boolean(row.media_available),
    });
  }
  return tracksByAlbum;
}

function summarizeAlbumTracks(
  albumId: number,
  managed: boolean,
  albumTracks: Map<number, SummaryTrackAgg>,
) {
  const orderedTracks = [...albumTracks.values()].sort(
    (left, right) =>
      (left.discNumber ?? 0) - (right.discNumber ?? 0) ||
      (left.trackNumber ?? 0) - (right.trackNumber ?? 0) ||
      left.title.localeCompare(right.title),
  );
  let durationSec = 0;
  for (const track of orderedTracks) {
    const [singleFile] = track.files;
    let durationMs: number | null = null;
    if (track.files.length === 1 && singleFile) {
      durationMs = singleFile.durationMs;
    } else if (track.files.length > 1) {
      track.files.sort((left, right) => left.path.localeCompare(right.path));
      durationMs = selectCanonicalFile(track.files, albumId, managed)?.durationMs ?? null;
    }
    if (durationMs && Number.isFinite(durationMs) && durationMs > 0) {
      durationSec += Math.round(durationMs / 1000);
    }
  }
  return { songCount: orderedTracks.length, durationSec };
}

const fallbackSummaryTrackGenresStmt = db.prepare<
  [string],
  {
    album_id: number;
    track_catalog_genres: string | null;
    track_file_genres: string | null;
  }
>(
  `SELECT album_track.album_id,
          ${indexedGenresSelectSql("tracks", "track.id", "catalog")} AS track_catalog_genres,
          ${indexedGenresSelectSql("tracks", "track.id", "file")} AS track_file_genres
   FROM library_album_tracks AS album_track
   JOIN library_tracks AS track ON track.id = album_track.track_id
   WHERE album_track.album_id IN (SELECT value FROM json_each(?))
     AND EXISTS (
       SELECT 1 FROM library_media_files AS media
       WHERE media.track_id = track.id
         AND ${albumMediaCondition("media", "album_track")}
         AND media.available = 1
     )
   ORDER BY album_track.album_id, album_track.disc_number, album_track.track_number, track.title COLLATE NOCASE`,
);

function createAlbumSummaryMapper() {
  const cache = new Map<string, Record<string, unknown> | null>();
  const parse = (raw: string | null) => {
    if (!raw) return null;
    const hit = cache.get(raw);
    if (hit !== undefined) return hit;
    const parsed = readLibraryMetadata(raw);
    cache.set(raw, parsed);
    return parsed;
  };
  return (
    header: AlbumSummaryHeaderRow,
    songCount: number,
    durationSec: number,
    trackGenres: IndexedEntityGenres[],
  ): LibraryAlbumSummary => ({
    id: header.id,
    identityKey: header.identity_key,
    mbid: header.mbid,
    releaseGroupMbid: header.release_group_mbid,
    artistId: header.artist_id,
    title: header.title,
    albumArtist: header.album_artist,
    releaseDate: header.release_date,
    createdAt: header.created_at,
    metadata: parse(header.metadata_json),
    artist: {
      id: header.artist_id,
      identityKey: header.artist_identity_key,
      mbid: header.artist_mbid,
      name: header.artist_name,
      metadata: parse(header.artist_metadata_json),
    },
    genres: resolveEffectiveAlbumGenresFromIndexed(
      toIndexedEntityGenres(header.album_catalog_genres, header.album_file_genres),
      toIndexedEntityGenres(header.artist_catalog_genres, header.artist_file_genres),
      trackGenres,
    ),
    songCount,
    durationSec,
  });
}

function buildRollupAlbumSummaries(headers: AlbumSummaryHeaderRow[]): LibraryAlbumSummary[] {
  const availableHeaders = headers.filter(
    (header) => header.stats_available === 1 && header.stats_available_track_count > 0,
  );
  if (!availableHeaders.length) return [];
  const fallbackIds = availableHeaders
    .filter((header) => !header.album_catalog_genres && !header.artist_catalog_genres)
    .map((header) => header.id);
  const fallbackTrackGenres = new Map<number, IndexedEntityGenres[]>();
  if (fallbackIds.length) {
    for (const row of fallbackSummaryTrackGenresStmt.all(JSON.stringify(fallbackIds))) {
      const list = fallbackTrackGenres.get(row.album_id) ?? [];
      list.push(toIndexedEntityGenres(row.track_catalog_genres, row.track_file_genres));
      fallbackTrackGenres.set(row.album_id, list);
    }
  }
  const toSummary = createAlbumSummaryMapper();
  return availableHeaders.map((header) =>
    toSummary(
      header,
      Number(header.stats_available_track_count),
      Number(header.stats_duration_sec || 0),
      fallbackTrackGenres.get(header.id) ?? [],
    ),
  );
}

function buildAlbumSummariesFromHeaders(
  headers: AlbumSummaryHeaderRow[],
  sourceFilter: string | null,
  availableOnly: LibraryAvailability,
  preloadedAlbumManagement?: ReturnType<typeof getManagementMap>,
): LibraryAlbumSummary[] {
  if (!headers.length) return [];
  if (sourceFilter === null && availableOnly === true) {
    return buildRollupAlbumSummaries(headers);
  }
  const albumManagement = preloadedAlbumManagement ?? getManagementMap("album");
  const idsJson = JSON.stringify(headers.map((header) => header.id));
  const where = ["album_track.album_id IN (SELECT value FROM json_each(?))"];
  const params: unknown[] = [idsJson];
  appendMediaScope(where, params, sourceFilter, availableOnly, "media", true);

  const mediaRows = db
    .prepare<unknown[], AlbumSummaryTrackMediaRow>(
      `SELECT album_track.album_id, album_track.track_id,
              album_track.disc_number, album_track.track_number,
              track.title AS track_title,
              ${indexedGenresSelectSql("tracks", "track.id", "catalog")} AS track_catalog_genres,
              ${indexedGenresSelectSql("tracks", "track.id", "file")} AS track_file_genres,
              media.album_id AS media_album_id, media.source AS media_source,
              media.path AS media_path, media.duration_ms AS media_duration_ms,
              media.available AS media_available
       FROM library_album_tracks AS album_track
       JOIN library_tracks AS track ON track.id = album_track.track_id
       LEFT JOIN library_media_files AS media
         ON media.track_id = track.id
         AND ${albumMediaCondition("media", "album_track")}
       WHERE ${where.join(" AND ")}`,
    )
    .all(...params);

  const tracksByAlbum = groupSummaryMediaRows(mediaRows);
  const toSummary = createAlbumSummaryMapper();
  const summaries: LibraryAlbumSummary[] = [];
  for (const header of headers) {
    const albumTracks = tracksByAlbum.get(header.id);
    if (!albumTracks || albumTracks.size === 0) continue;
    const { songCount, durationSec } = summarizeAlbumTracks(
      header.id,
      albumManagement.has(header.id),
      albumTracks,
    );
    summaries.push(
      toSummary(
        header,
        songCount,
        durationSec,
        [...albumTracks.values()].map((track) => track.indexedGenres),
      ),
    );
  }
  return summaries;
}

export function getLibraryAlbumSummariesByIds({
  source = null,
  availableOnly = false,
  ids = [],
  ensureRollups = true,
}: LibraryScope & {
  ids?: readonly number[];
  ensureRollups?: boolean;
} = {}): LibraryAlbumSummary[] {
  const uniqueIds = [...new Set(ids.filter((id) => Number.isSafeInteger(id) && id > 0))];
  if (!uniqueIds.length) return [];
  if (ensureRollups) ensureLibraryRollups(db);
  const headers = albumSummaryHeaderStmt.all(JSON.stringify(uniqueIds));
  return orderByIds(
    ids,
    buildAlbumSummariesFromHeaders(headers, normalizeSource(source), availableOnly),
  );
}

export function getLibraryAlbumSummariesByIdentityKeys({
  source = null,
  availableOnly = false,
  identityKeys = [],
  albumManagement,
}: LibraryScope & {
  identityKeys?: readonly string[];
  albumManagement?: ReturnType<typeof getManagementMap>;
} = {}): LibraryAlbumSummary[] {
  const uniqueKeys = [...new Set(identityKeys.map((key) => key.trim()).filter(Boolean))];
  if (!uniqueKeys.length) return [];
  ensureLibraryRollups(db);
  const headers = albumSummaryHeaderByKeysStmt.all(JSON.stringify(uniqueKeys));
  return buildAlbumSummariesFromHeaders(
    headers,
    normalizeSource(source),
    availableOnly,
    albumManagement,
  );
}

export function getLibraryAlbumSummaryPage(options: LibraryAlbumPageOptions = {}) {
  const { sourceFilter, ids } = getLibraryAlbumPageIds(options);
  return getLibraryAlbumSummariesByIds({
    source: sourceFilter,
    availableOnly: options.availableOnly ?? false,
    ids,
    ensureRollups: false,
  });
}

export function getLibraryAlbumPage(options: LibraryAlbumPageOptions = {}) {
  const { sourceFilter, ids } = getLibraryAlbumPageIds(options);
  const library = getLibraryForAlbumIds({
    source: sourceFilter,
    availableOnly: options.availableOnly ?? false,
    ids,
  });
  library.albums = orderByIds(ids, library.albums);
  return library;
}

function sampleDistinctPivots(maximum: number, count: number) {
  const target = Math.min(maximum, count);
  const chosen = new Set<number>();
  for (let bound = maximum - target + 1; bound <= maximum; bound += 1) {
    const pick = Math.floor(Math.random() * bound) + 1;
    chosen.add(chosen.has(pick) ? bound : pick);
  }
  return [...chosen];
}

// Tracks are inserted in album order, so reading a range of ids returns one
// block of an artist. Probe random ids in one statement and keep the nearest
// eligible track after each one, so the sample spreads across the library
// without a query per track.
function probeRandomTrackIds(
  conditions: string[],
  parameters: unknown[],
  maximum: number,
  needed: number,
) {
  const probeCount = needed + Math.max(8, Math.ceil(needed * 0.5));
  const pivots = sampleDistinctPivots(maximum, probeCount);
  const rows = db
    .prepare<unknown[], { id: number | null }>(
      `WITH pivots(pivot) AS (SELECT value FROM json_each(?))
     SELECT (
       SELECT track.id
       FROM library_tracks AS track
       WHERE ${conditions.join(" AND ")} AND track.id >= pivots.pivot
       ORDER BY track.id
       LIMIT 1
     ) AS id
     FROM pivots`,
    )
    .all(JSON.stringify(pivots), ...parameters);
  return [...new Set(rows.flatMap((row) => (row.id === null ? [] : [row.id])))].slice(0, needed);
}

function fillRandomTrackIds(
  conditions: string[],
  parameters: unknown[],
  ids: number[],
  needed: number,
) {
  const missing = needed - ids.length;
  if (missing <= 0) return;
  const rows = db
    .prepare<unknown[], { id: number }>(
      `SELECT track.id
     FROM library_tracks AS track
     WHERE ${conditions.join(" AND ")}
       AND track.id NOT IN (SELECT value FROM json_each(?))
     ORDER BY random()
     LIMIT ?`,
    )
    .all(...parameters, JSON.stringify(ids), missing);
  ids.push(...rows.map((row) => row.id));
}

function shuffleTrackIds(ids: number[]) {
  for (let index = ids.length - 1; index > 0; index -= 1) {
    const swap = Math.floor(Math.random() * (index + 1));
    const current = ids[index];
    const other = ids[swap];
    if (current === undefined || other === undefined) continue;
    ids[index] = other;
    ids[swap] = current;
  }
}

function getRandomTrackIds({
  conditions,
  parameters,
  limit,
  offset,
}: {
  conditions: string[];
  parameters: unknown[];
  limit: number;
  offset: number;
}) {
  const maximum = Number(
    db
      .prepare<[], { maximum: number | null }>("SELECT max(id) AS maximum FROM library_tracks")
      .get()?.maximum || 0,
  );
  if (!maximum) return [];
  const needed = limit + offset;
  const ids = probeRandomTrackIds(conditions, parameters, maximum, needed);
  fillRandomTrackIds(conditions, parameters, ids, needed);
  shuffleTrackIds(ids);
  return ids.slice(offset, offset + limit);
}

const TRACK_SEARCH_FIELDS = [
  "track.title",
  "track.artist_name",
  "album.title",
  "album.album_artist",
  "artist.name",
] as const;

type TrackPageOptions = LibraryScope & {
  query?: string;
  genre?: string;
  fromYear?: string | number | null;
  toYear?: string | number | null;
  artist?: string;
  artistId?: string | number | null;
  albumId?: string | number | null;
  offset?: number | string;
  limit?: number | string;
  random?: boolean;
  rankByPlaysFor?: number | null;
  perAlbum?: boolean;
};

function buildTrackPageFilters(options: TrackPageOptions) {
  const conditions: string[] = [];
  const parameters: unknown[] = [];
  const normalizedQuery = text(options.query).toLocaleLowerCase();
  if (normalizedQuery) {
    const filter = likeFilter(TRACK_SEARCH_FIELDS, normalizedQuery);
    conditions.push(filter.sql);
    parameters.push(...filter.parameters);
  }
  const artistReference = text(options.artist);
  if (artistReference) {
    const normalizedArtist = artistReference.toLocaleLowerCase();
    conditions.push(
      "(lower(artist.name) = ? OR lower(coalesce(track.artist_name, '')) = ? OR artist.identity_key = ?)",
    );
    parameters.push(normalizedArtist, normalizedArtist, artistReference);
  }
  if (text(options.artistId)) {
    conditions.push("artist.id = ?");
    parameters.push(Number(options.artistId));
  }
  if (text(options.albumId)) {
    conditions.push("album.id = ?");
    parameters.push(Number(options.albumId));
  }
  const normalizedGenre = text(options.genre);
  if (normalizedGenre) {
    const predicate = trackGenrePredicate(normalizedGenre);
    conditions.push(predicate.sql);
    parameters.push(...predicate.parameters);
  }
  appendYearRangeFilter(conditions, parameters, parseYearRange(options.fromYear, options.toYear));
  const unfiltered = conditions.length === 0;
  if (options.random) conditions.push("lower(trim(track.title)) <> '[silence]'");
  return { conditions, parameters, unfiltered };
}

function trackPageOrderBy(
  random: boolean,
  hasPlayRank: boolean,
  sourceFilter: string | null,
  availableOnly: LibraryAvailability,
) {
  if (random) return "random()";
  if (hasPlayRank) {
    return `${TRACK_PLAY_COUNT} DESC, ${recentMediaOrder("tracks", sourceFilter, availableOnly, "asc")}, track.id`;
  }
  return "artist.sort_name COLLATE NOCASE, artist.name COLLATE NOCASE, album.title COLLATE NOCASE, album_track.disc_number, album_track.track_number, track.title COLLATE NOCASE, track.id, album.id";
}

function hydrateOrderedTrackIds(
  ids: number[],
  sourceFilter: string | null,
  availableOnly: LibraryAvailability,
  albumId: string | number | null,
) {
  const library = getLibraryForTrackIds({ source: sourceFilter, availableOnly, ids, albumId });
  library.tracks = orderByIds(ids, library.tracks);
  return library;
}

type OrderedTrackSongRow = {
  artist_id: number;
  id: number;
  albumId: number;
  album_title: string;
  disc_number: number;
  track_number: number;
  track_title: string;
};

function compareArtistSongs(left: OrderedTrackSongRow, right: OrderedTrackSongRow) {
  return (
    compareSqliteNoCase(left.album_title, right.album_title) ||
    left.disc_number - right.disc_number ||
    left.track_number - right.track_number ||
    compareSqliteNoCase(left.track_title, right.track_title) ||
    left.id - right.id ||
    left.albumId - right.albumId
  );
}

function flushArtistSongs(
  batch: OrderedTrackSongRow[],
  collected: LibraryAlbumSong[],
  seen: Set<string>,
) {
  if (!batch.length) return;
  batch.sort(compareArtistSongs);
  for (const row of batch) {
    const key = `${row.id}:${row.albumId}`;
    if (seen.has(key)) continue;
    seen.add(key);
    collected.push({ id: row.id, albumId: row.albumId });
  }
  batch.length = 0;
}

function queryOrderedPerAlbumTrackSongs(
  media: { sql: string; parameters: unknown[] },
  conditions: string[],
  parameters: unknown[],
  boundedLimit: number,
  boundedOffset: number,
) {
  const needed = boundedOffset + boundedLimit;
  const rows = db
    .prepare<unknown[], OrderedTrackSongRow>(
      `SELECT
         artist.id AS artist_id,
         track.id AS id,
         album.id AS albumId,
         album.title AS album_title,
         album_track.disc_number AS disc_number,
         album_track.track_number AS track_number,
         track.title AS track_title
       FROM library_artists AS artist INDEXED BY idx_library_artists_sort_name_name
       JOIN library_albums AS album ON album.artist_id = artist.id
       JOIN library_album_tracks AS album_track ON album_track.album_id = album.id
       JOIN library_tracks AS track ON track.id = album_track.track_id
       WHERE ${[media.sql, ...conditions].join(" AND ")}
       ORDER BY artist.sort_name COLLATE NOCASE, artist.name COLLATE NOCASE`,
    )
    .iterate(...media.parameters, ...parameters);
  const collected: LibraryAlbumSong[] = [];
  const seen = new Set<string>();
  const batch: OrderedTrackSongRow[] = [];
  let currentArtistId: number | null = null;
  for (const row of rows) {
    if (currentArtistId !== null && row.artist_id !== currentArtistId) {
      flushArtistSongs(batch, collected, seen);
      if (collected.length >= needed) break;
    }
    currentArtistId = row.artist_id;
    batch.push(row);
  }
  if (collected.length < needed) flushArtistSongs(batch, collected, seen);
  return collected.slice(boundedOffset, boundedOffset + boundedLimit);
}

function queryTrackPageSongs(
  options: TrackPageOptions,
  sourceFilter: string | null,
  availableOnly: LibraryAvailability,
  conditions: string[],
  parameters: unknown[],
  boundedLimit: number,
  boundedOffset: number,
) {
  const random = options.random === true;
  const perAlbum = options.perAlbum === true;
  const media = pageMediaExists(
    perAlbum || random ? "songs" : "tracks",
    sourceFilter,
    availableOnly,
  );
  const playRanking = options.rankByPlaysFor != null ? [options.rankByPlaysFor] : [];
  if (perAlbum && !random && !playRanking.length && boundedOffset + boundedLimit <= 500) {
    return queryOrderedPerAlbumTrackSongs(
      media,
      conditions,
      parameters,
      boundedLimit,
      boundedOffset,
    );
  }
  const orderBy = trackPageOrderBy(random, playRanking.length > 0, sourceFilter, availableOnly);
  return db
    .prepare<unknown[], LibraryAlbumSong>(
      `SELECT track.id, album.id AS albumId
     FROM library_tracks AS track
     JOIN library_album_tracks AS album_track ON album_track.track_id = track.id
     JOIN library_albums AS album ON album.id = album_track.album_id
     JOIN library_artists AS artist ON artist.id = album.artist_id
     WHERE ${[media.sql, ...conditions].join(" AND ")}
     GROUP BY track.id${perAlbum ? ", album.id" : ""}
     ORDER BY ${orderBy}
     LIMIT ? OFFSET ?`,
    )
    .all(...media.parameters, ...parameters, ...playRanking, boundedLimit, boundedOffset);
}

export function getLibraryTrackPage(
  options: TrackPageOptions = {},
): LibraryCollection & { songs?: LibraryAlbumSong[] } {
  const sourceFilter = normalizeSource(options.source ?? null);
  const availableOnly = options.availableOnly ?? false;
  const boundedLimit = pageLimit(options.limit ?? 20, 20);
  if (boundedLimit === 0) return { artists: [], albums: [], tracks: [] };
  const boundedOffset = pageOffset(options.offset ?? 0);
  const albumId = options.albumId ?? null;
  const { conditions, parameters, unfiltered } = buildTrackPageFilters(options);

  if (options.random === true && unfiltered) {
    const media = pageMediaExists("tracks", sourceFilter, availableOnly);
    const ids = getRandomTrackIds({
      conditions: [media.sql, ...conditions],
      parameters: [...media.parameters, ...parameters],
      limit: boundedLimit,
      offset: boundedOffset,
    });
    return hydrateOrderedTrackIds(ids, sourceFilter, availableOnly, albumId);
  }

  const songs = queryTrackPageSongs(
    options,
    sourceFilter,
    availableOnly,
    conditions,
    parameters,
    boundedLimit,
    boundedOffset,
  );
  const ids = [...new Set(songs.map((song) => song.id))];
  return { ...hydrateOrderedTrackIds(ids, sourceFilter, availableOnly, albumId), songs };
}

const SEARCH_ENTITIES = {
  artists: {
    kind: "artist",
    join: "library_artists AS artist ON artist.id = search_document.entity_id",
  },
  albums: {
    kind: "album",
    join: "library_albums AS album ON album.id = search_document.entity_id JOIN library_artists AS artist ON artist.id = album.artist_id",
  },
  tracks: {
    kind: "track",
    join: "library_tracks AS track ON track.id = search_document.entity_id",
  },
} as const;

export type LibraryArtist =
  | NonNullable<ReturnType<typeof getLibraryArtistPage>["artists"][number]>
  | LibraryRowArtist
  | LibraryAlbumTrackArtist;
type LibraryAlbumSong = { id: number; albumId: number };

export const searchTermsSql = (search: LibrarySearch) =>
  search.terms.map(() => "instr(search_document.search_text, ?) > 0").join(" AND ");

type SearchCandidate = { id: number; title: string };
const searchCandidateStmt = createStatementCache<unknown[], SearchCandidate>();

function searchLibraryIds(
  kind: keyof typeof SEARCH_ENTITIES,
  search: LibrarySearch,
  sourceFilter: string | null,
  availableOnly: LibraryAvailability,
  limit: number,
  offset: number,
) {
  if (limit <= 0) return [];
  const wanted = limit + offset;
  const entity = SEARCH_ENTITIES[kind];
  const media = pageMediaExists(kind, sourceFilter, availableOnly);
  const columns = "search_document.entity_id AS id, search_document.title";
  const titlePrefix = searchCandidateStmt(
    `SELECT ${columns}
     FROM library_search_documents AS search_document
     JOIN ${entity.join}
     WHERE search_document.entity_kind = ?
       AND search_document.title_key >= ? AND search_document.title_key < ?
       AND ${media.sql}
     ORDER BY search_document.title_key
     LIMIT ?`,
  );
  const byTitle = [search.key, `the${search.key}`].flatMap((key) =>
    titlePrefix.all(entity.kind, key, `${key}\u{10FFFF}`, ...media.parameters, wanted),
  );
  const byText = searchCandidateStmt(
    `SELECT ${columns}
     FROM ${
       search.match
         ? `library_search_fts AS search_fts
            CROSS JOIN library_search_documents AS search_document
              ON search_document.id = search_fts.rowid`
         : "library_search_documents AS search_document NOT INDEXED"
     }
     CROSS JOIN ${entity.join}
     WHERE ${search.match ? "library_search_fts MATCH ? AND" : ""}
       search_document.entity_kind = ?
       AND ${searchTermsSql(search)}
       AND ${media.sql}
     LIMIT ?`,
  ).all(
    ...(search.match ? [searchKindMatch(search.match, entity.kind)] : []),
    entity.kind,
    ...search.terms,
    ...media.parameters,
    wanted,
  );
  const seen = new Set<number>();
  return [...byTitle, ...byText]
    .filter(({ id }) => !seen.has(id) && seen.add(id))
    .map((candidate) => ({
      id: candidate.id,
      rank: Math.max(matchQuality(search, candidate.title), MATCH.words),
    }))
    .sort((left, right) => right.rank - left.rank)
    .slice(offset, wanted)
    .map(({ id }) => id);
}

type LibrarySearchPageOptions = LibraryScope & {
  query?: string;
  artistLimit?: number | string;
  artistOffset?: number | string;
  albumLimit?: number | string;
  albumOffset?: number | string;
  songLimit?: number | string;
  songOffset?: number | string;
  songsPerAlbum?: boolean;
};

function resolveSearchPageParams(options: LibrarySearchPageOptions) {
  return {
    source: options.source ?? null,
    availableOnly: options.availableOnly ?? false,
    query: options.query ?? "",
    artistLimit: options.artistLimit ?? 20,
    artistOffset: options.artistOffset ?? 0,
    albumLimit: options.albumLimit ?? 20,
    albumOffset: options.albumOffset ?? 0,
    songLimit: options.songLimit ?? 20,
    songOffset: options.songOffset ?? 0,
    songsPerAlbum: options.songsPerAlbum ?? false,
  };
}

export function getLibrarySearchPage(options: LibrarySearchPageOptions = {}) {
  const params = resolveSearchPageParams(options);
  if (
    normalizeSource(params.source) === null &&
    (pageLimit(params.artistLimit, 20) > 0 || pageLimit(params.albumLimit, 20) > 0)
  ) {
    ensureLibraryRollups(db);
  }
  const search = parseLibrarySearch(params.query);
  if (!search?.indexed) {
    return {
      artists: getLibraryArtistPage({
        source: params.source,
        availableOnly: params.availableOnly,
        query: params.query,
        limit: params.artistLimit,
        offset: params.artistOffset,
      }).artists,
      albums: getLibraryAlbumPage({
        source: params.source,
        availableOnly: params.availableOnly,
        query: params.query,
        limit: params.albumLimit,
        offset: params.albumOffset,
      }),
      tracks: getLibraryTrackPage({
        source: params.source,
        availableOnly: params.availableOnly,
        query: params.query,
        limit: params.songLimit,
        offset: params.songOffset,
        perAlbum: params.songsPerAlbum,
      }),
    };
  }
  const sourceFilter = normalizeSource(params.source);
  const ids = (
    kind: keyof typeof SEARCH_ENTITIES,
    limit: number | string,
    offset: number | string,
  ) =>
    searchLibraryIds(
      kind,
      search,
      sourceFilter,
      params.availableOnly,
      pageLimit(limit, 20),
      pageOffset(offset),
    );
  const artistIds = ids("artists", params.artistLimit, params.artistOffset);
  const albumIds = ids("albums", params.albumLimit, params.albumOffset);
  const trackIds = ids("tracks", params.songLimit, params.songOffset);
  const albums = getLibraryForAlbumIds({
    source: sourceFilter,
    availableOnly: params.availableOnly,
    ids: albumIds,
  });
  const tracks = getLibraryForTrackIds({
    source: sourceFilter,
    availableOnly: params.availableOnly,
    ids: trackIds,
  });
  return {
    artists: artistIds.length
      ? orderByIds(artistIds, [
          ...getLibraryArtistPage({
            source: sourceFilter,
            availableOnly: params.availableOnly,
            artistIds,
            ensureRollups: false,
          }).artists,
        ])
      : [],
    albums: { ...albums, albums: orderByIds(albumIds, albums.albums) },
    tracks: { ...tracks, tracks: orderByIds(trackIds, tracks.tracks) },
  };
}

export function getLibraryTopTracks({
  source = null,
  availableOnly = false,
  artist,
  limit = 20,
  userId = null,
}: LibraryScope & { artist?: string; limit?: number | string; userId?: number | null } = {}) {
  return getLibraryTrackPage({ source, availableOnly, artist, limit, rankByPlaysFor: userId });
}
