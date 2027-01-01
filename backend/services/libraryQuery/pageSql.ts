import { albumIsMonitored } from "../albumOwnership.ts";
import { monitoredTrackAnywhereCondition, monitoredTrackCondition } from "../monitoring.ts";
import type { LibraryArtistsRow } from "../../db/rows.ts";
import { nativeNameSql } from "../../config/library-search-index.ts";
import { isOwnKey } from "../../../lib/ownKey.ts";
import { hasNonAscii } from "../../../lib/searchText.ts";
import type { LibraryStatus } from "../../../lib/libraryStatus.ts";
import { utcDay } from "../../../lib/releaseDate.ts";
import {
  albumMediaCondition,
  DEFAULT_PAGE_SIZE,
  LIBRARY_VIEW,
  MAX_PAGE_SIZE,
  mediaSourceLiteral,
  mediaSourcePredicate,
  type LibraryAvailability,
  type PageSql,
} from "./core.ts";
import {
  effectiveAlbumMatchesGenrePredicate,
  effectiveArtistMatchesGenrePredicate,
  effectiveTrackMatchesGenrePredicate,
} from "./effectiveGenres.ts";

export const text = (value: unknown) => String(value || "").trim();

export const pageNumber = (value: unknown) => Math.max(1, Number.parseInt(String(value), 10) || 1);

export const pageSize = (value: string | number, max = MAX_PAGE_SIZE) =>
  Math.min(max, Math.max(1, Number.parseInt(String(value), 10) || DEFAULT_PAGE_SIZE));

export type LibraryArtistPageRow = {
  artist_id: LibraryArtistsRow["id"];
  artist_identity_key: LibraryArtistsRow["identity_key"];
  artist_mbid: LibraryArtistsRow["mbid"];
  artist_name: LibraryArtistsRow["name"];
  artist_sort_name: LibraryArtistsRow["sort_name"];
  artist_metadata_json: LibraryArtistsRow["metadata_json"];
  artist_catalog_genres?: string | null;
  artist_file_genres?: string | null;
  album_count: number;
};

export type LibraryArtistAggregateRow = LibraryArtistPageRow & {
  track_count: number;
  size_on_disk: number;
  sources: string | null;
  friend_library_ids?: string | null;
  available: number | null;
};

export const escapeLike = (value: string) => value.replace(/[\\%_]/g, "\\$&");

const NATIVE_FIELDS = {
  "artist.name": nativeNameSql("artist"),
  "album.title": nativeNameSql("album"),
  "track.title": nativeNameSql("track"),
};

// Words under three letters, as many Japanese and Chinese names are, are too
// short for the search index, so this also looks at original names.
export function likeFilter(names: readonly string[], query: string): PageSql {
  const pattern = `%${escapeLike(query)}%`;
  const fields = hasNonAscii(query)
    ? names.flatMap((name) =>
        isOwnKey(NATIVE_FIELDS, name) ? [name, NATIVE_FIELDS[name]] : [name],
      )
    : names;
  return {
    sql: `(${fields.map((field) => `lower(coalesce(${field}, '')) LIKE ? ESCAPE '\\'`).join(" OR ")})`,
    parameters: fields.map(() => pattern),
  };
}

const mediaSourceClause = (sourceFilter: string | null, alias = "page_media") => {
  const predicate = mediaSourcePredicate(sourceFilter, alias);
  return {
    conditions: predicate.sql ? [predicate.sql] : [],
    parameters: [...predicate.parameters],
  };
};

const recentMediaFilter = (
  sourceFilter: string | null,
  availableOnly: LibraryAvailability,
  alias = "page_media",
) => {
  const conditions: string[] = [];
  const sourceSql = mediaSourceLiteral(sourceFilter, alias);
  if (sourceSql) conditions.push(sourceSql);
  if (availableOnly === true) conditions.push(`${alias}.available = 1`);
  return conditions.length ? ` AND ${conditions.join(" AND ")}` : "";
};

export const TRACK_PLAY_COUNT = `COALESCE((SELECT SUM(pts.play_count)
  FROM play_track_title_stats AS pts
  WHERE pts.user_id = ?
    AND pts.title = track.title COLLATE NOCASE
    AND pts.artist IN (
      SELECT track.artist_name
      UNION ALL
      SELECT play_artist.name
      FROM library_album_tracks AS play_link
      JOIN library_albums AS play_album ON play_album.id = play_link.album_id
      JOIN library_artists AS play_artist ON play_artist.id = play_album.artist_id
      WHERE play_link.track_id = track.id
    )), 0)`;

