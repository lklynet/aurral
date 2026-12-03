import { db } from "../../config/db-sqlite.ts";
import { shuffle } from "../../../lib/shuffle.ts";
import { readLibraryMetadata } from "../libraryMetadata.ts";
import { isAlbumMonitored } from "../albumOwnership.ts";
import type { LibraryAlbumsRow, LibraryArtistsRow } from "../../db/rows.ts";
import type { LibraryStatus } from "../../../lib/libraryStatus.ts";
import { parseLibrarySearch } from "../librarySearchIndex.ts";
import { getManagementMap } from "../libraryManagementStore.ts";
import {
  albumMediaCondition,
  buildLibraryFromRows,
  CANONICAL_FROM,
  CANONICAL_SELECT,
  creditsByAlbumIds,
  DEFAULT_PAGE_SIZE,
  getPageTotal,
  isPageKind,
  LIBRARY_VIEW,
  MAX_ARTIST_PROJECTION_PAGE_SIZE,
  MAX_PAGE_SIZE,
  mediaSourcePredicate,
  normalizeSource,
  parseSources,
  type LibraryAlbum,
  type LibraryAvailability,
  type LibraryCanonicalRow,
  type LibraryGenre,
  type LibraryRowArtist,
  type LibraryScope,
  type LibraryTrack,
} from "./core.ts";
import {
  escapeLike,
  genrePredicate,
  pageMediaExists,
  pageNumber,
  pageSize,
  recentMediaOrder,
  statusPredicate,
  text,
  TRACK_PLAY_COUNT,
} from "./pageSql.ts";
import { getLibraryGenreStats } from "./genres.ts";
import { artistAlbumIdsSql, resolveLibraryReferenceIds } from "./scoped.ts";
import { getLibraryArtistPage, searchTermsSql, type LibraryArtist } from "./subsonicPages.ts";

function buildPageQuery({
  kind,
  sourceFilter,
  availableOnly,
  query,
  genre,
  status,
  sort,
  direction,
  artistId,
  albumId,
  userId,
  favorites,
}: {
  kind: string;
  sourceFilter: string | null;
  availableOnly: LibraryAvailability;
  query: string;
  genre: string;
  status: LibraryStatus | null;
  sort: string;
  direction: string;
  artistId: string | number | null;
  albumId: string | number | null;
  userId: number | null;
  favorites: LibraryFavorites | null;
}) {
  const where: string[] = [];
  const parameters: unknown[] = [];
  const joinParameters: unknown[] = [];
  const orderParameters: unknown[] = [];
  const media = pageMediaExists(kind, sourceFilter, availableOnly);
  where.push(media.sql);
  parameters.push(...media.parameters);
  const search = parseLibrarySearch(query);
  const searchMatch = search?.match ? search : null;

  let from: string;
  let idExpression: string;
  let searchableFields: string[];
  let genreAliases: string[];
  let entityKind: "artist" | "album" | "track";
  let groupBy: string | null = null;
  if (kind === "artists") {
    entityKind = "artist";
    from = "FROM library_artists AS artist";
    idExpression = "artist.id";
    searchableFields = ["artist.name"];
    genreAliases = ["artist"];
    if (artistId) {
      where.push("artist.id = ?");
      parameters.push(Number(artistId));
    }
    if (albumId) {
      where.push(
        "EXISTS (SELECT 1 FROM library_albums AS filter_album WHERE filter_album.id = ? AND filter_album.artist_id = artist.id)",
      );
      parameters.push(Number(albumId));
    }
    if (sort === "played" || sort === "plays") {
      from += `
        JOIN (
          SELECT played_album.artist_id,
            SUM(stats.play_count) AS play_count,
            MAX(stats.last_played_at) AS last_played_at
          FROM play_album_stats AS stats
          JOIN library_albums AS played_album ON played_album.identity_key = stats.album_key
          WHERE stats.user_id = ?
          GROUP BY played_album.artist_id
        ) AS played ON played.artist_id = artist.id`;
      joinParameters.push(userId ?? -1);
    }
  } else if (kind === "albums") {
    entityKind = "album";
    from =
      "FROM library_albums AS album JOIN library_artists AS artist ON artist.id = album.artist_id";
    idExpression = "album.id";
    searchableFields = ["album.title", "album.album_artist", "artist.name"];
    genreAliases = ["artist", "album"];
    if (artistId) {
      where.push(`album.id IN (${artistAlbumIdsSql("id", "?")})`);
      parameters.push(Number(artistId), Number(artistId));
    }
    if (albumId) {
      where.push("album.id = ?");
      parameters.push(Number(albumId));
    }
    if (sort === "played" || sort === "plays") {
      from += `
        JOIN play_album_stats AS played
          ON played.user_id = ? AND played.album_key = album.identity_key`;
      joinParameters.push(userId ?? -1);
    }
  } else {
    entityKind = "track";
    const needsRelations =
      Boolean(artistId || albumId || genre || status) ||
      ["artist", "played", "plays", "released"].includes(sort) ||
      Boolean(query && !searchMatch);
    from = needsRelations
      ? `FROM library_tracks AS track
        JOIN library_album_tracks AS album_track ON album_track.track_id = track.id
        JOIN library_albums AS album ON album.id = album_track.album_id
        JOIN library_artists AS artist ON artist.id = album.artist_id`
      : "FROM library_tracks AS track";
    if (needsRelations) groupBy = "track.id";
    idExpression = "track.id";
    searchableFields = [
      "track.title",
      "track.artist_name",
      "album.title",
      "album.album_artist",
      "artist.name",
    ];
    genreAliases = ["artist", "album", "track"];
    if (artistId) {
      where.push("artist.id = ?");
      parameters.push(Number(artistId));
    }
    if (albumId) {
      where.push("album.id = ?");
      parameters.push(Number(albumId));
    }
    if (sort === "played" || sort === "plays") {
      from += `
        JOIN (
          SELECT title, artist, MAX(played_at) AS last_played_at
          FROM play_events
          WHERE user_id = ?
          GROUP BY title COLLATE NOCASE, artist COLLATE NOCASE
        ) AS played
          ON track.title = played.title COLLATE NOCASE
          AND (track.artist_name = played.artist COLLATE NOCASE OR artist.name = played.artist COLLATE NOCASE)`;
      joinParameters.push(userId ?? -1);
    }
  }

  if (favorites) {
    from += `
      JOIN json_each(?) AS favorite ON favorite.key = ${entityKind}.identity_key`;
    joinParameters.push(
      JSON.stringify(Object.fromEntries(favorites[entityKind === "track" ? "song" : entityKind])),
    );
  }

  if (searchMatch) {
    from += `
      JOIN library_search_documents AS search_document
        ON search_document.entity_kind = '${entityKind}'
        AND search_document.entity_id = ${idExpression}
      JOIN library_search_fts AS search_fts
        ON search_fts.rowid = search_document.id
        AND library_search_fts MATCH ?`;
    joinParameters.push(searchMatch.match);
    where.push(searchTermsSql(searchMatch));
    parameters.push(...searchMatch.terms);
  } else if (query) {
    const pattern = `%${escapeLike(query)}%`;
    where.push(
      `(${searchableFields
        .map((field) => `lower(coalesce(${field}, '')) LIKE ? ESCAPE '\\'`)
        .join(" OR ")})`,
    );
    parameters.push(...searchableFields.map(() => pattern));
  }
  if (genre) {
    const predicate = genrePredicate(genreAliases, genre);
    where.push(predicate.sql);
    parameters.push(...predicate.parameters);
  }
  const statusFilter = status && statusPredicate(kind, status, sourceFilter, availableOnly);
  if (statusFilter) {
    where.push(statusFilter.sql);
    parameters.push(...statusFilter.parameters);
  }

  const orderDirection = direction === "desc" ? "DESC" : "ASC";
  const latestFirst = direction === "desc" ? "ASC" : "DESC";
  let orderBy: string;
  if (kind === "albums" && sort === "played") {
    orderBy = `played.last_played_at ${latestFirst}, album.id`;
  } else if (kind === "albums" && sort === "plays") {
    orderBy = `played.play_count ${latestFirst}, played.last_played_at ${latestFirst}, album.id`;
  } else if (kind === "tracks" && sort === "plays") {
    orderBy = `${TRACK_PLAY_COUNT} ${latestFirst}, ${recentMediaOrder(kind, sourceFilter, availableOnly, direction)}, track.id`;
    orderParameters.push(userId ?? -1);
  } else if (kind === "artists" && sort === "played") {
    orderBy = `played.last_played_at ${latestFirst}, artist.id`;
  } else if (kind === "artists" && sort === "plays") {
    orderBy = `played.play_count ${latestFirst}, played.last_played_at ${latestFirst}, artist.id`;
  } else if (kind === "tracks" && sort === "played") {
    orderBy = `MAX(played.last_played_at) ${latestFirst}, track.id`;
  } else if (sort === "released" && kind !== "genres") {
    const dated = (alias: string) =>
      `CASE WHEN ${alias}.release_date GLOB '[0-9][0-9][0-9][0-9]*' THEN ${alias}.release_date END`;
    const released =
      kind === "artists"
        ? `(SELECT MAX(${dated("release_album")}) FROM library_albums AS release_album WHERE release_album.artist_id = artist.id)`
        : kind === "tracks"
          ? `MAX(${dated("album")})`
          : dated("album");
    orderBy = `${released} IS NULL, ${released} ${latestFirst}, ${idExpression}`;
  } else if (favorites && sort === "favorited") {
    orderBy = `favorite.value ${latestFirst}, ${idExpression}`;
  } else if (kind === "albums" && sort === "random") {
    orderBy = "random()";
  } else if (sort === "newest") {
    orderBy = recentMediaOrder(kind, sourceFilter, availableOnly, direction);
    orderBy += kind === "albums" ? ", album.id" : kind === "artists" ? ", artist.id" : ", track.id";
  } else if (sort === "artist" && kind !== "artists") {
    const artistName =
      kind === "tracks" ? "coalesce(nullif(track.artist_name, ''), artist.name)" : "artist.name";
    orderBy = `${artistName} COLLATE NOCASE ${orderDirection}, ${kind === "albums" ? "album.title" : "track.title"} COLLATE NOCASE ${orderDirection}`;
    if (kind === "albums") orderBy += ", album.id";
    else orderBy += ", track.id";
  } else if (kind === "artists") {
    orderBy = `coalesce(artist.sort_name, artist.name) COLLATE NOCASE ${orderDirection}, artist.name COLLATE NOCASE ${orderDirection}, artist.id ${orderDirection}`;
  } else {
    orderBy = `${kind === "albums" ? "album.title" : "track.title"} COLLATE NOCASE ${orderDirection}`;
    if (kind === "albums") orderBy += `, album.id ${orderDirection}`;
    else orderBy += `, track.id ${orderDirection}`;
  }

  return {
    from,
    idExpression,
    where: where.join(" AND "),
    parameters: [...joinParameters, ...parameters],
    orderBy,
    orderParameters,
    groupBy,
  };
}

