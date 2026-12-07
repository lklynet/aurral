import { db } from "../../config/db-sqlite.ts";
import { selectCanonicalFile } from "../canonicalFileSelector.ts";
import { readLibraryMetadata } from "../libraryMetadata.ts";
import { parseLibrarySearch, type LibrarySearch } from "../librarySearchIndex.ts";
import { MATCH, matchQuality } from "../searchText.ts";
import { getManagementMap } from "../libraryManagementStore.ts";
import type {
  LibraryAlbumsRow,
  LibraryArtistsRow,
  LibraryMediaFilesRow,
  LibraryTracksRow,
} from "../../db/rows.ts";
import {
  albumMediaCondition,
  LIBRARY_VIEW,
  mediaSourcePredicate,
  normalizeSource,
  parseSources,
  type LibraryAlbumTrackArtist,
  type LibraryAvailability,
  type LibraryCollection,
  type LibraryRowArtist,
  type LibraryScope,
} from "./core.ts";
import {
  albumGenrePredicate,
  escapeLike,
  genrePredicate,
  pageLimit,
  pageMediaExists,
  pageOffset,
  recentMediaOrder,
  text,
  TRACK_PLAY_COUNT,
  visibleAlbum,
  type LibraryArtistAggregateRow,
  type LibraryArtistPageRow,
} from "./pageSql.ts";
import { getLibraryForAlbumIds, getLibraryForTrackIds } from "./scoped.ts";

