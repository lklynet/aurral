import { db, getLibraryRevision } from "../config/db-sqlite.ts";
import { genreKey } from "../../lib/genreKey.ts";
import type { LibraryArtistsRow } from "../db/rows.ts";
import {
  effectiveTrackTierCaseSql,
  loadDirectGenresBatch,
  resolveEffectiveAlbumGenres,
  resolveEffectiveTrackGenres,
} from "./libraryQuery/effectiveGenres.ts";
import * as musicData from "./musicDataSource/index.ts";
import { isSameArtist, matchesArtistKeys } from "../../lib/artistMatch.ts";
import { getBlockedArtistKeys } from "./discovery/feedback.ts";
import { getBlockedTagKeys, hasBlockedTag } from "./discovery/blockedTags.ts";
import { discoverLinks } from "./discovery/discoverLinks.ts";
import {
  MAX_TRACKS,
  pluginRadioTrackIds,
  radioPlugin,
  takesManySeeds,
} from "./plugins/pluginRadio.ts";
import type { RequestUser } from "../middleware/requestUser.ts";
import { soundMatches } from "./soundGroups/neighbors.ts";
import { radioAudio, type RadioAudio } from "./radioAudio.ts";
import { songAppeal } from "./songAppeal.ts";

type RadioArtistRef = { id?: string | null; mbid?: string | null; name?: string | null };

export type RadioSeed = {
  trackIds?: string[];
  albumIds?: string[];
  artists?: RadioArtistRef[];
};

type SimilarArtist = { mbid: string | null; name: string; match: number };

export type MixCandidate = {
  trackId: number;
  artistId: number;
  albumId: number;
};

export type RadioFill = "none" | "genre" | "fallback";

export type RadioOptions = {
  userId: number | null;
  user?: RequestUser;
  seed: RadioSeed;
  exclude?: string[];
  limit?: number;
  random?: () => number;
  now?: number;
  similarArtists?: (artist: RadioArtistRef) => Promise<SimilarArtist[]>;
  fill?: RadioFill;
  /** Leaves the station short rather than filling it with songs that barely fit. */
  onlyFitting?: boolean;
  genres?: string[];
  pad?: boolean;
  artistCap?: number;
  albumCap?: number;
  seedFloor?: number;
  rotationDay?: number;
};

type ArtistRow = Pick<LibraryArtistsRow, "id" | "name" | "mbid">;

type Candidate = {
  trackId: number;
  artistId: number;
  albumId: number;
  trackKey: string;
  artistKey: string;
};

type CatalogCandidate = Candidate & { title: string; artistMbid: string | null };

export const DEFAULT_LIMIT = 25;
const MAX_LIMIT = 100;
const MAX_SIMILAR_SEEDS = 3;
const SIMILAR_LIMIT = 50;
const SIMILAR_TIMEOUT_MS = 2500;
const MAX_GENRE_ARTISTS = 300;
const MAX_GENRE_BATCHES = 3;
const MIN_SIMILAR_ARTISTS = 4;
const MAIN_GENRE_SHARE = 0.2;
const RECENT_PLAY_MS = 24 * 60 * 60 * 1000;
const RECENT_PENALTY = 0.15;
const FALLBACK_SCORE = 0.05;

const radioSize = (limit: number) =>
  Math.max(1, Math.min(MAX_LIMIT, Math.floor(limit) || DEFAULT_LIMIT));

const placeholders = (values: readonly unknown[]) => values.map(() => "?").join(",");

const uniqueText = (values: readonly (string | null | undefined)[] = []) => [
  ...new Set(values.map((value) => String(value ?? "").trim()).filter(Boolean)),
];

const positiveIds = (values: readonly unknown[]) =>
  values.map(Number).filter((value) => Number.isSafeInteger(value) && value > 0);

const defaultSimilarArtists = (artist: RadioArtistRef) =>
  musicData.getSimilarArtists(artist, { limit: SIMILAR_LIMIT });

export function withDiscoverLinks(
  userId: number | null,
  source: NonNullable<RadioOptions["similarArtists"]> = defaultSimilarArtists,
) {
  const linked = userId ? discoverLinks(userId) : null;
  return async (artist: RadioArtistRef) => [
    ...(linked && artist.name ? linked.similarTo(artist.name) : []),
    ...(await withinBudget(source(artist), [] as SimilarArtist[])),
  ];
}

export async function withinBudget<T>(work: Promise<T>, fallback: T) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<T>((resolve) => {
    timer = setTimeout(() => resolve(fallback), SIMILAR_TIMEOUT_MS);
  });
  try {
    return await Promise.race([work.catch(() => fallback), timeout]);
  } finally {
    clearTimeout(timer);
  }
}

function addGenreKeys(target: Set<string>, names: readonly string[] | undefined) {
  for (const name of names ?? []) {
    const key = genreKey(name);
    if (key) target.add(key);
  }
}

function addDirectSeedGenres(
  genreSet: Set<string>,
  seedTracks: (MixCandidate & { trackKey: string })[],
  seedAlbums: { albumId: number; artistId: number }[],
  directGenres: ReturnType<typeof loadDirectGenresBatch>,
) {
  for (const track of seedTracks) {
    addGenreKeys(
      genreSet,
      resolveEffectiveTrackGenres(track.albumId, track.artistId, track.trackId, directGenres),
    );
  }
  for (const album of seedAlbums) {
    addGenreKeys(
      genreSet,
      resolveEffectiveAlbumGenres(album.albumId, album.artistId, [], directGenres),
    );
  }
}

function collectSeedGenres(
  requestedArtistIds: number[],
  seedTracks: (MixCandidate & { trackKey: string })[],
  seedAlbums: { albumId: number; artistId: number }[],
  albumIds: number[],
  trackIds: number[],
) {
  const requestedMain = mainGenres(requestedArtistIds);
  const missingRequestedArtistIds = requestedArtistIds.filter(
    (artistId) => !requestedMain.get(artistId)?.size,
  );
  const needsDirect =
    seedTracks.length > 0 || seedAlbums.length > 0 || missingRequestedArtistIds.length > 0;
  const directGenres = needsDirect
    ? loadDirectGenresBatch(db, {
        artistIds: [
          ...missingRequestedArtistIds,
          ...seedTracks.map((track) => track.artistId),
          ...seedAlbums.map((album) => album.artistId),
        ],
        albumIds,
        trackIds,
      })
    : null;
  const genreSet = new Set<string>();
  for (const artistId of requestedArtistIds) {
    const main = requestedMain.get(artistId);
    if (main?.size) {
      for (const genre of main) genreSet.add(genre);
      continue;
    }
    addGenreKeys(
      genreSet,
      directGenres?.artists.catalog.get(artistId) ?? directGenres?.artists.file.get(artistId),
    );
  }
  if (directGenres) addDirectSeedGenres(genreSet, seedTracks, seedAlbums, directGenres);
  return [...genreSet];
}

