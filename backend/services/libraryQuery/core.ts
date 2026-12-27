import type { Statement } from "better-sqlite3";
import * as v from "valibot";
import { isRecord } from "../../../lib/isRecord.ts";
import { db, dbHelpers, getLibraryRevision } from "../../config/db-sqlite.ts";
import { ROLLUPS_BUSY } from "../../config/library-rollups.ts";
import { readLibraryMetadata, type LibraryMetadata } from "../libraryMetadata.ts";
import { isAlbumMonitored } from "../albumOwnership.ts";
import type {
  LibraryAlbumCreditsRow,
  LibraryAlbumsRow,
  LibraryAlbumTracksRow,
  LibraryArtistsRow,
  LibraryMediaFilesRow,
  LibraryTracksRow,
} from "../../db/rows.ts";
import type { computeLibraryGenreStats } from "../../config/library-search-index.ts";
import {
  getManagementMap,
  getManagementMaps,
  invalidateLibraryManagementCache,
  onLibraryManagementChange,
} from "../libraryManagementStore.ts";
import {
  indexedGenresSelectSql,
  toIndexedEntityGenres,
  type IndexedEntityGenres,
} from "./effectiveGenres.ts";

// The Library shows what can be played, and the albums Aurral is fetching.
export const LIBRARY_VIEW = "library";
export const GENRE_STATS_SETTING_PREFIX = "libraryGenreStats:";
export const genreStatSchema = v.looseObject({
  name: v.string(),
  artists: v.number(),
  albums: v.number(),
  tracks: v.number(),
});
export const subsonicGenreSchema = v.looseObject({
  value: v.string(),
  albumCount: v.number(),
  songCount: v.nullable(v.number()),
});
export const genreStatsCache = new Map<string, v.InferOutput<typeof genreStatSchema>[]>();
export const subsonicGenresCache = new Map<string, v.InferOutput<typeof subsonicGenreSchema>[]>();

export interface TrackFileQuality {
  format?: string | null;
  bitrate?: number | null;
  sampleRate?: number | null;
  bitsPerSample?: number | null;
  audioFormat?: string | null;
  quality?: { name?: string | null; [key: string]: unknown } | null;
  [key: string]: unknown;
}

const QUALITY_STRING_KEYS = ["format", "audioFormat"] as const;
const QUALITY_NUMBER_KEYS = ["bitrate", "sampleRate", "bitsPerSample"] as const;

function normalizeNestedQuality(nested: unknown) {
  if (nested === null) return null;
  if (!isRecord(nested)) return undefined;
  if ("name" in nested && nested.name !== null && typeof nested.name !== "string") {
    nested.name = undefined;
  }
  return nested;
}

function parseTrackFileQuality(text: string | null | undefined): TrackFileQuality | null {
  if (!text) return null;
  const raw = dbHelpers.parseJSON(text);
  if (!isRecord(raw)) return null;
  for (const key of QUALITY_STRING_KEYS) {
    if (key in raw && raw[key] !== null && typeof raw[key] !== "string") raw[key] = undefined;
  }
  for (const key of QUALITY_NUMBER_KEYS) {
    if (key in raw && raw[key] !== null && typeof raw[key] !== "number") raw[key] = undefined;
  }
  if ("quality" in raw) raw.quality = normalizeNestedQuality(raw.quality);
  return raw;
}

type LibraryCanonicalMedia =
  | {
      media_id: LibraryMediaFilesRow["id"];
      media_album_id: LibraryMediaFilesRow["album_id"];
      media_source: LibraryMediaFilesRow["source"];
      media_path: LibraryMediaFilesRow["path"];
      media_format: LibraryMediaFilesRow["format"];
      media_size: LibraryMediaFilesRow["size"];
      media_mtime_ms: LibraryMediaFilesRow["mtime_ms"];
      media_duration_ms: LibraryMediaFilesRow["duration_ms"];
      media_quality_json: LibraryMediaFilesRow["quality_json"];
      media_available: LibraryMediaFilesRow["available"];
      media_release_tagged: LibraryMediaFilesRow["release_tagged"];
      media_friend_library_id: LibraryMediaFilesRow["friend_library_id"];
      media_created_at: LibraryMediaFilesRow["created_at"];
      media_lufs: number | null;
    }
  | {
      media_id: null;
      media_album_id: null;
      media_source: null;
      media_path: null;
      media_format: null;
      media_size: null;
      media_mtime_ms: null;
      media_duration_ms: null;
      media_quality_json: null;
      media_available: null;
      media_release_tagged: null;
      media_friend_library_id: null;
      media_created_at: null;
      media_lufs: null;
    };

