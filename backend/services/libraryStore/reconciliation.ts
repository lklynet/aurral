import { db } from "../../config/db-sqlite.ts";
import { syncArtistGenreIndex } from "../../config/library-genre-index.ts";
import {
  clearLibraryManagement,
  invalidateLibraryManagementCache,
} from "../libraryManagementStore.ts";
import { flowPlaylistConfig } from "../playlists/flowPlaylistConfig.ts";
import { getLibraryIndexLastModified } from "../libraryQueryService.ts";
import { readRawLibraryMetadata } from "../libraryMetadata.ts";
import { albumIsOwned } from "../albumOwnership.ts";
import { logger, safeLogDiagnostic } from "../logger.ts";
import { removeLibrarySearchDocument, syncLibrarySearchAlbum } from "../librarySearchIndex.ts";
import { getCachedAlbumByMbidSync } from "../providers/metadataProvider.ts";
import type {
  LibraryAlbumsRow,
  LibraryAlbumTracksRow,
  LibraryArtistsRow,
  LibraryTracksRow,
  PlayAlbumStatsRow,
  PlayEventsRow,
} from "../../db/rows.ts";
import {
  asciiKeyPart,
  buildIdentityKey,
  copyLibraryMarks,
  deleteLibraryMarks,
  hasNonLatinLetters,
  invalidateLibraryCache,
  isNameKey,
  isSameLibraryName,
  joinFallbackKey,
  MBID_GLOB,
  moveLibraryMarks,
  moveQueuedLibrarySong,
  normalizeKeyPart,
  normalizeText,
  now,
  songKey,
  stringify,
  type KeyPart,
} from "./core.ts";
import {
  albumTracksStmt,
  becomeAlbumTrack,
  chooseLibraryAlbum,
  foldLibraryAlbum,
  matchLibraryAlbumTrack,
  removeEmptyLibraryAlbum,
  touchLibraryAlbum,
  trackMatchTitles,
  unlinkFilelessAlbumTrack,
} from "./entities.ts";
import {
  creditNames,
  LIBRARY_TRACK_LIST_RULE,
  recordingPerformanceConflicts,
  releaseRecordings,
  TRACK_IS_LISTED,
  trackCreditsFromMetadata,
  trackDurationMsFromMetadata,
} from "./editions.ts";

const ALBUM_HAS_FILES = `EXISTS (
  SELECT 1 FROM library_album_tracks AS file_link
  JOIN library_media_files AS file
    ON file.track_id = file_link.track_id
    AND (file.album_id = file_link.album_id OR file.album_id IS NULL)
  WHERE file_link.album_id = album.id
)`;

// A file names the album it was filed under. One naming an album its track
// is not on shows nowhere, so it takes the track's album, or none when the
// track is on several.
const MISFILED_FILE = `album_id IS NOT NULL AND NOT EXISTS (
  SELECT 1 FROM library_album_tracks AS link
  WHERE link.track_id = library_media_files.track_id AND link.album_id = library_media_files.album_id
)`;
const hasMisfiledFileStmt = db.prepare<[], { 1: number }>(
  `SELECT 1 FROM library_media_files WHERE ${MISFILED_FILE} LIMIT 1`,
);
const repairFileAlbumsStmt = db.prepare<[]>(
  `UPDATE library_media_files SET album_id = (
     SELECT CASE WHEN COUNT(DISTINCT link.album_id) = 1 THEN MIN(link.album_id) END
     FROM library_album_tracks AS link WHERE link.track_id = library_media_files.track_id
   )
   WHERE ${MISFILED_FILE}`,
);

function repairLibraryFileAlbums() {
  if (!hasMisfiledFileStmt.get()) return 0;
  return db.transaction(() => repairFileAlbumsStmt.run().changes)();
}

// An album lists its release's tracks and the songs it has files for. One
// somebody asked for keeps the songs saved to it, and lets go of a song it
// does not list once that song's files are gone, as when a file is retagged
// as another recording. A song scanned from a file keeps the file's tags.
const UNFILED_ALBUM_TRACKS = `FROM library_album_tracks AS link
   JOIN library_albums AS album ON album.id = link.album_id
   JOIN library_tracks AS track ON track.id = link.track_id
   WHERE (NOT ${albumIsOwned("album")} OR (json_valid(album.metadata_json)
       AND json_extract(album.metadata_json, '$.trackList.release') IS NOT NULL
       AND link.saved = 0
       AND json_valid(track.metadata_json)
       AND json_type(track.metadata_json, '$.tags') IS NOT NULL))
     AND NOT EXISTS (
       SELECT 1 FROM library_media_files AS media
       WHERE media.track_id = link.track_id AND (media.album_id = link.album_id OR media.album_id IS NULL)
     )
     AND NOT ${TRACK_IS_LISTED}`;
const unfiledAlbumsStmt = db.prepare<[], { id: number }>(
  `SELECT DISTINCT link.album_id AS id ${UNFILED_ALBUM_TRACKS} ORDER BY 1`,
);
const unfiledAlbumTracksStmt = db
  .prepare<[number], number>(`SELECT link.track_id ${UNFILED_ALBUM_TRACKS} AND link.album_id = ?`)
  .pluck();