function getPageLibrary(
  kind: string,
  ids: number[],
  sourceFilter: string | null,
  availableOnly: LibraryAvailability,
  albumId: string | number | null = null,
) {
  if (!ids.length) return { artists: [], albums: [], tracks: [] };
  const alias = kind === "artists" ? "artist" : kind === "albums" ? "album" : "track";
  const conditions = [`${alias}.id IN (${ids.map(() => "?").join(",")})`];
  const parameters: unknown[] = [...ids];
  const sourceClause = mediaSourcePredicate(sourceFilter, "media");
  if (sourceClause.sql) {
    conditions.push(sourceClause.sql);
    parameters.push(...sourceClause.parameters);
  }
  if (availableOnly === true) conditions.push("media.available = 1");
  if (kind === "tracks" && albumId) {
    conditions.push("album.id = ?");
    parameters.push(Number(albumId));
  }
  const rows = db
    .prepare<unknown[], LibraryCanonicalRow>(
      `${CANONICAL_SELECT}
     ${CANONICAL_FROM}
     WHERE ${conditions.join(" AND ")}
     ORDER BY artist.sort_name COLLATE NOCASE, artist.name COLLATE NOCASE,
       album.title COLLATE NOCASE, album_track.disc_number, album_track.track_number,
       track.title COLLATE NOCASE, media.path COLLATE NOCASE`,
    )
    .iterate(...parameters);
  return buildLibraryFromRows(rows);
}

type AlbumTrackSummaryRow = {
  artist_id: LibraryArtistsRow["id"];
  artist_identity_key: LibraryArtistsRow["identity_key"];
  artist_mbid: LibraryArtistsRow["mbid"];
  artist_name: LibraryArtistsRow["name"];
  artist_sort_name: LibraryArtistsRow["sort_name"];
  artist_metadata_json: LibraryArtistsRow["metadata_json"];
  album_id: LibraryAlbumsRow["id"];
  album_identity_key: LibraryAlbumsRow["identity_key"];
  album_mbid: LibraryAlbumsRow["mbid"];
  album_release_group_mbid: LibraryAlbumsRow["release_group_mbid"];
  album_title: LibraryAlbumsRow["title"];
  album_artist: LibraryAlbumsRow["album_artist"];
  album_release_date: LibraryAlbumsRow["release_date"];
  album_created_at: LibraryAlbumsRow["created_at"];
  album_metadata_json: LibraryAlbumsRow["metadata_json"];
  sources: string | null;
  friend_library_ids?: string | null;
  available: number | null;
  release_tagged: number | null;
};

type AlbumTrackPageOptions = {
  query?: string;
  genre?: string;
  sort?: string;
  direction?: string;
  artistId?: string | number | null;
  includeGenres?: boolean;
};