function matchSeedArtists(artistRefs: RadioArtistRef[]) {
  const ids = uniqueText(artistRefs.map((artist) => artist.id));
  const mbids = uniqueText(artistRefs.map((artist) => artist.mbid));
  const names = uniqueText(artistRefs.map((artist) => artist.name));
  const refMatches = (ref: RadioArtistRef, artist: ArtistRow & { identityKey: string }) =>
    Boolean(ref.id?.trim() && [String(artist.id), artist.identityKey].includes(ref.id.trim())) ||
    isSameArtist({ mbid: ref.mbid, name: ref.name }, { mbid: artist.mbid, name: artist.name });
  const candidateArtists =
    ids.length || mbids.length || names.length
      ? db
          .prepare<string[], ArtistRow & { identityKey: string }>(
            `SELECT id, name, mbid, identity_key AS identityKey FROM library_artists
             WHERE id IN (${placeholders(ids)}) OR identity_key IN (${placeholders(ids)})
                OR mbid IN (${placeholders(mbids)}) OR name COLLATE NOCASE IN (${placeholders(names)})`,
          )
          .all(...ids, ...ids, ...mbids, ...names)
      : [];
  const matchedArtists = candidateArtists.filter((artist) =>
    artistRefs.some((ref) => refMatches(ref, artist)),
  );
  const external = artistRefs.filter(
    (ref) =>
      Boolean(ref.mbid || ref.name) && !matchedArtists.some((artist) => refMatches(ref, artist)),
  );
  return { matchedArtists, external };
}

function resolveSeed(seed: RadioSeed, fill: boolean) {
  const trackRefs = uniqueText(seed.trackIds);
  const albumRefs = uniqueText(seed.albumIds);
  const artistRefs = (seed.artists ?? []).filter(
    (artist) => uniqueText([artist.id, artist.mbid, artist.name]).length > 0,
  );
  const seedTracks = trackRefs.length
    ? db
        .prepare<string[], MixCandidate & { trackKey: string }>(
          `SELECT track.id AS trackId, track.identity_key AS trackKey, album.id AS albumId, album.artist_id AS artistId
           FROM library_tracks AS track
           JOIN library_album_tracks AS link ON link.track_id = track.id
           JOIN library_albums AS album ON album.id = link.album_id
           WHERE track.id IN (${placeholders(trackRefs)})
              OR track.identity_key IN (${placeholders(trackRefs)})`,
        )
        .all(...trackRefs, ...trackRefs)
    : [];
  const seedAlbums = albumRefs.length
    ? db
        .prepare<string[], { albumId: number; artistId: number }>(
          `SELECT id AS albumId, artist_id AS artistId FROM library_albums
           WHERE id IN (${placeholders(albumRefs)}) OR identity_key IN (${placeholders(albumRefs)})`,
        )
        .all(...albumRefs, ...albumRefs)
    : [];
  const { matchedArtists, external } = matchSeedArtists(artistRefs);
  const artistIds = [
    ...new Set([
      ...seedTracks.map((track) => track.artistId),
      ...seedAlbums.map((album) => album.artistId),
      ...matchedArtists.map((artist) => artist.id),
    ]),
  ];
  const tracksByRef = new Map<string, number>();
  for (const { trackId, trackKey } of seedTracks) {
    tracksByRef.set(String(trackId), trackId);
    tracksByRef.set(trackKey, trackId);
  }
  const requestedTracks = trackRefs.flatMap((ref) => tracksByRef.get(ref) ?? []);
  const trackIds = [...new Set([...requestedTracks, ...seedTracks.map((row) => row.trackId)])];
  const lastArtistId = seedTracks.find((row) => row.trackId === trackIds[0])?.artistId;
  const albumIds = [...new Set([...seedTracks, ...seedAlbums].map((entry) => entry.albumId))];
  const matchedById = new Map<number, ArtistRow>(
    matchedArtists.map((artist) => [
      artist.id,
      { id: artist.id, name: artist.name, mbid: artist.mbid },
    ]),
  );
  const missingArtistIds = artistIds.filter((id) => !matchedById.has(id));
  const fetchedArtists = missingArtistIds.length
    ? db
        .prepare<number[], ArtistRow>(
          `SELECT id, name, mbid FROM library_artists WHERE id IN (${placeholders(missingArtistIds)})`,
        )
        .all(...missingArtistIds)
    : [];
  const artists: ArtistRow[] = [...matchedById.values(), ...fetchedArtists];
  if (!fill) return { artists, external, genres: [], trackIds, lastArtistId };
  const genres = collectSeedGenres(
    matchedArtists.map((artist) => artist.id),
    seedTracks,
    seedAlbums,
    albumIds,
    trackIds,
  );
  return { artists, external, genres, trackIds, lastArtistId };
}

async function similarArtistScores(
  seeds: RadioArtistRef[],
  similarArtists: NonNullable<RadioOptions["similarArtists"]>,
) {
  const lists = await Promise.all(
    seeds.map((seed) => withinBudget(similarArtists(seed), [] as SimilarArtist[])),
  );
  const similar = lists.flat();
  const mbids = uniqueText(similar.map((artist) => artist.mbid));
  const names = uniqueText(similar.map((artist) => artist.name));
  const scores = new Map<number, number>();
  if (!mbids.length && !names.length) return scores;
  const branches: string[] = [];
  const params: string[] = [];
  if (mbids.length) {
    branches.push(
      `SELECT id, name, mbid FROM library_artists WHERE mbid IN (${placeholders(mbids)})`,
    );
    params.push(...mbids);
  }
  if (names.length) {
    branches.push(
      `SELECT id, name, mbid FROM library_artists WHERE name COLLATE NOCASE IN (${placeholders(names)})`,
    );
    params.push(...names);
  }
  const libraryArtists = db.prepare<string[], ArtistRow>(branches.join(" UNION ")).all(...params);
  for (const entry of similar) {
    const match = Math.max(0, Math.min(1, entry.match));
    for (const artist of libraryArtists) {
      if (isSameArtist(entry, { mbid: artist.mbid, name: artist.name })) {
        scores.set(artist.id, Math.max(scores.get(artist.id) ?? 0, 0.35 + 0.6 * match));
      }
    }
  }
  return scores;
}