export type LibraryCanonicalRow = {
  artist_id: LibraryArtistsRow["id"];
  artist_identity_key: LibraryArtistsRow["identity_key"];
  artist_mbid: LibraryArtistsRow["mbid"];
  artist_name: LibraryArtistsRow["name"];
  artist_sort_name: LibraryArtistsRow["sort_name"];
  album_id: LibraryAlbumsRow["id"];
  album_identity_key: LibraryAlbumsRow["identity_key"];
  album_mbid: LibraryAlbumsRow["mbid"];
  album_release_group_mbid: LibraryAlbumsRow["release_group_mbid"];
  album_title: LibraryAlbumsRow["title"];
  album_artist: LibraryAlbumsRow["album_artist"];
  album_release_date: LibraryAlbumsRow["release_date"];
  album_created_at: LibraryAlbumsRow["created_at"];
  track_id: LibraryTracksRow["id"];
  track_identity_key: LibraryTracksRow["identity_key"];
  track_mbid: LibraryTracksRow["mbid"];
  track_title: LibraryTracksRow["title"];
  track_artist_name: LibraryTracksRow["artist_name"];
  track_artist_mbid: LibraryTracksRow["artist_mbid"];
  track_artist_mbids_json: LibraryTracksRow["artist_mbids_json"];
  track_monitored: LibraryTracksRow["monitored"];
  track_created_at: LibraryTracksRow["created_at"];
  track_metadata_json: LibraryTracksRow["metadata_json"];
  track_catalog_genres?: string | null;
  track_file_genres?: string | null;
  disc_number: LibraryAlbumTracksRow["disc_number"];
  track_number: LibraryAlbumTracksRow["track_number"];
  album_track_monitored: LibraryAlbumTracksRow["monitored"];
} & LibraryCanonicalMedia;

export type LibraryTrackFile = {
  id: LibraryMediaFilesRow["id"];
  albumId: LibraryMediaFilesRow["album_id"];
  source: LibraryMediaFilesRow["source"];
  path: LibraryMediaFilesRow["path"];
  format: LibraryMediaFilesRow["format"];
  size: LibraryMediaFilesRow["size"];
  mtimeMs: LibraryMediaFilesRow["mtime_ms"];
  durationMs: LibraryMediaFilesRow["duration_ms"];
  quality: TrackFileQuality | null;
  available: boolean;
  friendLibraryId?: string | null;
  lufs?: number | null;
  createdAt: LibraryMediaFilesRow["created_at"];
};

export const SOURCES = new Set(["aurral", "readonly", "flow", "friend", "local"]);
const FRIEND_SOURCE_PATTERN = /^friend:[a-z0-9-]+$/i;
export const libraryCache = new Map<string, LibraryCollection>();
export const pageCountCache = new Map<string, number>();
const queryCaches = new Set<{ clear: () => void }>();
export const registerLibraryQueryCache = <K, V>(cache: Map<K, V>) => {
  queryCaches.add(cache);
  return cache;
};
let pageCountVersion: number | undefined;

export function createStatementCache<Params extends unknown[] = unknown[], Result = unknown>(
  max = 64,
) {
  const cache = new Map<string, Statement<Params, Result>>();
  return (sql: string): Statement<Params, Result> => {
    const existing = cache.get(sql);
    if (existing && !existing.busy) return existing;
    const stmt = db.prepare<Params, Result>(sql);
    if (cache.size >= max) {
      const oldest = cache.keys().next().value;
      if (oldest !== undefined) cache.delete(oldest);
    }
    cache.set(sql, stmt);
    return stmt;
  };
}

const totalStmt = createStatementCache<unknown[], { total: number }>();

const resolvePageCountVersion = (knownRevision?: number) =>
  knownRevision !== undefined && knownRevision >= 0 ? knownRevision : getLibraryRevision();

export function getPageTotal(sql: string, parameters: unknown[], knownRevision?: number) {
  if (db.inTransaction || knownRevision === ROLLUPS_BUSY) {
    return totalStmt(sql).get(...parameters)?.total ?? 0;
  }
  const version = resolvePageCountVersion(knownRevision);
  if (version !== pageCountVersion) {
    pageCountCache.clear();
    pageCountVersion = version;
  }
  const key = JSON.stringify([sql, parameters]);
  const cached = pageCountCache.get(key);
  if (cached !== undefined) return cached;
  const total = totalStmt(sql).get(...parameters)?.total ?? 0;
  if (pageCountCache.size >= 64) {
    const oldest = pageCountCache.keys().next().value;
    if (oldest !== undefined) pageCountCache.delete(oldest);
  }
  pageCountCache.set(key, total);
  return total;
}