function buildAlbumTrackPageQuery(
  albumId: string | number,
  sourceFilter: string | null,
  {
    query = "",
    genre = "",
    sort = "album",
    direction = "asc",
    artistId = null,
  }: AlbumTrackPageOptions = {},
) {
  const conditions = ["album.id = ?"];
  const parameters: unknown[] = [];
  const mediaConditions = [
    "media.track_id = track.id",
    albumMediaCondition("media", "album_track"),
  ];
  const sourceClause = mediaSourcePredicate(sourceFilter, "media");
  if (sourceClause.sql) {
    mediaConditions.push(sourceClause.sql);
    parameters.push(...sourceClause.parameters);
  }
  parameters.push(Number(albumId));
  if (artistId) {
    conditions.push("artist.id = ?");
    parameters.push(Number(artistId));
  }
  if (query) {
    const pattern = `%${escapeLike(query)}%`;
    conditions.push(
      `(${["track.title", "track.artist_name", "album.title", "album.album_artist", "artist.name"]
        .map((field) => `lower(coalesce(${field}, '')) LIKE ? ESCAPE '\\'`)
        .join(" OR ")})`,
    );
    parameters.push(
      ...[
        "track.title",
        "track.artist_name",
        "album.title",
        "album.album_artist",
        "artist.name",
      ].map(() => pattern),
    );
  }
  if (genre) {
    const predicate = genrePredicate(["artist", "album", "track"], genre);
    conditions.push(predicate.sql);
    parameters.push(...predicate.parameters);
  }
  const orderDirection = direction === "desc" ? "DESC" : "ASC";
  const orderBy =
    sort === "album"
      ? "album_track.disc_number ASC, album_track.track_number ASC"
      : sort === "newest"
        ? recentMediaOrder("tracks", sourceFilter, false, direction)
        : sort === "artist"
          ? `coalesce(nullif(track.artist_name, ''), artist.name) COLLATE NOCASE ${orderDirection}, track.title COLLATE NOCASE ${orderDirection}`
          : `track.title COLLATE NOCASE ${orderDirection}`;
  return {
    from: `FROM library_tracks AS track
      JOIN library_album_tracks AS album_track ON album_track.track_id = track.id
      JOIN library_albums AS album ON album.id = album_track.album_id
      JOIN library_artists AS artist ON artist.id = album.artist_id
      LEFT JOIN library_media_files AS media ON ${mediaConditions.join(" AND ")}`,
    where: conditions.join(" AND "),
    parameters,
    orderBy,
  };
}

function getAlbumTrackSummary(albumId: string | number, sourceFilter: string | null) {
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
  parameters.push(Number(albumId));
  const row = db
    .prepare<unknown[], AlbumTrackSummaryRow>(
      `SELECT
       artist.id AS artist_id,
       artist.identity_key AS artist_identity_key,
       artist.mbid AS artist_mbid,
       artist.name AS artist_name,
       artist.sort_name AS artist_sort_name,
       artist.metadata_json AS artist_metadata_json,
       album.id AS album_id,
       album.identity_key AS album_identity_key,
       album.mbid AS album_mbid,
       album.release_group_mbid AS album_release_group_mbid,
       album.title AS album_title,
       album.album_artist AS album_artist,
       album.release_date AS album_release_date,
       album.created_at AS album_created_at,
       album.metadata_json AS album_metadata_json,
       GROUP_CONCAT(DISTINCT media.source) AS sources,
       GROUP_CONCAT(DISTINCT CASE WHEN media.available = 1 THEN media.friend_library_id END) AS friend_library_ids,
       MAX(media.available) AS available,
       MAX(media.available AND media.release_tagged) AS release_tagged
     FROM library_albums AS album
     JOIN library_artists AS artist ON artist.id = album.artist_id
     JOIN library_album_tracks AS album_track ON album_track.album_id = album.id
     LEFT JOIN library_media_files AS media ON ${mediaConditions.join(" AND ")}
     WHERE album.id = ?
     GROUP BY album.id`,
    )
    .get(...parameters);
  if (!row) return { artist: null, album: null };
  const sources = parseSources(row.sources);
  const friendLibraryIds = parseSources(row.friend_library_ids ?? null);
  const artistManagement = getManagementMap("artist").get(row.artist_id) || null;
  const albumManagement = getManagementMap("album").get(row.album_id) || null;
  const artistMetadata = readLibraryMetadata(row.artist_metadata_json);
  const albumMetadata = readLibraryMetadata(row.album_metadata_json);
  const albumCredits = creditsByAlbumIds([row.album_id]).get(row.album_id) ?? [];
  return {
    artist: {
      id: row.artist_id,
      identityKey: row.artist_identity_key,
      mbid: row.artist_mbid,
      name: row.artist_name,
      sortName: row.artist_sort_name,
      metadata: artistMetadata,
      monitored: artistMetadata?.monitored === true,
      albumIds: [row.album_id],
      managed: Boolean(artistManagement),
      monitorMode: artistManagement?.monitorMode ?? null,
      sources,
      ...(friendLibraryIds.length && { friendLibraryIds }),
      available: Boolean(row.available),
    },
    album: {
      id: row.album_id,
      identityKey: row.album_identity_key,
      mbid: row.album_mbid,
      releaseGroupMbid: row.album_release_group_mbid,
      artistId: row.artist_id,
      title: row.album_title,
      albumArtist: row.album_artist,
      releaseDate: row.album_release_date,
      createdAt: row.album_created_at,
      metadata: albumMetadata,
      monitored: isAlbumMonitored(albumMetadata, albumManagement),
      ...(albumCredits.length && { creditedArtistMbids: albumCredits }),
      ...(row.release_tagged && { releaseTagged: true as const }),
      trackIds: [],
      managed: Boolean(albumManagement),
      monitorMode: albumManagement?.monitorMode ?? null,
      sources,
      ...(friendLibraryIds.length && { friendLibraryIds }),
      available: Boolean(row.available),
    },
  };
}

function getAlbumTrackPageLibrary(
  albumId: string | number,
  sourceFilter: string | null,
  ids: number[],
) {
  if (!ids.length) return { artists: [], albums: [], tracks: [] };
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
  parameters.push(Number(albumId), ...ids);
  const rows = db
    .prepare<unknown[], LibraryCanonicalRow>(
      `${CANONICAL_SELECT}
     FROM library_tracks AS track
     JOIN library_album_tracks AS album_track ON album_track.track_id = track.id
     JOIN library_albums AS album ON album.id = album_track.album_id
     JOIN library_artists AS artist ON artist.id = album.artist_id
     LEFT JOIN library_media_files AS media ON ${mediaConditions.join(" AND ")}
     WHERE album.id = ? AND track.id IN (${ids.map(() => "?").join(",")})
     ORDER BY album_track.disc_number, album_track.track_number,
       track.title COLLATE NOCASE, media.path COLLATE NOCASE`,
    )
    .iterate(...parameters);
  return buildLibraryFromRows(rows);
}

