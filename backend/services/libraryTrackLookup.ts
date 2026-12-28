import type { Statement } from "better-sqlite3";
import { db } from "../config/db-sqlite.ts";
import { selectCanonicalFile } from "./canonicalFileSelector.ts";
import { albumMediaCondition } from "./libraryQuery/core.ts";
import { loadDirectGenresBatch } from "./libraryQuery/effectiveGenres.ts";
import { getLibraryCustomArtworkMaps } from "./customArtworkService.ts";
import {
  getLibraryForTrackMatches,
  type LibraryAlbum,
  type LibraryArtist,
  type LibraryTrack,
} from "./libraryQueryService.ts";
import {
  normalizePlaylistTrack,
  tracksShareMembership,
  type PlaylistTrackInput,
} from "./playlists/playlistTracks.ts";
import {
  albumTrackArtist,
  artistMbidsFromTag,
  artistNames,
  isVariousArtistsCredit,
  resolveTrackPerformer,
  splitCreditNameForMbidCount,
} from "../../lib/artistCredit.ts";
import {
  bestArtistSimilarity,
  compareRecording,
  MATCH_POLICY,
  parseListingTitle,
} from "./trackMatching/nativeMatcher.ts";
import { isDifferentSeriesInstallment, normalizeAlbumKey } from "./trackMatching/titleText.ts";
import { compareSongs, songTitleKeys, type Song } from "./trackMatching/songIdentity.ts";
import { hasLibrarySearchIndex } from "./librarySearchIndex.ts";

type StarredAt = Map<string, string>;
export type Rating = { userRating?: number; averageRating: number };
export type TrackPlayStats = { playCount: number; playedAt: number };
export type Viewer = {
  userId?: number | null;
  starredAt?: StarredAt | null;
  ratings?: Map<string, Rating> | null;
  playStats?: Map<string, TrackPlayStats> | null;
};
type LibraryInput = Viewer & {
  artists: LibraryArtist[];
  albums: LibraryAlbum[];
  tracks: LibraryTrack[];
};
export type IndexedLibrary = ReturnType<typeof indexFocusedLibrary>;

export const firstFile = (
  track: LibraryTrack | null | undefined,
  albumId: number | null = null,
  managed = false,
) => selectCanonicalFile(track?.files, albumId, managed);

export const year = (value: string | null | undefined) => {
  const match = /^(\d{4})/.exec(String(value || ""));
  return match ? Number(match[1]) : null;
};

export const findAlbumForTrack = (
  library: IndexedLibrary,
  track: LibraryTrack | null | undefined,
) => {
  const albumId = track?.albums[0]?.albumId;
  return (albumId === undefined ? undefined : library.albumsById.get(albumId)) || null;
};

export const findArtistForAlbum = (
  library: IndexedLibrary,
  album: LibraryAlbum | null | undefined,
) => (album ? library.artistsById.get(album.artistId) : undefined) || null;

type LibraryArtistRef = {
  id: number;
  identityKey: string;
  name: string;
  mbid: string | null;
  openable: boolean;
};

export { splitCreditNameForMbidCount };

const readField = (value: unknown, key: string): unknown =>
  typeof value === "object" && value !== null ? Reflect.get(value, key) : undefined;

export const trackCreditedArtistNames = (track: Pick<LibraryTrack, "metadata">) => {
  const metadata = track.metadata;
  if (!metadata || typeof metadata !== "object") return [];
  const tags = readField(metadata, "tags");
  if (tags && typeof tags === "object") {
    for (const raw of [readField(tags, "artists"), readField(tags, "artist")]) {
      if (raw == null || raw === "") continue;
      const names = artistNames(raw).filter((name) => !isVariousArtistsCredit(name));
      if (names.length > 1) return names;
    }
  }
  const rawCredits = readField(metadata, "credits");
  if (Array.isArray(rawCredits)) {
    const names = artistNames(
      rawCredits.map((entry) => (typeof entry === "string" ? entry : readField(entry, "name"))),
    ).filter((name) => !isVariousArtistsCredit(name));
    if (names.length > 1) return names;
  }
  return [];
};

export const asciiLower = (value: string) => value.replace(/[A-Z]/gu, (ch) => ch.toLowerCase());

const lookupTitleMatchRank = (wanted: Song, offered: Song) => {
  const [left, right] = [songTitleKeys(wanted.title), songTitleKeys(offered.title)];
  if (left.exact && left.exact === right.exact) return 2;
  if (!left.core || left.core !== right.core) return 0;
  return compareSongs(wanted, offered) === "different" ? 0 : 1;
};

const lookupIndexTitleKeys = (title: string) => [
  ...new Set([title.trim().toLowerCase(), ...songTitleKeys(title).keys].filter(Boolean)),
];

const lookupArtistsMatch = (wanted: string, offered: string) => {
  const similarity = bestArtistSimilarity(wanted, offered);
  return similarity !== null && similarity >= MATCH_POLICY.minArtistSimilarity;
};

export const albumTagCredits = (album: Pick<LibraryAlbum, "metadata"> | null | undefined) => {
  const tags = readField(album?.metadata, "tags");
  const mbids = artistMbidsFromTag(readField(tags, "mbAlbumArtistId"));
  if (mbids.length < 2) return { names: [] as string[], mbids: [] as string[] };
  for (const raw of [readField(tags, "albumArtists"), readField(tags, "albumArtist")]) {
    const names = artistNames(raw).filter((name) => !isVariousArtistsCredit(name));
    if (names.length === mbids.length) return { names, mbids };
  }
  const split = splitCreditNameForMbidCount(
    String(readField(tags, "albumArtist") ?? ""),
    mbids.length,
  );
  if (split.length === mbids.length) return { names: split, mbids };
  return { names: [] as string[], mbids: [] as string[] };
};