onLibraryManagementChange(() => {
  libraryCache.clear();
  for (const cache of queryCaches) cache.clear();
});

export const PAGE_KINDS = ["artists", "albums", "tracks", "genres"] as const;
export const isPageKind = (kind: string): kind is (typeof PAGE_KINDS)[number] =>
  PAGE_KINDS.some((pageKind) => pageKind === kind);
export const DEFAULT_PAGE_SIZE = 100;
export const MAX_PAGE_SIZE = 100;
export const MAX_ARTIST_PROJECTION_PAGE_SIZE = 10000;
export const TRACK_OWNERSHIP_BATCH_SIZE = 200;

type EntityMetadataRow = {
  id: number;
  metadata_json: string | null;
  catalog_genres: string | null;
  file_genres: string | null;
};

export const artistMetadataStmt = db.prepare<[string], EntityMetadataRow>(
  `SELECT id, metadata_json,
     ${indexedGenresSelectSql("artists", "library_artists.id", "catalog")} AS catalog_genres,
     ${indexedGenresSelectSql("artists", "library_artists.id", "file")} AS file_genres
   FROM library_artists WHERE id IN (SELECT value FROM json_each(?))`,
);
export const albumMetadataStmt = db.prepare<[string], EntityMetadataRow>(
  `SELECT id, metadata_json,
     ${indexedGenresSelectSql("albums", "library_albums.id", "catalog")} AS catalog_genres,
     ${indexedGenresSelectSql("albums", "library_albums.id", "file")} AS file_genres
   FROM library_albums WHERE id IN (SELECT value FROM json_each(?))`,
);
const albumCreditsStmt = db.prepare<[string], LibraryAlbumCreditsRow>(
  `SELECT album_id, artist_mbid FROM library_album_credits
   WHERE album_id IN (SELECT value FROM json_each(?))
   ORDER BY album_id, artist_mbid`,
);
const artistIdsByMbidsStmt = db.prepare<[string], Pick<LibraryArtistsRow, "id" | "mbid">>(
  "SELECT id, mbid FROM library_artists WHERE mbid IN (SELECT value FROM json_each(?))",
);

export const metadataByIds = (statement: typeof artistMetadataStmt, ids: Iterable<number>) =>
  new Map(
    statement.all(JSON.stringify([...ids])).map((row) => [
      row.id,
      {
        metadata: readLibraryMetadata(row.metadata_json),
        indexedGenres: toIndexedEntityGenres(row.catalog_genres, row.file_genres),
      },
    ]),
  );

export const creditsByAlbumIds = (ids: Iterable<number>) => {
  const idList = [...ids];
  const credits = new Map<number, string[]>();
  if (!idList.length) return credits;
  for (const { album_id, artist_mbid } of albumCreditsStmt.all(JSON.stringify(idList))) {
    const list = credits.get(album_id);
    if (list) list.push(artist_mbid);
    else credits.set(album_id, [artist_mbid]);
  }
  return credits;
};

export const metadataFields = (metadata: LibraryMetadata | null) => ({
  metadata,
  monitored: metadata?.monitored === true,
});

export const parseSources = (value: string | null): string[] =>
  String(value || "")
    .split(",")
    .map((source) => source.trim())
    .filter(Boolean)
    .sort();

export function normalizeSource(source: unknown): string | null {
  const raw = String(source || "").trim();
  const value = raw.toLowerCase();
  if (!value || value === "all") return null;
  if (SOURCES.has(value)) return value;
  if (FRIEND_SOURCE_PATTERN.test(raw)) return `friend:${raw.slice("friend:".length)}`;
  throw new Error(`Unsupported library source: ${value}`);
}

export function normalizePositiveIds(values: unknown): number[] {
  if (!Array.isArray(values)) return [];
  return [
    ...new Set(
      values
        .map((value) => Number(value))
        .filter((value) => Number.isSafeInteger(value) && value > 0),
    ),
  ];
}