const friendLibraryIdOf = (sourceFilter: string | null) =>
  sourceFilter?.startsWith("friend:") ? sourceFilter.slice("friend:".length) : null;

const ARTIST_ADDED_FALLBACK = `CASE WHEN json_valid(artist.metadata_json)
        THEN unixepoch(json_extract(artist.metadata_json, '$.added'), 'subsec') * 1000
      END, artist.created_at, 0`;

function friendRecentOrder(
  kind: string,
  mediaFilter: string,
  orderDirection: string,
  titleDirection: string,
) {
  if (kind === "artists") {
    return `COALESCE((
        SELECT MAX(page_media.created_at)
        FROM library_albums AS page_album
        JOIN library_media_files AS page_media INDEXED BY idx_library_media_files_friend_album_available
          ON page_media.album_id = page_album.id
        WHERE page_album.artist_id = artist.id${mediaFilter}
      ), ${ARTIST_ADDED_FALLBACK}) ${orderDirection}, artist.name COLLATE NOCASE ${titleDirection}`;
  }
  if (kind === "albums") {
    return `COALESCE((
        SELECT MAX(page_media.created_at)
        FROM library_media_files AS page_media INDEXED BY idx_library_media_files_friend_album_available
        WHERE page_media.album_id = album.id${mediaFilter}
      ), 0) ${orderDirection}, album.title COLLATE NOCASE ${titleDirection}`;
  }
  return `COALESCE((
      SELECT MAX(page_media.created_at)
      FROM library_media_files AS page_media INDEXED BY idx_library_media_files_friend_track_available
      WHERE page_media.track_id = track.id${mediaFilter}
    ), 0) ${orderDirection}, track.title COLLATE NOCASE ${titleDirection}`;
}

export const recentMediaOrder = (
  kind: string,
  sourceFilter: string | null,
  availableOnly: LibraryAvailability,
  direction: string,
) => {
  const orderDirection = direction === "desc" ? "ASC" : "DESC";
  const titleDirection = direction === "desc" ? "DESC" : "ASC";
  if (sourceFilter === null && (kind === "artists" || kind === "albums")) {
    const col =
      availableOnly === true ? "latest_available_media_created_at" : "latest_media_created_at";
    if (kind === "artists") {
      return `COALESCE(NULLIF((SELECT ${col} FROM library_artist_stats WHERE artist_id = artist.id), 0), ${ARTIST_ADDED_FALLBACK}) ${orderDirection}, artist.name COLLATE NOCASE ${titleDirection}`;
    }
    return `COALESCE((SELECT ${col} FROM library_album_stats WHERE album_id = album.id), 0) ${orderDirection}, album.title COLLATE NOCASE ${titleDirection}`;
  }
  const mediaFilter = recentMediaFilter(sourceFilter, availableOnly);
  if (friendLibraryIdOf(sourceFilter)) {
    return friendRecentOrder(kind, mediaFilter, orderDirection, titleDirection);
  }
  if (kind === "artists") {
    return `COALESCE((
      SELECT MAX(page_media.created_at)
      FROM library_albums AS page_album
      JOIN library_album_tracks AS page_album_track ON page_album_track.album_id = page_album.id
      JOIN library_media_files AS page_media INDEXED BY idx_library_media_files_track_album_source_available_created
        ON page_media.track_id = page_album_track.track_id
      WHERE page_album.artist_id = artist.id
        AND ${albumMediaCondition("page_media", "page_album_track")}${mediaFilter}
    ), ${ARTIST_ADDED_FALLBACK}) ${orderDirection}, artist.name COLLATE NOCASE ${titleDirection}`;
  }
  if (kind === "albums") {
    return `COALESCE((
      SELECT MAX(page_media.created_at)
      FROM library_album_tracks AS page_album_track
      JOIN library_media_files AS page_media INDEXED BY idx_library_media_files_track_album_source_available_created
        ON page_media.track_id = page_album_track.track_id
      WHERE page_album_track.album_id = album.id
        AND ${albumMediaCondition("page_media", "page_album_track")}${mediaFilter}
    ), 0) ${orderDirection}, album.title COLLATE NOCASE ${titleDirection}`;
  }
  return `COALESCE((
    SELECT MAX(page_media.created_at)
    FROM library_media_files AS page_media INDEXED BY idx_library_media_files_track_album_source_available_created
    WHERE page_media.track_id = track.id${mediaFilter}
  ), 0) ${orderDirection}, track.title COLLATE NOCASE ${titleDirection}`;
};