const trackArtistMbids = (track: Pick<LibraryTrack, "artistMbid" | "artistMbids">) => {
  if (track.artistMbids?.length) return track.artistMbids;
  return track.artistMbid ? [track.artistMbid] : [];
};

const openableArtistSql = `EXISTS (
  SELECT 1
  FROM library_albums AS album
  JOIN library_album_tracks AS album_track ON album_track.album_id = album.id
  JOIN library_media_files AS media
    ON media.track_id = album_track.track_id
    AND ${albumMediaCondition("media", "album_track")}
  WHERE album.artist_id = artist.id AND media.available = 1
) OR (
  artist.mbid IS NOT NULL AND EXISTS (
    SELECT 1
    FROM library_album_credits AS credit
    JOIN library_album_tracks AS album_track ON album_track.album_id = credit.album_id
    JOIN library_media_files AS media
      ON media.track_id = album_track.track_id
      AND ${albumMediaCondition("media", "album_track")}
    WHERE credit.artist_mbid = artist.mbid AND media.available = 1
  )
)`;

const artistIdentitiesByIdsStmt = db.prepare<[string], { id: number; identity_key: string }>(
  "SELECT id, identity_key FROM library_artists WHERE id IN (SELECT value FROM json_each(?))",
);

const artistsByMbidsStmt = db.prepare<
  [string],
  { id: number; identity_key: string; name: string; mbid: string | null; openable: number }
>(
  `SELECT artist.id, artist.identity_key, artist.name, artist.mbid, (${openableArtistSql}) AS openable
   FROM library_artists AS artist
   WHERE artist.mbid IN (SELECT value FROM json_each(?))
   ORDER BY artist.id`,
);

const artistsByNamesStmt = db.prepare<
  [string],
  { id: number; identity_key: string; name: string; mbid: string | null }
>(
  `SELECT DISTINCT artist.id, artist.identity_key, artist.name, artist.mbid
   FROM json_each(?) AS wanted
   JOIN library_artists AS artist ON artist.name = wanted.value COLLATE NOCASE
   WHERE ${openableArtistSql}
   ORDER BY artist.id`,
);

const creditedAlbumArtistMbidsStmt = db.prepare<[string], { artist_mbid: string }>(
  `SELECT DISTINCT credit.artist_mbid
   FROM library_album_credits AS credit
   WHERE credit.artist_mbid IN (SELECT value FROM json_each(?))
     AND EXISTS (
       SELECT 1
       FROM library_album_tracks AS album_track
       JOIN library_media_files AS media
         ON media.track_id = album_track.track_id
         AND ${albumMediaCondition("media", "album_track")}
       WHERE album_track.album_id = credit.album_id AND media.available = 1
     )`,
);

function collectMultiArtistEntries(tracks: readonly LibraryTrack[]) {
  const entries: { track: LibraryTrack; trackMbids: string[]; creditNames: string[] }[] = [];
  for (const track of tracks) {
    const creditNames = trackCreditedArtistNames(track);
    const trackMbids = trackArtistMbids(track);
    if (creditNames.length > 1 || trackMbids.length > 1) {
      entries.push({ track, trackMbids, creditNames });
    }
  }
  return entries;
}

function loadMissingPerformerIdentities(
  tracks: readonly LibraryTrack[],
  artistIdentityById: Map<number, string>,
) {
  const missingIds = [
    ...new Set(
      tracks
        .map((track) => track.libraryArtistId)
        .filter((id): id is number => id != null && !artistIdentityById.has(id)),
    ),
  ];
  if (!missingIds.length) return;
  for (const row of artistIdentitiesByIdsStmt.all(JSON.stringify(missingIds))) {
    artistIdentityById.set(row.id, row.identity_key);
  }
}