export function orderByIds<T extends { id: number }>(ids: readonly number[], items: readonly T[]) {
  const byId = new Map(items.map((item) => [item.id, item]));
  return ids.map((id) => byId.get(id)).filter((item): item is T => item !== undefined);
}

export function mediaSourcePredicate(
  sourceFilter: string | null,
  alias = "media",
  unaryPlus = false,
): { sql: string | null; parameters: string[] } {
  if (!sourceFilter) return { sql: null, parameters: [] };
  const col = unaryPlus ? `+${alias}.source` : `${alias}.source`;
  if (sourceFilter === "local") {
    return { sql: `${col} IN ('aurral', 'readonly')`, parameters: [] };
  }
  if (sourceFilter.startsWith("friend:")) {
    return {
      sql: `${col} = 'friend' AND ${alias}.friend_library_id = ?`,
      parameters: [sourceFilter.slice("friend:".length)],
    };
  }
  return { sql: `${col} = ?`, parameters: [sourceFilter] };
}

export function appendMediaScope(
  conditions: string[],
  parameters: unknown[],
  sourceFilter: string | null,
  availableOnly: LibraryAvailability,
  alias = "media",
  unaryPlus = false,
) {
  const sourceClause = mediaSourcePredicate(sourceFilter, alias, unaryPlus);
  if (sourceClause.sql) {
    conditions.push(sourceClause.sql);
    parameters.push(...sourceClause.parameters);
  }
  if (availableOnly === true) conditions.push(`${alias}.available = 1`);
}

export function mediaSourceLiteral(sourceFilter: string | null, alias = "media"): string | null {
  if (!sourceFilter) return null;
  if (sourceFilter === "local") return `${alias}.source IN ('aurral', 'readonly')`;
  if (sourceFilter.startsWith("friend:")) {
    const id = sourceFilter.slice("friend:".length);
    if (!/^[a-z0-9-]+$/i.test(id)) return null;
    return `${alias}.source = 'friend' AND ${alias}.friend_library_id = '${id}'`;
  }
  return `${alias}.source = '${sourceFilter}'`;
}

export const CANONICAL_SELECT = `SELECT
  artist.id AS artist_id,
  artist.identity_key AS artist_identity_key,
  artist.mbid AS artist_mbid,
  artist.name AS artist_name,
  artist.sort_name AS artist_sort_name,
  album.id AS album_id,
  album.identity_key AS album_identity_key,
  album.mbid AS album_mbid,
  album.release_group_mbid AS album_release_group_mbid,
  album.title AS album_title,
  album.album_artist AS album_artist,
  album.release_date AS album_release_date,
  album.created_at AS album_created_at,
  track.id AS track_id,
  track.identity_key AS track_identity_key,
  track.mbid AS track_mbid,
  track.title AS track_title,
  track.artist_name AS track_artist_name,
  track.artist_mbid AS track_artist_mbid,
  track.artist_mbids_json AS track_artist_mbids_json,
  track.monitored AS track_monitored,
  track.created_at AS track_created_at,
  track.metadata_json AS track_metadata_json,
  ${indexedGenresSelectSql("tracks", "track.id", "catalog")} AS track_catalog_genres,
  ${indexedGenresSelectSql("tracks", "track.id", "file")} AS track_file_genres,
  album_track.disc_number,
  album_track.track_number,
  album_track.monitored AS album_track_monitored,
  media.id AS media_id,
  media.album_id AS media_album_id,
  media.source AS media_source,
  media.path AS media_path,
  media.format AS media_format,
  media.size AS media_size,
  media.mtime_ms AS media_mtime_ms,
  media.duration_ms AS media_duration_ms,
  media.quality_json AS media_quality_json,
  media.available AS media_available,
  media.release_tagged AS media_release_tagged,
  media.friend_library_id AS media_friend_library_id,
  media.created_at AS media_created_at,
  (SELECT loudness.lufs FROM audio_loudness AS loudness
    WHERE loudness.path = media.path
      AND (media.size = 0 OR loudness.size = media.size)
      AND (media.mtime_ms IS NULL OR loudness.mtime_ms = CAST(media.mtime_ms AS INTEGER))) AS media_lufs`;

export const albumMediaCondition = (mediaAlias: string, albumTrackAlias: string) =>
  `(${mediaAlias}.album_id = ${albumTrackAlias}.album_id OR ${mediaAlias}.album_id IS NULL)`;