const AURRAL_MONITORED_ARTIST = `EXISTS (
  SELECT 1 FROM library_management AS artist_management
  WHERE artist_management.entity_kind = 'artist'
    AND artist_management.entity_id = artist.id
    AND artist_management.monitor_rules IS NOT NULL
)`;

// The Library lists albums once they have a playable file. A requested album that has not downloaded
// anything yet stays out until its first track arrives.
export const visibleAlbum = (sourceFilter: string | null): PageSql =>
  pageMediaExists("albums", sourceFilter, true);

function friendMediaExists(
  kind: string,
  friendId: string,
  availableOnly: LibraryAvailability,
): PageSql {
  const availableSql =
    availableOnly === true || availableOnly === LIBRARY_VIEW ? " AND page_media.available = 1" : "";
  if (kind === "artists") {
    return {
      sql: `artist.id IN (
          SELECT DISTINCT page_album.artist_id
          FROM library_media_files AS page_media INDEXED BY idx_library_media_files_friend_available_created
          JOIN library_albums AS page_album ON page_album.id = page_media.album_id
          WHERE page_media.source = 'friend'
            AND page_media.friend_library_id = ?${availableSql}
            AND page_media.album_id IS NOT NULL
        )`,
      parameters: [friendId],
    };
  }
  if (kind === "albums") {
    return {
      sql: `album.id IN (
          SELECT DISTINCT page_media.album_id
          FROM library_media_files AS page_media INDEXED BY idx_library_media_files_friend_available_created
          WHERE page_media.source = 'friend'
            AND page_media.friend_library_id = ?${availableSql}
            AND page_media.album_id IS NOT NULL
        )`,
      parameters: [friendId],
    };
  }
  if (kind === "songs") {
    return {
      sql: `EXISTS (
          SELECT 1
          FROM library_media_files AS page_media INDEXED BY idx_library_media_files_friend_track_available
          WHERE page_media.source = 'friend'
            AND page_media.friend_library_id = ?
            AND page_media.track_id = track.id${availableSql}
            AND ${albumMediaCondition("page_media", "album_track")}
        )`,
      parameters: [friendId],
    };
  }
  return {
    sql: `track.id IN (
        SELECT DISTINCT page_media.track_id
        FROM library_media_files AS page_media INDEXED BY idx_library_media_files_friend_available_created
        WHERE page_media.source = 'friend'
          AND page_media.friend_library_id = ?${availableSql}
      )`,
    parameters: [friendId],
  };
}

function unfilteredMediaExists(kind: string): PageSql {
  if (kind === "artists") {
    return {
      sql: `EXISTS (
          SELECT 1
          FROM library_albums AS page_album
          JOIN library_album_tracks AS page_album_track ON page_album_track.album_id = page_album.id
          JOIN library_tracks AS page_track ON page_track.id = page_album_track.track_id
          WHERE page_album.artist_id = artist.id
        )`,
      parameters: [],
    };
  }
  if (kind === "albums") {
    return {
      sql: `EXISTS (
          SELECT 1
          FROM library_album_tracks AS page_album_track
          JOIN library_tracks AS page_track ON page_track.id = page_album_track.track_id
          WHERE page_album_track.album_id = album.id
        )`,
      parameters: [],
    };
  }
  return { sql: "1 = 1", parameters: [] };
}

function libraryViewMediaExists(kind: string, sourceFilter: string | null): PageSql {
  if (kind === "tracks" || kind === "songs") return pageMediaExists(kind, sourceFilter, true);
  const album = visibleAlbum(sourceFilter);
  if (kind === "albums") return album;
  const albumExists = `EXISTS (SELECT 1 FROM library_albums AS album WHERE album.artist_id = artist.id AND ${album.sql})`;
  return {
    sql: sourceFilter ? albumExists : `(${AURRAL_MONITORED_ARTIST} OR ${albumExists})`,
    parameters: album.parameters,
  };
}