export const indexFocusedLibrary = (
  library: LibraryInput,
  viewer: Viewer = library,
  preloadedArtwork?: { albums: Map<string, number>; tracks: Map<string, number> },
) => {
  const artistIdentityById = new Map<number, string>();
  const artistByMbid = new Map<string, LibraryArtistRef>();
  const artistByName = new Map<string, LibraryArtistRef>();
  const albumsById = new Map(library.albums.map((album) => [album.id, album]));
  const creditedAlbumArtistMbids = new Set<string>(
    library.albums.flatMap((album) => (album.available ? (album.creditedArtistMbids ?? []) : [])),
  );
  const rememberArtist = (artist: LibraryArtistRef) => {
    artistIdentityById.set(artist.id, artist.identityKey);
    if (artist.mbid) {
      const existingByMbid = artistByMbid.get(artist.mbid);
      if (!existingByMbid || (!existingByMbid.openable && artist.openable)) {
        artistByMbid.set(artist.mbid, artist);
      }
    }
    if (!artist.openable) return;
    const nameKey = asciiLower(artist.name);
    const existing = artistByName.get(nameKey);
    if (!existing || artist.id < existing.id) artistByName.set(nameKey, artist);
  };
  for (const artist of library.artists) {
    rememberArtist({
      id: artist.id,
      identityKey: artist.identityKey,
      name: artist.name,
      mbid: artist.mbid,
      openable: artist.available,
    });
  }

  loadMissingPerformerIdentities(library.tracks, artistIdentityById);

  const multiArtistEntries = collectMultiArtistEntries(library.tracks);
  if (multiArtistEntries.length) {
    const missingArtistMbids = [
      ...new Set(
        multiArtistEntries.flatMap(({ track, trackMbids, creditNames }) => {
          const albumMbids =
            creditNames.length > 1 && trackMbids.length < creditNames.length
              ? track.albums.flatMap(({ albumId }) => {
                  const album = albumsById.get(albumId);
                  return [...albumTagCredits(album).mbids, ...(album?.creditedArtistMbids ?? [])];
                })
              : [];
          return [...trackMbids, ...albumMbids].filter((mbid) => !artistByMbid.has(mbid));
        }),
      ),
    ];
    if (missingArtistMbids.length) {
      for (const row of artistsByMbidsStmt.all(JSON.stringify(missingArtistMbids))) {
        rememberArtist({
          id: row.id,
          identityKey: row.identity_key,
          name: row.name,
          mbid: row.mbid,
          openable: Boolean(row.openable),
        });
      }
      const uncreditedMissingMbids = missingArtistMbids.filter(
        (mbid) => !artistByMbid.get(mbid)?.openable && !creditedAlbumArtistMbids.has(mbid),
      );
      if (uncreditedMissingMbids.length) {
        for (const row of creditedAlbumArtistMbidsStmt.all(
          JSON.stringify(uncreditedMissingMbids),
        )) {
          creditedAlbumArtistMbids.add(row.artist_mbid);
        }
      }
    }

    const missingCreditNames = [
      ...new Set(
        multiArtistEntries.flatMap(({ track }) =>
          resolveTrackMissingCreditNames(track, artistByMbid, artistByName),
        ),
      ),
    ];
    if (missingCreditNames.length) {
      for (const row of artistsByNamesStmt.all(JSON.stringify(missingCreditNames))) {
        rememberArtist({
          id: row.id,
          identityKey: row.identity_key,
          name: row.name,
          mbid: row.mbid,
          openable: true,
        });
      }
    }
  }

  function collectIndexedGenres(
    entities: readonly { id: number; indexedGenres?: { catalog: string[]; file: string[] } }[],
  ) {
    const catalog = new Map<number, string[]>();
    const file = new Map<number, string[]>();
    for (const entity of entities) {
      if (entity.indexedGenres?.catalog.length)
        catalog.set(entity.id, entity.indexedGenres.catalog);
      if (entity.indexedGenres?.file.length) file.set(entity.id, entity.indexedGenres.file);
    }
    return { catalog, file };
  }

  function buildDirectGenresBundle(library: {
    artists: readonly { id: number; indexedGenres?: { catalog: string[]; file: string[] } }[];
    albums: readonly { id: number; indexedGenres?: { catalog: string[]; file: string[] } }[];
    tracks: readonly { id: number; indexedGenres?: { catalog: string[]; file: string[] } }[];
  }) {
    const hasAllIndexed =
      library.artists.every((artist) => artist.indexedGenres !== undefined) &&
      library.albums.every((album) => album.indexedGenres !== undefined) &&
      library.tracks.every((track) => track.indexedGenres !== undefined);
    if (hasAllIndexed) {
      return {
        artists: collectIndexedGenres(library.artists),
        albums: collectIndexedGenres(library.albums),
        tracks: collectIndexedGenres(library.tracks),
      };
    }
    return loadDirectGenresBatch(db, {
      artistIds: library.artists.map((artist) => artist.id),
      albumIds: library.albums.map((album) => album.id),
      trackIds: library.tracks.map((track) => track.id),
    });
  }

  const customArtwork =
    preloadedArtwork ??
    getLibraryCustomArtworkMaps(
      library.albums.map((album) => album.id),
      library.tracks.map((track) => track.id),
    );
  let cachedDirectGenres: ReturnType<typeof loadDirectGenresBatch> | undefined;

  return {
    ...library,
    get directGenres() {
      cachedDirectGenres ??= buildDirectGenresBundle(library);
      return cachedDirectGenres;
    },
    userId: viewer.userId,
    starredAt: viewer.starredAt,
    ratings: viewer.ratings,
    playStats: viewer.playStats,
    customAlbumArtwork: customArtwork.albums,
    customTrackArtwork: customArtwork.tracks,
    artistsById: new Map(library.artists.map((artist) => [artist.id, artist])),
    artistIdentityById,
    artistByMbid,
    artistByName,
    creditedAlbumArtistMbids,
    albumsById,
    tracksById: new Map(library.tracks.map((track) => [track.id, track])),
    artistsByIdentity: new Map(library.artists.map((artist) => [artist.identityKey, artist])),
    albumsByIdentity: new Map(library.albums.map((album) => [album.identityKey, album])),
    tracksByIdentity: new Map(library.tracks.map((track) => [track.identityKey, track])),
  };
};

const resolveTrackMissingCreditNames = (
  track: LibraryTrack,
  artistByMbid: Map<string, LibraryArtistRef>,
  artistByName: Map<string, LibraryArtistRef>,
) => {
  const structured = trackCreditedArtistNames(track);
  const mbids = trackArtistMbids(track);
  let names: string[] = [];
  if (structured.length > 1) {
    names = structured;
  } else if (mbids.length > 1 && mbids.some((mbid) => !artistByMbid.has(mbid))) {
    const knownNames = mbids
      .map((mbid) => artistByMbid.get(mbid)?.name)
      .filter((name): name is string => Boolean(name));
    names = splitCreditNameForMbidCount(track.artistName, mbids.length, knownNames);
  }
  return names.filter((name) => !artistByName.has(asciiLower(name)));
};