function planUnfiledTrackDrops({ id: albumId }: { id: number }) {
  const trackIds = unfiledAlbumTracksStmt.all(albumId);
  if (trackIds.length === 0) return null;
  return () => {
    for (const trackId of trackIds) unlinkFilelessAlbumTrack(albumId, trackId);
    touchLibraryAlbum(albumId);
  };
}

type LibraryTrackCopy = Pick<LibraryAlbumTracksRow, "disc_number" | "track_number"> &
  Pick<
    LibraryTracksRow,
    "id" | "mbid" | "title" | "identity_key" | "artist_name" | "metadata_json"
  > & {
    has_files: number;
    file_duration_ms: number | null;
    listed: number;
    release_listed: number;
    release_group_mbid: string | null;
    listed_release_id: string | null;
    listed_rule: number | null;
  };

const trackCopyAlbumsStmt = db.prepare<[], { id: number }>(
  `SELECT named.album_id AS id FROM library_album_tracks AS named
     JOIN library_tracks AS untagged ON untagged.id = named.track_id AND untagged.identity_key LIKE 'name:%'
     INTERSECT
     SELECT known.album_id FROM library_album_tracks AS known
     JOIN library_tracks AS tagged ON tagged.id = known.track_id AND tagged.identity_key NOT LIKE 'name:%'
     UNION
     SELECT copy.album_id FROM library_album_tracks AS copy
     JOIN library_albums AS album ON album.id = copy.album_id
       AND CASE WHEN json_valid(album.metadata_json) THEN json_extract(album.metadata_json, '$.trackList.release') END IS NOT NULL
     JOIN library_tracks AS track ON track.id = copy.track_id AND track.identity_key NOT LIKE 'name:%'
     WHERE NOT ${TRACK_IS_LISTED} AND EXISTS (
       SELECT 1 FROM library_media_files AS media
       WHERE media.track_id = track.id AND (media.album_id = copy.album_id OR media.album_id IS NULL)
     )
     ORDER BY 1`,
);

const albumTrackCopiesStmt = db.prepare<[number], LibraryTrackCopy>(
  `SELECT link.disc_number, link.track_number, track.id, track.mbid, track.title, track.identity_key,
     track.artist_name, track.metadata_json,
     EXISTS (
       SELECT 1 FROM library_media_files AS media
       WHERE media.track_id = track.id AND (media.album_id = link.album_id OR media.album_id IS NULL)
     ) AS has_files,
     (
       SELECT MAX(media.duration_ms) FROM library_media_files AS media
       WHERE media.track_id = track.id
         AND (media.album_id = link.album_id OR media.album_id IS NULL)
         AND media.duration_ms > 0
     ) AS file_duration_ms,
     ${TRACK_IS_LISTED} AS listed,
     CASE WHEN json_valid(album.metadata_json) THEN json_extract(album.metadata_json, '$.trackList.release') END IS NOT NULL AS release_listed,
     album.release_group_mbid,
     CASE WHEN json_valid(album.metadata_json) THEN json_extract(album.metadata_json, '$.trackList.release') END AS listed_release_id,
     CASE WHEN json_valid(album.metadata_json) THEN json_extract(album.metadata_json, '$.trackList.rule') END AS listed_rule
   FROM library_album_tracks AS link
   JOIN library_albums AS album ON album.id = link.album_id
   JOIN library_tracks AS track ON track.id = link.track_id
   WHERE link.album_id = ?`,
);

type CachedReleaseTrackInfo = {
  durationMs: number | null;
  credits: string[];
  artistName: string | null;
};

function toCachedReleaseTrackInfo(
  releaseTrack: NonNullable<
    ReturnType<typeof getCachedAlbumByMbidSync>
  >["releases"][number]["tracks"][number],
  artistsById: Map<string, string>,
): CachedReleaseTrackInfo {
  const rawDuration = releaseTrack.durationMs != null ? Number(releaseTrack.durationMs) : 0;
  return {
    durationMs: rawDuration > 0 ? rawDuration : null,
    credits: creditNames(releaseTrack.credits),
    artistName: (releaseTrack.artistId && artistsById.get(releaseTrack.artistId)) || null,
  };
}

function indexCachedReleaseTracks(
  cached: NonNullable<ReturnType<typeof getCachedAlbumByMbidSync>>,
  listedReleaseId: string | null | undefined,
) {
  const artistsById = new Map<string, string>(
    cached.artists.map((artist) => [artist.id, artist.name]),
  );
  const release =
    (listedReleaseId && cached.releases.find((entry) => entry.id === listedReleaseId)) || null;
  const sourceTracks = release?.tracks ?? cached.releases.flatMap((entry) => entry.tracks);
  const byMbid = new Map<string, CachedReleaseTrackInfo>();
  for (const releaseTrack of sourceTracks) {
    const info = toCachedReleaseTrackInfo(releaseTrack, artistsById);
    for (const mbid of releaseRecordings(releaseTrack)) {
      if (mbid && !byMbid.has(mbid)) byMbid.set(mbid, info);
    }
  }
  return byMbid;
}