// An artist's main genres are the ones on at least MAIN_GENRE_SHARE of its tagged tracks.
// An artist whose tags are all rarer than that keeps every tag.
function mainGenres(artistIds: number[]) {
  const main = new Map<number, Set<string>>();
  if (!artistIds.length) return main;
  const rows = db
    .prepare<number[], { artistId: number; genre: string | null; tracks: number }>(
      `WITH artist_tracks AS MATERIALIZED (
         SELECT DISTINCT album.artist_id AS artistId, album.id AS albumId, link.track_id AS trackId
         FROM library_albums AS album
         JOIN library_album_tracks AS link ON link.album_id = album.id
         WHERE album.artist_id IN (${placeholders(artistIds)})
       ),
       tiered_tracks AS MATERIALIZED (
         SELECT own.artistId, own.albumId, own.trackId,
           ${effectiveTrackTierCaseSql("own.albumId", "own.artistId", "own.trackId")} AS tier
         FROM artist_tracks AS own
       ),
       track_genres AS MATERIALIZED (
         SELECT DISTINCT own.artistId, own.trackId, g.genre_key AS genre
         FROM tiered_tracks AS own
         JOIN library_entity_genres AS g
           ON g.entity_kind = 'albums' AND g.entity_id = own.albumId AND g.source = 'catalog'
         WHERE own.tier = 1
         UNION
         SELECT DISTINCT own.artistId, own.trackId, g.genre_key
         FROM tiered_tracks AS own
         JOIN library_entity_genres AS g
           ON g.entity_kind = 'artists' AND g.entity_id = own.artistId AND g.source = 'catalog'
         WHERE own.tier = 2
         UNION
         SELECT DISTINCT own.artistId, own.trackId, g.genre_key
         FROM tiered_tracks AS own
         JOIN library_entity_genres AS g
           ON g.entity_kind = 'tracks' AND g.entity_id = own.trackId AND g.source = 'catalog'
         WHERE own.tier = 3
         UNION
         SELECT DISTINCT own.artistId, own.trackId, g.genre_key
         FROM tiered_tracks AS own
         JOIN library_entity_genres AS g
           ON g.entity_kind = 'albums' AND g.entity_id = own.albumId AND g.source = 'file'
         WHERE own.tier = 4
         UNION
         SELECT DISTINCT own.artistId, own.trackId, g.genre_key
         FROM tiered_tracks AS own
         JOIN library_entity_genres AS g
           ON g.entity_kind = 'artists' AND g.entity_id = own.artistId AND g.source = 'file'
         WHERE own.tier = 5
         UNION
         SELECT DISTINCT own.artistId, own.trackId, g.genre_key
         FROM tiered_tracks AS own
         JOIN library_entity_genres AS g
           ON g.entity_kind = 'tracks' AND g.entity_id = own.trackId AND g.source = 'file'
         WHERE own.tier = 6
       )
       SELECT artistId, genre, COUNT(*) AS tracks FROM track_genres GROUP BY artistId, genre
       UNION ALL
       SELECT artistId, NULL, COUNT(DISTINCT trackId) FROM track_genres GROUP BY artistId`,
    )
    .all(...artistIds);
  const taggedTracks = new Map(
    rows.flatMap((row) => (row.genre === null ? [[row.artistId, row.tracks] as const] : [])),
  );
  const all = new Map<number, Set<string>>();
  for (const { artistId, genre, tracks } of rows) {
    if (genre === null) continue;
    all.set(artistId, (all.get(artistId) ?? new Set()).add(genre));
    if (tracks / (taggedTracks.get(artistId) ?? 1) < MAIN_GENRE_SHARE) continue;
    main.set(artistId, (main.get(artistId) ?? new Set()).add(genre));
  }
  for (const [artistId, genres] of all) if (!main.has(artistId)) main.set(artistId, genres);
  return main;
}

const genreArtistScoresCache = new Map<string, Map<number, number>>();
let genreArtistScoresVersion: number | undefined;

function genreScoreCacheKey(genres: string[]) {
  if (db.inTransaction) return null;
  const version = getLibraryRevision();
  if (version !== genreArtistScoresVersion) {
    genreArtistScoresCache.clear();
    genreArtistScoresVersion = version;
  }
  return [...genres].sort().join("\u0000");
}

function genreArtistScores(genres: string[]) {
  const scores = new Map<number, number>();
  if (!genres.length) return scores;
  const cacheKey = genreScoreCacheKey(genres);
  if (cacheKey) {
    const cached = genreArtistScoresCache.get(cacheKey);
    if (cached) return new Map(cached);
  }
  const rows = db
    .prepare<unknown[], { artistId: number; overlap: number }>(
      `SELECT artistId, COUNT(DISTINCT genre) AS overlap,
         MAX(direct_artist) AS directArtist,
         COUNT(DISTINCT album_id) AS matchedAlbums
       FROM (
         SELECT genres.entity_id AS artistId, genres.genre_key AS genre, 1 AS direct_artist, NULL AS album_id
         FROM library_entity_genres AS genres
         WHERE genres.entity_kind = 'artists' AND genres.genre_key IN (${placeholders(genres)})
         UNION ALL
         SELECT album.artist_id, genres.genre_key, 0, album.id
         FROM library_entity_genres AS genres
         JOIN library_albums AS album ON album.id = genres.entity_id
         WHERE genres.entity_kind = 'albums' AND genres.genre_key IN (${placeholders(genres)})
         UNION ALL
         SELECT album.artist_id, genres.genre_key, 0, album.id
         FROM library_entity_genres AS genres
         JOIN library_album_tracks AS link ON link.track_id = genres.entity_id
         JOIN library_albums AS album ON album.id = link.album_id
         WHERE genres.entity_kind = 'tracks' AND genres.genre_key IN (${placeholders(genres)})
       )
       GROUP BY artistId
       ORDER BY overlap DESC, directArtist DESC, matchedAlbums DESC, artistId`,
    )
    .all(...genres, ...genres, ...genres);
  const checked = rows.slice(0, MAX_GENRE_ARTISTS * MAX_GENRE_BATCHES);
  for (
    let at = 0;
    at < checked.length && scores.size < MAX_GENRE_ARTISTS;
    at += MAX_GENRE_ARTISTS
  ) {
    const batch = checked.slice(at, at + MAX_GENRE_ARTISTS);
    const main = mainGenres(batch.map((row) => row.artistId));
    for (const row of batch) {
      if (scores.size >= MAX_GENRE_ARTISTS) break;
      if (![...(main.get(row.artistId) ?? [])].some((genre) => genres.includes(genre))) continue;
      scores.set(row.artistId, 0.15 + 0.45 * Math.min(1, row.overlap / genres.length));
    }
  }
  if (cacheKey) {
    if (genreArtistScoresCache.size >= 16) genreArtistScoresCache.clear();
    genreArtistScoresCache.set(cacheKey, new Map(scores));
  }
  return scores;
}