function getAlbumTrackPage(
  albumId: string | number,
  sourceFilter: string | null,
  page: number,
  currentPageSize: number,
  options: AlbumTrackPageOptions = {},
) {
  const queryDefinition = buildAlbumTrackPageQuery(albumId, sourceFilter, options);
  const total = Number(
    db
      .prepare<unknown[], { total: number }>(
        `SELECT COUNT(DISTINCT track.id) AS total
     ${queryDefinition.from}
     WHERE ${queryDefinition.where}`,
      )
      .get(...queryDefinition.parameters)?.total || 0,
  );
  const pageIds = db
    .prepare<unknown[], { page_id: number }>(
      `SELECT track.id AS page_id
     ${queryDefinition.from}
     WHERE ${queryDefinition.where}
     GROUP BY track.id
     ORDER BY ${queryDefinition.orderBy}, album_track.disc_number, album_track.track_number,
       media.path COLLATE NOCASE
     LIMIT ? OFFSET ?`,
    )
    .all(...queryDefinition.parameters, currentPageSize, (page - 1) * currentPageSize)
    .map((row) => row.page_id);
  const library = getAlbumTrackPageLibrary(albumId, sourceFilter, pageIds);
  const tracksById = new Map(library.tracks.map((track) => [track.id, track]));
  const pageItems = pageIds.map((id) => tracksById.get(id)).filter((track) => track !== undefined);
  const summary = getAlbumTrackSummary(albumId, sourceFilter);
  const stats = getAlbumStats([Number(albumId)], sourceFilter).get(String(albumId));
  const album = summary.album;
  const albums = album
    ? [
        {
          ...album,
          trackIds: pageItems.map((track) => track.id),
          trackCount: total,
          availableTrackCount: stats?.availableTrackCount ?? 0,
        },
      ]
    : [];
  return {
    kind: "tracks" as const,
    page,
    pageSize: currentPageSize,
    total,
    hasMore: page * currentPageSize < total,
    items: pageItems,
    artists: summary.artist ? [summary.artist] : [],
    albums,
    tracks: pageItems,
    genres:
      options.includeGenres === false
        ? []
        : getLibraryGenreStats({ sourceFilter, availableOnly: false }),
  };
}

export function getAlbumStats(
  albumIds: number[],
  sourceFilter: string | null,
): Map<string, { trackCount: number; availableTrackCount: number }> {
  if (!albumIds.length) return new Map();
  const conditions = [`album_track.album_id IN (${albumIds.map(() => "?").join(",")})`];
  const parameters: unknown[] = [];
  const mediaConditions = [
    "media.track_id = album_track.track_id",
    albumMediaCondition("media", "album_track"),
  ];
  const sourceClause = mediaSourcePredicate(sourceFilter, "media");
  if (sourceClause.sql) {
    mediaConditions.push(sourceClause.sql);
    parameters.push(...sourceClause.parameters);
  }
  parameters.push(...albumIds);
  const rows = db
    .prepare<unknown[], { album_id: number; track_count: number; available_track_count: number }>(
      `SELECT
       album_track.album_id AS album_id,
       COUNT(DISTINCT album_track.track_id) AS track_count,
       COUNT(DISTINCT CASE WHEN media.available = 1 THEN album_track.track_id END) AS available_track_count
     FROM library_album_tracks AS album_track
     LEFT JOIN library_media_files AS media
       ON ${mediaConditions.join(" AND ")}
     WHERE ${conditions.join(" AND ")}
     GROUP BY album_track.album_id`,
    )
    .all(...parameters);
  return new Map(
    rows.map((row) => [
      String(row.album_id),
      {
        trackCount: Number(row.track_count),
        availableTrackCount: Number(row.available_track_count),
      },
    ]),
  );
}

export type LibraryFavorites = Record<"artist" | "album" | "song", Map<string, number>>;

type LibraryPageOptions = LibraryScope & {
  kind?: string;
  page?: unknown;
  pageSize?: number | string;
  offset?: number | string | null;
  query?: unknown;
  genre?: unknown;
  status?: LibraryStatus | null;
  sort?: unknown;
  direction?: unknown;
  artistId?: string | number | null;
  albumId?: string | number | null;
  userId?: number | null;
  favorites?: LibraryFavorites | null;
  includeGenres?: boolean;
};

type LibraryPageItems = {
  artists: ReturnType<typeof getLibraryArtistPage>["artists"][number][];
  albums: (LibraryAlbum & { trackCount: number; availableTrackCount: number })[];
  tracks: LibraryTrack[];
  genres: LibraryGenre[];
};

type LibraryPage<Kind extends keyof LibraryPageItems = keyof LibraryPageItems> = {
  [PageKind in Kind]: {
    kind: PageKind;
    page: number;
    pageSize: number;
    total: number;
    hasMore: boolean;
    items: LibraryPageItems[PageKind];
    artists: LibraryArtist[];
    albums: LibraryAlbum[];
    tracks: LibraryTrack[];
    genres: LibraryGenre[];
  };
}[Kind];

function queryReleasedTrackIds({
  sourceFilter,
  availableOnly,
  limit,
  offset,
}: {
  sourceFilter: string | null;
  availableOnly: LibraryAvailability;
  limit: number;
  offset: number;
}): number[] | null {
  const needed = offset + limit;
  if (needed > 1000) return null;
  const media = pageMediaExists("tracks", sourceFilter, availableOnly);
  const trackMediaWhere = media.sql.replace(/\btrack\.id\b/g, "album_track.track_id");
  const rows = db
    .prepare<unknown[], { track_id: number; release_date: string }>(
      `SELECT album_track.track_id, album.release_date
       FROM library_albums AS album INDEXED BY idx_library_albums_release_date
       JOIN library_album_tracks AS album_track ON album_track.album_id = album.id
       WHERE album.release_date GLOB '[0-9][0-9][0-9][0-9]*'
         AND ${trackMediaWhere}
       ORDER BY album.release_date DESC`,
    )
    .iterate(...media.parameters);
  const seen = new Map<number, string>();
  let cutoffDate: string | null = null;
  for (const row of rows) {
    if (cutoffDate !== null && row.release_date < cutoffDate) break;
    if (seen.has(row.track_id)) continue;
    seen.set(row.track_id, row.release_date);
    if (cutoffDate === null && seen.size >= needed) {
      cutoffDate = row.release_date;
    }
  }
  if (seen.size < needed) return null;
  return [...seen.entries()]
    .sort((left, right) => (right[1] < left[1] ? -1 : right[1] > left[1] ? 1 : left[0] - right[0]))
    .slice(offset, offset + limit)
    .map(([id]) => id);
}