export function getLibraryArtistPage({
  source = null,
  availableOnly = false,
  query = "",
  offset = 0,
  limit = null,
  includeStats = false,
  artistIds = null,
}: LibraryScope & {
  query?: string;
  offset?: number | string;
  limit?: number | string | null;
  includeStats?: boolean;
  artistIds?: unknown[] | null;
} = {}) {
  const sourceFilter = normalizeSource(source);
  const media = pageMediaExists("artists", sourceFilter, availableOnly);
  const artistManagement = getManagementMap("artist");
  const conditions = [media.sql];
  const parameters = [...media.parameters];
  const normalizedQuery = text(query).toLocaleLowerCase();
  if (normalizedQuery) {
    conditions.push("lower(artist.name) LIKE ? ESCAPE '\\'");
    parameters.push(`%${escapeLike(normalizedQuery)}%`);
  }
  const boundedLimit =
    limit === null || limit === undefined || limit === "" ? null : pageLimit(limit);
  const pageSql = boundedLimit === null ? "" : "LIMIT ? OFFSET ?";
  const ids = Array.isArray(artistIds)
    ? [
        ...new Set(
          artistIds
            .map((value) => Number(value))
            .filter((value) => Number.isSafeInteger(value) && value > 0),
        ),
      ]
    : db
        .prepare<unknown[], { id: number }>(
          `SELECT artist.id
       FROM library_artists AS artist
       WHERE ${conditions.join(" AND ")}
       ORDER BY coalesce(artist.sort_name, artist.name) COLLATE NOCASE, artist.name COLLATE NOCASE, artist.id
       ${pageSql}`,
        )
        .all(...parameters, ...(boundedLimit === null ? [] : [boundedLimit, pageOffset(offset)]))
        .map((row) => row.id);
  if (!ids.length) return { artists: [], albums: [], tracks: [] };

  const shownAlbums = availableOnly === LIBRARY_VIEW ? visibleAlbum(sourceFilter) : null;
  if (!includeStats) {
    const filterAlbums = !shownAlbums && (Boolean(sourceFilter) || availableOnly === true);
    const albumSourceClause = filterAlbums ? mediaSourcePredicate(sourceFilter, "media") : null;
    const albumJoin = filterAlbums ? "JOIN" : "LEFT JOIN";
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
    const rows = db
      .prepare<unknown[], LibraryArtistPageRow>(
        `SELECT
         artist.id AS artist_id,
         artist.identity_key AS artist_identity_key,
         artist.mbid AS artist_mbid,
         artist.name AS artist_name,
         artist.sort_name AS artist_sort_name,
         artist.metadata_json AS artist_metadata_json,
         COUNT(DISTINCT album.id) AS album_count
       FROM library_artists AS artist
       ${albumJoin} library_albums AS album ON album.artist_id = artist.id
         ${shownAlbums ? `AND ${shownAlbums.sql}` : ""}
       WHERE artist.id IN (${ids.map(() => "?").join(",")})
         ${albumFilter}
       GROUP BY artist.id`,
      )
      .all(...(shownAlbums?.parameters || []), ...ids, ...(albumSourceClause?.parameters || []));
    const byId = new Map(
      rows.map((row) => {
        const metadata = readLibraryMetadata(row.artist_metadata_json);
        return [
          row.artist_id,
          {
            id: row.artist_id,
            identityKey: row.artist_identity_key,
            mbid: row.artist_mbid,
            name: row.artist_name,
            sortName: row.artist_sort_name,
            metadata,
            albumIds: [],
            albumCount: Number(row.album_count || 0),
            managed: artistManagement.has(row.artist_id),
            monitorMode: artistManagement.get(row.artist_id)?.monitorMode ?? null,
            sources: [],
            source: null,
            monitored: metadata?.monitored === true,
            available: availableOnly === true,
          },
        ];
      }),
    );
    return {
      artists: ids
        .map((id) => byId.get(id))
        .filter((artist): artist is NonNullable<typeof artist> => Boolean(artist)),
      albums: [],
      tracks: [],
    };
  }

  const aggregateParameters: unknown[] = [...(shownAlbums?.parameters || [])];
  const mediaConditions = [
    "media.track_id = album_track.track_id",
    albumMediaCondition("media", "album_track"),
  ];
  const aggregateSourceClause = mediaSourcePredicate(sourceFilter, "media");
  if (aggregateSourceClause.sql) {
    mediaConditions.push(aggregateSourceClause.sql);
    aggregateParameters.push(...aggregateSourceClause.parameters);
  }
  if (availableOnly === true) mediaConditions.push("media.available = 1");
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
  const byId = new Map(
    rows.map((row) => {
      const metadata = readLibraryMetadata(row.artist_metadata_json);
      const sources = parseSources(row.sources);
      const friendLibraryIds = parseSources(row.friend_library_ids ?? null);
      return [
        row.artist_id,
        {
          id: row.artist_id,
          identityKey: row.artist_identity_key,
          mbid: row.artist_mbid,
          name: row.artist_name,
          sortName: row.artist_sort_name,
          metadata,
          albumIds: [],
          albumCount: Number(row.album_count || 0),
          trackCount: Number(row.track_count || 0),
          sizeOnDisk: Number(row.size_on_disk || 0),
          managed: artistManagement.has(row.artist_id),
          monitorMode: artistManagement.get(row.artist_id)?.monitorMode ?? null,
          sources,
          source: sources.length === 1 ? sources[0] : null,
          ...(friendLibraryIds.length && { friendLibraryIds }),
          monitored: metadata?.monitored === true,
          available: Boolean(row.available),
        },
      ];
    }),
  );
  return {
    artists: ids
      .map((id) => byId.get(id))
      .filter((artist): artist is NonNullable<typeof artist> => Boolean(artist)),
    albums: [],
    tracks: [],
  };
}

const hasAvailableAlbumlessMediaStmt = db.prepare<[], { found: number }>(
  "SELECT 1 AS found FROM library_media_files WHERE album_id IS NULL AND available = 1 LIMIT 1",
);

const albumTitlesByIdsStmt = db.prepare<[string], Pick<LibraryAlbumsRow, "id" | "title">>(
  "SELECT id, title FROM library_albums WHERE id IN (SELECT value FROM json_each(?))",
);

const asciiLower = (value: string) => value.replace(/[A-Z]/g, (ch) => ch.toLowerCase());

const compareSqliteNoCase = (left: string, right: string) => {
  const a = asciiLower(left);
  const b = asciiLower(right);
  return a < b ? -1 : a > b ? 1 : 0;
};

const albumSummaryHeaderStmt = db.prepare<
  [string],
  Pick<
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
    artist_identity_key: LibraryArtistsRow["identity_key"];
    artist_mbid: LibraryArtistsRow["mbid"];
    artist_name: LibraryArtistsRow["name"];
    artist_metadata_json: LibraryArtistsRow["metadata_json"];
  }