function withoutBlockedArtists(
  scores: Map<number, number>,
  seedArtistIds: Set<number>,
  userId: number | null,
) {
  const blockedArtists = getBlockedArtistKeys(userId ?? "global");
  const blockedTags = getBlockedTagKeys(userId);
  const removed = new Set<number>();
  if (!blockedArtists.size && !blockedTags.size) return removed;
  const ids = [...scores.keys()].filter((id) => !seedArtistIds.has(id));
  if (!ids.length) return removed;
  const artists = db
    .prepare<number[], ArtistRow>(
      `SELECT id, name, mbid FROM library_artists WHERE id IN (${placeholders(ids)})`,
    )
    .all(...ids);
  const genresByArtist = new Map<number, string[]>();
  if (blockedTags.size) {
    for (const row of db
      .prepare<number[], { artistId: number; name: string }>(
        `SELECT entity_id AS artistId, name FROM library_entity_genres
         WHERE entity_kind = 'artists' AND entity_id IN (${placeholders(ids)})`,
      )
      .all(...ids)) {
      const list = genresByArtist.get(row.artistId);
      if (list) list.push(row.name);
      else genresByArtist.set(row.artistId, [row.name]);
    }
  }
  for (const artist of artists) {
    if (
      matchesArtistKeys({ mbid: artist.mbid, name: artist.name }, blockedArtists) ||
      hasBlockedTag(genresByArtist.get(artist.id), blockedTags)
    ) {
      scores.delete(artist.id);
      removed.add(artist.id);
    }
  }
  return removed;
}

const CANDIDATE_COLUMNS = `track.id AS trackId, album.artist_id AS artistId,
  MIN(album.id) AS albumId,
  track.identity_key AS trackKey, track.title,
  artist.identity_key AS artistKey, artist.mbid AS artistMbid`;

const CANDIDATE_FROM = `
  FROM library_albums AS album
  JOIN library_artists AS artist ON artist.id = album.artist_id
  JOIN library_album_tracks AS link ON link.album_id = album.id
  JOIN library_tracks AS track ON track.id = link.track_id
  WHERE EXISTS (
    SELECT 1 FROM library_media_files AS media
    WHERE media.track_id = track.id AND media.available = 1
  )`;

function candidateTracks(artistIds: number[], wholeCatalogIds: number[], genres: string[]) {
  if (!artistIds.length) return [];
  if (wholeCatalogIds.length) {
    return db
      .prepare<number[], CatalogCandidate>(
        `SELECT ${CANDIDATE_COLUMNS} ${CANDIDATE_FROM}
           AND album.artist_id IN (${placeholders(wholeCatalogIds)})
         GROUP BY track.id`,
      )
      .all(...wholeCatalogIds);
  }
  if (!genres.length) return [];
  const genrePlaceholders = placeholders(genres);
  return db
    .prepare<unknown[], CatalogCandidate>(
      `SELECT c.trackId, c.artistId, MIN(c.albumId) AS albumId,
         c.trackKey, c.title, c.artistKey, c.artistMbid
       FROM (
         SELECT track.id AS trackId, album.artist_id AS artistId, album.id AS albumId,
                track.identity_key AS trackKey, track.title,
                artist.identity_key AS artistKey, artist.mbid AS artistMbid,
                ${effectiveTrackTierCaseSql("album.id", "album.artist_id", "track.id")} AS tier
         FROM library_albums AS album
         JOIN library_artists AS artist ON artist.id = album.artist_id
         JOIN library_album_tracks AS link ON link.album_id = album.id
         JOIN library_tracks AS track ON track.id = link.track_id
         WHERE album.artist_id IN (${placeholders(artistIds)})
           AND (
             album.id IN (SELECT entity_id FROM library_entity_genres WHERE entity_kind = 'albums' AND genre_key IN (${genrePlaceholders}))
             OR album.artist_id IN (SELECT entity_id FROM library_entity_genres WHERE entity_kind = 'artists' AND genre_key IN (${genrePlaceholders}))
             OR track.id IN (SELECT entity_id FROM library_entity_genres WHERE entity_kind = 'tracks' AND genre_key IN (${genrePlaceholders}))
           )
           AND EXISTS (
             SELECT 1 FROM library_media_files AS media
             WHERE media.track_id = track.id AND media.available = 1
           )
       ) AS c
       WHERE (c.tier = 1 AND EXISTS (SELECT 1 FROM library_entity_genres AS g WHERE g.entity_kind = 'albums' AND g.entity_id = c.albumId AND g.source = 'catalog' AND g.genre_key IN (${genrePlaceholders})))
          OR (c.tier = 2 AND EXISTS (SELECT 1 FROM library_entity_genres AS g WHERE g.entity_kind = 'artists' AND g.entity_id = c.artistId AND g.source = 'catalog' AND g.genre_key IN (${genrePlaceholders})))
          OR (c.tier = 3 AND EXISTS (SELECT 1 FROM library_entity_genres AS g WHERE g.entity_kind = 'tracks' AND g.entity_id = c.trackId AND g.source = 'catalog' AND g.genre_key IN (${genrePlaceholders})))
          OR (c.tier = 4 AND EXISTS (SELECT 1 FROM library_entity_genres AS g WHERE g.entity_kind = 'albums' AND g.entity_id = c.albumId AND g.source = 'file' AND g.genre_key IN (${genrePlaceholders})))
          OR (c.tier = 5 AND EXISTS (SELECT 1 FROM library_entity_genres AS g WHERE g.entity_kind = 'artists' AND g.entity_id = c.artistId AND g.source = 'file' AND g.genre_key IN (${genrePlaceholders})))
          OR (c.tier = 6 AND EXISTS (SELECT 1 FROM library_entity_genres AS g WHERE g.entity_kind = 'tracks' AND g.entity_id = c.trackId AND g.source = 'file' AND g.genre_key IN (${genrePlaceholders})))
       GROUP BY c.trackId`,
    )
    .all(
      ...artistIds,
      ...genres,
      ...genres,
      ...genres,
      ...genres,
      ...genres,
      ...genres,
      ...genres,
      ...genres,
      ...genres,
    );
}

function soundCandidates(ids: number[], userId: number | null, limit: number) {
  if (!ids.length) return [];
  const blocked = getBlockedArtistKeys(userId ?? "global");
  const tags = getBlockedTagKeys(userId);
  const artists = new Set<number>();
  const picks: Candidate[] = [];
  for (const row of soundMatches(ids, blocked, tags)) {
    if (artists.has(row.artistId)) continue;
    artists.add(row.artistId);
    picks.push({
      trackId: row.id,
      trackKey: row.identity_key,
      artistId: row.artistId,
      artistKey: row.artistKey,
      albumId: row.albumId,
    });
    if (picks.length >= limit) break;
  }
  return picks;
}
const trackIdRangeStmt = db.prepare<[], { first: number | null; last: number | null }>(`
  SELECT (SELECT MIN(id) FROM library_tracks) AS first,
         (SELECT MAX(id) FROM library_tracks) AS last
`);