function loadCachedReleaseTrackInfo(
  tracks: LibraryTrackCopy[],
  listed: LibraryTrackCopy[],
  copiesCandidates: LibraryTrackCopy[],
) {
  const releaseGroupMbid = tracks[0]?.release_group_mbid;
  if (!releaseGroupMbid || copiesCandidates.length === 0) return null;
  const needsMetadata = listed.some(
    (entry) =>
      (entry.file_duration_ms == null &&
        trackDurationMsFromMetadata(entry.metadata_json) == null) ||
      trackCreditsFromMetadata(entry.metadata_json).length === 0,
  );
  if (!needsMetadata) return null;
  const cached = getCachedAlbumByMbidSync(releaseGroupMbid);
  if (!cached || cached.releases.length === 0) return null;
  return indexCachedReleaseTracks(cached, tracks[0]?.listed_release_id);
}

function lookupCachedTrack(
  track: LibraryTrackCopy,
  cachedReleaseTracks: Map<string, CachedReleaseTrackInfo> | null,
) {
  return track.listed && track.mbid ? cachedReleaseTracks?.get(track.mbid) : undefined;
}

function buildTrackPerformance(
  track: LibraryTrackCopy,
  cachedReleaseTracks: Map<string, CachedReleaseTrackInfo> | null,
) {
  const cached = lookupCachedTrack(track, cachedReleaseTracks);
  const storedCredits = trackCreditsFromMetadata(track.metadata_json);
  const metadataDuration = trackDurationMsFromMetadata(track.metadata_json);
  return {
    artistName: track.artist_name || cached?.artistName || null,
    credits: storedCredits.length > 0 ? storedCredits : (cached?.credits ?? []),
    title: track.title,
    durationMs: track.file_duration_ms ?? metadataDuration ?? cached?.durationMs ?? null,
  };
}

function isLegacyListingMissingEvidence(
  entry: LibraryTrackCopy,
  cachedReleaseTracks: Map<string, CachedReleaseTrackInfo> | null,
) {
  if ((entry.listed_rule ?? 0) >= LIBRARY_TRACK_LIST_RULE || entry.has_files) return false;
  const cached = entry.mbid ? cachedReleaseTracks?.get(entry.mbid) : undefined;
  const durationMs = trackDurationMsFromMetadata(entry.metadata_json) ?? cached?.durationMs ?? null;
  return durationMs == null;
}

function findUniqueNamedFoldTarget(
  track: LibraryTrackCopy,
  targets: readonly LibraryTrackCopy[],
  left: readonly LibraryTrackCopy[],
  filled: ReadonlySet<number | undefined>,
) {
  const trackKey = songKey(track.title);
  const songs = new Set(
    targets
      .filter((entry) => trackMatchTitles(entry).some((title) => songKey(title) === trackKey))
      .map((entry) => entry.id),
  );
  if (songs.size !== 1) return null;
  const candidate = targets.find(
    (entry) => songs.has(entry.id) && !entry.has_files && !filled.has(entry.id),
  );
  if (!candidate) return null;
  const candidateKeys = new Set(trackMatchTitles(candidate).map(songKey).filter(Boolean));
  return left.filter((other) => candidateKeys.has(songKey(other.title))).length === 1
    ? candidate
    : null;
}

// An untagged copy of a track its album already lists with MusicBrainz IDs
// is that track: the one at its place, else, for copies numbered another way,
// as one disc for a release of several, the only one with its title that has
// no file, when no other copy left has that title. A copy tagged with a
// recording the album's release does not list, as a song downloaded twice
// carries, is the song the release lists at its place.
function planTrackCopyFolds({ id: albumId }: { id: number }) {
  const tracks = albumTrackCopiesStmt.all(albumId);
  const tagged = tracks.filter((track) => !isNameKey(track.identity_key));
  const untagged = tracks.filter((track) => isNameKey(track.identity_key));
  if (!(untagged.length > 0 && tagged.length > 0) && !tracks[0]?.release_listed) return null;
  const listed = tagged.filter((track) => track.listed);
  const copiesCandidates = tagged.filter((track) => !track.listed && track.has_files);
  const cachedReleaseTracks = loadCachedReleaseTrackInfo(tracks, listed, copiesCandidates);
  const place = (track: LibraryTrackCopy) => ({
    title: track.title,
    discNumber: track.disc_number,
    trackNumber: track.track_number,
  });
  const copies = copiesCandidates
    .map(
      (track) =>
        [
          track,
          matchLibraryAlbumTrack(
            listed.filter(
              (entry) =>
                !isLegacyListingMissingEvidence(entry, cachedReleaseTracks) &&
                !recordingPerformanceConflicts(
                  buildTrackPerformance(track, cachedReleaseTracks),
                  buildTrackPerformance(entry, cachedReleaseTracks),
                ),
            ),
            place(track),
          ),
        ] as const,
    )
    .filter(([, match]) => match);
  const copied = new Set(copies.map(([track]) => track.id));
  const targets = tagged.filter((track) => !copied.has(track.id));
  const folds = untagged.map(
    (track) => [track, matchLibraryAlbumTrack(targets, place(track))] as const,
  );
  const filled = new Set(folds.map(([, match]) => match?.id));
  const left = folds.filter(([, match]) => !match).map(([track]) => track);
  for (const track of left) {
    const match = findUniqueNamedFoldTarget(track, targets, left, filled);
    if (match) {
      filled.add(match.id);
      folds.push([track, match]);
    }
  }
  const moves = [...copies, ...folds].filter(
    (move): move is readonly [LibraryTrackCopy, LibraryTrackCopy] => Boolean(move[1]),
  );
  if (moves.length === 0) return null;
  return () => {
    for (const [track, match] of moves) becomeAlbumTrack(albumId, track, match);
  };
}