>(`
  SELECT album.id, album.identity_key, album.mbid, album.release_group_mbid, album.artist_id,
         album.title, album.album_artist, album.release_date, album.created_at, album.metadata_json,
         artist.identity_key AS artist_identity_key, artist.mbid AS artist_mbid,
         artist.name AS artist_name, artist.metadata_json AS artist_metadata_json
  FROM library_albums AS album
  JOIN library_artists AS artist ON artist.id = album.artist_id
  WHERE album.id IN (SELECT value FROM json_each(?))
`);

type AlbumSummaryTrackMediaRow = {
  album_id: number;
  track_id: number;
  disc_number: number | null;
  track_number: number | null;
  track_title: LibraryTracksRow["title"];
  track_metadata_json: LibraryTracksRow["metadata_json"];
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
  trackMetadataList: (Record<string, unknown> | null)[];
};

function queryNewestAvailableAlbumIds(
  sourceFilter: string | null,
  offset: number,
  limit: number,
): number[] | null {
  const needed = offset + limit;
  if (needed > 1000) return null;
  if (hasAvailableAlbumlessMediaStmt.get()?.found) return null;
  const conditions = ["album_id IS NOT NULL", "available = 1"];
  const parameters: unknown[] = [];
  const sourceClause = mediaSourcePredicate(sourceFilter, "library_media_files");
  if (sourceClause.sql) {
    conditions.push(sourceClause.sql);
    parameters.push(...sourceClause.parameters);
  }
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
  const tiedIds: number[] = [];
  for (let i = 0; i < entries.length; i += 1) {
    const prev = entries[i - 1];
    const curr = entries[i]!;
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

function getLibraryAlbumPageIds({
  source = null,
  availableOnly = false,
  type = "alphabeticalByName",
  genre = "",
  fromYear = null,
  toYear = null,
  query = "",
  artistId = null,
  offset = 0,
  limit = 20,
}: LibraryAlbumPageOptions = {}) {
  const sourceFilter = normalizeSource(source);
  const boundedLimit = pageLimit(limit, 20);
  if (boundedLimit === 0) return { sourceFilter, ids: [] as number[] };
  const boundedOffset = pageOffset(offset);
  const normalizedQuery = text(query).toLocaleLowerCase();
  const normalizedGenre = text(genre);
  const parsedFromYear = Number.parseInt(String(fromYear), 10);
  const parsedToYear = Number.parseInt(String(toYear), 10);
  const hasArtistFilter =
    artistId !== null && artistId !== undefined && Boolean(String(artistId).trim());

  if (
    type === "newest" &&
    availableOnly === true &&
    !normalizedQuery &&
    !normalizedGenre &&
    !hasArtistFilter &&
    !Number.isFinite(parsedFromYear) &&
    !Number.isFinite(parsedToYear)
  ) {
    const fastIds = queryNewestAvailableAlbumIds(sourceFilter, boundedOffset, boundedLimit);
    if (fastIds !== null) return { sourceFilter, ids: fastIds };
  }

  const media = pageMediaExists("albums", sourceFilter, availableOnly);
  const conditions = [media.sql];
  const parameters = [...media.parameters];
  if (normalizedQuery) {
    const fields = ["album.title", "album.album_artist", "artist.name"];
    const pattern = `%${escapeLike(normalizedQuery)}%`;
    conditions.push(
      `(${fields.map((field) => `lower(coalesce(${field}, '')) LIKE ? ESCAPE '\\'`).join(" OR ")})`,
    );
    parameters.push(...fields.map(() => pattern));
  }
  if (hasArtistFilter) {
    conditions.push("album.artist_id = ?");
    parameters.push(Number(artistId));
  }
  if (normalizedGenre) {
    const predicate = albumGenrePredicate(normalizedGenre);
    conditions.push(predicate.sql);
    parameters.push(...predicate.parameters);
  }
  const lowerYear =
    Number.isFinite(parsedFromYear) && Number.isFinite(parsedToYear)
      ? Math.min(parsedFromYear, parsedToYear)
      : parsedFromYear;
  const upperYear =
    Number.isFinite(parsedFromYear) && Number.isFinite(parsedToYear)
      ? Math.max(parsedFromYear, parsedToYear)
      : parsedToYear;
  if (Number.isFinite(lowerYear)) {
    conditions.push("CAST(substr(COALESCE(album.release_date, ''), 1, 4) AS INTEGER) >= ?");
    parameters.push(lowerYear);
  }
  if (Number.isFinite(upperYear)) {
    conditions.push("CAST(substr(COALESCE(album.release_date, ''), 1, 4) AS INTEGER) <= ?");
    parameters.push(upperYear);
  }

  let orderBy;
  if (type === "random") {
    orderBy = "random()";
  } else if (type === "newest") {
    orderBy = recentMediaOrder("albums", sourceFilter, availableOnly, "asc");
  } else if (type === "alphabeticalByArtist") {
    orderBy =
      "coalesce(album.album_artist, artist.name) COLLATE NOCASE, album.title COLLATE NOCASE";
  } else if (type === "byYear") {
    orderBy = `CAST(substr(COALESCE(album.release_date, ''), 1, 4) AS INTEGER) ${Number.isFinite(parsedFromYear) && Number.isFinite(parsedToYear) && parsedFromYear > parsedToYear ? "DESC" : "ASC"}, album.title COLLATE NOCASE`;
  } else if (type === "byGenre") {
    orderBy =
      "coalesce(artist.name, album.album_artist) COLLATE NOCASE, album.title COLLATE NOCASE";
  } else {
    orderBy =
      "album.title COLLATE NOCASE, coalesce(album.album_artist, artist.name) COLLATE NOCASE";
  }

  const paginatedOrderBy = type === "random" ? orderBy : `${orderBy}, album.id`;
  const ids = db
    .prepare<unknown[], { id: number }>(
      `SELECT album.id
     FROM library_albums AS album
     JOIN library_artists AS artist ON artist.id = album.artist_id
     WHERE ${conditions.join(" AND ")}
     GROUP BY album.id
     ORDER BY ${paginatedOrderBy}
     LIMIT ? OFFSET ?`,
    )
    .all(...parameters, boundedLimit, boundedOffset)
    .map((row) => row.id);
  return { sourceFilter, ids };
}

export function getLibraryAlbumSummariesByIds({
  source = null,
  availableOnly = false,
  ids = [],
}: LibraryScope & { ids?: readonly number[] } = {}): LibraryAlbumSummary[] {
  const uniqueIds = [...new Set(ids.filter((id) => Number.isSafeInteger(id) && id > 0))];
  if (!uniqueIds.length) return [];
  const sourceFilter = normalizeSource(source);
  const albumManagement = getManagementMap("album");
  const idsJson = JSON.stringify(uniqueIds);
  const headers = albumSummaryHeaderStmt.all(idsJson);
  if (!headers.length) return [];

  const where = ["album_track.album_id IN (SELECT value FROM json_each(?))"];
  const params: unknown[] = [idsJson];
  if (sourceFilter) {
    if (sourceFilter === "local") {
      where.push("+media.source IN ('aurral', 'readonly')");
    } else if (sourceFilter.startsWith("friend:")) {
      where.push("+media.source = 'friend' AND media.friend_library_id = ?");
      params.push(sourceFilter.slice("friend:".length));
    } else {
      where.push("+media.source = ?");
      params.push(sourceFilter);
    }
  }
  if (availableOnly === true) where.push("media.available = 1");

  const mediaRows = db
    .prepare<unknown[], AlbumSummaryTrackMediaRow>(
      `SELECT album_track.album_id, album_track.track_id,
              album_track.disc_number, album_track.track_number,
              track.title AS track_title, track.metadata_json AS track_metadata_json,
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

  type TrackAgg = {
    discNumber: number | null;
    trackNumber: number | null;
    title: string;
    metadataJson: string | null;
    files: {
      albumId: number | null;
      source: string;
      path: string;
      durationMs: number | null;
      available: boolean;
    }[];
  };
  const tracksByAlbum = new Map<number, Map<number, TrackAgg>>();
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
        metadataJson: row.track_metadata_json,
        files: [],
      };
      albumTracks.set(row.track_id, agg);
    }
    if (row.media_path !== null) {
      agg.files.push({
        albumId: row.media_album_id,
        source: row.media_source,
        path: row.media_path,
        durationMs: row.media_duration_ms,
        available: Boolean(row.media_available),
      });
    }
  }

  const parsedMetadataCache = new Map<string, Record<string, unknown> | null>();
  const parseCachedMetadata = (raw: string | null) => {
    if (!raw) return null;
    const hit = parsedMetadataCache.get(raw);
    if (hit !== undefined) return hit;
    const parsed = readLibraryMetadata(raw);
    parsedMetadataCache.set(raw, parsed);
    return parsed;
  };

  const summaryById = new Map<number, LibraryAlbumSummary>();
  for (const header of headers) {
    const albumTracks = tracksByAlbum.get(header.id);
    if (!albumTracks || albumTracks.size === 0) continue;
    const managed = albumManagement.has(header.id);
    const orderedTracks = [...albumTracks.values()].sort(
      (left, right) =>
        (left.discNumber ?? 0) - (right.discNumber ?? 0) ||
        (left.trackNumber ?? 0) - (right.trackNumber ?? 0) ||
        left.title.localeCompare(right.title),
    );
    let durationSec = 0;
    const seenTrackMeta = new Set<string>();
    const trackMetadataList: (Record<string, unknown> | null)[] = [];
    for (const track of orderedTracks) {
      let durationMs: number | null = null;
      if (track.files.length === 1) {
        durationMs = track.files[0]!.durationMs;
      } else if (track.files.length > 1) {
        track.files.sort((left, right) => left.path.localeCompare(right.path));
        durationMs = selectCanonicalFile(track.files, header.id, managed)?.durationMs ?? null;
      }
      if (durationMs && Number.isFinite(durationMs) && durationMs > 0) {
        durationSec += Math.round(durationMs / 1000);
      }
      if (track.metadataJson && !seenTrackMeta.has(track.metadataJson)) {
        seenTrackMeta.add(track.metadataJson);
        trackMetadataList.push(parseCachedMetadata(track.metadataJson));
      }
    }
    summaryById.set(header.id, {
      id: header.id,
      identityKey: header.identity_key,
      mbid: header.mbid,
      releaseGroupMbid: header.release_group_mbid,
      artistId: header.artist_id,
      title: header.title,
      albumArtist: header.album_artist,
      releaseDate: header.release_date,
      createdAt: header.created_at,
      metadata: parseCachedMetadata(header.metadata_json),
      artist: {
        id: header.artist_id,
        identityKey: header.artist_identity_key,
        mbid: header.artist_mbid,
        name: header.artist_name,
        metadata: parseCachedMetadata(header.artist_metadata_json),
      },
      songCount: orderedTracks.length,
      durationSec,
      trackMetadataList,
    });
  }

  return ids
    .map((id) => summaryById.get(id))
    .filter((summary): summary is LibraryAlbumSummary => summary !== undefined);
}

export function getLibraryAlbumSummaryPage(options: LibraryAlbumPageOptions = {}) {
  const { sourceFilter, ids } = getLibraryAlbumPageIds(options);
  return getLibraryAlbumSummariesByIds({
    source: sourceFilter,
    availableOnly: options.availableOnly ?? false,
    ids,
  });
}

export function getLibraryAlbumPage(options: LibraryAlbumPageOptions = {}) {
  const { sourceFilter, ids } = getLibraryAlbumPageIds(options);
  const library = getLibraryForAlbumIds({
    source: sourceFilter,
    availableOnly: options.availableOnly ?? false,
    ids,
  });
  const albumsById = new Map(library.albums.map((album) => [album.id, album]));
  library.albums = ids.map((id) => albumsById.get(id)).filter((album) => album !== undefined);
  return library;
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
  const pivot = Math.floor(Math.random() * maximum) + 1;
  const read = (operator: string, boundary: number, count: number) =>
    db
      .prepare<unknown[], { id: number }>(
        `SELECT track.id
     FROM library_tracks AS track
     WHERE ${conditions.join(" AND ")} AND track.id ${operator} ?
     ORDER BY track.id
     LIMIT ?`,
      )
      .all(...parameters, boundary, count)
      .map((row) => row.id);
  const ids = read(">=", pivot, needed);
  if (ids.length < needed) ids.push(...read("<", pivot, needed - ids.length));
  return ids.slice(offset, offset + limit);
}

export function getLibraryTrackPage({
  source = null,
  availableOnly = false,
  query = "",
  genre = "",
  fromYear = null,
  toYear = null,
  artist = "",
  artistId = null,
  albumId = null,
  offset = 0,
  limit = 20,
  random = false,
  rankByPlaysFor = null,
  perAlbum = false,
}: LibraryScope & {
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
} = {}): LibraryCollection & { songs?: LibraryAlbumSong[] } {
  const sourceFilter = normalizeSource(source);
  const conditions: string[] = [];
  const parameters: unknown[] = [];
  const fields = [
    "track.title",
    "track.artist_name",
    "album.title",
    "album.album_artist",
    "artist.name",
  ];
  const normalizedQuery = text(query).toLocaleLowerCase();
  if (normalizedQuery) {
    const pattern = `%${escapeLike(normalizedQuery)}%`;
    conditions.push(
      `(${fields.map((field) => `lower(coalesce(${field}, '')) LIKE ? ESCAPE '\\'`).join(" OR ")})`,
    );
    parameters.push(...fields.map(() => pattern));
  }
  const artistReference = text(artist);
  const normalizedArtist = artistReference.toLocaleLowerCase();
  if (normalizedArtist) {
    conditions.push(
      "(lower(artist.name) = ? OR lower(coalesce(track.artist_name, '')) = ? OR artist.identity_key = ?)",
    );
    parameters.push(normalizedArtist, normalizedArtist, artistReference);
  }
  if (artistId !== null && artistId !== undefined && String(artistId).trim()) {
    conditions.push("artist.id = ?");
    parameters.push(Number(artistId));
  }
  if (albumId !== null && albumId !== undefined && String(albumId).trim()) {
    conditions.push("album.id = ?");
    parameters.push(Number(albumId));
  }
  const normalizedGenre = text(genre);
  if (normalizedGenre) {
    const predicate = genrePredicate(["artist", "album", "track"], normalizedGenre);
    conditions.push(predicate.sql);
    parameters.push(...predicate.parameters);
  }
  const parsedFromYear = Number.parseInt(String(fromYear), 10);
  const parsedToYear = Number.parseInt(String(toYear), 10);
  const lowerYear =
    Number.isFinite(parsedFromYear) && Number.isFinite(parsedToYear)
      ? Math.min(parsedFromYear, parsedToYear)
      : parsedFromYear;
  const upperYear =
    Number.isFinite(parsedFromYear) && Number.isFinite(parsedToYear)
      ? Math.max(parsedFromYear, parsedToYear)
      : parsedToYear;
  if (Number.isFinite(lowerYear)) {
    conditions.push("CAST(substr(COALESCE(album.release_date, ''), 1, 4) AS INTEGER) >= ?");
    parameters.push(lowerYear);
  }
  if (Number.isFinite(upperYear)) {
    conditions.push("CAST(substr(COALESCE(album.release_date, ''), 1, 4) AS INTEGER) <= ?");
    parameters.push(upperYear);
  }
  if (random) conditions.push("lower(trim(track.title)) <> '[silence]'");
  const boundedLimit = pageLimit(limit, 20);
  if (boundedLimit === 0) return { artists: [], albums: [], tracks: [] };
  if (
    random &&
    !normalizedQuery &&
    !artistReference &&
    !normalizedGenre &&
    !Number.isFinite(lowerYear) &&
    !Number.isFinite(upperYear) &&
    !(artistId !== null && artistId !== undefined && String(artistId).trim()) &&
    !(albumId !== null && albumId !== undefined && String(albumId).trim())
  ) {
    const media = pageMediaExists("tracks", sourceFilter, availableOnly);
    const ids = getRandomTrackIds({
      conditions: [media.sql, ...conditions],
      parameters: [...media.parameters, ...parameters],
      limit: boundedLimit,
      offset: pageOffset(offset),
    });
    const library = getLibraryForTrackIds({ source: sourceFilter, availableOnly, ids, albumId });
    const tracksById = new Map(library.tracks.map((track) => [track.id, track]));
    library.tracks = ids.map((id) => tracksById.get(id)).filter((track) => track !== undefined);
    return library;
  }
  const media = pageMediaExists(
    perAlbum || random ? "songs" : "tracks",
    sourceFilter,
    availableOnly,
  );
  const playRanking = rankByPlaysFor === null ? [] : [rankByPlaysFor];
  const orderBy = random
    ? "random()"
    : playRanking.length
      ? `${TRACK_PLAY_COUNT} DESC, ${recentMediaOrder("tracks", sourceFilter, availableOnly, "asc")}, track.id`
      : "artist.sort_name COLLATE NOCASE, artist.name COLLATE NOCASE, album.title COLLATE NOCASE, album_track.disc_number, album_track.track_number, track.title COLLATE NOCASE, track.id, album.id";
  const songs = db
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
    .all(...media.parameters, ...parameters, ...playRanking, boundedLimit, pageOffset(offset));
  const ids = [...new Set(songs.map((song) => song.id))];
  const library = getLibraryForTrackIds({ source: sourceFilter, availableOnly, ids, albumId });
  const tracksById = new Map(library.tracks.map((track) => [track.id, track]));
  library.tracks = ids.map((id) => tracksById.get(id)).filter((track) => track !== undefined);
  return { ...library, songs };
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
export type LibraryAlbumSong = { id: number; albumId: number };

export const searchTermsSql = (search: LibrarySearch) =>
  search.terms.map(() => "instr(search_document.search_text, ?) > 0").join(" AND ");

type SearchCandidate = { id: number; title: string };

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
  const titlePrefix = db.prepare<unknown[], SearchCandidate>(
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
  const byText = db
    .prepare<unknown[], SearchCandidate>(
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
    )
    .all(
      ...(search.match ? [search.match] : []),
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

const inOrder = <T extends { id: number }>(ids: number[], items: T[]) => {
  const byId = new Map(items.map((item) => [item.id, item]));
  return ids.map((id) => byId.get(id)).filter((item) => item !== undefined);
};

export function getLibrarySearchPage({
  source = null,
  availableOnly = false,
  query = "",
  artistLimit = 20,
  artistOffset = 0,
  albumLimit = 20,
  albumOffset = 0,
  songLimit = 20,
  songOffset = 0,
  songsPerAlbum = false,
}: LibraryScope & {
  query?: string;
  artistLimit?: number | string;
  artistOffset?: number | string;
  albumLimit?: number | string;
  albumOffset?: number | string;
  songLimit?: number | string;
  songOffset?: number | string;
  songsPerAlbum?: boolean;
} = {}) {
  const search = parseLibrarySearch(query);
  if (!search?.indexed) {
    return {
      artists: getLibraryArtistPage({
        source,
        availableOnly,
        query,
        limit: artistLimit,
        offset: artistOffset,
      }).artists,
      albums: getLibraryAlbumPage({
        source,
        availableOnly,
        query,
        limit: albumLimit,
        offset: albumOffset,
      }),
      tracks: getLibraryTrackPage({
        source,
        availableOnly,
        query,
        limit: songLimit,
        offset: songOffset,
        perAlbum: songsPerAlbum,
      }),
    };
  }
  const sourceFilter = normalizeSource(source);
  const ids = (
    kind: keyof typeof SEARCH_ENTITIES,
    limit: number | string,
    offset: number | string,
  ) =>
    searchLibraryIds(
      kind,
      search,
      sourceFilter,
      availableOnly,
      pageLimit(limit, 20),
      pageOffset(offset),
    );
  const artistIds = ids("artists", artistLimit, artistOffset);
  const albumIds = ids("albums", albumLimit, albumOffset);
  const trackIds = ids("tracks", songLimit, songOffset);
  const albums = getLibraryForAlbumIds({ source: sourceFilter, availableOnly, ids: albumIds });
  const tracks = getLibraryForTrackIds({ source: sourceFilter, availableOnly, ids: trackIds });
  return {
    artists: artistIds.length
      ? inOrder(artistIds, [
          ...getLibraryArtistPage({ source: sourceFilter, availableOnly, artistIds }).artists,
        ])
      : [],
    albums: { ...albums, albums: inOrder(albumIds, albums.albums) },
    tracks: { ...tracks, tracks: inOrder(trackIds, tracks.tracks) },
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