export const CANONICAL_FROM = `FROM library_artists AS artist
  JOIN library_albums AS album ON album.artist_id = artist.id
  JOIN library_album_tracks AS album_track ON album_track.album_id = album.id
  JOIN library_tracks AS track ON track.id = album_track.track_id
  LEFT JOIN library_media_files AS media
    ON media.track_id = track.id
    AND ${albumMediaCondition("media", "album_track")}`;

export interface LibraryTrackAlbumRef {
  albumId: number;
  discNumber: number;
  trackNumber: number;
  monitored?: boolean;
}

export interface LibraryAlbum {
  id: number;
  identityKey: string;
  mbid: string | null;
  releaseGroupMbid: string | null;
  artistId: number;
  title: string;
  albumArtist: string | null;
  releaseDate: string | null;
  createdAt: number;
  metadata: LibraryMetadata | null;
  monitored?: boolean;
  trackIds: number[];
  sources: string[];
  source?: string | null;
  friendLibraryIds?: string[];
  available: boolean;
  managed?: boolean;
  monitorMode?: string | null;
  trackCount?: number;
  availableTrackCount?: number;
  creditedArtistMbids?: string[];
  releaseTagged?: true;
  indexedGenres?: IndexedEntityGenres;
}

export interface LibraryTrack {
  id: number;
  identityKey: string;
  mbid: string | null;
  title: string;
  artistName: string | null;
  artistMbid?: string | null;
  artistMbids?: string[];
  libraryArtistId?: number | null;
  createdAt: number;
  metadata: Record<string, unknown> | null;
  monitored: boolean;
  albums: LibraryTrackAlbumRef[];
  files: LibraryTrackFile[];
  sources: string[];
  source?: string | null;
  friendLibraryIds?: string[];
  available: boolean;
  managed?: boolean;
  monitorMode?: string | null;
  indexedGenres?: IndexedEntityGenres;
}

export interface LibraryRowArtist {
  id: number;
  identityKey: string;
  mbid: string | null;
  name: string;
  sortName: string | null;
  metadata: Record<string, unknown> | null;
  monitored: boolean;
  albumIds: number[];
  sources: string[];
  source?: string | null;
  friendLibraryIds?: string[];
  available: boolean;
  managed?: boolean;
  monitorMode?: string | null;
  indexedGenres?: IndexedEntityGenres;
}

export interface LibraryAlbumTrackArtist {
  id: number;
  identityKey: string;
  mbid: string | null;
  name: string;
  sortName: string | null;
  metadata: Record<string, unknown> | null;
  albumIds: number[];
  managed: boolean;
  monitorMode: string | null;
  sources: string[];
  indexedGenres?: IndexedEntityGenres;
  available: boolean;
}

export type LibraryGenre = ReturnType<typeof computeLibraryGenreStats>[number];

function parseTrackArtistMbids(json: string | null, fallbackMbid: string | null) {
  let trackArtistMbids: string[] | undefined;
  if (json) {
    try {
      const parsed: unknown = JSON.parse(json);
      if (Array.isArray(parsed)) {
        trackArtistMbids = parsed.filter((entry): entry is string => typeof entry === "string");
      }
    } catch {}
  }
  if (!trackArtistMbids?.length && fallbackMbid) trackArtistMbids = [fallbackMbid];
  return trackArtistMbids;
}

const pushUnique = <T>(list: T[], value: T) => {
  if (!list.includes(value)) list.push(value);
};

function addFriendLibraryId(target: { friendLibraryIds?: string[] }, friendLibraryId: string) {
  target.friendLibraryIds ??= [];
  pushUnique(target.friendLibraryIds, friendLibraryId);
}

type ManagementMap = ReturnType<typeof getManagementMap>;

function upsertArtistEntity(
  row: LibraryCanonicalRow,
  artists: Map<number, LibraryRowArtist>,
  artistManagement: ManagementMap,
) {
  const existing = artists.get(row.artist_id);
  if (existing) return existing;
  const artist: LibraryRowArtist = {
    id: row.artist_id,
    identityKey: row.artist_identity_key,
    mbid: row.artist_mbid,
    name: row.artist_name,
    sortName: row.artist_sort_name,
    ...metadataFields(null),
    albumIds: [],
    sources: [],
    available: false,
    managed: artistManagement.has(row.artist_id),
    monitorMode: artistManagement.get(row.artist_id)?.monitorMode ?? null,
  };
  artists.set(row.artist_id, artist);
  return artist;
}