const albumTrackMeta = (track: LibraryTrack, album: LibraryAlbum | null) => {
  if (!album) {
    return {
      albumName: undefined,
      albumMbid: undefined,
      releaseYear: year(undefined),
      durationMs: firstFile(track, undefined, undefined)?.durationMs,
      trackNumber: undefined,
      libraryAlbumId: undefined,
    };
  }
  return {
    albumName: album.title,
    albumMbid: album.releaseGroupMbid || album.mbid,
    releaseYear: year(album.releaseDate),
    durationMs: firstFile(track, album.id, album.managed)?.durationMs,
    trackNumber: track.albums.find((entry) => entry.albumId === album.id)?.trackNumber,
    libraryAlbumId: album.id,
  };
};

export const trackFromLibrary = (
  library: IndexedLibrary,
  track: LibraryTrack | null | undefined,
  album: LibraryAlbum | null = findAlbumForTrack(library, track),
) => {
  if (!track) return null;
  const owner = findArtistForAlbum(library, album);
  const artistName = albumTrackArtist(owner?.name, owner?.mbid, track.artistName);
  const performer = resolveTrackPerformer(
    { artistName, artistMbid: track.artistMbid },
    owner ? { artistName: owner.name, artistMbid: owner.mbid } : null,
  );
  return normalizePlaylistTrack({
    artistName,
    trackName: track.title,
    artistMbid: performer.mbid,
    trackMbid: track.mbid,
    libraryTrackId: track.id,
    ...albumTrackMeta(track, album),
  });
};

const matchesLibraryTrack = (
  track: NonNullable<ReturnType<typeof normalizePlaylistTrack>>,
  library: IndexedLibrary,
  entry: LibraryTrack,
  album: LibraryAlbum | null,
  durationMs: number | null | undefined,
) => {
  const libraryTrack = trackFromLibrary(library, entry, album);
  if (!libraryTrack) return 0;
  const artistNames = [
    ...new Set(
      [libraryTrack.artistName, entry.artistName].filter((name): name is string => Boolean(name)),
    ),
  ];
  if (
    artistNames.some((artistName) => tracksShareMembership(track, { ...libraryTrack, artistName }))
  ) {
    return 2;
  }
  const titleRank = lookupTitleMatchRank(
    { title: track.trackName, durationMs: track.durationMs },
    { title: libraryTrack.trackName, durationMs },
  );
  if (!titleRank) return 0;
  return artistNames.some((artistName) =>
    lookupArtistsMatch(String(track.artistName || ""), artistName),
  )
    ? titleRank
    : 0;
};

// A playlist track saves its metadata when added, but the file it links to may be retagged since.
const libraryTagsByPathStmt = db.prepare<
  [string],
  {
    path: string;
    library_track_id: number;
    library_album_id: number;
    library_artist_id: number;
    title: string;
    track_artist: string | null;
    track_artist_mbid: string | null;
    track_artist_mbids_json: string | null;
    album_title: string;
    album_artist: string;
    album_artist_mbid: string | null;
  }
>(`
  SELECT media.path, track.id AS library_track_id, album.id AS library_album_id,
         artist.id AS library_artist_id,
         track.title, track.artist_name AS track_artist,
         track.artist_mbid AS track_artist_mbid,
         track.artist_mbids_json AS track_artist_mbids_json,
         album.title AS album_title,
         artist.name AS album_artist, artist.mbid AS album_artist_mbid
  FROM json_each(?) AS wanted
  CROSS JOIN library_media_files AS media
  JOIN library_tracks AS track ON track.id = media.track_id
  JOIN library_album_tracks AS album_track
    ON album_track.track_id = track.id
    AND ${albumMediaCondition("media", "album_track")}
  JOIN library_albums AS album ON album.id = album_track.album_id
  JOIN library_artists AS artist ON artist.id = album.artist_id
  WHERE media.source IN ('aurral', 'readonly') AND media.path = wanted.value
    AND media.available = 1
  ORDER BY media.album_id IS NULL, album.id
`);

function parseStoredArtistMbids(raw: string | null) {
  if (!raw) return undefined;
  try {
    const parsed = artistMbidsFromTag(JSON.parse(raw));
    return parsed.length ? parsed : undefined;
  } catch {
    return undefined;
  }
}

function resolveStoredArtistMbid(
  performerMbid: string | null,
  albumArtist: string,
  albumArtistMbid: string | null,
) {
  if (performerMbid !== null) return performerMbid;
  return isVariousArtistsCredit(albumArtist, albumArtistMbid) ? null : undefined;
}

