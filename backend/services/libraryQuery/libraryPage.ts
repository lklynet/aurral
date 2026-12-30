import { db } from "../../config/db-sqlite.ts";
import { ensureLibraryRollups } from "../../config/library-rollups.ts";
import { genreKey } from "../../../lib/genreKey.ts";
import { shuffle } from "../../../lib/shuffle.ts";
import { resolveEffectiveTrackGenresFromIndexed } from "./effectiveGenres.ts";
import { readLibraryMetadata } from "../libraryMetadata.ts";
import { isAlbumMonitored } from "../albumOwnership.ts";
import type { LibraryAlbumsRow, LibraryArtistsRow } from "../../db/rows.ts";
import type { LibraryStatus } from "../../../lib/libraryStatus.ts";
import { parseLibrarySearch, searchKindMatch } from "../librarySearchIndex.ts";
import { getManagementMap } from "../libraryManagementStore.ts";
import {
  albumMediaCondition,
  appendMediaScope,
  buildLibraryFromRows,
  CANONICAL_FROM,
  CANONICAL_SELECT,
  createStatementCache,
  creditsByAlbumIds,
  DEFAULT_PAGE_SIZE,
  getPageTotal,
  isPageKind,
  LIBRARY_VIEW,
  libraryArtistOrder,
  MAX_ARTIST_PROJECTION_PAGE_SIZE,
  MAX_PAGE_SIZE,
  mediaSourcePredicate,
  normalizePositiveIds,
  normalizeSource,
  orderByIds,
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
  albumGenrePredicate,
  artistGenrePredicate,
  likeFilter,
  pageMediaExists,
  pageNumber,
  pageSize,
  recentMediaOrder,
  statusPredicate,
  text,
  TRACK_PLAY_COUNT,
  trackGenrePredicate,
} from "./pageSql.ts";
import { getLibraryGenreStats, getLibraryPageGenres } from "./genres.ts";
import { indexedGenresSelectSql, toIndexedEntityGenres } from "./effectiveGenres.ts";
import {
  artistAlbumIdsSql,
  getExternalPerformerTrackIds,
  getLibraryArtistIdentity,
  resolveLibraryReferenceIds,
} from "./scoped.ts";
import { getLibraryArtistPage, searchTermsSql, type LibraryArtist } from "./subsonicPages.ts";

type EntityPageKind = "artists" | "albums" | "tracks";

const ENTITY_ID_EXPRESSION: Record<EntityPageKind, string> = {
  artists: "artist.id",
  albums: "album.id",
  tracks: "track.id",
};

const ENTITY_KIND_SINGULAR: Record<EntityPageKind, "artist" | "album" | "track"> = {
  artists: "artist",
  albums: "album",
  tracks: "track",
};

type PageQueryInput = {
  kind: EntityPageKind;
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
};

function buildArtistSource(input: PageQueryInput, isPlayedSort: boolean) {
  const where: string[] = [];
  const parameters: unknown[] = [];
  const joinParameters: unknown[] = [];
  let tables = "library_artists AS artist";
  if (input.artistId) {
    where.push("artist.id = ?");
    parameters.push(Number(input.artistId));
  }
  if (input.albumId) {
    where.push(
      "EXISTS (SELECT 1 FROM library_albums AS filter_album WHERE filter_album.id = ? AND filter_album.artist_id = artist.id)",
    );
    parameters.push(Number(input.albumId));
  }
  if (isPlayedSort) {
    tables += `
        JOIN (
          SELECT played_album.artist_id,
            SUM(stats.play_count) AS play_count,
            MAX(stats.last_played_at) AS last_played_at
          FROM play_album_stats AS stats
          JOIN library_albums AS played_album ON played_album.identity_key = stats.album_key
          WHERE stats.user_id = ?
          GROUP BY played_album.artist_id
        ) AS played ON played.artist_id = artist.id`;
    joinParameters.push(input.userId ?? -1);
  }
  return {
    tables,
    selective: Boolean(input.artistId),
    searchableFields: ["artist.name"],
    groupBy: null as string | null,
    where,
    parameters,
    joinParameters,
  };
}

function buildAlbumSource(input: PageQueryInput, isPlayedSort: boolean) {
  const where: string[] = [];
  const parameters: unknown[] = [];
  const joinParameters: unknown[] = [];
  let tables =
    "library_albums AS album JOIN library_artists AS artist ON artist.id = album.artist_id";
  if (input.artistId) {
    where.push(`album.id IN (${artistAlbumIdsSql("id", "?")})`);
    parameters.push(Number(input.artistId), Number(input.artistId));
  }
  if (input.albumId) {
    where.push("album.id = ?");
    parameters.push(Number(input.albumId));
  }
  if (isPlayedSort) {
    tables += `
        JOIN play_album_stats AS played
          ON played.user_id = ? AND played.album_key = album.identity_key`;
    joinParameters.push(input.userId ?? -1);
  }
  return {
    tables,
    selective: Boolean(input.artistId || input.albumId),
    searchableFields: ["album.title", "album.album_artist", "artist.name"],
    groupBy: null as string | null,
    where,
    parameters,
    joinParameters,
  };
}

const TRACK_RELATION_SORTS = new Set(["artist", "played", "plays", "released"]);

function trackSourceNeedsRelations(input: PageQueryInput, hasSearchMatch: boolean) {
  return (
    Boolean(input.artistId || input.albumId || input.genre || input.status === "missing") ||
    TRACK_RELATION_SORTS.has(input.sort) ||
    Boolean(input.query && !hasSearchMatch)
  );
}

function buildTrackSource(input: PageQueryInput, isPlayedSort: boolean, hasSearchMatch: boolean) {
  const where: string[] = [];
  const parameters: unknown[] = [];
  const joinParameters: unknown[] = [];
  const needsRelations = trackSourceNeedsRelations(input, hasSearchMatch);
  let externalTrackIds: number[] = [];
  let tables = needsRelations
    ? `library_tracks AS track
      JOIN library_album_tracks AS album_track ON album_track.track_id = track.id
      JOIN library_albums AS album ON album.id = album_track.album_id
      JOIN library_artists AS artist ON artist.id = album.artist_id`
    : "library_tracks AS track";
  if (input.artistId) {
    const numericArtistId = Number(input.artistId);
    const artist = input.albumId ? null : getLibraryArtistIdentity(numericArtistId);
    externalTrackIds = artist
      ? getExternalPerformerTrackIds({
          artistId: artist.id,
          mbid: artist.mbid,
          name: artist.name,
          revision: artist.revision,
        })
      : [];
    if (externalTrackIds.length) {
      where.push("(artist.id = ? OR track.id IN (SELECT value FROM json_each(?)))");
      parameters.push(numericArtistId, JSON.stringify(externalTrackIds));
    } else {
      where.push("artist.id = ?");
      parameters.push(numericArtistId);
    }
  }
  if (input.albumId) {
    where.push("album.id = ?");
    parameters.push(Number(input.albumId));
  }
  if (isPlayedSort) {
    tables += `
      JOIN play_track_title_stats AS played
        ON played.user_id = ?
        AND track.title = played.title COLLATE NOCASE
        AND (track.artist_name = played.artist COLLATE NOCASE OR artist.name = played.artist COLLATE NOCASE)`;
    joinParameters.push(input.userId ?? -1);
  }
  return {
    tables,
    selective: Boolean(input.albumId || (input.artistId && !externalTrackIds.length)),
    searchableFields: [
      "track.title",
      "track.artist_name",
      "album.title",
      "album.album_artist",
      "artist.name",
    ],
    groupBy: needsRelations ? "track.id" : null,
    where,
    parameters,
    joinParameters,
  };
}