function upsertAlbumEntity(
  row: LibraryCanonicalRow,
  albums: Map<number, LibraryAlbum>,
  albumManagement: ManagementMap,
) {
  const existing = albums.get(row.album_id);
  if (existing) return existing;
  const album: LibraryAlbum = {
    id: row.album_id,
    identityKey: row.album_identity_key,
    mbid: row.album_mbid,
    releaseGroupMbid: row.album_release_group_mbid,
    artistId: row.artist_id,
    title: row.album_title,
    albumArtist: row.album_artist,
    releaseDate: row.album_release_date,
    createdAt: row.album_created_at,
    ...metadataFields(null),
    trackIds: [],
    sources: [],
    available: false,
    managed: albumManagement.has(row.album_id),
    monitorMode: albumManagement.get(row.album_id)?.monitorMode ?? null,
  };
  albums.set(row.album_id, album);
  return album;
}

type RowBuildSets = {
  artistAlbums: Map<number, Set<number>>;
  albumTracks: Map<number, Set<number>>;
  trackFiles: Map<number, Set<number>>;
};

const pushUniqueWithSet = (
  map: Map<number, Set<number>>,
  ownerId: number,
  list: number[],
  value: number,
) => {
  let set = map.get(ownerId);
  if (!set) map.set(ownerId, (set = new Set()));
  if (!set.has(value)) {
    set.add(value);
    list.push(value);
  }
};

function upsertRowEntities(
  row: LibraryCanonicalRow,
  artists: Map<number, LibraryRowArtist>,
  albums: Map<number, LibraryAlbum>,
  tracks: Map<number, LibraryTrack>,
  artistManagement: ManagementMap,
  albumManagement: ManagementMap,
  sets: RowBuildSets,
) {
  const artist = upsertArtistEntity(row, artists, artistManagement);
  const album = upsertAlbumEntity(row, albums, albumManagement);

  const relationMonitored = row.album_track_monitored !== 0;
  let track = tracks.get(row.track_id);
  if (!track) {
    const trackArtistMbids = parseTrackArtistMbids(
      row.track_artist_mbids_json,
      row.track_artist_mbid,
    );
    track = {
      id: row.track_id,
      identityKey: row.track_identity_key,
      mbid: row.track_mbid,
      title: row.track_title,
      artistName: row.track_artist_name,
      ...(row.track_artist_mbid && { artistMbid: row.track_artist_mbid }),
      ...(trackArtistMbids?.length && { artistMbids: trackArtistMbids }),
      createdAt: row.track_created_at,
      metadata: readLibraryMetadata(row.track_metadata_json),
      indexedGenres: toIndexedEntityGenres(row.track_catalog_genres, row.track_file_genres),
      monitored: relationMonitored,
      albums: [],
      files: [],
      sources: [],
      available: false,
    };
    tracks.set(row.track_id, track);
  } else if (relationMonitored) {
    track.monitored = true;
  }
  track.managed = Boolean(album.managed);
  track.monitorMode = album.monitorMode ?? null;

  pushUniqueWithSet(sets.artistAlbums, artist.id, artist.albumIds, album.id);
  pushUniqueWithSet(sets.albumTracks, album.id, album.trackIds, track.id);
  const existingRelation = track.albums.find((entry) => entry.albumId === album.id);
  if (!existingRelation) {
    track.albums.push({
      albumId: album.id,
      discNumber: row.disc_number,
      trackNumber: row.track_number,
      monitored: relationMonitored,
    });
  } else if (relationMonitored) {
    existingRelation.monitored = true;
  }
  return { artist, album, track };
}

function attachRowMedia(
  row: LibraryCanonicalRow,
  artist: LibraryRowArtist,
  album: LibraryAlbum,
  track: LibraryTrack,
  trackFiles: Map<number, Set<number>>,
) {
  if (row.media_id == null) return;
  if (row.media_source) {
    pushUnique(artist.sources, row.media_source);
    pushUnique(album.sources, row.media_source);
    pushUnique(track.sources, row.media_source);
  }
  let seenFiles = trackFiles.get(track.id);
  if (!seenFiles) trackFiles.set(track.id, (seenFiles = new Set()));
  if (!seenFiles.has(row.media_id)) {
    seenFiles.add(row.media_id);
    track.files.push({
      id: row.media_id,
      albumId: row.media_album_id,
      source: row.media_source,
      path: row.media_path,
      format: row.media_format,
      size: row.media_size,
      mtimeMs: row.media_mtime_ms,
      durationMs: row.media_duration_ms,
      quality: parseTrackFileQuality(row.media_quality_json),
      available: Boolean(row.media_available),
      ...(row.media_friend_library_id && { friendLibraryId: row.media_friend_library_id }),
      ...(row.media_lufs != null && { lufs: row.media_lufs }),
      createdAt: row.media_created_at,
    });
  }
  if (!row.media_available) return;
  artist.available = true;
  album.available = true;
  track.available = true;
  if (row.media_release_tagged) album.releaseTagged = true;
  if (row.media_friend_library_id) {
    addFriendLibraryId(artist, row.media_friend_library_id);
    addFriendLibraryId(album, row.media_friend_library_id);
    addFriendLibraryId(track, row.media_friend_library_id);
  }
}