export function libraryTagsByPath(paths: (string | null | undefined)[]) {
  const wanted = [...new Set(paths.filter((value): value is string => Boolean(value)))];
  const tags = new Map<
    string,
    {
      trackName: string;
      artistName: string;
      albumName: string;
      libraryTrackId: number;
      libraryAlbumId: number;
      libraryArtistId: number;
      artistMbid?: string | null;
      artistMbids?: string[];
    }
  >();
  if (!wanted.length) return tags;
  for (const row of libraryTagsByPathStmt.all(JSON.stringify(wanted))) {
    if (tags.has(row.path)) continue;
    const trackArtist = row.track_artist?.trim() || "";
    const performer = resolveTrackPerformer(
      { artistName: trackArtist, artistMbid: row.track_artist_mbid },
      { artistName: row.album_artist, artistMbid: row.album_artist_mbid },
    );
    const artistMbids = parseStoredArtistMbids(row.track_artist_mbids_json);
    const artistMbid = resolveStoredArtistMbid(
      performer.mbid,
      row.album_artist,
      row.album_artist_mbid,
    );
    tags.set(row.path, {
      trackName: row.title,
      artistName: trackArtist || row.album_artist,
      albumName: row.album_title,
      libraryTrackId: row.library_track_id,
      libraryAlbumId: row.library_album_id,
      libraryArtistId: row.library_artist_id,
      ...(artistMbid !== undefined && { artistMbid }),
      ...(artistMbids?.length && { artistMbids }),
    });
  }
  return tags;
}

const albumMatchRank = (
  album: LibraryAlbum | null,
  track: NonNullable<ReturnType<typeof normalizePlaylistTrack>>,
) => {
  if (!album) return 0;
  const albumMbids = [album.releaseGroupMbid, album.mbid].filter(Boolean);
  if (track.albumMbid) {
    if (albumMbids.some((mbid) => mbid === track.albumMbid)) return 2;
    if (albumMbids.length > 0) return 0;
  }
  const wantedAlbum = normalizeAlbumKey(track.albumName);
  if (wantedAlbum && normalizeAlbumKey(album.title) === wantedAlbum) return 1;
  return 0;
};

const albumsConflict = (
  album: LibraryAlbum | null,
  track: NonNullable<ReturnType<typeof normalizePlaylistTrack>>,
) => {
  if (!album) return false;
  if (albumMatchRank(album, track) > 0) return false;
  const albumMbids = [album.releaseGroupMbid, album.mbid].filter(Boolean);
  if (track.albumMbid && albumMbids.length > 0) return true;
  const wantedAlbum = normalizeAlbumKey(track.albumName);
  const candidateAlbum = normalizeAlbumKey(album.title);
  return Boolean(wantedAlbum && candidateAlbum && wantedAlbum !== candidateAlbum);
};

type TrackPlacement = {
  entry: LibraryTrack;
  album: LibraryAlbum | null;
  file: NonNullable<ReturnType<typeof firstFile>>;
};

type LookupEntry = {
  track: NonNullable<ReturnType<typeof normalizePlaylistTrack>>;
  filePath?: string | null;
};

function appendToMapList<K, V>(map: Map<K, V[]>, key: K, value: V) {
  const existing = map.get(key);
  if (existing) existing.push(value);
  else map.set(key, [value]);
}

function buildTrackResolutionIndexes(tracks: LibraryTrack[], includeTitles: boolean) {
  const byTitle = new Map<string, LibraryTrack[]>();
  const byMbid = new Map<string, LibraryTrack[]>();
  const byPath = new Map<string, LibraryTrack>();
  for (const track of tracks) {
    if (includeTitles) {
      for (const title of lookupIndexTitleKeys(String(track.title || ""))) {
        appendToMapList(byTitle, title, track);
      }
    }
    if (track.mbid) appendToMapList(byMbid, track.mbid.toLowerCase(), track);
    for (const file of track.files) {
      if (
        file.available &&
        file.path &&
        file.source !== "flow" &&
        file.source !== "friend" &&
        !byPath.has(file.path)
      ) {
        byPath.set(file.path, track);
      }
    }
  }
  return { byTitle, byMbid, byPath };
}

function pickBestPlacement<T extends { album: LibraryAlbum | null }>(
  placements: T[],
  track: NonNullable<ReturnType<typeof normalizePlaylistTrack>>,
) {
  let best: T | null = null;
  let bestRank = -1;
  for (const placement of placements) {
    const rank = albumMatchRank(placement.album, track);
    if (rank > bestRank) {
      best = placement;
      bestRank = rank;
    }
  }
  return best;
}

function resolvePlacementByPath(library: IndexedLibrary, entry: LibraryTrack, filePath: string) {
  const file = entry.files.find(
    (candidate) =>
      candidate.available &&
      candidate.path === filePath &&
      candidate.source !== "flow" &&
      candidate.source !== "friend",
  );
  if (!file) return null;
  const album =
    (file.albumId != null ? library.albumsById.get(file.albumId) : null) ??
    findAlbumForTrack(library, entry);
  return { entry, album, file };
}

function makePlayablePlacement(
  entry: LibraryTrack,
  files: LibraryTrack["files"],
  album: LibraryAlbum | null,
): TrackPlacement | null {
  const file = selectCanonicalFile(files, album?.id ?? null, album?.managed ?? false);
  return file?.available && file.path ? { entry, album, file } : null;
}

function collectPlayablePlacements(
  library: IndexedLibrary,
  entry: LibraryTrack,
  ownedOnly: boolean,
) {
  const files = ownedOnly
    ? entry.files.filter((file) => file.source !== "flow" && file.source !== "friend")
    : entry.files;
  const placements: TrackPlacement[] = [];
  const seenAlbumIds = new Set<number>();
  for (const link of entry.albums) {
    if (seenAlbumIds.has(link.albumId)) continue;
    seenAlbumIds.add(link.albumId);
    const placement = makePlayablePlacement(
      entry,
      files,
      library.albumsById.get(link.albumId) ?? null,
    );
    if (placement) placements.push(placement);
  }
  if (placements.length === 0) {
    const fallback = makePlayablePlacement(entry, files, findAlbumForTrack(library, entry));
    if (fallback) placements.push(fallback);
  }
  return placements;
}