function buildEntitySource(input: PageQueryInput, hasSearchMatch: boolean) {
  const isPlayedSort = input.sort === "played" || input.sort === "plays";
  if (input.kind === "artists") return buildArtistSource(input, isPlayedSort);
  if (input.kind === "albums") return buildAlbumSource(input, isPlayedSort);
  return buildTrackSource(input, isPlayedSort, hasSearchMatch);
}

function buildPlayedOrderBy(input: PageQueryInput, latestFirst: string) {
  const { kind, sort } = input;
  if (kind === "tracks" && sort === "plays") {
    return {
      orderBy: `${TRACK_PLAY_COUNT} ${latestFirst}, ${recentMediaOrder(kind, input.sourceFilter, input.availableOnly, input.direction)}, track.id`,
      orderParameters: [input.userId ?? -1],
    };
  }
  if (kind === "tracks" && sort === "played") {
    return { orderBy: `MAX(played.last_played_at) ${latestFirst}, track.id`, orderParameters: [] };
  }
  const idExpr = ENTITY_ID_EXPRESSION[kind];
  if (sort === "plays") {
    return {
      orderBy: `played.play_count ${latestFirst}, played.last_played_at ${latestFirst}, ${idExpr}`,
      orderParameters: [],
    };
  }
  return { orderBy: `played.last_played_at ${latestFirst}, ${idExpr}`, orderParameters: [] };
}

function buildReleasedOrderBy(kind: EntityPageKind, latestFirst: string) {
  const dated = (alias: string) =>
    `CASE WHEN ${alias}.release_date GLOB '[0-9][0-9][0-9][0-9]*' THEN ${alias}.release_date END`;
  let released: string;
  if (kind === "artists") {
    released = `(SELECT latest_release_date FROM library_artist_stats WHERE artist_id = artist.id)`;
  } else if (kind === "tracks") {
    released = `MAX(${dated("album")})`;
  } else {
    released = dated("album");
  }
  return `${released} IS NULL, ${released} ${latestFirst}, ${ENTITY_ID_EXPRESSION[kind]}`;
}

function buildDefaultOrderBy(kind: EntityPageKind, sort: string, orderDirection: string) {
  const idExpr = ENTITY_ID_EXPRESSION[kind];
  if (kind === "artists") {
    return `artist.name COLLATE NOCASE ${orderDirection}, coalesce(artist.sort_name, artist.name) COLLATE NOCASE ${orderDirection}, artist.id ${orderDirection}`;
  }
  const titleCol = kind === "albums" ? "album.title" : "track.title";
  if (sort === "artist") {
    const artistName =
      kind === "tracks" ? "coalesce(nullif(track.artist_name, ''), artist.name)" : "artist.name";
    return `${artistName} COLLATE NOCASE ${orderDirection}, ${titleCol} COLLATE NOCASE ${orderDirection}, ${idExpr}`;
  }
  return `${titleCol} COLLATE NOCASE ${orderDirection}, ${idExpr} ${orderDirection}`;
}

function buildPageOrderBy(input: PageQueryInput): { orderBy: string; orderParameters: unknown[] } {
  const { kind, sort, direction } = input;
  const orderDirection = direction === "desc" ? "DESC" : "ASC";
  const latestFirst = direction === "desc" ? "ASC" : "DESC";
  const idExpr = ENTITY_ID_EXPRESSION[kind];

  if (sort === "played" || sort === "plays") return buildPlayedOrderBy(input, latestFirst);
  if (sort === "released")
    return { orderBy: buildReleasedOrderBy(kind, latestFirst), orderParameters: [] };
  if (input.favorites && sort === "favorited") {
    return { orderBy: `favorite.value ${latestFirst}, ${idExpr}`, orderParameters: [] };
  }
  if (kind === "albums" && sort === "random") return { orderBy: "random()", orderParameters: [] };
  if (sort === "newest") {
    return {
      orderBy: `${recentMediaOrder(kind, input.sourceFilter, input.availableOnly, direction)}, ${idExpr}`,
      orderParameters: [],
    };
  }
  return { orderBy: buildDefaultOrderBy(kind, sort, orderDirection), orderParameters: [] };
}

function pageGenrePredicate(input: PageQueryInput) {
  if (!input.genre) return null;
  if (input.kind === "artists") {
    return artistGenrePredicate(input.genre, input.sourceFilter, input.availableOnly);
  }
  if (input.kind === "albums") {
    return albumGenrePredicate(input.genre, input.sourceFilter, input.availableOnly);
  }
  return trackGenrePredicate(input.genre);
}

function defaultPageMedia(input: PageQueryInput) {
  const mediaKind =
    input.kind === "tracks" && (input.genre || input.artistId || input.albumId)
      ? "songs"
      : input.kind;
  return pageMediaExists(mediaKind, input.sourceFilter, input.availableOnly);
}

function buildPageFrom(
  input: PageQueryInput,
  source: ReturnType<typeof buildEntitySource>,
  match: string | null | undefined,
) {
  const entityKind = ENTITY_KIND_SINGULAR[input.kind];
  // CROSS JOIN pins the order. Left to choose, SQLite can rerun the whole FTS match for every row.
  if (match && !source.selective && !input.favorites) {
    return {
      from: `FROM library_search_fts AS search_fts
      CROSS JOIN library_search_documents AS search_document
        ON search_document.id = search_fts.rowid
        AND search_document.entity_kind = '${entityKind}'
        AND library_search_fts MATCH ?
      CROSS JOIN ${source.tables}`,
      joinParameters: [searchKindMatch(match, entityKind), ...source.joinParameters],
    };
  }
  let from = `FROM ${source.tables}`;
  const joinParameters = [...source.joinParameters];
  if (input.favorites) {
    from += `
      JOIN json_each(?) AS favorite ON favorite.key = ${entityKind}.identity_key`;
    joinParameters.push(
      JSON.stringify(
        Object.fromEntries(input.favorites[entityKind === "track" ? "song" : entityKind]),
      ),
    );
  }
  if (match) {
    from += `
      CROSS JOIN library_search_documents AS search_document
        ON search_document.entity_kind = '${entityKind}'`;
  }
  return { from, joinParameters };
}

function buildPageQuery(input: PageQueryInput, media = defaultPageMedia(input)) {
  const search = parseLibrarySearch(input.query);
  const searchMatch = search?.match ? search : null;
  const source = buildEntitySource(input, Boolean(searchMatch));

  const where = [media.sql, ...source.where];
  const parameters: unknown[] = [...media.parameters, ...source.parameters];
  const idExpression = ENTITY_ID_EXPRESSION[input.kind];
  const { from, joinParameters } = buildPageFrom(input, source, searchMatch?.match);

  if (searchMatch) {
    where.push(`search_document.entity_id = ${idExpression}`);
    where.push(searchTermsSql(searchMatch));
    parameters.push(...searchMatch.terms);
  } else if (input.query) {
    const filter = likeFilter(source.searchableFields, input.query);
    where.push(filter.sql);
    parameters.push(...filter.parameters);
  }
  const genreFilter = pageGenrePredicate(input);
  if (genreFilter) {
    where.push(genreFilter.sql);
    parameters.push(...genreFilter.parameters);
  }
  const statusFilter =
    input.status &&
    statusPredicate(input.kind, input.status, input.sourceFilter, input.availableOnly, {
      albumScoped: Boolean(input.albumId),
    });
  if (statusFilter) {
    where.push(statusFilter.sql);
    parameters.push(...statusFilter.parameters);
  }

  const { orderBy, orderParameters } = buildPageOrderBy(input);
  return {
    from,
    idExpression,
    where: where.join(" AND "),
    parameters: [...joinParameters, ...parameters],
    orderBy,
    orderParameters,
    groupBy: source.groupBy,
  };
}