function rollupPageMediaExists(kind: string, availableOnly: LibraryAvailability): PageSql | null {
  if (kind === "artists") {
    if (availableOnly === LIBRARY_VIEW) {
      return {
        sql: "EXISTS (SELECT 1 FROM library_artist_stats AS ms WHERE ms.artist_id = artist.id AND ms.library_visible = 1)",
        parameters: [],
      };
    }
    const cond = availableOnly === true ? "ms.available = 1" : "ms.track_count > 0";
    return {
      sql: `EXISTS (SELECT 1 FROM library_artist_stats AS ms WHERE ms.artist_id = artist.id AND ${cond})`,
      parameters: [],
    };
  }
  if (kind === "albums") {
    const cond =
      availableOnly === true || availableOnly === LIBRARY_VIEW
        ? "ms.available = 1"
        : "ms.track_count > 0";
    return {
      sql: `EXISTS (SELECT 1 FROM library_album_stats AS ms WHERE ms.album_id = album.id AND ${cond})`,
      parameters: [],
    };
  }
  return null;
}

export const pageMediaExists = (
  kind: string,
  sourceFilter: string | null,
  availableOnly: LibraryAvailability,
): PageSql => {
  const friendId = friendLibraryIdOf(sourceFilter);
  if (friendId) return friendMediaExists(kind, friendId, availableOnly);
  if (sourceFilter === null) {
    const rollup = rollupPageMediaExists(kind, availableOnly);
    if (rollup) return rollup;
  }
  if (availableOnly === LIBRARY_VIEW) return libraryViewMediaExists(kind, sourceFilter);
  if (!sourceFilter && availableOnly !== true) return unfilteredMediaExists(kind);

  const { conditions, parameters } = mediaSourceClause(sourceFilter);
  if (availableOnly === true) conditions.push("page_media.available = 1");
  const conditionSql = conditions.length ? conditions.join(" AND ") : "1 = 1";
  if (kind === "artists") {
    return {
      sql: `EXISTS (
        SELECT 1
        FROM library_albums AS page_album
        JOIN library_album_tracks AS page_album_track ON page_album_track.album_id = page_album.id
        JOIN library_media_files AS page_media INDEXED BY idx_library_media_files_track_album_source_available
          ON page_media.track_id = page_album_track.track_id
        WHERE page_album.artist_id = artist.id
          AND ${albumMediaCondition("page_media", "page_album_track")}
          AND ${conditionSql}
      )`,
      parameters,
    };
  }
  if (kind === "albums") {
    return {
      sql: `EXISTS (
        SELECT 1
        FROM library_album_tracks AS page_album_track
        JOIN library_media_files AS page_media INDEXED BY idx_library_media_files_track_album_source_available
          ON page_media.track_id = page_album_track.track_id
        WHERE page_album_track.album_id = album.id
          AND ${albumMediaCondition("page_media", "page_album_track")}
          AND ${conditionSql}
      )`,
      parameters,
    };
  }
  return {
    sql: `EXISTS (
      SELECT 1 FROM library_media_files AS page_media INDEXED BY idx_library_media_files_track_album_source_available
      WHERE page_media.track_id = track.id AND ${conditionSql}
        ${kind === "songs" ? `AND ${albumMediaCondition("page_media", "album_track")}` : ""}
    )`,
    parameters,
  };
};

const managedAlbum = (alias: string) => `EXISTS (
  SELECT 1 FROM library_management AS status_management
  WHERE status_management.entity_kind = 'album' AND status_management.entity_id = ${alias}.id
)`;

const missingTracksAlbum = (alias: string, sourceFilter: string | null): PageSql => {
  const releaseDay = `substr(trim(coalesce(${alias}.release_date, '')), 1, 10)`;
  if (sourceFilter === null) {
    return {
      sql: `(EXISTS (
        SELECT 1 FROM library_album_stats AS ms
        WHERE ms.album_id = ${alias}.id
          AND ms.has_missing = 1
          AND NOT (ms.managed = 1 AND ${releaseDay} GLOB '[0-9][0-9][0-9][0-9]*' AND ${releaseDay} > ?)
      ))`,
      parameters: [utcDay()],
    };
  }
  const { conditions, parameters } = mediaSourceClause(sourceFilter, "status_media");
  return {
    sql: `(EXISTS (
      SELECT 1 FROM library_album_tracks AS status_track
      WHERE status_track.album_id = ${alias}.id
        AND NOT EXISTS (
          SELECT 1 FROM library_media_files AS status_media
          WHERE status_media.track_id = status_track.track_id
            AND ${albumMediaCondition("status_media", "status_track")}
            AND status_media.available = 1
            ${conditions.map((condition) => `AND ${condition}`).join(" ")}
        )
    ) AND NOT (${managedAlbum(alias)} AND ${releaseDay} GLOB '[0-9][0-9][0-9][0-9]*' AND ${releaseDay} > ?))`,
    parameters: [...parameters, utcDay()],
  };
};