// An artist's albums with one title are one album, and the Library holds no
// album nobody can play or asked for. After a scan, an untagged album folds
// into the album with its title, taking its files, favorites, and plays, as
// does an album whose files all moved to another. One with no files and
// nowhere to go is removed; its favorites and plays come back with it.
const untidyAlbumsStmt = db.prepare<[], { id: number; owned: number; has_files: number }>(
  `SELECT album.id, ${albumIsOwned("album")} AS owned, ${ALBUM_HAS_FILES} AS has_files
   FROM library_albums AS album
   WHERE album.identity_key LIKE 'name:%' OR (NOT ${ALBUM_HAS_FILES} AND NOT ${albumIsOwned("album")})
   ORDER BY album.id`,
);
const albumStmt = db.prepare<[number], LibraryAlbumsRow & { owned: number }>(
  `SELECT album.*, ${albumIsOwned("album")} AS owned FROM library_albums AS album WHERE album.id = ?`,
);
const artistAlbumsStmt = db.prepare<[number, number], LibraryAlbumsRow>(
  "SELECT * FROM library_albums WHERE artist_id = ? AND id != ? ORDER BY id",
);

function planAlbumTidy({ id, owned, has_files }: { id: number; owned: number; has_files: number }) {
  if (!has_files && owned) return null;
  const album = albumStmt.get(id);
  if (!album) return null;
  const siblings = artistAlbumsStmt
    .all(album.artist_id, album.id)
    .filter((sibling) => isSameLibraryName(sibling.title, album.title));
  if (has_files && siblings.length === 0) return null;
  const tracks = albumTracksStmt.all(album.id);
  const hasFiles = tracks.some((track) => track.has_files);
  const titles = (hasFiles ? tracks.filter((track) => track.has_files) : tracks).map(
    (track) => track.title,
  );
  const target = chooseLibraryAlbum(siblings, titles);
  if ((!target && hasFiles) || (!hasFiles && album.owned)) return null;
  return () =>
    target ? foldLibraryAlbum(album, tracks, target) : removeEmptyLibraryAlbum(album, tracks);
}

const markLibraryTidiedStmt = db.prepare<[number, number]>(
  "INSERT INTO library_scan_runs (source, status, started_at, completed_at) VALUES ('library-tidy', 'complete', ?, ?)",
);

// Removed rows take their timestamps with them, so a tidy that changed
// anything stamps a time after the Library's last one, or Subsonic clients
// asking whether the index changed keep what was removed.
export function reconcileLibraryAlbums() {
  const indexedAt = getLibraryIndexLastModified() ?? 0;
  let changed = 0;
  // A tidy reads the whole Library outside any write, so it never keeps other
  // processes waiting while it reads. Each album it changes is its own write,
  // which plans again, as a download may have changed the album since.
  const tidyAlbums = <T extends { id: number }>(
    albums: T[],
    plan: (album: T) => (() => void) | null,
  ) => {
    for (const album of albums) {
      if (!plan(album)) continue;
      try {
        const tidied = db.transaction(() => {
          const write = plan(album);
          write?.();
          return Boolean(write);
        })();
        if (tidied) changed += 1;
      } catch (error) {
        logger.warn("library", "Could not tidy a Library album", {
          albumId: album.id,
          reason: safeLogDiagnostic(error),
        });
      }
    }
  };
  try {
    changed += repairLibraryFileAlbums();
    tidyAlbums(untidyAlbumsStmt.all(), planAlbumTidy);
    tidyAlbums(trackCopyAlbumsStmt.all(), planTrackCopyFolds);
    tidyAlbums(unfiledAlbumsStmt.all(), planUnfiledTrackDrops);
    return changed;
  } finally {
    if (changed > 0) {
      const tidiedAt = Math.max(now(), indexedAt + 1);
      markLibraryTidiedStmt.run(tidiedAt, tidiedAt);
      invalidateLibraryManagementCache();
      invalidateLibraryCache();
    }
  }
}