export function getLibraryPage<Kind extends keyof LibraryPageItems>(
  options: LibraryPageOptions & { kind: Kind },
): LibraryPage<Kind>;
export function getLibraryPage(
  options?: LibraryPageOptions & { kind?: undefined },
): LibraryPage<"albums">;
export function getLibraryPage(options?: LibraryPageOptions): LibraryPage;
export function getLibraryPage({
  source = null,
  availableOnly = false,
  kind = "albums",
  page = 1,
  pageSize: requestedPageSize = DEFAULT_PAGE_SIZE,
  offset = null,
  query = "",
  genre = "",
  status = null,
  sort = null,
  direction = "asc",
  artistId = null,
  albumId: albumReference = null,
  userId = null,
  favorites = null,
  includeGenres = true,
}: LibraryPageOptions = {}): LibraryPage {
  const albumId =
    text(albumReference) && !/^\d+$/.test(text(albumReference))
      ? (resolveLibraryReferenceIds(
          "library_albums",
          [text(albumReference)],
          ["release_group_mbid", "mbid"],
        )[0] ?? -1)
      : albumReference;
  const normalizedKind = text(kind).toLocaleLowerCase();
  if (!isPageKind(normalizedKind)) {
    throw new Error(`Unsupported library page kind: ${normalizedKind}`);
  }
  const sourceFilter = normalizeSource(source);
  const normalizedQuery = text(query).toLocaleLowerCase();
  const normalizedGenre = text(genre);
  const normalizedDirection = text(direction).toLocaleLowerCase();
  const normalizedSort =
    text(sort).toLocaleLowerCase() || (normalizedKind === "tracks" && albumId ? "album" : "name");
  const currentPage = pageNumber(page);
  const currentPageSize = pageSize(
    requestedPageSize,
    normalizedKind === "artists" ? MAX_ARTIST_PROJECTION_PAGE_SIZE : MAX_PAGE_SIZE,
  );
  const currentOffset =
    offset == null
      ? (currentPage - 1) * currentPageSize
      : Math.max(0, Number.parseInt(String(offset), 10) || 0);

  if (normalizedKind === "genres") {
    let collection = getLibraryGenreStats({ sourceFilter, availableOnly });
    if (normalizedQuery) {
      collection = collection.filter((entry) =>
        entry.name.toLocaleLowerCase().includes(normalizedQuery),
      );
    }
    if (normalizedDirection === "desc") collection = [...collection].reverse();
    const total = collection.length;
    const items = collection.slice(
      (currentPage - 1) * currentPageSize,
      currentPage * currentPageSize,
    );
    return {
      kind: normalizedKind,
      page: currentPage,
      pageSize: currentPageSize,
      total,
      hasMore: currentPage * currentPageSize < total,
      items,
      artists: [],
      albums: [],
      tracks: [],
      genres: getLibraryGenreStats({ sourceFilter, availableOnly }),
    };
  }

  if (normalizedKind === "tracks" && albumId && availableOnly !== true) {
    return getAlbumTrackPage(albumId, sourceFilter, currentPage, currentPageSize, {
      query: normalizedQuery,
      genre: normalizedGenre,
      sort: normalizedSort,
      direction: normalizedDirection,
      artistId,
      includeGenres,
    });
  }

  const queryDefinition = buildPageQuery({
    kind: normalizedKind,
    sourceFilter,
    availableOnly,
    query: normalizedQuery,
    genre: normalizedGenre,
    status,
    sort: normalizedSort,
    direction: normalizedDirection,
    artistId,
    albumId,
    userId,
    favorites,
  });
  const unfilteredTrackRelationsOnlyForSort =
    normalizedKind === "tracks" &&
    !artistId &&
    !albumId &&
    !genre &&
    !status &&
    !favorites &&
    !normalizedQuery &&
    normalizedSort !== "played" &&
    normalizedSort !== "plays";
  const countMedia = unfilteredTrackRelationsOnlyForSort
    ? pageMediaExists("tracks", sourceFilter, availableOnly)
    : null;
  const total = countMedia
    ? getPageTotal(
        `SELECT COUNT(*) AS total
         FROM library_tracks AS track
         WHERE ${countMedia.sql}`,
        countMedia.parameters,
      )
    : getPageTotal(
        `SELECT COUNT(DISTINCT ${queryDefinition.idExpression}) AS total
         ${queryDefinition.from}
         WHERE ${queryDefinition.where}`,
        queryDefinition.parameters,
      );
  const fastReleasedTrackIds =
    unfilteredTrackRelationsOnlyForSort &&
    normalizedSort === "released" &&
    normalizedDirection !== "desc"
      ? queryReleasedTrackIds({
          sourceFilter,
          availableOnly,
          limit: currentPageSize,
          offset: currentOffset,
        })
      : null;
  const matchingIds = `SELECT ${queryDefinition.idExpression} AS page_id
     ${queryDefinition.from}
     WHERE ${queryDefinition.where}`;
  const broadTrackSearch =
    normalizedKind === "tracks" &&
    normalizedQuery &&
    normalizedSort === "name" &&
    !queryDefinition.groupBy &&
    !favorites &&
    currentOffset + currentPageSize <= 1000 &&
    total > getPageTotal("SELECT COUNT(*) AS total FROM library_tracks", []) / 2;
  const pageQuery = broadTrackSearch
    ? `SELECT track.id AS page_id
       FROM library_tracks AS track INDEXED BY idx_library_tracks_title
       CROSS JOIN library_search_documents AS search_document
       CROSS JOIN library_search_fts AS search_fts
       WHERE search_document.entity_kind = 'track' AND search_document.entity_id = track.id
         AND search_fts.rowid = search_document.id AND library_search_fts MATCH ?
         AND ${queryDefinition.where}
       ORDER BY ${queryDefinition.orderBy}`
    : `${matchingIds}
     ${queryDefinition.groupBy ? `GROUP BY ${queryDefinition.groupBy}` : ""}
     ORDER BY ${queryDefinition.orderBy}`;
  const ids =
    fastReleasedTrackIds ??
    db
      .prepare<unknown[], { page_id: number }>(
        `${pageQuery}
       LIMIT ? OFFSET ?`,
      )
      .all(
        ...queryDefinition.parameters,
        ...queryDefinition.orderParameters,
        currentPageSize,
        currentOffset,
      )
      .map((row) => row.page_id);
  if (normalizedKind === "artists") {
    const library = getLibraryArtistPage({
      source: sourceFilter,
      availableOnly,
      artistIds: ids,
      includeStats: true,
    });
    const artistsById = new Map(library.artists.map((artist) => [String(artist.id), artist]));
    const items = ids
      .map((id) => artistsById.get(String(id)))
      .filter((artist) => artist !== undefined);
    return {
      kind: normalizedKind,
      page: currentPage,
      pageSize: currentPageSize,
      total,
      hasMore: currentPage * currentPageSize < total,
      items,
      artists: items,
      albums: [],
      tracks: [],
      genres: includeGenres ? getLibraryGenreStats({ sourceFilter, availableOnly }) : [],
    };
  }
  const library = getPageLibrary(normalizedKind, ids, sourceFilter, availableOnly, albumId);
  const artistsById = new Map(library.artists.map((artist) => [String(artist.id), artist]));
  const albumsById = new Map(library.albums.map((album) => [String(album.id), album]));
  const albumStats = getAlbumStats(
    library.albums.map((album) => album.id),
    sourceFilter,
  );
  const withAlbumStats = (album: LibraryAlbum) => {
    const stats = albumStats.get(String(album.id));
    return {
      ...album,
      trackCount: stats?.trackCount ?? album.trackIds.length,
      availableTrackCount: stats?.availableTrackCount ?? 0,
    };
  };
  const albumItems =
    normalizedKind === "albums"
      ? ids
          .map((id) => library.albums.find((entity) => String(entity.id) === String(id)))
          .filter((entity) => entity !== undefined)
          .map(withAlbumStats)
      : [];
  const trackItems =
    normalizedKind === "tracks"
      ? ids
          .map((id) => library.tracks.find((entity) => String(entity.id) === String(id)))
          .filter((entity) => entity !== undefined)
      : [];

  const relatedAlbums =
    normalizedKind === "tracks"
      ? [
          ...new Set(
            trackItems.flatMap((track) => track.albums.map((entry) => String(entry.albumId))),
          ),
        ]
          .map((id) => albumsById.get(id))
          .filter((album) => album !== undefined)
          .map(withAlbumStats)
      : albumItems;
  const relatedArtists: LibraryArtist[] = relatedAlbums
    .map((album) => artistsById.get(String(album.artistId)))
    .filter((artist) => artist !== undefined)
    .filter(
      (artist, index, values) =>
        values.findIndex((candidate) => candidate.id === artist.id) === index,
    );
  if (artistId && !relatedArtists.some((artist) => String(artist.id) === String(artistId))) {
    relatedArtists.push(
      ...getLibraryArtistPage({
        source: sourceFilter,
        artistIds: [artistId],
      }).artists,
    );
  }

  const genres = includeGenres ? getLibraryGenreStats({ sourceFilter, availableOnly }) : [];
  if (normalizedKind === "albums") {
    return {
      kind: normalizedKind,
      page: currentPage,
      pageSize: currentPageSize,
      total,
      hasMore: currentPage * currentPageSize < total,
      items: albumItems,
      artists: relatedArtists,
      albums: relatedAlbums,
      tracks: [],
      genres,
    };
  }
  return {
    kind: normalizedKind,
    page: currentPage,
    pageSize: currentPageSize,
    total,
    hasMore: currentPage * currentPageSize < total,
    items: trackItems,
    artists: relatedArtists,
    albums: relatedAlbums,
    tracks: trackItems,
    genres,
  };
}