function fallbackTracks(limit: number, skipArtistIds: Set<number>) {
  const skip = [...skipArtistIds];
  const select = `SELECT ${CANDIDATE_COLUMNS} ${CANDIDATE_FROM}
    AND album.artist_id NOT IN (${placeholders(skip)})`;
  const range = trackIdRangeStmt.get();
  if (range?.first != null && range.last != null) {
    const span = range.last - range.first + 1;
    if (
      Number.isSafeInteger(range.first) &&
      Number.isSafeInteger(range.last) &&
      Number.isSafeInteger(span) &&
      span >= limit * 32
    ) {
      // Uniform ID draws are uniform among eligible tracks after rejecting
      // missing, unavailable, excluded-artist, and duplicate IDs.
      const sample = new Set<number>();
      for (let i = 0; i < limit * 3; i++)
        sample.add(range.first + Math.floor(Math.random() * span));
      const ids = [...sample];
      const eligible = db
        .prepare<number[], CatalogCandidate>(
          `${select} AND track.id IN (${placeholders(ids)}) GROUP BY track.id`,
        )
        .all(...skip, ...ids);
      if (eligible.length >= limit) {
        const byId = new Map(eligible.map((candidate) => [candidate.trackId, candidate]));
        return ids.flatMap((id) => byId.get(id) ?? []).slice(0, limit);
      }
    }
  }
  // Sparse libraries and restrictive filters can exhaust the sample.
  return db
    .prepare<number[], CatalogCandidate>(`${select} GROUP BY track.id ORDER BY random() LIMIT ?`)
    .all(...skip, limit);
}

function listeningSignals(userId: number | null, now: number) {
  if (userId == null) {
    return { recent: new Set<number>(), songs: new Set<string>(), artists: new Set<string>() };
  }
  const played = db
    .prepare<[number, number], { trackId: string }>(
      "SELECT DISTINCT track_id AS trackId FROM taste_plays WHERE user_id = ? AND played_at >= ?",
    )
    .all(userId, now - RECENT_PLAY_MS)
    .map((row) => row.trackId);
  const songKeys = played.flatMap((id) => {
    if (!id.startsWith("song:")) return [];
    try {
      return [decodeURIComponent(id.slice(5))];
    } catch {
      return [];
    }
  });
  const recent = new Set([
    ...positiveIds(played),
    ...(songKeys.length
      ? db
          .prepare<string[], { id: number }>(
            `SELECT id FROM library_tracks WHERE identity_key IN (${placeholders(songKeys)})`,
          )
          .all(...songKeys)
          .map((row) => row.id)
      : []),
  ]);
  const stars = db
    .prepare<[number], { kind: string; key: string }>(
      `SELECT entity_kind AS kind, entity_key AS key FROM subsonic_stars
       WHERE user_id = ? AND entity_kind IN ('song', 'artist')`,
    )
    .all(userId);
  return {
    recent,
    songs: new Set(stars.filter((star) => star.kind === "song").map((star) => star.key)),
    artists: new Set(stars.filter((star) => star.kind === "artist").map((star) => star.key)),
  };
}

function pickNextSpreadArtistIndex<T extends MixCandidate>(
  remaining: T[],
  previousArtistId: number | undefined,
  left: Map<number, number>,
) {
  let index = 0;
  for (let at = 0; at < remaining.length; at += 1) {
    const candidate = remaining[at];
    const currentBest = remaining[index];
    if (!candidate || !currentBest) continue;
    const artistId = candidate.artistId;
    const best = currentBest.artistId;
    if (best === previousArtistId && artistId !== previousArtistId) {
      index = at;
    } else if (artistId !== previousArtistId && (left.get(artistId) ?? 0) > (left.get(best) ?? 0)) {
      index = at;
    }
  }
  return index;
}

function pickAlternateAlbumIndex(
  remaining: MixCandidate[],
  index: number,
  lastAlbumOf: Map<number, number>,
  albumLeft: Map<number, number>,
  preferSound: boolean,
) {
  const chosen = remaining[index];
  if (!chosen) return index;
  const { artistId, albumId } = chosen;
  const lastAlbum = lastAlbumOf.get(artistId);
  if (preferSound && albumId !== lastAlbum) return index;
  let mostLeft = 0;
  for (const [at, pick] of remaining.entries()) {
    if (pick.artistId !== artistId || pick.albumId === lastAlbum) continue;
    const count = albumLeft.get(pick.albumId) ?? 0;
    if (count > mostLeft) {
      mostLeft = count;
      index = at;
    }
  }
  return index;
}

function pickBySound(
  remaining: MixCandidate[],
  ordered: MixCandidate[],
  left: Map<number, number>,
  audio: RadioAudio,
) {
  const last = ordered.at(-1);
  const recent = ordered.slice(-4, -1);
  const previousArtist = last?.artistId ?? audio.lastArtistId;
  const mustPlay = [...left].find(
    ([artist, count]) => artist !== previousArtist && count * 2 > remaining.length,
  )?.[0];
  let best = Infinity;
  let index = 0;
  for (const [i, pick] of remaining.entries()) {
    const artist = pick.artistId;
    if (mustPlay !== undefined && artist !== mustPlay) continue;
    if (artist === previousArtist && left.get(artist) !== remaining.length) continue;
    let cost = audio.cost(pick.trackId, last?.trackId) + 0.052 * i;
    if (recent.some((t) => t.artistId === artist)) cost += 0.35;
    if (cost < best) {
      best = cost;
      index = i;
    }
  }
  return index;
}

function spreadArtists<T extends MixCandidate>(picks: T[], audio: RadioAudio | null) {
  const remaining = [...picks];
  const ordered: T[] = [];
  const left = new Map<number, number>();
  const albumLeft = new Map<number, number>();
  const lastAlbumOf = new Map<number, number>();
  for (const pick of picks) {
    left.set(pick.artistId, (left.get(pick.artistId) ?? 0) + 1);
    albumLeft.set(pick.albumId, (albumLeft.get(pick.albumId) ?? 0) + 1);
  }
  while (remaining.length) {
    const index = audio
      ? pickBySound(remaining, ordered, left, audio)
      : pickNextSpreadArtistIndex(remaining, ordered.at(-1)?.artistId, left);
    const nextIndex = pickAlternateAlbumIndex(remaining, index, lastAlbumOf, albumLeft, !!audio);
    const [next] = remaining.splice(nextIndex, 1);
    if (!next) break;
    left.set(next.artistId, (left.get(next.artistId) ?? 0) - 1);
    albumLeft.set(next.albumId, (albumLeft.get(next.albumId) ?? 0) - 1);
    lastAlbumOf.set(next.artistId, next.albumId);
    ordered.push(next);
  }
  return ordered;
}