// Downloads once took an album's release ID for its release group, and the
// scan filed them under a second album keyed by that release ID. Each such
// album folds into the album the release belongs to.
export function mergeReleaseKeyedLibraryAlbums() {
  const pairs = db
    .prepare<[], { duplicateId: number; duplicateKey: string; albumId: number; albumKey: string }>(
      `SELECT duplicate.id AS duplicateId, duplicate.identity_key AS duplicateKey,
       album.id AS albumId, album.identity_key AS albumKey
     FROM library_albums AS album
     JOIN library_albums AS duplicate ON duplicate.identity_key = 'release-group:' || album.mbid
     WHERE album.mbid IS NOT NULL AND album.release_group_mbid IS NOT NULL
       AND album.mbid != album.release_group_mbid AND duplicate.id != album.id`,
    )
    .all();
  if (pairs.length === 0) return 0;
  db.transaction(() => {
    for (const pair of pairs) {
      db.prepare<[number, number, number]>(
        `INSERT OR IGNORE INTO library_album_tracks (album_id, track_id, disc_number, track_number, monitored, saved, created_at)
         SELECT ?, link.track_id, link.disc_number, link.track_number, link.monitored, link.saved, link.created_at
         FROM library_album_tracks AS link
         WHERE link.album_id = ? AND NOT EXISTS (
           SELECT 1 FROM library_album_tracks AS kept WHERE kept.album_id = ? AND kept.track_id = link.track_id
         )`,
      ).run(pair.albumId, pair.duplicateId, pair.albumId);
      db.prepare<[number, number]>(
        `UPDATE library_album_tracks AS kept
         SET monitored = MAX(kept.monitored, merged.monitored), saved = MAX(kept.saved, merged.saved)
         FROM (
           SELECT track_id, MAX(monitored) AS monitored, MAX(saved) AS saved
           FROM library_album_tracks WHERE album_id = ? GROUP BY track_id
         ) AS merged
         WHERE kept.album_id = ? AND kept.track_id = merged.track_id`,
      ).run(pair.duplicateId, pair.albumId);
      db.prepare<[number, number]>(
        "UPDATE library_media_files SET album_id = ? WHERE album_id = ?",
      ).run(pair.albumId, pair.duplicateId);
      flowPlaylistConfig.repointLibraryAlbum(pair.duplicateId, pair.albumId);
      moveLibraryMarks("album", pair.duplicateKey, pair.albumKey);
      db.prepare<[number]>("DELETE FROM library_album_tracks WHERE album_id = ?").run(
        pair.duplicateId,
      );
      clearLibraryManagement("album", pair.duplicateId);
      db.prepare<[number]>("DELETE FROM library_albums WHERE id = ?").run(pair.duplicateId);
      removeLibrarySearchDocument("album", pair.duplicateId);
      touchLibraryAlbum(pair.albumId);
    }
  })();
  for (const pair of pairs) syncLibrarySearchAlbum(pair.albumId);
  invalidateLibraryCache();
  return pairs.length;
}

const isAsciiText = (column: string) => `length(CAST(${column} AS BLOB)) = length(${column})`;

type KeyBuilder = (part: KeyPart) => string | null;

// Whether a stored key is the one scans wrote before key parts kept letters
// ASCII cannot spell, for names whose key now keeps them. Such keys are ASCII.
const isLegacyFallbackKey = (key: string, build: KeyBuilder) => {
  const legacy = build(asciiKeyPart);
  return legacy === key && legacy !== build(normalizeKeyPart);
};

const legacyAlbumKeyBuilders = ({
  album_title: title,
  album_artist: albumArtist,
  artist_mbid: artistMbid,
}: {
  album_title: string;
  album_artist: string | null;
  artist_mbid: string | null;
}): KeyBuilder[] => {
  const builders: KeyBuilder[] = [];
  if (albumArtist) {
    builders.push((part) =>
      joinFallbackKey(part, ["album", joinFallbackKey(part, ["artist", albumArtist]), title]),
    );
  }
  if (artistMbid) {
    builders.push((part) =>
      joinFallbackKey(part, ["album", buildIdentityKey("mbid", artistMbid), title]),
    );
  }
  return builders;
};

const keyedByForeignIds = (table: string, prefixes: string[]) =>
  db
    .prepare<[], number>(
      `SELECT id FROM ${table} WHERE ${prefixes
        .map(
          (prefix) =>
            `(identity_key LIKE '${prefix}:%' AND substr(identity_key, ${prefix.length + 2}) NOT GLOB '${MBID_GLOB}')`,
        )
        .join(" OR ")}`,
    )
    .pluck()
    .all();

type LegacyAlbumRow = Pick<LibraryAlbumsRow, "id" | "identity_key"> & {
  album_title: string;
  album_artist: string | null;
  artist_mbid: string | null;
};

type LegacyTrackRow = Pick<LibraryTracksRow, "id" | "identity_key" | "title"> &
  Pick<LibraryAlbumTracksRow, "disc_number" | "track_number"> & {
    album_key: string;
    album_title: string;
    album_artist: string | null;
    artist_mbid: string | null;
  };