function sampleUnfilteredRandomTrackIds({
  sourceFilter,
  limit,
  excluded,
}: {
  sourceFilter: string | null;
  limit: number;
  excluded: number[];
}): { trackIds: number[]; hasMore: boolean } | null {
  const maxId = Number(
    db
      .prepare<[], { maximum: number | null }>("SELECT max(id) AS maximum FROM library_tracks")
      .get()?.maximum || 0,
  );
  if (maxId <= 0) return { trackIds: [], hasMore: false };

  const excludedSet = new Set(excluded);
  let excludedInRange = 0;
  for (const id of excludedSet) {
    if (id >= 1 && id <= maxId) excludedInRange += 1;
  }
  const remainingSpan = maxId - excludedInRange;
  if (remainingSpan <= 0) return { trackIds: [], hasMore: false };

  const target = limit + 1;
  const probeSize = Math.min(remainingSpan, Math.max(target * 4, 200), 500);
  const probes: number[] = [];

  if (remainingSpan <= probeSize) {
    for (let id = 1; id <= maxId; id += 1) {
      if (!excludedSet.has(id)) probes.push(id);
    }
  } else {
    const picked = new Set<number>();
    const maxAttempts = probeSize * 6;
    for (let attempt = 0; attempt < maxAttempts && picked.size < probeSize; attempt += 1) {
      const candidate = Math.floor(Math.random() * maxId) + 1;
      if (!excludedSet.has(candidate)) picked.add(candidate);
    }
    probes.push(...picked);
  }

  if (probes.length === 0) return null;

  const media = pageMediaExists("tracks", sourceFilter, true);
  const rows = db
    .prepare<unknown[], { id: number }>(
      `SELECT track.id
       FROM library_tracks AS track
       WHERE track.id IN (${probes.map(() => "?").join(",")})
         AND ${media.sql}`,
    )
    .all(...probes, ...media.parameters)
    .map((row) => row.id);

  if (rows.length >= target || remainingSpan <= probeSize) {
    const shuffled = shuffle(rows);
    return {
      trackIds: shuffled.slice(0, limit),
      hasMore: shuffled.length > limit,
    };
  }
  return null;
}

export function getLibraryTrackQueueIds({
  source = null,
  query = "",
  genre = "",
  status = null,
  sort = null,
  direction = "asc",
  artistId = null,
  userId = null,
  favorites = null,
  shuffle: shouldShuffle = false,
  offset = 0,
  limit = 50,
  exclude = [],
}: {
  source?: string | null;
  query?: string;
  genre?: string;
  status?: LibraryStatus | null;
  sort?: string | null;
  direction?: string;
  artistId?: string | number | null;
  userId?: number | null;
  favorites?: LibraryFavorites | null;
  shuffle?: boolean;
  offset?: number;
  limit?: number;
  exclude?: (number | string)[];
} = {}): { trackIds: number[]; hasMore: boolean } {
  const sourceFilter = normalizeSource(source);
  const normalizedQuery = text(query).toLocaleLowerCase();
  const normalizedGenre = text(genre);
  const normalizedDirection = text(direction).toLocaleLowerCase();
  const requestedSort = text(sort).toLocaleLowerCase() || "name";
  const playedOnly = requestedSort === "played" || requestedSort === "plays";
  const normalizedSort = shouldShuffle && !playedOnly ? "name" : requestedSort;
  const boundedLimit = Math.max(1, Math.min(MAX_PAGE_SIZE, Math.trunc(limit) || 50));
  const boundedOffset = Math.max(0, Math.trunc(offset) || 0);
  const excludedIds = [
    ...new Set(exclude.map(Number).filter((id) => Number.isSafeInteger(id) && id > 0)),
  ];

  if (
    shouldShuffle &&
    !playedOnly &&
    !normalizedQuery &&
    !normalizedGenre &&
    !status &&
    !artistId &&
    !favorites
  ) {
    const sampled = sampleUnfilteredRandomTrackIds({
      sourceFilter,
      limit: boundedLimit,
      excluded: excludedIds,
    });
    if (sampled) return sampled;
  }

  const queryDefinition = buildPageQuery({
    kind: "tracks",
    sourceFilter,
    availableOnly: true,
    query: normalizedQuery,
    genre: normalizedGenre,
    status,
    sort: normalizedSort,
    direction: normalizedDirection,
    artistId,
    albumId: null,
    userId,
    favorites,
  });

  const whereParts = [queryDefinition.where];
  const whereParams = [...queryDefinition.parameters];
  if (excludedIds.length > 0) {
    whereParts.push("track.id NOT IN (SELECT value FROM json_each(?))");
    whereParams.push(JSON.stringify(excludedIds));
  }

  const orderBy = shouldShuffle ? "random()" : queryDefinition.orderBy;
  const orderParams = shouldShuffle ? [] : queryDefinition.orderParameters;
  const limitOffsetSql = shouldShuffle ? "LIMIT ?" : "LIMIT ? OFFSET ?";
  const limitOffsetParams = shouldShuffle ? [boundedLimit + 1] : [boundedLimit + 1, boundedOffset];

  const rows = db
    .prepare<unknown[], { page_id: number }>(
      `SELECT ${queryDefinition.idExpression} AS page_id
       ${queryDefinition.from}
       WHERE ${whereParts.join(" AND ")}
       ${queryDefinition.groupBy ? `GROUP BY ${queryDefinition.groupBy}` : ""}
       ORDER BY ${orderBy}
       ${limitOffsetSql}`,
    )
    .all(...whereParams, ...orderParams, ...limitOffsetParams)
    .map((row) => row.page_id);

  return {
    trackIds: rows.slice(0, boundedLimit),
    hasMore: rows.length > boundedLimit,
  };
}

type AlbumCardRow = AlbumTrackSummaryRow & {
  track_count: number;
  available_track_count: number;
};