type SelectTracksOptions<T extends MixCandidate> = {
  candidates: T[];
  weightOf: (candidate: T) => number;
  limit: number;
  random: () => number;
  artistCap?: number;
  albumCap?: number;
  seedArtistIds?: Set<number>;
  seedCap?: number;
  seedFloor?: number;
  pad?: boolean;
};

type SelectionCounts = {
  perArtist: Map<number, number>;
  perAlbum: Map<number, number>;
  seeds: number;
};

const emptySelectionCounts = (counts?: SelectionCounts): SelectionCounts => ({
  perArtist: new Map(counts?.perArtist ?? []),
  perAlbum: new Map(counts?.perAlbum ?? []),
  seeds: counts?.seeds ?? 0,
});

const artistCount = (counts: SelectionCounts, artistId: number) =>
  counts.perArtist.get(artistId) ?? 0;
const albumCount = (counts: SelectionCounts, albumId: number) => counts.perAlbum.get(albumId) ?? 0;

function selectionCapped(
  counts: SelectionCounts,
  candidate: MixCandidate,
  isSeed: boolean,
  caps: { artistCap: number; albumCap: number; seedCap: number },
) {
  return (
    artistCount(counts, candidate.artistId) >= caps.artistCap ||
    (isSeed && counts.seeds >= caps.seedCap) ||
    albumCount(counts, candidate.albumId) >= caps.albumCap
  );
}

function recordSelection<T extends MixCandidate>(
  counts: SelectionCounts,
  candidate: T,
  isSeed: boolean,
) {
  counts.perArtist.set(candidate.artistId, artistCount(counts, candidate.artistId) + 1);
  counts.perAlbum.set(candidate.albumId, albumCount(counts, candidate.albumId) + 1);
  if (isSeed) counts.seeds += 1;
}

function applySelectionCaps<T extends MixCandidate>(params: {
  ranked: T[];
  limit: number;
  artistCap: number;
  albumCap: number;
  seedArtistIds?: Set<number>;
  seedCap: number;
  counts?: SelectionCounts;
}) {
  const { ranked, limit, artistCap, albumCap, seedArtistIds, seedCap, counts } = params;
  const tally = emptySelectionCounts(counts);
  const caps = { artistCap, albumCap, seedCap };
  const picked: T[] = [];
  const skipped: T[] = [];
  for (const candidate of ranked) {
    if (picked.length >= limit) break;
    const isSeed = seedArtistIds?.has(candidate.artistId) ?? false;
    if (selectionCapped(tally, candidate, isSeed, caps)) {
      skipped.push(candidate);
      continue;
    }
    picked.push(candidate);
    recordSelection(tally, candidate, isSeed);
  }
  return { picked, skipped };
}

function takeSeedCandidate<T extends MixCandidate>(params: {
  queue: T[];
  counts: SelectionCounts;
  albumCap: number;
}) {
  const { queue, counts, albumCap } = params;
  const at = queue.findIndex((candidate) => albumCount(counts, candidate.albumId) < albumCap);
  if (at < 0) return null;
  const [candidate] = queue.splice(at, 1);
  return candidate ?? null;
}

function fillSeedRound<T extends MixCandidate>(params: {
  queues: Map<number, T[]>;
  picked: T[];
  counts: SelectionCounts;
  floor: number;
  artistCap: number;
  albumCap: number;
}) {
  const { queues, picked, counts, floor, artistCap, albumCap } = params;
  let taken = false;
  for (const [artistId, queue] of queues) {
    if (picked.length >= floor) break;
    if (artistCount(counts, artistId) >= artistCap) continue;
    const candidate = takeSeedCandidate({ queue, counts, albumCap });
    if (!candidate) continue;
    picked.push(candidate);
    recordSelection(counts, candidate, true);
    taken = true;
  }
  return taken;
}

// A named artist should not be crowded out of a mix by the size of its own
// catalog: reserve room for the seed artists, spread evenly across them, before
// the rest of the pool competes for what is left.
function reserveSeedTracks<T extends MixCandidate>(params: {
  ranked: T[];
  seedArtistIds: Set<number>;
  floor: number;
  artistCap: number;
  albumCap: number;
}) {
  const { ranked, seedArtistIds, floor, artistCap, albumCap } = params;
  const queues = new Map<number, T[]>();
  for (const candidate of ranked) {
    if (!seedArtistIds.has(candidate.artistId)) continue;
    const queue = queues.get(candidate.artistId);
    if (queue) queue.push(candidate);
    else queues.set(candidate.artistId, [candidate]);
  }
  const counts = emptySelectionCounts();
  const picked: T[] = [];
  while (
    picked.length < floor &&
    fillSeedRound({ queues, picked, counts, floor, artistCap, albumCap })
  );
  return { picked, counts };
}

export function drawTracks<T extends MixCandidate>({
  candidates,
  weightOf,
  random,
}: Pick<SelectTracksOptions<T>, "candidates" | "weightOf" | "random">) {
  return candidates
    .map((candidate) => ({
      candidate,
      key:
        Math.log(Math.max(random(), Number.EPSILON)) /
        Math.max(weightOf(candidate), Number.EPSILON),
    }))
    .sort((left, right) => right.key - left.key);
}

export function selectTracks<T extends MixCandidate>(options: SelectTracksOptions<T>) {
  return selectRanked(options, drawTracks(options), null);
}

export const selectionCaps = (limit: number, artistCap = Math.max(2, Math.ceil(limit / 12))) => ({
  artistCap,
  albumCap: Math.min(artistCap, Math.max(2, Math.ceil(limit / 16))),
});

export function selectFromRanked<T extends MixCandidate>(ranked: T[], limit: number) {
  return selectRanked(
    { limit },
    ranked.map((candidate) => ({ candidate, key: 0 })),
    null,
  );
}