function getPageLibrary(
  kind: EntityPageKind,
  ids: number[],
  sourceFilter: string | null,
  availableOnly: LibraryAvailability,
  albumId: string | number | null = null,
) {
  if (!ids.length) return { artists: [], albums: [], tracks: [] };
  const alias = ENTITY_KIND_SINGULAR[kind];
  const conditions = [`${alias}.id IN (${ids.map(() => "?").join(",")})`];
  const parameters: unknown[] = [...ids];
  appendMediaScope(conditions, parameters, sourceFilter, availableOnly);
  if (kind === "tracks" && albumId) {
    conditions.push("album.id = ?");
    parameters.push(Number(albumId));
  }
  const rows = db
    .prepare<unknown[], LibraryCanonicalRow>(
      `${CANONICAL_SELECT}
     ${CANONICAL_FROM}
     WHERE ${conditions.join(" AND ")}
     ${libraryArtistOrder}`,
    )
    .iterate(...parameters);
  return buildLibraryFromRows(rows);
}

type AlbumCardRow = {
  artist_id: LibraryArtistsRow["id"];
  artist_identity_key: LibraryArtistsRow["identity_key"];
  artist_mbid: LibraryArtistsRow["mbid"];
  artist_name: LibraryArtistsRow["name"];
  artist_sort_name: LibraryArtistsRow["sort_name"];
  artist_metadata_json: LibraryArtistsRow["metadata_json"];
  artist_catalog_genres: string | null;
  artist_file_genres: string | null;
  album_id: LibraryAlbumsRow["id"];
  album_identity_key: LibraryAlbumsRow["identity_key"];
  album_mbid: LibraryAlbumsRow["mbid"];
  album_release_group_mbid: LibraryAlbumsRow["release_group_mbid"];
  album_title: LibraryAlbumsRow["title"];
  album_artist: LibraryAlbumsRow["album_artist"];
  album_release_date: LibraryAlbumsRow["release_date"];
  album_created_at: LibraryAlbumsRow["created_at"];
  album_metadata_json: LibraryAlbumsRow["metadata_json"];
  album_catalog_genres: string | null;
  album_file_genres: string | null;
  sources: string | null;
  friend_library_ids?: string | null;
  available: number | null;
  release_tagged: number | null;
  track_count: number;
  available_track_count: number;
};

type AlbumTrackPageOptions = {
  query?: string;
  genre?: string;
  status?: LibraryStatus | null;
  sort?: string;
  direction?: string;
  artistId?: string | number | null;
  includeGenres?: boolean;
};

const ALBUM_TRACK_SEARCH_FIELDS = [
  "track.title",
  "track.artist_name",
  "album.title",
  "album.album_artist",
  "artist.name",
] as const;

function albumTrackOrderBy(sort: string, sourceFilter: string | null, direction: string) {
  if (sort === "album") return "album_track.disc_number ASC, album_track.track_number ASC";
  if (sort === "newest") return recentMediaOrder("tracks", sourceFilter, false, direction);
  const orderDirection = direction === "desc" ? "DESC" : "ASC";
  if (sort === "artist") {
    return `coalesce(nullif(track.artist_name, ''), artist.name) COLLATE NOCASE ${orderDirection}, track.title COLLATE NOCASE ${orderDirection}`;
  }
  return `track.title COLLATE NOCASE ${orderDirection}`;
}