function linkTrackArtistsAndSortFiles(
  tracks: Map<number, LibraryTrack>,
  artistIdByMbid: Map<string, number>,
) {
  const missingTrackArtistMbids = [
    ...new Set(
      [...tracks.values()].flatMap((track) =>
        track.artistMbid && !artistIdByMbid.has(track.artistMbid) ? [track.artistMbid] : [],
      ),
    ),
  ];
  if (missingTrackArtistMbids.length > 0) {
    for (const row of artistIdsByMbidsStmt.all(JSON.stringify(missingTrackArtistMbids))) {
      if (row.mbid) artistIdByMbid.set(row.mbid, row.id);
    }
  }
  for (const track of tracks.values()) {
    const resolvedArtistId = track.artistMbid ? artistIdByMbid.get(track.artistMbid) : undefined;
    if (resolvedArtistId !== undefined) track.libraryArtistId = resolvedArtistId;
    if (track.files.length > 1) {
      track.files.sort((left, right) =>
        String(left.path || "").localeCompare(String(right.path || "")),
      );
    }
  }
}

function finalizeEntitySources(
  groups: readonly Map<number, { sources: string[]; source?: string | null }>[],
) {
  for (const entities of groups) {
    for (const entity of entities.values()) {
      if (entity.sources.length > 1) entity.sources.sort();
      entity.source = entity.sources.length === 1 ? (entity.sources[0] ?? null) : null;
    }
  }
}

function applyArtistMetadata(
  artists: Map<number, LibraryRowArtist>,
  artistMetadata: Map<
    number,
    { metadata: LibraryMetadata | null; indexedGenres: IndexedEntityGenres }
  >,
) {
  const artistIdByMbid = new Map<string, number>();
  for (const artist of artists.values()) {
    const entry = artistMetadata.get(artist.id);
    Object.assign(artist, metadataFields(entry?.metadata ?? null));
    if (entry) artist.indexedGenres = entry.indexedGenres;
    if (artist.mbid) artistIdByMbid.set(artist.mbid, artist.id);
  }
  return artistIdByMbid;
}

function applyAlbumMetadata(
  albums: Map<number, LibraryAlbum>,
  albumMetadata: Map<
    number,
    { metadata: LibraryMetadata | null; indexedGenres: IndexedEntityGenres }
  >,
  albumManagement: ManagementMap,
) {
  const albumCredits = creditsByAlbumIds(albums.keys());
  for (const album of albums.values()) {
    const entry = albumMetadata.get(album.id);
    const metadata = entry?.metadata ?? null;
    album.metadata = metadata;
    if (entry) album.indexedGenres = entry.indexedGenres;
    album.monitored = isAlbumMonitored(albumManagement.get(album.id));
    const credits = albumCredits.get(album.id);
    if (credits) album.creditedArtistMbids = credits;
  }
}

function hydrateLibraryMetadataAndLinks(
  artists: Map<number, LibraryRowArtist>,
  albums: Map<number, LibraryAlbum>,
  tracks: Map<number, LibraryTrack>,
  albumManagement: ManagementMap,
) {
  const artistMetadata = artists.size
    ? metadataByIds(artistMetadataStmt, artists.keys())
    : new Map<number, { metadata: LibraryMetadata | null; indexedGenres: IndexedEntityGenres }>();
  const artistIdByMbid = applyArtistMetadata(artists, artistMetadata);
  const albumMetadata = albums.size
    ? metadataByIds(albumMetadataStmt, albums.keys())
    : new Map<number, { metadata: LibraryMetadata | null; indexedGenres: IndexedEntityGenres }>();
  applyAlbumMetadata(albums, albumMetadata, albumManagement);
  finalizeEntitySources([artists, albums, tracks]);
  linkTrackArtistsAndSortFiles(tracks, artistIdByMbid);
}