function selectRanked<T extends MixCandidate>(
  {
    limit,
    artistCap = selectionCaps(limit).artistCap,
    albumCap = selectionCaps(limit, artistCap).albumCap,
    seedArtistIds,
    seedCap = Math.max(1, Math.ceil(limit / 4)),
    seedFloor = 0,
    pad = false,
  }: Omit<SelectTracksOptions<T>, "candidates" | "weightOf" | "random">,
  draw: { candidate: T; key: number }[],
  audio: RadioAudio | null,
) {
  const ranked = draw.map((entry) => entry.candidate);
  const floor = seedArtistIds ? Math.min(seedFloor, seedCap, limit) : 0;
  const reserved: { picked: T[]; counts?: SelectionCounts } =
    floor > 0 && seedArtistIds
      ? reserveSeedTracks({ ranked, seedArtistIds, floor, artistCap, albumCap })
      : { picked: [] };
  const reservedIds = new Set(reserved.picked.map((candidate) => candidate.trackId));
  const { picked, skipped } = applySelectionCaps({
    ranked: ranked.filter((candidate) => !reservedIds.has(candidate.trackId)),
    limit: Math.max(0, limit - reserved.picked.length),
    artistCap,
    albumCap,
    seedArtistIds,
    seedCap,
    counts: reserved.counts,
  });
  const chosen = [...reserved.picked, ...picked];
  if (pad) chosen.push(...skipped.slice(0, limit - chosen.length));
  return spreadArtists(chosen, audio);
}

const albumTrackIds = (albumRefs: string[]) =>
  albumRefs.length
    ? db
        .prepare<string[], { trackId: number }>(
          `SELECT link.track_id AS trackId FROM library_albums AS album
           JOIN library_album_tracks AS link ON link.album_id = album.id
           WHERE album.id IN (${placeholders(albumRefs)})
              OR album.identity_key IN (${placeholders(albumRefs)})
           ORDER BY album.id, link.disc_number, link.track_number`,
        )
        .all(...albumRefs, ...albumRefs)
        .map(({ trackId }) => String(trackId))
    : [];

function resolvePluginSeed({ userId, user, seed }: RadioOptions) {
  const plugin = radioPlugin();
  if (userId == null || !user || !plugin) return null;
  const many = takesManySeeds(plugin);
  const albumRefs = uniqueText(seed.albumIds);
  const single = uniqueText(seed.trackIds).length === 1 && !albumRefs.length;
  if (!many && (!single || seed.artists?.length)) return null;
  const resolved = resolveSeed(
    { ...seed, trackIds: [...(seed.trackIds ?? []), ...albumTrackIds(albumRefs)] },
    false,
  );
  const [first, ...rest] = resolved.trackIds.slice(0, MAX_TRACKS);
  if (first === undefined) return null;
  return {
    userId,
    user,
    plugin,
    resolved,
    seedTrackIds: [first, ...rest] as [number, ...number[]],
  };
}

async function pluginRadio(options: RadioOptions) {
  const setup = resolvePluginSeed(options);
  if (!setup) return null;
  const { userId, user, plugin, resolved, seedTrackIds } = setup;
  const size = radioSize(options.limit ?? DEFAULT_LIMIT);
  const answer = await withinBudget(pluginRadioTrackIds(plugin, user, seedTrackIds, size), null);
  if (!answer) return null;
  const excluded = new Set([...positiveIds(options.exclude ?? []), ...resolved.trackIds]);
  const wanted = [...new Set(answer)].filter((trackId) => !excluded.has(trackId));
  const playable = db
    .prepare<number[], Candidate>(
      `SELECT ${CANDIDATE_COLUMNS} ${CANDIDATE_FROM}
         AND track.id IN (${placeholders(wanted)})
       GROUP BY track.id`,
    )
    .all(...wanted);
  const artistOf = new Map(playable.map((track) => [track.trackId, track.artistId]));
  const seedArtistIds = new Set(resolved.artists.map((artist) => artist.id));
  const blocked = withoutBlockedArtists(
    new Map(playable.map((track) => [track.artistId, 1])),
    seedArtistIds,
    userId,
  );
  const trackIds = wanted
    .filter((trackId) => {
      const artistId = artistOf.get(trackId);
      return artistId !== undefined && !blocked.has(artistId);
    })
    .slice(0, size);
  return trackIds.length >= Math.ceil(size / 2) ? trackIds : null;
}

export async function buildRadio(options: RadioOptions) {
  return (await pluginRadio(options)) ?? (await radioPicks(options)).map((pick) => pick.trackId);
}

function appendFallbackRadioTracks(params: {
  pool: CatalogCandidate[];
  scores: Map<number, number>;
  excluded: Set<number>;
  blocked: Set<number>;
  genreOnly: number[];
  seedArtistIds: Set<number>;
  userId: number | null | undefined;
  size: number;
}) {
  const { pool, scores, excluded, blocked, genreOnly, seedArtistIds, userId, size } = params;
  const known = new Set(pool.map((candidate) => candidate.trackId));
  for (const candidate of fallbackTracks(size * 4, new Set([...blocked, ...genreOnly]))) {
    if (excluded.has(candidate.trackId) || known.has(candidate.trackId)) continue;
    if (!scores.has(candidate.artistId)) scores.set(candidate.artistId, FALLBACK_SCORE);
    known.add(candidate.trackId);
    pool.push(candidate);
  }
  withoutBlockedArtists(scores, seedArtistIds, userId ?? null);
}

function sampleArtistIds(artistIds: number[], maxCount: number, random: () => number) {
  if (artistIds.length <= maxCount) return artistIds;
  const copy = [...artistIds];
  for (let i = 0; i < maxCount; i += 1) {
    const j = i + Math.floor(random() * (copy.length - i));
    const tmp = copy[i];
    copy[i] = copy[j] ?? copy[i] ?? 0;
    if (tmp !== undefined) copy[j] = tmp;
  }
  return copy.slice(0, maxCount);
}

function buildRadioCandidatePool(params: {
  scores: Map<number, number>;
  similar: Map<number, number>;
  seedArtistIds: Set<number>;
  seedGenres: string[];
  excluded: Set<number>;
  blocked: Set<number>;
  fill: NonNullable<RadioOptions["fill"]>;
  onlyFitting: boolean;
  userId: number | null | undefined;
  size: number;
  random: () => number;
}) {
  const {
    scores,
    similar,
    seedArtistIds,
    seedGenres,
    excluded,
    blocked,
    fill,
    onlyFitting,
    userId,
    size,
    random,
  } = params;
  const wholeCatalog = (artistId: number) => seedArtistIds.has(artistId) || similar.has(artistId);
  const wholeCatalogIds = [...scores.keys()].filter(wholeCatalog);
  const genreOnly = [...scores.keys()].filter((artistId) => !wholeCatalog(artistId));
  const fromSimilar = wholeCatalogIds.length
    ? candidateTracks(wholeCatalogIds, wholeCatalogIds, seedGenres).filter(
        (candidate) => !excluded.has(candidate.trackId),
      )
    : [];
  const playableSimilar = new Set(
    fromSimilar
      .map((candidate) => candidate.artistId)
      .filter((artistId) => !seedArtistIds.has(artistId)),
  );
  const connected = playableSimilar.size >= MIN_SIMILAR_ARTISTS && fromSimilar.length >= size;
  if (connected) {
    for (const artistId of genreOnly) scores.delete(artistId);
    return fromSimilar.filter((candidate) => scores.has(candidate.artistId));
  }
  const sampledGenreIds = sampleArtistIds(genreOnly, Math.max(size * 2, 60), random);
  const fromGenre = sampledGenreIds.length
    ? candidateTracks(sampledGenreIds, [], seedGenres).filter(
        (candidate) => !excluded.has(candidate.trackId),
      )
    : [];
  const pool = [...fromSimilar, ...fromGenre];
  if (fill === "fallback" && !onlyFitting && pool.length < size * 2) {
    appendFallbackRadioTracks({
      pool,
      scores,
      excluded,
      blocked,
      genreOnly,
      seedArtistIds,
      userId,
      size,
    });
  }
  return pool.filter((candidate) => scores.has(candidate.artistId));
}