function hydrateAlbumCards(albumIds: number[], sourceFilter: string | null) {
  if (!albumIds.length) return { artists: [] as LibraryRowArtist[], albums: [] as LibraryAlbum[] };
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
  parameters.push(...albumIds);
  const rows = db
    .prepare<unknown[], AlbumCardRow>(
      `SELECT
       artist.id AS artist_id,
       artist.identity_key AS artist_identity_key,
       artist.mbid AS artist_mbid,
       artist.name AS artist_name,
       artist.sort_name AS artist_sort_name,
       artist.metadata_json AS artist_metadata_json,
       album.id AS album_id,
       album.identity_key AS album_identity_key,
       album.mbid AS album_mbid,
       album.release_group_mbid AS album_release_group_mbid,
       album.title AS album_title,
       album.album_artist AS album_artist,
       album.release_date AS album_release_date,
       album.created_at AS album_created_at,
       album.metadata_json AS album_metadata_json,
       GROUP_CONCAT(DISTINCT media.source) AS sources,
       GROUP_CONCAT(DISTINCT CASE WHEN media.available = 1 THEN media.friend_library_id END) AS friend_library_ids,
       MAX(media.available) AS available,
       MAX(media.available AND media.release_tagged) AS release_tagged,
       COUNT(DISTINCT album_track.track_id) AS track_count,
       COUNT(DISTINCT CASE WHEN media.available = 1 THEN album_track.track_id END) AS available_track_count
     FROM library_albums AS album
     JOIN library_artists AS artist ON artist.id = album.artist_id
     LEFT JOIN library_album_tracks AS album_track ON album_track.album_id = album.id
     LEFT JOIN library_media_files AS media ON ${mediaConditions.join(" AND ")}
     WHERE album.id IN (${albumIds.map(() => "?").join(",")})
     GROUP BY album.id`,
    )
    .all(...parameters);

  const artistManagement = getManagementMap("artist");
  const albumManagement = getManagementMap("album");
  const albumCredits = creditsByAlbumIds(rows.map((row) => row.album_id));
  const artists = new Map<number, LibraryRowArtist>();
  const albums: LibraryAlbum[] = [];

  for (const row of rows) {
    const sources = parseSources(row.sources);
    const friendLibraryIds = parseSources(row.friend_library_ids ?? null);
    const available = Boolean(row.available);

    let artist = artists.get(row.artist_id);
    if (!artist) {
      const artistMeta = readLibraryMetadata(row.artist_metadata_json);
      const management = artistManagement.get(row.artist_id);
      artist = {
        id: row.artist_id,
        identityKey: row.artist_identity_key,
        mbid: row.artist_mbid,
        name: row.artist_name,
        sortName: row.artist_sort_name,
        metadata: artistMeta,
        monitored: artistMeta?.monitored === true,
        albumIds: [],
        managed: Boolean(management),
        monitorMode: management?.monitorMode ?? null,
        sources: [],
        available: false,
      };
      artists.set(row.artist_id, artist);
    }
    if (!artist.albumIds.includes(row.album_id)) artist.albumIds.push(row.album_id);
    for (const source of sources) {
      if (!artist.sources.includes(source)) artist.sources.push(source);
    }
    if (available) artist.available = true;
    if (friendLibraryIds.length) {
      artist.friendLibraryIds ??= [];
      for (const id of friendLibraryIds) {
        if (!artist.friendLibraryIds.includes(id)) artist.friendLibraryIds.push(id);
      }
    }

    const albumMeta = readLibraryMetadata(row.album_metadata_json);
    const management = albumManagement.get(row.album_id);
    const credits = albumCredits.get(row.album_id);
    albums.push({
      id: row.album_id,
      identityKey: row.album_identity_key,
      mbid: row.album_mbid,
      releaseGroupMbid: row.album_release_group_mbid,
      artistId: row.artist_id,
      title: row.album_title,
      albumArtist: row.album_artist,
      releaseDate: row.album_release_date,
      createdAt: row.album_created_at,
      metadata: albumMeta,
      monitored: isAlbumMonitored(albumMeta, management),
      ...(credits?.length && { creditedArtistMbids: credits }),
      ...(row.release_tagged && { releaseTagged: true as const }),
      trackIds: [],
      trackCount: Number(row.track_count || 0),
      availableTrackCount: Number(row.available_track_count || 0),
      managed: Boolean(management),
      monitorMode: management?.monitorMode ?? null,
      sources,
      source: sources.length === 1 ? sources[0] : null,
      ...(friendLibraryIds.length && { friendLibraryIds }),
      available,
    });
  }

  for (const artist of artists.values()) {
    artist.sources.sort();
    artist.source = artist.sources.length === 1 ? artist.sources[0] : null;
  }

  return { artists: [...artists.values()], albums };
}

function queryHomeAlbumIds({
  sort,
  sourceFilter,
  availableOnly,
  userId,
  limit,
}: {
  sort: string;
  sourceFilter: string | null;
  availableOnly: LibraryAvailability;
  userId: number | null;
  limit: number;
}): number[] {
  const queryDefinition = buildPageQuery({
    kind: "albums",
    sourceFilter,
    availableOnly,
    query: "",
    genre: "",
    status: null,
    sort,
    direction: "asc",
    artistId: null,
    albumId: null,
    userId,
    favorites: null,
  });
  return db
    .prepare<unknown[], { page_id: number }>(
      `SELECT ${queryDefinition.idExpression} AS page_id
       ${queryDefinition.from}
       WHERE ${queryDefinition.where}
       ORDER BY ${queryDefinition.orderBy}
       LIMIT ?`,
    )
    .all(...queryDefinition.parameters, ...queryDefinition.orderParameters, limit)
    .map((row) => row.page_id);
}

function sampleHomeRandomAlbumIds(sourceFilter: string | null, limit: number): number[] {
  const maxId = Number(
    db
      .prepare<[], { maximum: number | null }>("SELECT max(id) AS maximum FROM library_albums")
      .get()?.maximum || 0,
  );
  if (maxId <= 0) return [];
  const probeSize = Math.min(maxId, Math.max(limit * 6, 160), 400);
  const probes: number[] = [];
  if (maxId <= probeSize) {
    for (let id = 1; id <= maxId; id += 1) probes.push(id);
  } else {
    const picked = new Set<number>();
    const maxAttempts = probeSize * 6;
    for (let attempt = 0; attempt < maxAttempts && picked.size < probeSize; attempt += 1) {
      picked.add(Math.floor(Math.random() * maxId) + 1);
    }
    probes.push(...picked);
  }
  const media = pageMediaExists("albums", sourceFilter, true);
  const rows = db
    .prepare<unknown[], { id: number }>(
      `SELECT album.id
       FROM library_albums AS album
       WHERE album.id IN (${probes.map(() => "?").join(",")})
         AND ${media.sql}`,
    )
    .all(...probes, ...media.parameters)
    .map((row) => row.id);
  if (rows.length >= limit || maxId <= probeSize) {
    return shuffle(rows).slice(0, limit);
  }
  return queryHomeAlbumIds({
    sort: "random",
    sourceFilter,
    availableOnly: true,
    userId: null,
    limit,
  });
}