const trackStatusPredicate = (
  status: LibraryStatus,
  sourceFilter: string | null,
  albumScoped: boolean,
): PageSql => {
  if (status === "missing") return missingTracksAlbum("album", sourceFilter);
  const monitored = albumScoped
    ? monitoredTrackCondition("album_track")
    : monitoredTrackAnywhereCondition("track");
  return { sql: status === "monitored" ? monitored : `NOT (${monitored})`, parameters: [] };
};

function artistMissingPredicate(
  sourceFilter: string | null,
  availableOnly: LibraryAvailability,
): PageSql {
  if (sourceFilter === null && (availableOnly === LIBRARY_VIEW || availableOnly === true)) {
    return {
      sql: `EXISTS (
        SELECT 1 FROM library_artist_stats AS ms
        WHERE ms.artist_id = artist.id
          AND (ms.has_unconditional_missing_album = 1
            OR (ms.min_managed_missing_release_day IS NOT NULL AND ms.min_managed_missing_release_day <= ?))
      )`,
      parameters: [utcDay()],
    };
  }
  const visible = pageMediaExists("albums", sourceFilter, availableOnly);
  const missing = missingTracksAlbum("album", sourceFilter);
  return {
    sql: `EXISTS (
      SELECT 1 FROM library_albums AS album
      WHERE album.artist_id = artist.id AND ${visible.sql} AND ${missing.sql}
    )`,
    parameters: [...visible.parameters, ...missing.parameters],
  };
}

export const statusPredicate = (
  kind: string,
  status: LibraryStatus,
  sourceFilter: string | null,
  availableOnly: LibraryAvailability,
  { albumScoped = false }: { albumScoped?: boolean } = {},
): PageSql | null => {
  if (kind === "albums") {
    if (status === "missing") return missingTracksAlbum("album", sourceFilter);
    const monitored = albumIsMonitored("album");
    return { sql: status === "monitored" ? monitored : `NOT ${monitored}`, parameters: [] };
  }
  if (kind === "tracks") return trackStatusPredicate(status, sourceFilter, albumScoped);
  if (kind !== "artists") return null;
  if (status === "monitored") return { sql: AURRAL_MONITORED_ARTIST, parameters: [] };
  if (status === "unmonitored") return { sql: `NOT ${AURRAL_MONITORED_ARTIST}`, parameters: [] };
  return artistMissingPredicate(sourceFilter, availableOnly);
};

function genreMediaScope(
  sourceFilter: string | null = null,
  availableOnly: LibraryAvailability = false,
): { sql: string; parameters: unknown[] } {
  const parts: string[] = [];
  const parameters: unknown[] = [];
  const sourceClause = mediaSourcePredicate(sourceFilter, "genre_media");
  if (sourceClause.sql) {
    parts.push(sourceClause.sql);
    parameters.push(...sourceClause.parameters);
  }
  if (availableOnly === true || availableOnly === LIBRARY_VIEW) {
    parts.push("genre_media.available = 1");
  }
  return { sql: parts.length ? parts.join(" AND ") : "1 = 1", parameters };
}

export const trackGenrePredicate = (genre: string): PageSql =>
  effectiveTrackMatchesGenrePredicate("album.id", "artist.id", "track.id", genre);

export const albumGenrePredicate = (
  genre: string,
  sourceFilter: string | null = null,
  availableOnly: LibraryAvailability = false,
): PageSql =>
  effectiveAlbumMatchesGenrePredicate(
    "album.id",
    "artist.id",
    genre,
    genreMediaScope(sourceFilter, availableOnly),
  );

export const artistGenrePredicate = (
  genre: string,
  sourceFilter: string | null = null,
  availableOnly: LibraryAvailability = false,
): PageSql =>
  effectiveArtistMatchesGenrePredicate(
    "artist.id",
    genre,
    genreMediaScope(sourceFilter, availableOnly),
  );

export const pageLimit = (value: string | number | null | undefined, fallback = 10000) => {
  if (value === null || value === undefined || value === "") return fallback;
  return Math.min(10000, Math.max(0, Number.parseInt(String(value), 10) || 0));
};

export const pageOffset = (value: string | number) =>
  Math.max(0, Number.parseInt(String(value), 10) || 0);