// Scans once gave every name written only in letters ASCII cannot spell the
// same key, so such artists, albums, and tracks share rows, and took any value
// in a MusicBrainz ID tag as an ID, capitals or another service's ID. These
// are the files on rows still keyed that way, which a scan reads again.
export function findLegacyKeyedLibraryFiles(source: string) {
  const artistIds = db
    .prepare<[], Pick<LibraryArtistsRow, "id" | "identity_key" | "name">>(
      `SELECT id, identity_key, name FROM library_artists
     WHERE identity_key LIKE 'name:%' AND ${isAsciiText("identity_key")} AND NOT ${isAsciiText("name")}`,
    )
    .all()
    .filter(
      (artist) =>
        hasNonLatinLetters(artist.name) &&
        isLegacyFallbackKey(artist.identity_key, (part) =>
          joinFallbackKey(part, ["artist", artist.name]),
        ),
    )
    .map((artist) => artist.id);
  const albumIds = db
    .prepare<[], LegacyAlbumRow>(
      `SELECT album.id, album.identity_key, album.title AS album_title, album.album_artist,
       artist.mbid AS artist_mbid
     FROM library_albums AS album
     JOIN library_artists AS artist ON artist.id = album.artist_id
     WHERE album.identity_key LIKE 'name:%' AND ${isAsciiText("album.identity_key")}
       AND NOT (${isAsciiText("album.title")} AND ${isAsciiText("COALESCE(album.album_artist, '')")})`,
    )
    .all()
    .filter(
      (album) =>
        [album.album_title, album.album_artist].some(hasNonLatinLetters) &&
        legacyAlbumKeyBuilders(album).some((build) =>
          isLegacyFallbackKey(album.identity_key, build),
        ),
    )
    .map((album) => album.id);
  const trackIds = db
    .prepare<[], LegacyTrackRow>(
      `SELECT track.id, track.identity_key, track.title, link.disc_number, link.track_number,
       album.identity_key AS album_key, album.title AS album_title, album.album_artist,
       artist.mbid AS artist_mbid
     FROM library_tracks AS track
     JOIN library_album_tracks AS link ON link.track_id = track.id
     JOIN library_albums AS album ON album.id = link.album_id
     JOIN library_artists AS artist ON artist.id = album.artist_id
     WHERE track.identity_key LIKE 'name:%' AND ${isAsciiText("track.identity_key")}
       AND NOT (${isAsciiText("track.title")} AND ${isAsciiText("album.title")}
         AND ${isAsciiText("COALESCE(album.album_artist, '')")})`,
    )
    .all()
    .filter(
      (row) =>
        [row.title, row.album_title, row.album_artist].some(hasNonLatinLetters) &&
        [() => row.album_key, ...legacyAlbumKeyBuilders(row)].some((albumKey) =>
          isLegacyFallbackKey(row.identity_key, (part) =>
            joinFallbackKey(part, [
              "track",
              albumKey(part),
              row.disc_number,
              row.track_number,
              row.title,
            ]),
          ),
        ),
    )
    .map((row) => row.id);
  artistIds.push(...keyedByForeignIds("library_artists", ["mbid"]));
  albumIds.push(...keyedByForeignIds("library_albums", ["release-group", "album"]));
  trackIds.push(...keyedByForeignIds("library_tracks", ["recording"]));
  if (!artistIds.length && !albumIds.length && !trackIds.length) {
    return { paths: new Set<string>(), albumIds: new Set<number>() };
  }
  const paths = db
    .prepare<[string, string, string, string], string>(
      `SELECT path FROM library_media_files
     WHERE source = ? AND (
       track_id IN (SELECT value FROM json_each(?))
       OR album_id IN (SELECT value FROM json_each(?))
       OR album_id IN (
         SELECT id FROM library_albums WHERE artist_id IN (SELECT value FROM json_each(?))
       )
     )`,
    )
    .pluck()
    .all(
      normalizeText(source),
      JSON.stringify(trackIds),
      JSON.stringify(albumIds),
      JSON.stringify(artistIds),
    );
  return { paths: new Set(paths), albumIds: new Set(albumIds) };
}

const CARRIED_ARTIST_METADATA_KEYS = ["monitored", "monitorNewItems", "mbidSource"];

// Plays move to the album whose title they name as soon as it has split off.
// The shared row's last split also takes what no title claims.
function moveLegacyAlbumPlays(
  album: LibraryAlbumsRow,
  targets: LibraryAlbumsRow[],
  { final }: { final: boolean },
) {
  const fallback = final ? targets[0] : undefined;
  const counts = new Map<
    string,
    { userId: number; target: LibraryAlbumsRow; plays: number; playedAt: number }
  >();
  const count = (userId: number, target: LibraryAlbumsRow, plays: number, playedAt: number) => {
    const key = `${userId}:${target.id}`;
    const entry = counts.get(key) || { userId, target, plays: 0, playedAt: 0 };
    entry.plays += plays;
    entry.playedAt = Math.max(entry.playedAt, Number(playedAt) || 0);
    counts.set(key, entry);
  };
  const movedByUser = new Map<number, number>();
  for (const event of db
    .prepare<[string], Pick<PlayEventsRow, "id" | "user_id" | "artist" | "album" | "played_at">>(
      "SELECT id, user_id, artist, album, played_at FROM play_events WHERE album_key = ?",
    )
    .all(album.identity_key)) {
    const target =
      targets.find(
        (entry) =>
          isSameLibraryName(entry.title, event.album) &&
          isSameLibraryName(entry.album_artist, event.artist),
      ) ||
      targets.find((entry) => isSameLibraryName(entry.title, event.album)) ||
      fallback;
    if (!target) continue;
    db.prepare<[string, number]>("UPDATE play_events SET album_key = ? WHERE id = ?").run(
      target.identity_key,
      event.id,
    );
    count(event.user_id, target, 1, event.played_at);
    movedByUser.set(event.user_id, (movedByUser.get(event.user_id) || 0) + 1);
  }
  const takePlays = db.prepare<[number, number, string]>(
    "UPDATE play_album_stats SET play_count = MAX(play_count - ?, 0) WHERE user_id = ? AND album_key = ?",
  );
  for (const [userId, moved] of movedByUser) takePlays.run(moved, userId, album.identity_key);
  if (fallback) {
    for (const stats of db
      .prepare<[string], Pick<PlayAlbumStatsRow, "user_id" | "play_count" | "last_played_at">>(
        "SELECT user_id, play_count, last_played_at FROM play_album_stats WHERE album_key = ? AND play_count > 0",
      )
      .all(album.identity_key)) {
      count(stats.user_id, fallback, stats.play_count, stats.last_played_at);
    }
  }
  const addPlays = db.prepare<[number, string, number, number]>(
    `INSERT INTO play_album_stats (user_id, album_key, play_count, last_played_at)
     VALUES (?, ?, ?, ?)
     ON CONFLICT (user_id, album_key) DO UPDATE SET
       play_count = play_album_stats.play_count + excluded.play_count,
       last_played_at = MAX(play_album_stats.last_played_at, excluded.last_played_at)`,
  );
  for (const entry of counts.values()) {
    addPlays.run(entry.userId, entry.target.identity_key, entry.plays, entry.playedAt);
  }
  if (final) {
    db.prepare<[string]>("DELETE FROM play_album_stats WHERE album_key = ?").run(
      album.identity_key,
    );
  }
}