function formatResolvedPlacement(library: IndexedLibrary, placement: TrackPlacement) {
  return {
    file: placement.file,
    library,
    track: placement.entry,
    albumName: placement.album?.title,
  };
}

function selectTitleMatchedPlacement(
  library: IndexedLibrary,
  byTitle: Map<string, LibraryTrack[]>,
  track: NonNullable<ReturnType<typeof normalizePlaylistTrack>>,
  ownedOnly: boolean,
) {
  const candidates = [
    ...new Set(lookupIndexTitleKeys(track.trackName).flatMap((title) => byTitle.get(title) || [])),
  ];
  const matchingPlacements = candidates.flatMap((entry) =>
    collectPlayablePlacements(library, entry, ownedOnly).flatMap((placement) => {
      const titleRank = matchesLibraryTrack(
        track,
        library,
        entry,
        placement.album,
        placement.file.durationMs,
      );
      if (!titleRank) return [];
      const albumName = placement.album?.title ?? null;
      if (
        !recordingIdsAgree(track, {
          mbid: entry.mbid,
          albumName,
          durationMs: placement.file.durationMs,
        })
      ) {
        return [];
      }
      return [{ ...placement, titleRank }];
    }),
  );
  const albumCompatible = matchingPlacements.filter(
    (placement) => !albumsConflict(placement.album, track),
  );
  const matchingEntryCount = new Set(matchingPlacements.map((placement) => placement.entry.id))
    .size;
  const unscopedFallback = !track.trackMbid && !track.albumMbid && matchingEntryCount === 1;
  let eligible = albumCompatible;
  if (!eligible.length) eligible = unscopedFallback ? matchingPlacements : [];
  const bestTitleRank = Math.max(0, ...eligible.map((placement) => placement.titleRank));
  return pickBestPlacement(
    eligible.filter((placement) => placement.titleRank === bestTitleRank),
    track,
  );
}

// Match entries against the library. Without `titleFallback` only a file path or recording MBID
// can match, which needs one row per entry. Title matching has to read every track whose title
// starts with the wanted one, so it is left to entries nothing else matched.
const matchLibraryEntries = (
  entries: LookupEntry[],
  titleFallback: boolean,
  ownedOnly: boolean,
) => {
  if (!entries.length) return [];
  const titleLookups = entries.map(({ track }) => songTitleKeys(track.trackName));
  const useTitleKeys = hasLibrarySearchIndex();
  const library = indexFocusedLibrary(
    getLibraryForTrackMatches({
      source: "all",
      availableOnly: true,
      mbids: entries.map(({ track }) => track.trackMbid),
      paths: entries.map(({ filePath }) => filePath),
      ...(titleFallback && {
        titles: entries.flatMap(({ track }, index) =>
          useTitleKeys && titleLookups[index]?.core ? [] : [track.trackName],
        ),
        titleKeyPrefixes: useTitleKeys
          ? [...new Set(titleLookups.flatMap((lookup) => lookup.keys))]
          : [],
      }),
    }),
  );
  const { byTitle, byMbid, byPath } = buildTrackResolutionIndexes(library.tracks, titleFallback);
  return entries.map(({ track, filePath }) => {
    const byFile = filePath ? byPath.get(filePath) : null;
    const direct = byFile && filePath ? resolvePlacementByPath(library, byFile, filePath) : null;
    if (direct) return formatResolvedPlacement(library, direct);
    // A shared recording MBID identifies the track even when the titles differ (remaster, typo).
    const idPlacements = (
      track.trackMbid ? byMbid.get(track.trackMbid.toLowerCase()) || [] : []
    ).flatMap((entry) => collectPlayablePlacements(library, entry, ownedOnly));
    const byRecording = idPlacements.length > 0 ? pickBestPlacement(idPlacements, track) : null;
    if (byRecording) return formatResolvedPlacement(library, byRecording);
    if (!titleFallback) return null;
    const byTitleMatch = selectTitleMatchedPlacement(library, byTitle, track, ownedOnly);
    return byTitleMatch ? formatResolvedPlacement(library, byTitleMatch) : null;
  });
};

// Resolve playlist track descriptors to available library tracks. Descriptors are looked up in
// batches of library queries (by file path, recording MBID, then title), so a 1000-entry playlist
// costs a handful of statements, and matched in memory with the same rule the playlist code uses.
// A descriptor's own file wins even when its tags changed since it was saved.
export function resolveLibraryTracks(
  descriptors: ((PlaylistTrackInput & { filePath?: string | null }) | null | undefined)[],
  { ownedOnly = false }: { ownedOnly?: boolean } = {},
) {
  const entries = (Array.isArray(descriptors) ? descriptors : []).map((entry) => {
    const track = normalizePlaylistTrack(entry);
    return track ? { track, filePath: entry?.filePath } : null;
  });
  const present = entries.flatMap((entry, index) => (entry ? [{ entry, index }] : []));
  const resolved = matchLibraryEntries(
    present.map(({ entry }) => entry),
    false,
    ownedOnly,
  );
  const unmatched = present.filter((_, position) => !resolved[position]);
  const byTitle = matchLibraryEntries(
    unmatched.map(({ entry }) => entry),
    true,
    ownedOnly,
  );
  const results: (typeof resolved)[number][] = entries.map(() => null);
  present.forEach(({ index }, position) => {
    results[index] = resolved[position] ?? null;
  });
  unmatched.forEach(({ index }, position) => {
    results[index] = byTitle[position] ?? null;
  });
  return results;
}