export function buildLibraryFromRows(
  rows: Iterable<LibraryCanonicalRow>,
  management?: ReturnType<typeof getManagementMaps>,
) {
  const { artist: artistManagement, album: albumManagement } = management ?? getManagementMaps();
  const artists = new Map<number, LibraryRowArtist>();
  const albums = new Map<number, LibraryAlbum>();
  const tracks = new Map<number, LibraryTrack>();
  const sets: RowBuildSets = {
    artistAlbums: new Map(),
    albumTracks: new Map(),
    trackFiles: new Map(),
  };

  for (const row of rows) {
    const { artist, album, track } = upsertRowEntities(
      row,
      artists,
      albums,
      tracks,
      artistManagement,
      albumManagement,
      sets,
    );
    attachRowMedia(row, artist, album, track, sets.trackFiles);
  }
  hydrateLibraryMetadataAndLinks(artists, albums, tracks, albumManagement);

  return {
    artists: [...artists.values()],
    albums: [...albums.values()],
    tracks: [...tracks.values()],
  };
}

export type LibraryCollection = ReturnType<typeof buildLibraryFromRows>;
export type LibraryAvailability = boolean | typeof LIBRARY_VIEW;
export type LibraryScope = { source?: unknown; availableOnly?: LibraryAvailability };
export type PageSql = { sql: string; parameters: unknown[] };

export const normalizeLookupValues = (values: unknown) => [
  ...new Set(
    (Array.isArray(values) ? values : [])
      .map((value) => String(value || "").trim())
      .filter(Boolean),
  ),
];

export const libraryArtistOrder = `ORDER BY artist.sort_name COLLATE NOCASE, artist.name COLLATE NOCASE,
  album.title COLLATE NOCASE, album_track.disc_number, album_track.track_number,
  track.title COLLATE NOCASE, media.path COLLATE NOCASE`;

// Playlist imports alternate recording and title lookups. Keep only a few SQL shapes
// since different batch sizes produce different numbers of placeholders.
const scopedStatements = new Map<string, Statement<unknown[], LibraryCanonicalRow>>();

function scopedStatement(sql: string) {
  const cached = scopedStatements.get(sql);
  if (cached && !cached.busy) return cached;
  const statement = db.prepare<unknown[], LibraryCanonicalRow>(sql);
  if (scopedStatements.size >= 8) scopedStatements.clear();
  scopedStatements.set(sql, statement);
  return statement;
}

export function getScopedLibrary({
  source = null,
  availableOnly = false,
  conditions = [],
  parameters = [],
}: LibraryScope & { conditions?: string[]; parameters?: unknown[] }) {
  const sourceFilter = normalizeSource(source);
  const where = [...conditions];
  const values = [...parameters];
  // Unary plus stops SQLite from starting at every media file in the source instead of the requested ids.
  appendMediaScope(where, values, sourceFilter, availableOnly, "media", true);
  const statement = scopedStatement(`${CANONICAL_SELECT}
     ${CANONICAL_FROM}
     WHERE ${where.join(" AND ")}
     ${libraryArtistOrder}`);
  const management = getManagementMaps();
  return buildLibraryFromRows(statement.iterate(...values), management);
}

const hasPersistedGenreStatsStmt = db.prepare<[string, string], { found: number }>(
  "SELECT 1 AS found FROM settings WHERE key >= ? AND key < ? LIMIT 1",
);
const GENRE_STATS_SETTING_UPPER = `${GENRE_STATS_SETTING_PREFIX.slice(0, -1)}${String.fromCharCode(GENRE_STATS_SETTING_PREFIX.charCodeAt(GENRE_STATS_SETTING_PREFIX.length - 1) + 1)}`;

export function invalidateLibraryQueryCache({
  persistedGenres = true,
}: { persistedGenres?: boolean } = {}) {
  libraryCache.clear();
  pageCountCache.clear();
  for (const cache of queryCaches) cache.clear();
  genreStatsCache.clear();
  subsonicGenresCache.clear();
  invalidateLibraryManagementCache();
  if (
    persistedGenres &&
    hasPersistedGenreStatsStmt.get(GENRE_STATS_SETTING_PREFIX, GENRE_STATS_SETTING_UPPER)?.found
  ) {
    db.prepare("DELETE FROM settings WHERE key LIKE ?").run(`${GENRE_STATS_SETTING_PREFIX}%`);
  }
}