export type LegacyKeyedMove = {
  fromTrackId: number;
  toTrackId: number;
  fromAlbumId: number | null;
  toAlbumId: number;
  fromArtistId?: number | null;
  toArtistId: number;
};

type LibraryRowByTable = {
  library_tracks: LibraryTracksRow;
  library_albums: LibraryAlbumsRow;
  library_artists: LibraryArtistsRow;
};

function readLegacyTargets<T extends keyof LibraryRowByTable>(
  table: T,
  fromId: number,
  toIds: Set<number>,
) {
  const read = db.prepare<[number], LibraryRowByTable[T]>(`SELECT * FROM ${table} WHERE id = ?`);
  return {
    row: read.get(fromId),
    targets: [...toIds]
      .map((id) => read.get(id))
      .filter((target): target is LibraryRowByTable[T] => target !== undefined),
  };
}

function collectMoveTargets(
  moves: LegacyKeyedMove[],
  from: "fromTrackId" | "fromAlbumId" | "fromArtistId",
  to: "toTrackId" | "toAlbumId" | "toArtistId",
) {
  const targets = new Map<number, Set<number>>();
  for (const move of moves) {
    const source = move[from];
    const target = move[to];
    if (source == null || source === target) continue;
    const known = targets.get(source) ?? new Set<number>();
    known.add(target);
    targets.set(source, known);
  }
  return targets;
}

function splitLegacyTracks(moves: LegacyKeyedMove[], removedTrackIds: number[]) {
  for (const [fromId, toIds] of collectMoveTargets(moves, "fromTrackId", "toTrackId")) {
    const { row: track, targets } = readLegacyTargets("library_tracks", fromId, toIds);
    const [firstTarget] = targets;
    if (!track || !firstTarget) continue;
    for (const target of targets) copyLibraryMarks("song", track.identity_key, target.identity_key);
    if (track.monitored === 1) {
      for (const target of targets) {
        db.prepare<[number]>("UPDATE library_tracks SET monitored = 1 WHERE id = ?").run(target.id);
        db.prepare<[number]>(
          "UPDATE library_album_tracks SET monitored = 1 WHERE track_id = ?",
        ).run(target.id);
      }
    }
    const hasFiles = db
      .prepare<[number], { 1: number }>(
        "SELECT 1 FROM library_media_files WHERE track_id = ? LIMIT 1",
      )
      .get(track.id);
    if (hasFiles) continue;
    moveQueuedLibrarySong(track.identity_key, firstTarget.identity_key);
    flowPlaylistConfig.repointLibraryTrack(track.id, firstTarget.id);
    deleteLibraryMarks("song", track.identity_key);
    db.prepare<[number]>("DELETE FROM library_tracks WHERE id = ?").run(track.id);
    removedTrackIds.push(track.id);
  }
}