type Recording = NonNullable<ReturnType<typeof normalizePlaylistTrack>> & {
  secondaryTypes?: string[];
  fileNameTitle?: string | null;
  path?: string;
};

const fitsRecording = (requested: Recording, offered: Recording) => {
  const { contradictions, evidence } = compareRecording(
    {
      title: requested.trackName,
      artists: requested.artistName,
      albumName: requested.albumName,
      durationMs: requested.durationMs,
      secondaryTypes: requested.secondaryTypes,
    },
    {
      title: offered.trackName,
      artists: offered.artistName,
      album: [offered.albumName, ...(offered.secondaryTypes ?? [])],
      durationMs: offered.durationMs,
      fileNameTitle: offered.fileNameTitle,
      path: offered.path,
    },
  );
  return contradictions.length === 0 && evidence.includes("artist");
};

type LibraryTitleRow = {
  title: string;
  artistName: string | null;
  albumArtistName: string | null;
};
let titlesByKeyStmt: Statement<[string, string, string, string], LibraryTitleRow> | undefined;

// The other titles the Library gives an artist's song, however each spells or labels it.
// A longer title is the same song only when it holds a label or a guest credit.
function libraryTitlesOf(title: string, artistName: string) {
  const { core } = songTitleKeys(title);
  if (!core || !hasLibrarySearchIndex()) return [];
  titlesByKeyStmt ??= db.prepare(`
    SELECT DISTINCT track.title, track.artist_name AS artistName, artist.name AS albumArtistName
    FROM library_search_documents AS document
    JOIN library_tracks AS track ON track.id = document.entity_id
    LEFT JOIN library_album_tracks AS link ON link.track_id = track.id
    LEFT JOIN library_albums AS album ON album.id = link.album_id
    LEFT JOIN library_artists AS artist ON artist.id = album.artist_id
    WHERE document.entity_kind = 'track'
      AND document.title_key >= ? AND document.title_key < ?
      AND document.title != ?
      AND (
        document.title_key = ?
        OR document.title GLOB '*[[(–—-]*'
        OR document.title LIKE '% feat%'
        OR document.title LIKE '% ft%'
      )
  `);
  return titlesByKeyStmt
    .all(core, `${core}\u{10FFFF}`, title, core)
    .filter(
      (row) =>
        songTitleKeys(row.title).core === core &&
        [row.artistName, row.albumArtistName].some(
          (name) => name && lookupArtistsMatch(artistName, name),
        ),
    )
    .map((row) => row.title);
}

const recordingIdsDiffer = (left: string | null | undefined, right: string | null | undefined) =>
  Boolean(left && right && left.trim().toLowerCase() !== right.trim().toLowerCase());

// A saved recording ID can be stale or unknown while the file it names is the
// same track. Only that case may ignore the ID, and then the album and length
// must both agree. A real recording on another release still matches by its ID.
const recordingIdsAgree = (
  wanted: Pick<
    NonNullable<ReturnType<typeof normalizePlaylistTrack>>,
    "trackMbid" | "albumName" | "durationMs"
  >,
  offered: {
    mbid: string | null | undefined;
    albumName: string | null | undefined;
    durationMs: number | null | undefined;
  },
) => {
  if (!recordingIdsDiffer(wanted.trackMbid, offered.mbid)) return true;
  const wantedAlbum = normalizeAlbumKey(wanted.albumName);
  const albumAgrees = Boolean(wantedAlbum) && wantedAlbum === normalizeAlbumKey(offered.albumName);
  const lengthAgrees =
    wanted.durationMs != null &&
    offered.durationMs != null &&
    Math.abs(wanted.durationMs - offered.durationMs) <= MATCH_POLICY.maxDurationGapMs;
  return albumAgrees && lengthAgrees;
};

function hasCopyAlbumConflict(
  wanted: NonNullable<ReturnType<typeof normalizePlaylistTrack>>,
  album: LibraryAlbum,
  copyAlbumName: string | null | undefined,
) {
  const albumMbids = [album.releaseGroupMbid, album.mbid].filter(Boolean);
  const albumMbidConflicts =
    Boolean(wanted.albumMbid) && albumMbids.length > 0 && !albumMbids.includes(wanted.albumMbid);
  const sameAlbumTitle =
    !wanted.albumName || normalizeAlbumKey(wanted.albumName) === normalizeAlbumKey(album.title);
  return (
    (albumMbidConflicts && sameAlbumTitle) ||
    isDifferentSeriesInstallment(wanted.albumName, copyAlbumName)
  );
}

function matchesCopyRecording(
  wantedForMatch: NonNullable<ReturnType<typeof normalizePlaylistTrack>>,
  album: LibraryAlbum,
  file: LibraryTrack["files"][number],
  copy: NonNullable<ReturnType<typeof normalizePlaylistTrack>>,
) {
  // Another artist's song with this title is common, so rule it out first.
  if (!lookupArtistsMatch(wantedForMatch.artistName, copy.artistName)) return false;
  const offered = {
    ...copy,
    secondaryTypes: album.metadata?.secondaryTypes ?? [],
    fileNameTitle: parseListingTitle(file.path, { album: album.title }).title,
    path: file.path,
  };
  return (
    recordingIdsAgree(wantedForMatch, {
      mbid: copy.trackMbid,
      albumName: copy.albumName,
      durationMs: copy.durationMs,
    }) &&
    compareSongs(
      { title: wantedForMatch.trackName, durationMs: wantedForMatch.durationMs },
      { title: copy.trackName, durationMs: copy.durationMs },
    ) === "same" &&
    fitsRecording(wantedForMatch, offered) &&
    fitsRecording(offered, wantedForMatch)
  );
}