function queryHomeReleasedAlbumIds(sourceFilter: string | null, limit: number): number[] {
  if (sourceFilter?.startsWith("friend:")) {
    const friendId = sourceFilter.slice("friend:".length);
    const dated = db
      .prepare<[string, number], { page_id: number }>(
        `WITH friend_albums AS (
           SELECT DISTINCT album_id
           FROM library_media_files INDEXED BY idx_library_media_files_friend_available_created
           WHERE source = 'friend'
             AND friend_library_id = ?
             AND available = 1
             AND album_id IS NOT NULL
         )
         SELECT album.id AS page_id
         FROM friend_albums
         JOIN library_albums AS album ON album.id = friend_albums.album_id
         WHERE album.release_date >= '0' AND album.release_date < ':'
           AND album.release_date GLOB '[0-9][0-9][0-9][0-9]*'
         ORDER BY album.release_date DESC, album.id
         LIMIT ?`,
      )
      .all(friendId, limit)
      .map((row) => row.page_id);
    if (dated.length >= limit) return dated;
    return queryHomeAlbumIds({
      sort: "released",
      sourceFilter,
      availableOnly: true,
      userId: null,
      limit,
    });
  }
  const media = pageMediaExists("albums", sourceFilter, true);
  const dated = db
    .prepare<unknown[], { page_id: number }>(
      `SELECT album.id AS page_id
       FROM library_albums AS album INDEXED BY idx_library_albums_release_date
       WHERE album.release_date >= '0' AND album.release_date < ':'
         AND album.release_date GLOB '[0-9][0-9][0-9][0-9]*'
         AND ${media.sql}
       ORDER BY album.release_date DESC
       LIMIT ?`,
    )
    .all(...media.parameters, limit)
    .map((row) => row.page_id);
  if (dated.length >= limit) return dated;
  return queryHomeAlbumIds({
    sort: "released",
    sourceFilter,
    availableOnly: true,
    userId: null,
    limit,
  });
}

function queryHomeNewestAlbumIds(sourceFilter: string | null, limit: number): number[] {
  if (sourceFilter?.startsWith("friend:")) {
    const friendId = sourceFilter.slice("friend:".length);
    const rows = db
      .prepare<[string], { album_id: number }>(
        `SELECT album_id
         FROM library_media_files INDEXED BY idx_library_media_files_friend_available_created
         WHERE source = 'friend'
           AND friend_library_id = ?
           AND available = 1
           AND album_id IS NOT NULL
         ORDER BY created_at DESC`,
      )
      .iterate(friendId);
    const collected: number[] = [];
    const seen = new Set<number>();
    for (const row of rows) {
      if (seen.has(row.album_id)) continue;
      seen.add(row.album_id);
      collected.push(row.album_id);
      if (collected.length >= limit) break;
    }
    return collected;
  }
  const hasNullAlbumMedia = Boolean(
    db
      .prepare<[], { found: number }>(
        "SELECT 1 AS found FROM library_media_files WHERE album_id IS NULL LIMIT 1",
      )
      .get()?.found,
  );
  if (hasNullAlbumMedia) {
    return queryHomeAlbumIds({
      sort: "newest",
      sourceFilter,
      availableOnly: LIBRARY_VIEW,
      userId: null,
      limit,
    });
  }
  const conditions = ["album_id IS NOT NULL"];
  const parameters: unknown[] = [];
  const sourceClause = mediaSourcePredicate(sourceFilter, "library_media_files");
  if (sourceClause.sql) {
    conditions.push(sourceClause.sql);
    parameters.push(...sourceClause.parameters);
  }
  const visible = pageMediaExists("albums", sourceFilter, LIBRARY_VIEW);
  const checkVisibleStmt = db.prepare<unknown[], { found: number }>(
    `SELECT 1 AS found FROM library_albums AS album WHERE album.id = ? AND ${visible.sql}`,
  );
  const rows = db
    .prepare<unknown[], { album_id: number; available: number }>(
      `SELECT album_id, available
       FROM library_media_files INDEXED BY idx_library_media_files_created_album
       WHERE ${conditions.join(" AND ")}
       ORDER BY created_at DESC`,
    )
    .iterate(...parameters);

  const collected: number[] = [];
  const seen = new Set<number>();
  for (const row of rows) {
    if (seen.has(row.album_id)) continue;
    seen.add(row.album_id);
    if (row.available === 1 || checkVisibleStmt.get(row.album_id, ...visible.parameters)?.found) {
      collected.push(row.album_id);
      if (collected.length >= limit) break;
    }
  }
  if (collected.length >= limit) return collected;
  return queryHomeAlbumIds({
    sort: "newest",
    sourceFilter,
    availableOnly: LIBRARY_VIEW,
    userId: null,
    limit,
  });
}

function getHomeTotals(sourceFilter: string | null): { total: number; trackTotal: number } {
  const albumQuery = buildPageQuery({
    kind: "albums",
    sourceFilter,
    availableOnly: LIBRARY_VIEW,
    query: "",
    genre: "",
    status: null,
    sort: "newest",
    direction: "asc",
    artistId: null,
    albumId: null,
    userId: null,
    favorites: null,
  });
  const trackQuery = buildPageQuery({
    kind: "tracks",
    sourceFilter,
    availableOnly: true,
    query: "",
    genre: "",
    status: null,
    sort: "newest",
    direction: "asc",
    artistId: null,
    albumId: null,
    userId: null,
    favorites: null,
  });
  const albumTotal = getPageTotal(
    `SELECT COUNT(DISTINCT ${albumQuery.idExpression}) AS total
     ${albumQuery.from}
     WHERE ${albumQuery.where}`,
    albumQuery.parameters,
  );
  const trackTotal = getPageTotal(
    `SELECT COUNT(DISTINCT ${trackQuery.idExpression}) AS total
     ${trackQuery.from}
     WHERE ${trackQuery.where}`,
    trackQuery.parameters,
  );
  return { total: albumTotal + trackTotal, trackTotal };
}

export function getLibraryHome({
  source = null,
  userId = null,
  limit = 20,
}: {
  source?: unknown;
  userId?: number | null;
  limit?: number;
} = {}) {
  const sourceFilter = normalizeSource(source);
  const railLimit = pageSize(limit, MAX_PAGE_SIZE);
  const plays =
    userId == null
      ? []
      : queryHomeAlbumIds({
          sort: "plays",
          sourceFilter,
          availableOnly: LIBRARY_VIEW,
          userId,
          limit: railLimit,
        });
  const played =
    userId == null
      ? []
      : queryHomeAlbumIds({
          sort: "played",
          sourceFilter,
          availableOnly: LIBRARY_VIEW,
          userId,
          limit: railLimit,
        });
  const random = sampleHomeRandomAlbumIds(sourceFilter, railLimit);
  const newest = queryHomeNewestAlbumIds(sourceFilter, railLimit);
  const released = queryHomeReleasedAlbumIds(sourceFilter, railLimit);

  const uniqueAlbumIds = [...new Set([...plays, ...random, ...newest, ...played, ...released])];
  const { artists, albums } = hydrateAlbumCards(uniqueAlbumIds, sourceFilter);
  const genres = getLibraryGenreStats({ sourceFilter, availableOnly: LIBRARY_VIEW });
  const { total, trackTotal } = getHomeTotals(sourceFilter);
  const hasItems = total > 0 || uniqueAlbumIds.length > 0 || genres.length > 0;

  return {
    rails: { plays, random, newest, played, released },
    artists,
    albums,
    genres,
    total,
    trackTotal,
    hasItems,
  };
}