function splitLegacyAlbums(moves: LegacyKeyedMove[], removedAlbumIds: number[]) {
  for (const [fromId, toIds] of collectMoveTargets(moves, "fromAlbumId", "toAlbumId")) {
    const { row: album, targets } = readLegacyTargets("library_albums", fromId, toIds);
    const [firstTarget] = targets;
    if (!album || !firstTarget) continue;
    for (const target of targets)
      copyLibraryMarks("album", album.identity_key, target.identity_key);
    const final = !db
      .prepare<[number, number], { 1: number }>(
        `SELECT 1 FROM library_media_files WHERE album_id = ?
         UNION ALL SELECT 1 FROM library_album_tracks WHERE album_id = ? LIMIT 1`,
      )
      .get(album.id, album.id);
    moveLegacyAlbumPlays(album, targets, { final });
    const monitored = readRawLibraryMetadata(album.metadata_json).monitored === true;
    for (const target of targets) {
      db.prepare<[number, number]>(
        `INSERT INTO library_management
          (entity_kind, entity_id, monitor_mode, created_at, updated_at, last_missing_search_at)
         SELECT 'album', ?, monitor_mode, created_at, updated_at, last_missing_search_at
         FROM library_management WHERE entity_kind = 'album' AND entity_id = ?
         ON CONFLICT (entity_kind, entity_id) DO UPDATE SET
           monitor_mode = COALESCE(library_management.monitor_mode, excluded.monitor_mode)`,
      ).run(target.id, album.id);
      if (monitored) {
        db.prepare<[number]>(
          `UPDATE library_albums
           SET metadata_json = json_set(
             CASE WHEN json_valid(metadata_json) THEN metadata_json ELSE '{}' END,
             '$.monitored', json('true'))
           WHERE id = ?`,
        ).run(target.id);
      }
    }
    if (!final) continue;
    flowPlaylistConfig.repointLibraryAlbum(album.id, firstTarget.id);
    deleteLibraryMarks("album", album.identity_key);
    clearLibraryManagement("album", album.id);
    db.prepare<[number]>("DELETE FROM library_albums WHERE id = ?").run(album.id);
    removedAlbumIds.push(album.id);
  }
}

function splitLegacyArtists(moves: LegacyKeyedMove[], removedArtistIds: number[]) {
  for (const [fromId, toIds] of collectMoveTargets(moves, "fromArtistId", "toArtistId")) {
    const { row: artist, targets } = readLegacyTargets("library_artists", fromId, toIds);
    if (!artist || !targets.length) continue;
    for (const target of targets)
      copyLibraryMarks("artist", artist.identity_key, target.identity_key);
    const metadata = readRawLibraryMetadata(artist.metadata_json);
    for (const target of targets) {
      const targetMetadata = readRawLibraryMetadata(target.metadata_json);
      const carried = CARRIED_ARTIST_METADATA_KEYS.filter(
        (key) => metadata[key] !== undefined && targetMetadata[key] === undefined,
      );
      if (carried.length) {
        const nextMetadataJson = stringify({
          ...targetMetadata,
          ...Object.fromEntries(carried.map((key) => [key, metadata[key]])),
        });
        db.prepare<[string | null, number]>(
          "UPDATE library_artists SET metadata_json = ? WHERE id = ?",
        ).run(nextMetadataJson, target.id);
        syncArtistGenreIndex(db, { ...target, metadata_json: nextMetadataJson });
      }
      db.prepare<[number, number]>(
        `INSERT OR IGNORE INTO library_management
          (entity_kind, entity_id, monitor_mode, monitor_rules, created_at, updated_at, last_missing_search_at)
         SELECT entity_kind, ?, monitor_mode, monitor_rules, created_at, updated_at, last_missing_search_at
         FROM library_management WHERE entity_kind = 'artist' AND entity_id = ?`,
      ).run(target.id, artist.id);
    }
    const hasAlbums = db
      .prepare<[number], { 1: number }>("SELECT 1 FROM library_albums WHERE artist_id = ? LIMIT 1")
      .get(artist.id);
    if (hasAlbums) continue;
    deleteLibraryMarks("artist", artist.identity_key);
    clearLibraryManagement("artist", artist.id);
    db.prepare<[number]>("DELETE FROM library_artists WHERE id = ?").run(artist.id);
    removedArtistIds.push(artist.id);
  }
}

// A scan files what shared a legacy key under rows of its own. Each of those
// rows gets the shared row's favorites, monitoring, and the plays naming it,
// since a split can take more than one scan. Once no file is left on the
// shared row, the rest of its plays and its queue places move, and it goes.
export function splitLegacyKeyedLibraryRows(moves: LegacyKeyedMove[]) {
  const removed: { track: number[]; album: number[]; artist: number[] } = {
    track: [],
    album: [],
    artist: [],
  };
  db.transaction(() => {
    for (const move of moves) {
      flowPlaylistConfig.moveRefiledLibraryFileReferences({
        fromTrackId: move.fromTrackId,
        fromAlbumId: move.fromAlbumId,
        toTrackId: move.toTrackId,
        toAlbumId: move.toAlbumId,
      });
      if (move.fromAlbumId == null || move.fromAlbumId === move.toAlbumId) continue;
      db.prepare<[number, number, number, number]>(
        `DELETE FROM library_album_tracks WHERE album_id = ? AND track_id = ? AND NOT EXISTS (
           SELECT 1 FROM library_media_files WHERE album_id = ? AND track_id = ?
         )`,
      ).run(move.fromAlbumId, move.toTrackId, move.fromAlbumId, move.toTrackId);
    }
    splitLegacyTracks(moves, removed.track);
    splitLegacyAlbums(moves, removed.album);
    splitLegacyArtists(moves, removed.artist);
  }).immediate();
  for (const [kind, ids] of Object.entries(removed)) {
    for (const id of ids) removeLibrarySearchDocument(kind, id);
  }
  invalidateLibraryManagementCache();
  invalidateLibraryCache();
}