function buildAlbumTrackPageQuery(
  albumId: string | number,
  sourceFilter: string | null,
  options: AlbumTrackPageOptions = {},
) {
  const conditions = ["album.id = ?"];
  const parameters: unknown[] = [];
  const mediaConditions = [
    "media.track_id = track.id",
    albumMediaCondition("media", "album_track"),
  ];
  appendMediaScope(mediaConditions, parameters, sourceFilter, false);
  parameters.push(Number(albumId));
  if (options.artistId) {
    conditions.push("artist.id = ?");
    parameters.push(Number(options.artistId));
  }
  if (options.query) {
    const filter = likeFilter(ALBUM_TRACK_SEARCH_FIELDS, options.query);
    conditions.push(filter.sql);
    parameters.push(...filter.parameters);
  }
  if (options.genre) {
    const predicate = trackGenrePredicate(options.genre);
    conditions.push(predicate.sql);
    parameters.push(...predicate.parameters);
  }
  if (options.status) {
    const predicate = statusPredicate("tracks", options.status, sourceFilter, false, {
      albumScoped: true,
    });
    if (predicate) {
      conditions.push(predicate.sql);
      parameters.push(...predicate.parameters);
    }
  }
  return {
    from: `FROM library_tracks AS track
      JOIN library_album_tracks AS album_track ON album_track.track_id = track.id
      JOIN library_albums AS album ON album.id = album_track.album_id
      JOIN library_artists AS artist ON artist.id = album.artist_id
      LEFT JOIN library_media_files AS media ON ${mediaConditions.join(" AND ")}`,
    where: conditions.join(" AND "),
    parameters,
    orderBy: albumTrackOrderBy(options.sort ?? "album", sourceFilter, options.direction ?? "asc"),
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
  appendMediaScope(mediaConditions, parameters, sourceFilter, false);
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
  const pageItems = orderByIds(pageIds, library.tracks);
  const cards = hydrateAlbumCards([Number(albumId)], sourceFilter);
  const [album] = cards.albums;
  const albums = album
    ? [
        {
          ...album,
          trackIds: pageItems.map((track) => track.id),
          trackCount: total,
          availableTrackCount: album.availableTrackCount ?? 0,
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
    artists: cards.artists,
    albums,
    tracks: pageItems,
    genres:
      options.includeGenres === false
        ? []
        : getLibraryPageGenres({ sourceFilter, availableOnly: false }),
  };
}

export function getAlbumStats(
  albumIds: number[],
  sourceFilter: string | null,
): Map<string, { trackCount: number; availableTrackCount: number }> {
  if (!albumIds.length) return new Map();
  const parameters: unknown[] = [];
  const mediaConditions = [
    "media.track_id = album_track.track_id",
    albumMediaCondition("media", "album_track"),
  ];
  appendMediaScope(mediaConditions, parameters, sourceFilter, false);
  parameters.push(...albumIds);
  const rows = db
    .prepare<unknown[], { album_id: number; track_count: number; available_track_count: number }>(
      `SELECT
       album_track.album_id AS album_id,
       COUNT(DISTINCT album_track.track_id) AS track_count,
       COUNT(DISTINCT CASE WHEN media.available = 1 THEN album_track.track_id END) AS available_track_count
     FROM library_album_tracks AS album_track
     LEFT JOIN library_media_files AS media ON ${mediaConditions.join(" AND ")}
     WHERE album_track.album_id IN (${albumIds.map(() => "?").join(",")})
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

function compareReleasedTrack(left: [number, string], right: [number, string]) {
  if (right[1] < left[1]) return -1;
  if (right[1] > left[1]) return 1;
  return left[0] - right[0];
}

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
    if (cutoffDate === null && seen.size >= needed) cutoffDate = row.release_date;
  }
  if (seen.size < needed) return null;
  return [...seen.entries()]
    .sort(compareReleasedTrack)
    .slice(offset, offset + limit)
    .map(([id]) => id);
}

function buildGenresPage(
  sourceFilter: string | null,
  availableOnly: LibraryAvailability,
  normalizedQuery: string,
  normalizedDirection: string,
  currentPage: number,
  currentPageSize: number,
): LibraryPage<"genres"> {
  const allGenres = getLibraryGenreStats({ sourceFilter, availableOnly });
  let collection = normalizedQuery
    ? allGenres.filter((entry) => entry.name.toLocaleLowerCase().includes(normalizedQuery))
    : allGenres;
  if (normalizedDirection === "desc") collection = [...collection].reverse();
  const total = collection.length;
  const items = collection.slice(
    (currentPage - 1) * currentPageSize,
    currentPage * currentPageSize,
  );
  return {
    kind: "genres",
    page: currentPage,
    pageSize: currentPageSize,
    total,
    hasMore: currentPage * currentPageSize < total,
    items,
    artists: [],
    albums: [],
    tracks: [],
    genres: allGenres,
  };
}

function isUnfilteredTrackQuery(input: PageQueryInput) {
  return (
    input.kind === "tracks" &&
    !input.artistId &&
    !input.albumId &&
    !input.genre &&
    !input.status &&
    !input.favorites &&
    !input.query &&
    input.sort !== "played" &&
    input.sort !== "plays"
  );
}

function isBroadTrackNameSearch(
  input: PageQueryInput,
  groupBy: string | null,
  currentOffset: number,
  currentPageSize: number,
  total: number,
) {
  return (
    input.kind === "tracks" &&
    Boolean(input.query) &&
    input.sort === "name" &&
    !groupBy &&
    !input.favorites &&
    currentOffset + currentPageSize <= 1000 &&
    total > getPageTotal("SELECT COUNT(*) AS total FROM library_tracks", []) / 2
  );
}

function isUnfilteredNewestAlbumQuery(input: PageQueryInput) {
  return (
    input.kind === "albums" &&
    input.sort === "newest" &&
    input.direction !== "desc" &&
    !input.artistId &&
    !input.albumId &&
    !input.genre &&
    !input.status &&
    !input.favorites &&
    !input.query
  );
}

function hasDuplicateTimestamp(seen: Map<number, number>) {
  let prev: number | undefined;
  for (const createdAt of seen.values()) {
    if (createdAt === prev) return true;
    prev = createdAt;
  }
  return false;
}

function sortNewestAlbumIds(seen: Map<number, number>, offset: number, limit: number) {
  const candidateIds = [...seen.keys()];
  if (!hasDuplicateTimestamp(seen)) return candidateIds.slice(offset, offset + limit);
  const titles = new Map(
    db
      .prepare<[string], { id: number; title: string }>(
        "SELECT id, title FROM library_albums WHERE id IN (SELECT value FROM json_each(?))",
      )
      .all(JSON.stringify(candidateIds))
      .map((row) => [row.id, row.title.toLowerCase()]),
  );
  return candidateIds
    .sort((left, right) => {
      const diff = (seen.get(right) ?? 0) - (seen.get(left) ?? 0);
      if (diff !== 0) return diff;
      const leftTitle = titles.get(left) ?? "";
      const rightTitle = titles.get(right) ?? "";
      return leftTitle.localeCompare(rightTitle) || left - right;
    })
    .slice(offset, offset + limit);
}

function collectNewestAlbumTimestamps(
  rows: Iterable<{ album_id: number; available: number; created_at: number }>,
  needed: number,
  isVisible: (row: { album_id: number; available: number }) => boolean,
) {
  const seen = new Map<number, number>();
  let cutoffCreatedAt: number | null = null;
  for (const row of rows) {
    if (cutoffCreatedAt !== null && row.created_at < cutoffCreatedAt) break;
    if (seen.has(row.album_id) || !isVisible(row)) continue;
    seen.set(row.album_id, row.created_at);
    if (cutoffCreatedAt === null && seen.size >= needed) cutoffCreatedAt = row.created_at;
  }
  return seen;
}

function queryFastNewestAlbumIds({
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
  if (needed > 1000 || sourceFilter?.startsWith("friend:")) return null;
  const hasNullAlbumMedia = Boolean(
    db
      .prepare<[], { found: number }>(
        "SELECT 1 AS found FROM library_media_files WHERE album_id IS NULL LIMIT 1",
      )
      .get()?.found,
  );
  if (hasNullAlbumMedia) return null;
  const conditions = ["album_id IS NOT NULL"];
  const parameters: unknown[] = [];
  const sourceClause = mediaSourcePredicate(sourceFilter, "library_media_files");
  if (sourceClause.sql) {
    conditions.push(sourceClause.sql);
    parameters.push(...sourceClause.parameters);
  }
  if (availableOnly === true) conditions.push("available = 1");
  const visible = pageMediaExists("albums", sourceFilter, availableOnly);
  const checkVisibleStmt =
    availableOnly === true
      ? null
      : db.prepare<unknown[], { found: number }>(
          `SELECT 1 AS found FROM library_albums AS album WHERE album.id = ? AND ${visible.sql}`,
        );
  const rows = db
    .prepare<unknown[], { album_id: number; available: number; created_at: number }>(
      `SELECT album_id, available, created_at
       FROM library_media_files INDEXED BY idx_library_media_files_created_album
       WHERE ${conditions.join(" AND ")}
       ORDER BY created_at DESC`,
    )
    .iterate(...parameters);
  const seen = collectNewestAlbumTimestamps(
    rows,
    needed,
    (row) =>
      availableOnly === true ||
      row.available === 1 ||
      Boolean(checkVisibleStmt?.get(row.album_id, ...visible.parameters)?.found),
  );
  return seen.size < needed ? null : sortNewestAlbumIds(seen, offset, limit);
}

const PLAYED_TRACK_MATCH_BODY = `
  CROSS JOIN library_tracks AS track ON track.title = played.title COLLATE NOCASE
  WHERE played.user_id = ?
    AND EXISTS (
      SELECT 1 FROM library_media_files AS media INDEXED BY idx_library_media_files_track_album_source_available
      WHERE media.track_id = track.id AND media.available = 1
    )
    AND EXISTS (
      SELECT 1 FROM library_album_tracks AS album_track
      JOIN library_albums AS album ON album.id = album_track.album_id
      JOIN library_artists AS artist ON artist.id = album.artist_id
      WHERE album_track.track_id = track.id
        AND (track.artist_name = played.artist COLLATE NOCASE OR artist.name = played.artist COLLATE NOCASE)
    )`;

const playedTrackIdsIterStmt = db.prepare<[number], { id: number; played_at: number }>(
  `SELECT track.id, played.last_played_at AS played_at
   FROM play_track_title_stats AS played INDEXED BY idx_play_track_title_stats_recent
   ${PLAYED_TRACK_MATCH_BODY}
   ORDER BY played.last_played_at DESC`,
);

function queryRollupPlayedTracks(userId: number, limit: number, offset: number, revision: number) {
  const total = getPageTotal(
    `SELECT COUNT(DISTINCT track.id) AS total FROM play_track_title_stats AS played ${PLAYED_TRACK_MATCH_BODY}`,
    [userId],
    revision,
  );
  const needed = offset + limit;
  const collected: { id: number; playedAt: number }[] = [];
  const seen = new Set<number>();
  let cutoff: number | null = null;
  for (const row of playedTrackIdsIterStmt.iterate(userId)) {
    if (cutoff !== null && row.played_at < cutoff) break;
    if (seen.has(row.id)) continue;
    seen.add(row.id);
    collected.push({ id: row.id, playedAt: row.played_at });
    if (cutoff === null && collected.length >= needed) cutoff = row.played_at;
  }
  collected.sort((a, b) => b.playedAt - a.playedAt || a.id - b.id);
  return { total, ids: collected.slice(offset, needed).map((entry) => entry.id) };
}

const hasNoEntityFilters = (input: PageQueryInput) =>
  input.sourceFilter === null &&
  !input.artistId &&
  !input.albumId &&
  !input.genre &&
  !input.favorites &&
  !input.query &&
  !input.status;

const isFastPlayedTrackRequest = (input: PageQueryInput, limit: number, offset: number) =>
  input.kind === "tracks" &&
  hasNoEntityFilters(input) &&
  (input.availableOnly === true || input.availableOnly === LIBRARY_VIEW) &&
  input.sort === "played" &&
  input.direction !== "desc" &&
  offset + limit <= 500;

function queryFastEntityIds(
  input: PageQueryInput,
  unfilteredTracks: boolean,
  currentPageSize: number,
  currentOffset: number,
): number[] | null {
  if (isUnfilteredNewestAlbumQuery(input)) {
    return queryFastNewestAlbumIds({
      sourceFilter: input.sourceFilter,
      availableOnly: input.availableOnly,
      limit: currentPageSize,
      offset: currentOffset,
    });
  }
  if (unfilteredTracks && input.sort === "released" && input.direction !== "desc") {
    return queryReleasedTrackIds({
      sourceFilter: input.sourceFilter,
      availableOnly: input.availableOnly,
      limit: currentPageSize,
      offset: currentOffset,
    });
  }
  return null;
}

function queryEntityPageIdsAndTotal(
  input: PageQueryInput,
  currentPageSize: number,
  currentOffset: number,
  revision: number,
) {
  if (isFastPlayedTrackRequest(input, currentPageSize, currentOffset)) {
    return queryRollupPlayedTracks(input.userId ?? -1, currentPageSize, currentOffset, revision);
  }
  const queryDefinition = buildPageQuery(input);
  const unfilteredTracks = isUnfilteredTrackQuery(input);
  const countMedia = unfilteredTracks
    ? pageMediaExists("tracks", input.sourceFilter, input.availableOnly)
    : null;
  const total = countMedia
    ? getPageTotal(
        `SELECT COUNT(*) AS total FROM library_tracks AS track WHERE ${countMedia.sql}`,
        countMedia.parameters,
        revision,
      )
    : getPageTotal(
        `SELECT COUNT(DISTINCT ${queryDefinition.idExpression}) AS total
         ${queryDefinition.from}
         WHERE ${queryDefinition.where}`,
        queryDefinition.parameters,
        revision,
      );
  const fastIds = queryFastEntityIds(input, unfilteredTracks, currentPageSize, currentOffset);
  if (fastIds !== null) return { total, ids: fastIds };
  const broadTrackSearch = isBroadTrackNameSearch(
    input,
    queryDefinition.groupBy,
    currentOffset,
    currentPageSize,
    total,
  );
  const pageQuery = broadTrackSearch
    ? `SELECT track.id AS page_id
       FROM library_tracks AS track INDEXED BY idx_library_tracks_title
       CROSS JOIN library_search_documents AS search_document
       CROSS JOIN library_search_fts AS search_fts
       WHERE search_document.entity_kind = 'track' AND search_document.entity_id = track.id
         AND search_fts.rowid = search_document.id AND library_search_fts MATCH ?
         AND ${queryDefinition.where}
       ORDER BY ${queryDefinition.orderBy}`
    : `SELECT ${queryDefinition.idExpression} AS page_id
       ${queryDefinition.from}
       WHERE ${queryDefinition.where}
       ${queryDefinition.groupBy ? `GROUP BY ${queryDefinition.groupBy}` : ""}
       ORDER BY ${queryDefinition.orderBy}`;
  const ids = pageIdStmt(`${pageQuery} LIMIT ? OFFSET ?`)
    .all(
      ...queryDefinition.parameters,
      ...queryDefinition.orderParameters,
      currentPageSize,
      currentOffset,
    )
    .map((row) => row.page_id);
  return { total, ids };
}

const pageIdStmt = createStatementCache<unknown[], { page_id: number }>();
const playableFavoritesStmt = createStatementCache<
  unknown[],
  { id: number; key: string; time: number }
>(16);

function hydrateAlbumPage(
  ids: number[],
  total: number,
  currentPage: number,
  currentPageSize: number,
  sourceFilter: string | null,
  availableOnly: LibraryAvailability,
  artistId: string | number | null,
  includeGenres: boolean,
): LibraryPage<"albums"> {
  const cards = hydrateAlbumCards(ids, sourceFilter, availableOnly);
  const artistsById = new Map(cards.artists.map((artist) => [artist.id, artist]));
  const albumItems = orderByIds(ids, cards.albums).map((album) => ({
    ...album,
    trackCount: album.trackCount ?? 0,
    availableTrackCount: album.availableTrackCount ?? 0,
  }));
  const relatedArtistIds = [...new Set(albumItems.map((album) => album.artistId))];
  const relatedArtists: LibraryArtist[] = relatedArtistIds
    .map((id) => artistsById.get(id))
    .filter((artist): artist is LibraryRowArtist => artist !== undefined);
  if (artistId && !relatedArtists.some((artist) => String(artist.id) === String(artistId))) {
    relatedArtists.push(
      ...getLibraryArtistPage({
        source: sourceFilter,
        artistIds: [artistId],
        ensureRollups: false,
      }).artists,
    );
  }
  const genres = includeGenres ? getLibraryPageGenres({ sourceFilter, availableOnly }) : [];
  return {
    kind: "albums",
    page: currentPage,
    pageSize: currentPageSize,
    total,
    hasMore: currentPage * currentPageSize < total,
    artists: relatedArtists,
    albums: albumItems,
    genres,
    items: albumItems,
    tracks: [],
  };
}

function trackAlbumMatchesFilter(
  track: LibraryTrack,
  album: LibraryAlbum | undefined,
  artistsById: Map<number, LibraryRowArtist>,
  wantedArtist: string | null,
  wantedGenreKey: string,
) {
  if (!album) return false;
  if (wantedArtist && String(album.artistId) !== wantedArtist) return false;
  if (!wantedGenreKey) return true;
  const artist = artistsById.get(album.artistId);
  return resolveEffectiveTrackGenresFromIndexed(
    album.indexedGenres,
    artist?.indexedGenres,
    track.indexedGenres,
  ).some((name) => genreKey(name) === wantedGenreKey);
}

function prioritizeMatchingTrackAlbums(
  trackItems: LibraryTrack[],
  albumsById: Map<number, LibraryAlbum>,
  artistsById: Map<number, LibraryRowArtist>,
  artistId: string | number | null,
  genre: string,
) {
  const wantedGenreKey = genreKey(genre);
  if (!wantedGenreKey && !artistId) return;
  const wantedArtist = artistId ? String(artistId) : null;
  for (const track of trackItems) {
    if (track.albums.length <= 1) continue;
    const matching = track.albums.filter((entry) =>
      trackAlbumMatchesFilter(
        track,
        albumsById.get(entry.albumId),
        artistsById,
        wantedArtist,
        wantedGenreKey,
      ),
    );
    if (!matching.length || matching.length === track.albums.length) continue;
    const matchedIds = new Set(matching.map((entry) => entry.albumId));
    track.albums = [...matching, ...track.albums.filter((entry) => !matchedIds.has(entry.albumId))];
  }
}

function hydrateAlbumOrTrackPage(
  kind: "albums" | "tracks",
  ids: number[],
  total: number,
  currentPage: number,
  currentPageSize: number,
  sourceFilter: string | null,
  availableOnly: LibraryAvailability,
  artistId: string | number | null,
  albumId: string | number | null,
  includeGenres: boolean,
  genre = "",
): LibraryPage<"albums" | "tracks"> {
  if (kind === "albums") {
    return hydrateAlbumPage(
      ids,
      total,
      currentPage,
      currentPageSize,
      sourceFilter,
      availableOnly,
      artistId,
      includeGenres,
    );
  }
  const library = getPageLibrary(kind, ids, sourceFilter, availableOnly, albumId);
  const artistsById = new Map(library.artists.map((artist) => [artist.id, artist]));
  const albumsById = new Map(library.albums.map((album) => [album.id, album]));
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
  const trackItems = orderByIds(ids, library.tracks);
  prioritizeMatchingTrackAlbums(trackItems, albumsById, artistsById, artistId, genre);
  const relatedAlbums = [
    ...new Set(trackItems.flatMap((track) => track.albums.map((entry) => entry.albumId))),
  ]
    .map((id) => albumsById.get(id))
    .filter((album): album is LibraryAlbum => album !== undefined)
    .map(withAlbumStats);
  const relatedArtistIds = [...new Set(relatedAlbums.map((album) => album.artistId))];
  const relatedArtists: LibraryArtist[] = relatedArtistIds
    .map((id) => artistsById.get(id))
    .filter((artist): artist is LibraryRowArtist => artist !== undefined);
  if (artistId && !relatedArtists.some((artist) => String(artist.id) === String(artistId))) {
    relatedArtists.push(
      ...getLibraryArtistPage({
        source: sourceFilter,
        artistIds: [artistId],
        ensureRollups: false,
      }).artists,
    );
  }
  const genres = includeGenres ? getLibraryPageGenres({ sourceFilter, availableOnly }) : [];
  return {
    kind: "tracks",
    page: currentPage,
    pageSize: currentPageSize,
    total,
    hasMore: currentPage * currentPageSize < total,
    artists: relatedArtists,
    albums: relatedAlbums,
    genres,
    items: trackItems,
    tracks: trackItems,
  };
}

function resolveAlbumReferenceParam(albumReference: string | number | null | undefined) {
  const raw = text(albumReference);
  if (!raw || /^\d+$/.test(raw)) return albumReference ?? null;
  return (
    resolveLibraryReferenceIds("library_albums", [raw], ["release_group_mbid", "mbid"])[0] ?? -1
  );
}

function resolvePageBounds(
  kind: keyof LibraryPageItems,
  page: unknown,
  size: number | string | undefined,
  offset: number | string | null | undefined,
) {
  const currentPage = pageNumber(page ?? 1);
  const currentPageSize = pageSize(
    size ?? DEFAULT_PAGE_SIZE,
    kind === "artists" ? MAX_ARTIST_PROJECTION_PAGE_SIZE : MAX_PAGE_SIZE,
  );
  const currentOffset =
    offset == null
      ? (currentPage - 1) * currentPageSize
      : Math.max(0, Number.parseInt(String(offset), 10) || 0);
  return { currentPage, currentPageSize, currentOffset };
}

function normalizeSharedPageFilters(options: {
  source?: unknown;
  availableOnly?: LibraryAvailability;
  query?: unknown;
  genre?: unknown;
  status?: LibraryStatus | null;
  direction?: unknown;
  artistId?: string | number | null;
  userId?: number | null;
  favorites?: LibraryFavorites | null;
}) {
  return {
    sourceFilter: normalizeSource(options.source ?? null),
    availableOnly: options.availableOnly ?? false,
    query: text(options.query).toLocaleLowerCase(),
    genre: text(options.genre),
    status: options.status ?? null,
    direction: text(options.direction ?? "asc").toLocaleLowerCase(),
    artistId: options.artistId ?? null,
    userId: options.userId ?? null,
    favorites: options.favorites ?? null,
  };
}

function normalizeLibraryPageRequest(options: LibraryPageOptions) {
  const kind = text(options.kind ?? "albums").toLocaleLowerCase();
  if (!isPageKind(kind)) throw new Error(`Unsupported library page kind: ${kind}`);
  const albumId = resolveAlbumReferenceParam(options.albumId);
  const bounds = resolvePageBounds(kind, options.page, options.pageSize, options.offset);
  const defaultSort = kind === "tracks" && albumId ? "album" : "name";
  return {
    ...normalizeSharedPageFilters(options),
    kind,
    albumId,
    sort: text(options.sort).toLocaleLowerCase() || defaultSort,
    ...bounds,
    includeGenres: options.includeGenres !== false,
  };
}

export function getLibraryPage<Kind extends keyof LibraryPageItems>(
  options: LibraryPageOptions & { kind: Kind },
): LibraryPage<Kind>;
export function getLibraryPage(
  options?: LibraryPageOptions & { kind?: undefined },
): LibraryPage<"albums">;
export function getLibraryPage(options?: LibraryPageOptions): LibraryPage;
export function getLibraryPage(options: LibraryPageOptions = {}): LibraryPage {
  const req = normalizeLibraryPageRequest(options);
  if (req.kind === "genres") {
    return buildGenresPage(
      req.sourceFilter,
      req.availableOnly,
      req.query,
      req.direction,
      req.currentPage,
      req.currentPageSize,
    );
  }
  if (req.kind === "tracks" && req.albumId && req.availableOnly !== true) {
    return getAlbumTrackPage(req.albumId, req.sourceFilter, req.currentPage, req.currentPageSize, {
      query: req.query,
      genre: req.genre,
      status: req.status,
      sort: req.sort,
      direction: req.direction,
      artistId: req.artistId,
      includeGenres: req.includeGenres,
    });
  }
  const needsRollups =
    req.sourceFilter === null &&
    (req.kind !== "tracks" || req.status === "missing" || Boolean(req.artistId));
  const revision = needsRollups ? ensureLibraryRollups(db) : -1;

  const { total, ids } = queryEntityPageIdsAndTotal(
    {
      kind: req.kind,
      sourceFilter: req.sourceFilter,
      availableOnly: req.availableOnly,
      query: req.query,
      genre: req.genre,
      status: req.status,
      sort: req.sort,
      direction: req.direction,
      artistId: req.artistId,
      albumId: req.albumId,
      userId: req.userId,
      favorites: req.favorites,
    },
    req.currentPageSize,
    req.currentOffset,
    revision,
  );

  return hydrateEntityPage({ ...req, kind: req.kind }, ids, total);
}

export function getPlayableFavorites(
  kind: EntityPageKind,
  favorites: LibraryFavorites,
  { ensureRollups = true }: { ensureRollups?: boolean } = {},
) {
  if (ensureRollups && kind !== "tracks") ensureLibraryRollups(db);
  const req = normalizeLibraryPageRequest({
    kind,
    availableOnly: true,
    favorites,
    includeGenres: false,
  });
  const query = buildPageQuery({ ...req, kind });
  const entity = ENTITY_KIND_SINGULAR[kind];
  return playableFavoritesStmt(
    `SELECT DISTINCT ${query.idExpression} AS id, ${entity}.identity_key AS key, favorite.value AS time
    ${query.from} WHERE ${query.where} ORDER BY ${query.idExpression}`,
  ).all(...query.parameters);
}

export function hydrateFavoriteItems(
  kind: EntityPageKind,
  ids: number[],
  { ensureRollups = true }: { ensureRollups?: boolean } = {},
) {
  if (ensureRollups && kind !== "tracks") ensureLibraryRollups(db);
  const req = normalizeLibraryPageRequest({
    kind,
    availableOnly: true,
    pageSize: ids.length,
    includeGenres: false,
  });
  return hydrateEntityPage({ ...req, kind }, ids, ids.length);
}

function hydrateEntityPage(
  req: ReturnType<typeof normalizeLibraryPageRequest> & { kind: EntityPageKind },
  ids: number[],
  total: number,
): LibraryPage {
  if (req.kind === "artists") {
    const library = getLibraryArtistPage({
      source: req.sourceFilter,
      availableOnly: req.availableOnly,
      artistIds: ids,
      includeStats: true,
      ensureRollups: false,
    });
    const items = orderByIds(ids, library.artists);
    return {
      kind: req.kind,
      page: req.currentPage,
      pageSize: req.currentPageSize,
      total,
      hasMore: req.currentPage * req.currentPageSize < total,
      items,
      artists: items,
      albums: [],
      tracks: [],
      genres: req.includeGenres
        ? getLibraryPageGenres({ sourceFilter: req.sourceFilter, availableOnly: req.availableOnly })
        : [],
    };
  }
  return hydrateAlbumOrTrackPage(
    req.kind,
    ids,
    total,
    req.currentPage,
    req.currentPageSize,
    req.sourceFilter,
    req.availableOnly,
    req.artistId,
    req.albumId,
    req.includeGenres,
    req.genre,
  );
}

function pickRandomProbeIds(maxId: number, probeSize: number, excludedSet: Set<number>) {
  const probes: number[] = [];
  if (maxId - excludedSet.size <= probeSize) {
    for (let id = 1; id <= maxId; id += 1) {
      if (!excludedSet.has(id)) probes.push(id);
    }
    return probes;
  }
  const picked = new Set<number>();
  const maxAttempts = probeSize * 6;
  for (let attempt = 0; attempt < maxAttempts && picked.size < probeSize; attempt += 1) {
    const candidate = Math.floor(Math.random() * maxId) + 1;
    if (!excludedSet.has(candidate)) picked.add(candidate);
  }
  return [...picked];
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

  const excludedInRange = new Set(excluded.filter((id) => id >= 1 && id <= maxId));
  const remainingSpan = maxId - excludedInRange.size;
  if (remainingSpan <= 0) return { trackIds: [], hasMore: false };

  const target = limit + 1;
  const probeSize = Math.min(remainingSpan, Math.max(target * 4, 200), 500);
  const probes = pickRandomProbeIds(maxId, probeSize, excludedInRange);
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
    return { trackIds: shuffled.slice(0, limit), hasMore: shuffled.length > limit };
  }
  return null;
}

type LibraryTrackQueueOptions = {
  kind?: "tracks" | "albums";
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
};

function hasQueueFilters(options: LibraryTrackQueueOptions, query: string, genre: string) {
  return Boolean(
    options.kind === "albums" ||
    query ||
    genre ||
    options.status ||
    options.artistId ||
    options.favorites,
  );
}

function normalizeTrackQueueRequest(options: LibraryTrackQueueOptions) {
  const filters = normalizeSharedPageFilters(options);
  const requestedSort = text(options.sort).toLocaleLowerCase() || "name";
  const shouldShuffle = options.shuffle === true;
  const playedOnly = requestedSort === "played" || requestedSort === "plays";
  return {
    ...filters,
    sort: shouldShuffle && !playedOnly ? "name" : requestedSort,
    shouldShuffle,
    unfilteredRandom:
      shouldShuffle && !playedOnly && !hasQueueFilters(options, filters.query, filters.genre),
    limit: Math.max(1, Math.min(MAX_PAGE_SIZE, Math.trunc(options.limit ?? 50) || 50)),
    offset: Math.max(0, Math.trunc(options.offset ?? 0) || 0),
    excludedIds: normalizePositiveIds(options.exclude ?? []),
  };
}

function buildQueueQuery(input: PageQueryInput) {
  if (input.sourceFilter === null && (input.kind === "albums" || input.status === "missing")) {
    ensureLibraryRollups(db);
  }
  if (input.kind !== "albums") return buildPageQuery(input);
  const albums = buildPageQuery(input, pageMediaExists("songs", input.sourceFilter, true));
  return {
    ...albums,
    from: `${albums.from}
      JOIN library_album_tracks AS album_track ON album_track.album_id = album.id
      JOIN library_tracks AS track ON track.id = album_track.track_id`,
    idExpression: "track.id",
    groupBy: "track.id",
    orderBy: `${albums.orderBy}, album_track.disc_number, album_track.track_number, track.id`,
  };
}

export function getLibraryTrackQueueIds(options: LibraryTrackQueueOptions = {}): {
  trackIds: number[];
  hasMore: boolean;
} {
  const req = normalizeTrackQueueRequest(options);
  if (req.unfilteredRandom) {
    const sampled = sampleUnfilteredRandomTrackIds({
      sourceFilter: req.sourceFilter,
      limit: req.limit,
      excluded: req.excludedIds,
    });
    if (sampled) return sampled;
  }

  const queryDefinition = buildQueueQuery({
    kind: options.kind ?? "tracks",
    sourceFilter: req.sourceFilter,
    availableOnly: true,
    query: req.query,
    genre: req.genre,
    status: req.status,
    sort: req.sort,
    direction: req.direction,
    artistId: req.artistId,
    albumId: null,
    userId: req.userId,
    favorites: req.favorites,
  });

  const whereParts = [queryDefinition.where];
  const whereParams = [...queryDefinition.parameters];
  if (req.excludedIds.length > 0) {
    whereParts.push("track.id NOT IN (SELECT value FROM json_each(?))");
    whereParams.push(JSON.stringify(req.excludedIds));
  }

  const orderBy = req.shouldShuffle ? "random()" : queryDefinition.orderBy;
  const orderParams = req.shouldShuffle ? [] : queryDefinition.orderParameters;
  const limitOffsetSql = req.shouldShuffle ? "LIMIT ?" : "LIMIT ? OFFSET ?";
  const limitOffsetParams = req.shouldShuffle ? [req.limit + 1] : [req.limit + 1, req.offset];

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

  return { trackIds: rows.slice(0, req.limit), hasMore: rows.length > req.limit };
}

function getOrCreateAlbumCardArtist(
  row: AlbumCardRow,
  artists: Map<number, LibraryRowArtist>,
  artistManagement: ReturnType<typeof getManagementMap>,
) {
  const existing = artists.get(row.artist_id);
  if (existing) return existing;
  const artistMeta = readLibraryMetadata(row.artist_metadata_json);
  const management = artistManagement.get(row.artist_id);
  const artist: LibraryRowArtist = {
    id: row.artist_id,
    identityKey: row.artist_identity_key,
    mbid: row.artist_mbid,
    name: row.artist_name,
    sortName: row.artist_sort_name,
    metadata: artistMeta,
    indexedGenres: toIndexedEntityGenres(row.artist_catalog_genres, row.artist_file_genres),
    monitored: artistMeta?.monitored === true,
    albumIds: [],
    managed: Boolean(management),
    monitorMode: management?.monitorMode ?? null,
    sources: [],
    available: false,
  };
  artists.set(row.artist_id, artist);
  return artist;
}

function mergeAlbumCardArtist(
  row: AlbumCardRow,
  sources: string[],
  friendLibraryIds: string[],
  available: boolean,
  artists: Map<number, LibraryRowArtist>,
  artistManagement: ReturnType<typeof getManagementMap>,
) {
  const artist = getOrCreateAlbumCardArtist(row, artists, artistManagement);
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
}

function buildAlbumCard(
  row: AlbumCardRow,
  sources: string[],
  friendLibraryIds: string[],
  available: boolean,
  albumManagement: ReturnType<typeof getManagementMap>,
  albumCredits: Map<number, string[]>,
): LibraryAlbum {
  const albumMeta = readLibraryMetadata(row.album_metadata_json);
  const management = albumManagement.get(row.album_id);
  const credits = albumCredits.get(row.album_id);
  return {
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
    indexedGenres: toIndexedEntityGenres(row.album_catalog_genres, row.album_file_genres),
    monitored: isAlbumMonitored(management),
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
  };
}

function hydrateAlbumCards(
  albumIds: number[],
  sourceFilter: string | null,
  availableOnly: LibraryAvailability = false,
) {
  if (!albumIds.length) return { artists: [] as LibraryRowArtist[], albums: [] as LibraryAlbum[] };
  const mediaConditions = [
    "media.track_id = album_track.track_id",
    albumMediaCondition("media", "album_track"),
  ];
  const parameters: unknown[] = [];
  appendMediaScope(mediaConditions, parameters, sourceFilter, false);
  parameters.push(...albumIds);
  const sourcesExpr =
    availableOnly === true
      ? "GROUP_CONCAT(DISTINCT CASE WHEN media.available = 1 THEN media.source END)"
      : "GROUP_CONCAT(DISTINCT media.source)";
  const rows = db
    .prepare<unknown[], AlbumCardRow>(
      `SELECT
       artist.id AS artist_id,
       artist.identity_key AS artist_identity_key,
       artist.mbid AS artist_mbid,
       artist.name AS artist_name,
       artist.sort_name AS artist_sort_name,
       artist.metadata_json AS artist_metadata_json,
       ${indexedGenresSelectSql("artists", "artist.id", "catalog")} AS artist_catalog_genres,
       ${indexedGenresSelectSql("artists", "artist.id", "file")} AS artist_file_genres,
       album.id AS album_id,
       album.identity_key AS album_identity_key,
       album.mbid AS album_mbid,
       album.release_group_mbid AS album_release_group_mbid,
       album.title AS album_title,
       album.album_artist AS album_artist,
       album.release_date AS album_release_date,
       album.created_at AS album_created_at,
       album.metadata_json AS album_metadata_json,
       ${indexedGenresSelectSql("albums", "album.id", "catalog")} AS album_catalog_genres,
       ${indexedGenresSelectSql("albums", "album.id", "file")} AS album_file_genres,
       ${sourcesExpr} AS sources,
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
    mergeAlbumCardArtist(row, sources, friendLibraryIds, available, artists, artistManagement);
    albums.push(
      buildAlbumCard(row, sources, friendLibraryIds, available, albumManagement, albumCredits),
    );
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
  const probes = pickRandomProbeIds(maxId, probeSize, new Set());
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
  let dated: number[];
  if (sourceFilter?.startsWith("friend:")) {
    const friendId = sourceFilter.slice("friend:".length);
    dated = db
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
  } else {
    const media = pageMediaExists("albums", sourceFilter, true);
    dated = db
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
  }
  if (dated.length >= limit) return dated;
  return queryHomeAlbumIds({
    sort: "released",
    sourceFilter,
    availableOnly: true,
    userId: null,
    limit,
  });
}

function collectDistinctAlbumIds(
  rows: Iterable<{ album_id: number; available?: number }>,
  limit: number,
  accept: (row: { album_id: number; available?: number }) => boolean,
) {
  const collected: number[] = [];
  const seen = new Set<number>();
  for (const row of rows) {
    if (seen.has(row.album_id)) continue;
    seen.add(row.album_id);
    if (accept(row)) {
      collected.push(row.album_id);
      if (collected.length >= limit) break;
    }
  }
  return collected;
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
    return collectDistinctAlbumIds(rows, limit, () => true);
  }
  const hasNullAlbumMedia = Boolean(
    db
      .prepare<[], { found: number }>(
        "SELECT 1 AS found FROM library_media_files WHERE album_id IS NULL LIMIT 1",
      )
      .get()?.found,
  );
  if (!hasNullAlbumMedia) {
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
    const collected = collectDistinctAlbumIds(
      rows,
      limit,
      (row) =>
        row.available === 1 ||
        Boolean(checkVisibleStmt.get(row.album_id, ...visible.parameters)?.found),
    );
    if (collected.length >= limit) return collected;
  }
  return queryHomeAlbumIds({
    sort: "newest",
    sourceFilter,
    availableOnly: LIBRARY_VIEW,
    userId: null,
    limit,
  });
}

function getHomeTotals(
  sourceFilter: string | null,
  revision: number,
): { total: number; trackTotal: number } {
  const countKind = (kind: "albums" | "tracks", availableOnly: LibraryAvailability) => {
    const q = buildPageQuery({
      kind,
      sourceFilter,
      availableOnly,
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
    return getPageTotal(
      `SELECT COUNT(DISTINCT ${q.idExpression}) AS total ${q.from} WHERE ${q.where}`,
      q.parameters,
      revision,
    );
  };
  const albumTotal = countKind("albums", LIBRARY_VIEW);
  const trackTotal = countKind("tracks", true);
  return { total: albumTotal + trackTotal, trackTotal };
}

export function getLibraryHome({
  source = null,
  userId = null,
  limit = 20,
  compact = false,
}: {
  source?: unknown;
  userId?: number | null;
  limit?: number;
  compact?: boolean;
} = {}) {
  const revision = ensureLibraryRollups(db);
  const sourceFilter = normalizeSource(source);
  const railLimit = pageSize(limit, MAX_PAGE_SIZE);
  const history = (sort: "plays" | "played") =>
    userId == null
      ? []
      : queryHomeAlbumIds({
          sort,
          sourceFilter,
          availableOnly: LIBRARY_VIEW,
          userId,
          limit: railLimit,
        });
  const plays = history("plays");
  const played = history("played");
  const random = sampleHomeRandomAlbumIds(sourceFilter, railLimit);
  const newest = queryHomeNewestAlbumIds(sourceFilter, railLimit);
  const released = queryHomeReleasedAlbumIds(sourceFilter, railLimit);

  const uniqueAlbumIds = [...new Set([...plays, ...random, ...newest, ...played, ...released])];
  const { artists, albums } = hydrateAlbumCards(uniqueAlbumIds, sourceFilter);
  const genres = compact ? [] : getLibraryPageGenres({ sourceFilter, availableOnly: LIBRARY_VIEW });
  const { total, trackTotal } = getHomeTotals(sourceFilter, revision);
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