function resolveCopyFilePlacement(
  entry: LibraryTrack,
  file: LibraryTrack["files"][number],
  albums: Map<number, LibraryAlbum>,
  artists: Map<number, LibraryInput["artists"][number]>,
) {
  if (!file.available || file.source === "flow" || file.source === "friend") return null;
  const place = entry.albums.find(
    ({ albumId }) => file.albumId == null || albumId === file.albumId,
  );
  const album = place ? albums.get(place.albumId) : undefined;
  const owner = album ? artists.get(album.artistId) : undefined;
  if (!place || !album || !owner) return null;
  return { place, album, owner };
}

function evaluateLibraryCopyFile(
  entry: LibraryTrack,
  file: LibraryTrack["files"][number],
  context: {
    wanted: NonNullable<ReturnType<typeof normalizePlaylistTrack>>;
    wantedForMatch: NonNullable<ReturnType<typeof normalizePlaylistTrack>>;
    albums: Map<number, LibraryAlbum>;
    artists: Map<number, LibraryInput["artists"][number]>;
  },
) {
  const placement = resolveCopyFilePlacement(entry, file, context.albums, context.artists);
  if (!placement) return null;
  const { place, album, owner } = placement;
  const copy = normalizePlaylistTrack({
    artistName: entry.artistName || owner.name,
    trackName: entry.title,
    albumName: album.title,
    trackMbid: entry.mbid,
    durationMs: file.durationMs,
  });
  if (!copy) return null;
  const sameRecording =
    Boolean(context.wanted.trackMbid) && copy.trackMbid === context.wanted.trackMbid;
  if (!sameRecording && hasCopyAlbumConflict(context.wanted, album, copy.albumName)) return null;
  if (!sameRecording && !matchesCopyRecording(context.wantedForMatch, album, file, copy)) {
    return null;
  }
  const lengthGap =
    context.wanted.durationMs && copy.durationMs
      ? Math.abs(context.wanted.durationMs - copy.durationMs)
      : Infinity;
  return {
    trackId: entry.id,
    file,
    album,
    place,
    sameRecording,
    albumRank: albumMatchRank(album, context.wanted),
    lengthGap,
  };
}

function findLibraryCopiesForArtist(
  wanted: NonNullable<ReturnType<typeof normalizePlaylistTrack>>,
) {
  const wantedArtistName =
    isVariousArtistsCredit(wanted.artistName, wanted.artistMbid) && wanted.artistAliases.length
      ? wanted.artistAliases.find((alias) => alias && !isVariousArtistsCredit(alias)) ||
        wanted.artistName
      : wanted.artistName;
  const wantedForMatch =
    wantedArtistName === wanted.artistName ? wanted : { ...wanted, artistName: wantedArtistName };
  const titles = [wanted.trackName, ...libraryTitlesOf(wanted.trackName, wantedArtistName)];
  // Together the two conditions scan every album track. Apart, each uses its index.
  const libraries = [{ mbids: [wanted.trackMbid] }, { titles }].map((keys) =>
    getLibraryForTrackMatches({ source: "all", availableOnly: true, ...keys }),
  );
  const byId = <T extends { id: number }>(entities: T[]) =>
    new Map(entities.map((entity) => [entity.id, entity]));
  const context = {
    wanted,
    wantedForMatch,
    artists: byId(libraries.flatMap((library) => library.artists)),
    albums: byId(libraries.flatMap((library) => library.albums)),
  };
  const tracks = byId(libraries.flatMap((library) => library.tracks));
  return [...tracks.values()]
    .flatMap((entry) =>
      entry.files.flatMap((file) => {
        const match = evaluateLibraryCopyFile(entry, file, context);
        return match ? [match] : [];
      }),
    )
    .sort(
      (left, right) =>
        Number(right.sameRecording) - Number(left.sameRecording) ||
        right.albumRank - left.albumRank ||
        Number(left.lengthGap > right.lengthGap) - Number(left.lengthGap < right.lengthGap) ||
        Number(left.file.source !== "aurral") - Number(right.file.source !== "aurral"),
    );
}

// Other credited artists, such as a YouTube Music collaboration, travel in
// artistAliases; the full credit catches Library files tagged with all of them.
function fullArtistCredit(wanted: NonNullable<ReturnType<typeof normalizePlaylistTrack>>) {
  if (isVariousArtistsCredit(wanted.artistName, wanted.artistMbid)) return null;
  const names: string[] = [];
  const seen = new Set<string>();
  for (const name of [wanted.artistName, ...wanted.artistAliases]) {
    const key = name.toLocaleLowerCase();
    if (!key || seen.has(key)) continue;
    seen.add(key);
    names.push(name);
  }
  return names.length > 1 ? names.join(", ") : null;
}

export function findLibraryCopies(track: PlaylistTrackInput & { artistAliases?: string[] | null }) {
  const wanted = normalizePlaylistTrack(track);
  if (!wanted) return [];
  const direct = findLibraryCopiesForArtist(wanted);
  if (direct.length) return direct;
  const fullCredit = fullArtistCredit(wanted);
  if (!fullCredit) return [];
  return findLibraryCopiesForArtist({ ...wanted, artistName: fullCredit, artistAliases: [] });
}