function dailyRotationWeight(trackId: number, userId: number | null | undefined, day: number) {
  const phase = (((trackId + (userId ?? 0) + day) % 3) + 3) % 3;
  if (phase === 0) return 1;
  if (phase === 1) return RECENT_PENALTY;
  return 0.45;
}

function buildRadioWeightFunction(
  candidates: Candidate[],
  scores: Map<number, number>,
  appeal: Map<number, number>,
  userId: number | null | undefined,
  now: number,
  rotationDay?: number,
) {
  const tracksPerArtist = new Map<number, number>();
  for (const candidate of candidates) {
    tracksPerArtist.set(candidate.artistId, (tracksPerArtist.get(candidate.artistId) ?? 0) + 1);
  }
  const signals = listeningSignals(userId ?? null, now);
  return (candidate: Candidate) =>
    ((scores.get(candidate.artistId) ?? FALLBACK_SCORE) *
      (signals.songs.has(candidate.trackKey) ? 2 : 1) *
      (signals.artists.has(candidate.artistKey) ? 1.5 : 1) *
      (signals.recent.has(candidate.trackId)
        ? RECENT_PENALTY
        : (appeal.get(candidate.trackId) ?? 1)) *
      (rotationDay != null ? dailyRotationWeight(candidate.trackId, userId, rotationDay) : 1)) /
    Math.sqrt(tracksPerArtist.get(candidate.artistId) ?? 1);
}

async function computeRadioArtistScores(params: {
  useGenres: boolean;
  seedGenres: string[];
  resolved: ReturnType<typeof resolveSeed>;
  seedArtistIds: Set<number>;
  fill: NonNullable<RadioOptions["fill"]>;
  similarArtists: NonNullable<RadioOptions["similarArtists"]>;
  userId: number | null | undefined;
}) {
  const { useGenres, seedGenres, resolved, seedArtistIds, fill, similarArtists, userId } = params;
  const similarSeeds: RadioArtistRef[] = [
    ...resolved.artists.map((artist) => ({ mbid: artist.mbid, name: artist.name })),
    ...resolved.external,
  ];
  const scores = useGenres ? genreArtistScores(seedGenres) : new Map<number, number>();
  const similar = await similarArtistScores(
    fill === "fallback" ? similarSeeds.slice(0, MAX_SIMILAR_SEEDS) : similarSeeds,
    similarArtists,
  );
  for (const [artistId, score] of similar) {
    scores.set(artistId, Math.max(scores.get(artistId) ?? 0, score));
  }
  for (const artistId of seedArtistIds) scores.set(artistId, 1);
  const blocked = withoutBlockedArtists(scores, seedArtistIds, userId ?? null);
  return { scores, similar, blocked };
}

function normalizeRadioOptions(options: RadioOptions) {
  return {
    userId: options.userId,
    seed: options.seed,
    exclude: options.exclude ?? [],
    limit: options.limit ?? DEFAULT_LIMIT,
    random: options.random ?? Math.random,
    now: options.now ?? Date.now(),
    similarArtists: options.similarArtists ?? withDiscoverLinks(options.userId),
    fill: options.fill ?? "fallback",
    onlyFitting: options.onlyFitting ?? false,
    genres: options.genres,
    pad: options.pad ?? true,
    artistCap: options.artistCap,
    albumCap: options.albumCap,
    seedFloor: options.seedFloor,
    rotationDay: options.rotationDay,
  };
}

export async function radioPicks(options: RadioOptions) {
  const {
    userId,
    seed,
    exclude,
    limit,
    random,
    now,
    similarArtists,
    fill,
    onlyFitting,
    genres,
    pad,
    artistCap,
    albumCap,
    seedFloor,
    rotationDay,
  } = normalizeRadioOptions(options);
  const size = radioSize(limit);
  const useGenres = fill !== "none";
  const resolved = resolveSeed(seed, useGenres && !genres);
  if (!resolved.artists.length && !resolved.external.length) return [];
  const seedGenres = useGenres ? (genres ?? resolved.genres) : [];
  const seedArtistIds = new Set(resolved.artists.map((artist) => artist.id));
  const { scores, similar, blocked } = await computeRadioArtistScores({
    useGenres,
    seedGenres,
    resolved,
    seedArtistIds,
    fill,
    similarArtists,
    userId,
  });
  const excluded = new Set([...positiveIds(exclude), ...resolved.trackIds]);
  const candidates = buildRadioCandidatePool({
    scores,
    similar,
    seedArtistIds,
    seedGenres,
    excluded,
    blocked,
    fill,
    onlyFitting,
    userId,
    size,
    random,
  });

  const appeal = await songAppeal(candidates, userId);
  const selection: SelectTracksOptions<Candidate> = {
    candidates,
    weightOf: buildRadioWeightFunction(candidates, scores, appeal, userId, now, rotationDay),
    limit: size,
    random,
    seedArtistIds,
    pad,
    artistCap,
    albumCap,
    seedFloor,
  };
  if (!resolved.trackIds.length) return selectTracks(selection);
  const draw = drawTracks(selection);
  const shortlist = draw.slice(0, 64);
  const audio = radioAudio(
    resolved,
    shortlist.map(({ candidate }) => candidate.trackId),
    { userId, now },
    fill === "fallback" ? random : undefined,
  );
  if (audio) {
    const known = new Set([...excluded, ...candidates.map((c) => c.trackId)]);
    const matches = audio.close.filter((id) => !known.has(id)).slice(0, 32);
    const extra = soundCandidates(matches, userId, Math.ceil(size / 5));
    for (const track of extra) scores.set(track.artistId, 0.45);
    const additions = drawTracks({ ...selection, candidates: extra });
    draw.push(...additions);
    shortlist.push(...additions);
    for (const entry of shortlist) entry.key /= audio.weight(entry.candidate.trackId);
    draw.sort((left, right) => right.key - left.key);
  }
  return selectRanked(selection, draw, audio);
}
