import { db } from "../../config/db-sqlite.ts";
import type {
  LibraryAlbumsRow,
  LibraryAlbumTracksRow,
  LibraryArtistsRow,
  LibraryMediaFilesRow,
  LibraryTracksRow,
} from "../../db/rows.ts";
import {
  buildFallbackIdentityKey,
  findLibraryAlbumByArtistTitle,
  findLibraryAlbumByReleaseMbid,
  isSameLibraryName,
} from "../libraryMediaStore.ts";
import { compareSongs } from "../trackMatching/songIdentity.ts";
import type { buildMetadataRecord } from "../libraryFileScanner.ts";

type LibraryFileRecord = Pick<
  ReturnType<typeof buildMetadataRecord>,
  | "artistName"
  | "artistMbid"
  | "albumName"
  | "albumMbid"
  | "releaseGroupMbid"
  | "title"
  | "trackKey"
  | "trackMbid"
  | "releaseTrackMbid"
  | "trackNumber"
  | "discNumber"
> &
  Partial<Pick<ReturnType<typeof buildMetadataRecord>, "releaseDate">>;

type LibraryTrackLink = LibraryTracksRow &
  Pick<LibraryAlbumTracksRow, "disc_number" | "track_number">;

function findArtist(record: LibraryFileRecord) {
  if (record.artistMbid) {
    const byMbid = db
      .prepare<[string], LibraryArtistsRow>(
        "SELECT * FROM library_artists WHERE mbid = ? ORDER BY id LIMIT 1",
      )
      .get(record.artistMbid);
    if (byMbid) return byMbid;
  }
  const byKey = db
    .prepare<[string | null], LibraryArtistsRow>(
      "SELECT * FROM library_artists WHERE identity_key = ?",
    )
    .get(buildFallbackIdentityKey("artist", record.artistName));
  if (byKey && isSameLibraryName(byKey.name, record.artistName)) return byKey;
  const named = db
    .prepare<[string], LibraryArtistsRow>(
      "SELECT * FROM library_artists WHERE name = ? COLLATE NOCASE ORDER BY id LIMIT 2",
    )
    .all(record.artistName);
  return named.length === 1 ? named[0] : null;
}

function findAlbumByReleaseMbids(record: LibraryFileRecord) {
  if (record.releaseGroupMbid) {
    const byReleaseGroup =
      db
        .prepare<[string, string], LibraryAlbumsRow>(
          "SELECT * FROM library_albums WHERE release_group_mbid = ? OR identity_key = ? ORDER BY id LIMIT 1",
        )
        .get(record.releaseGroupMbid, `release-group:${record.releaseGroupMbid}`) ||
      findLibraryAlbumByReleaseMbid(record.releaseGroupMbid);
    if (byReleaseGroup) return byReleaseGroup;
  }
  if (!record.albumMbid) return null;
  return (
    findLibraryAlbumByReleaseMbid(record.albumMbid) ||
    db
      .prepare<[string, string], LibraryAlbumsRow>(
        "SELECT * FROM library_albums WHERE mbid = ? OR identity_key = ? ORDER BY id LIMIT 1",
      )
      .get(record.albumMbid, `album:${record.albumMbid}`) ||
    null
  );
}

const extractYear = (value: unknown) => /^\d{4}/.exec(String(value ?? ""))?.[0] ?? null;

function matchesRecordingCandidateAlbum(record: LibraryFileRecord, candidate: LibraryAlbumsRow) {
  const recordYear = extractYear(record.releaseDate);
  const candidateYear = extractYear(candidate.release_date);
  if (recordYear && candidateYear && recordYear !== candidateYear) return false;
  if (record.artistName === "Unknown Artist" && !record.artistMbid) return true;
  const candidateArtist = db
    .prepare<[number], LibraryArtistsRow>("SELECT * FROM library_artists WHERE id = ?")
    .get(candidate.artist_id);
  if (!candidateArtist) return false;
  return (
    (Boolean(record.artistMbid) && candidateArtist.mbid === record.artistMbid) ||
    isSameLibraryName(candidateArtist.name, record.artistName)
  );
}

function findAlbumByRecordingMbid(record: LibraryFileRecord) {
  if (
    record.releaseGroupMbid ||
    record.albumMbid ||
    record.releaseTrackMbid ||
    !record.trackMbid ||
    record.albumName !== "Unknown Album"
  ) {
    return null;
  }
  const byTrack = db
    .prepare<[string], LibraryAlbumsRow>(
      `SELECT DISTINCT album.*
       FROM library_tracks AS track
       JOIN library_album_tracks AS link ON link.track_id = track.id
       JOIN library_albums AS album ON album.id = link.album_id
       WHERE track.mbid = ?
       ORDER BY album.id
       LIMIT 2`,
    )
    .all(record.trackMbid);
  const [candidate] = byTrack;
  if (byTrack.length !== 1 || !candidate) return null;
  return matchesRecordingCandidateAlbum(record, candidate) ? candidate : null;
}

function findAlbum(record: LibraryFileRecord, artist: LibraryArtistsRow | null | undefined) {
  const byMbids = findAlbumByReleaseMbids(record);
  if (byMbids) return byMbids;
  const byRecording = findAlbumByRecordingMbid(record);
  if (byRecording) return byRecording;
  if (record.releaseGroupMbid || record.albumMbid || !artist) return null;
  return findLibraryAlbumByArtistTitle(artist.id, record.albumName, record.title);
}

function findTrack(record: LibraryFileRecord, album: Pick<LibraryAlbumsRow, "id">) {
  const tracks = db
    .prepare<[number], LibraryTrackLink>(
      `SELECT track.*, link.disc_number, link.track_number
     FROM library_album_tracks AS link
     JOIN library_tracks AS track ON track.id = link.track_id
     WHERE link.album_id = ?`,
    )
    .all(album.id);
  const byIdentity = tracks.find(
    (track) =>
      (record.trackMbid && track.mbid === record.trackMbid) ||
      track.identity_key === record.trackKey,
  );
  if (byIdentity) return byIdentity;
  const named = tracks.filter(
    (track) =>
      isSameLibraryName(track.title, record.title) &&
      (!record.trackNumber || !track.track_number || track.track_number === record.trackNumber) &&
      (!record.discNumber || !track.disc_number || track.disc_number === record.discNumber),
  );
  if (named.length) return named.length === 1 ? named[0] : null;
  // The record has no length to compare, so only a spelling difference passes.
  return (
    tracks.find(
      (track) =>
        track.track_number > 0 &&
        track.track_number === record.trackNumber &&
        (track.disc_number || 1) === (record.discNumber || 1) &&
        compareSongs(track, record) === "same",
    ) ?? null
  );
}

function loadAurralTrackPaths(trackId: number, albumId: number) {
  return db
    .prepare<[number, number], Pick<LibraryMediaFilesRow, "path">>(
      `SELECT path FROM library_media_files
       WHERE track_id = ? AND album_id = ? AND source = 'aurral' AND available = 1
       ORDER BY id`,
    )
    .all(trackId, albumId)
    .map((file) => file.path);
}

function resolveMatchedArtist(
  album: LibraryAlbumsRow | null | undefined,
  artistByRecord: LibraryArtistsRow | null | undefined,
) {
  if (!album) return artistByRecord ?? null;
  return (
    db
      .prepare<[number], LibraryArtistsRow>("SELECT * FROM library_artists WHERE id = ?")
      .get(album.artist_id) ?? null
  );
}

function resolveMatchedArtistInfo(artist: LibraryArtistsRow | null, record: LibraryFileRecord) {
  return {
    artistName: artist?.name || record.artistName,
    artistMbid: artist?.mbid || record.artistMbid || null,
  };
}

// Where a tagged file belongs in the Library: the artist and album Aurral
// already has, matched by MusicBrainz IDs first and names second.
export function matchLibraryRecord(record: LibraryFileRecord) {
  const artistByRecord = findArtist(record);
  const album = findAlbum(record, artistByRecord) ?? null;
  const artist = resolveMatchedArtist(album, artistByRecord);
  const track = album ? (findTrack(record, album) ?? null) : null;
  return {
    ...resolveMatchedArtistInfo(artist, record),
    albumName: album?.title || record.albumName,
    album,
    track,
    files: album && track ? loadAurralTrackPaths(track.id, album.id) : [],
  };
}

function trackAgreesWithRecord(
  track: {
    title: string;
    mbid: string | null;
    disc_number: number | null;
    track_number: number | null;
    album_title: string | null;
    artist_name: string | null;
  },
  record: LibraryFileRecord,
) {
  if (track.mbid && record.trackMbid && track.mbid !== record.trackMbid) return false;
  return (
    isSameLibraryName(track.artist_name, record.artistName) &&
    isSameLibraryName(track.album_title, record.albumName) &&
    isSameLibraryName(track.title, record.title) &&
    (track.track_number || 0) === (record.trackNumber || 0) &&
    (track.disc_number || 1) === (record.discNumber || 1)
  );
}

// The Library's own track for the file at this path, when its artist, album,
// title, disc, and track number agree with the record. Different names can
// share one folder name, so the path alone does not prove it is the same track.
export function findLibraryTrackAtPath(filePath: string, record: LibraryFileRecord) {
  const track = db
    .prepare<
      [string],
      Pick<LibraryTracksRow, "title" | "mbid"> & {
        disc_number: number | null;
        track_number: number | null;
        album_title: string | null;
        artist_name: string | null;
      }
    >(
      `SELECT track.title, track.mbid, link.disc_number, link.track_number,
       album.title AS album_title, artist.name AS artist_name
     FROM library_media_files AS media
     JOIN library_tracks AS track ON track.id = media.track_id
     LEFT JOIN library_album_tracks AS link ON link.track_id = media.track_id AND link.album_id = media.album_id
     LEFT JOIN library_albums AS album ON album.id = media.album_id
     LEFT JOIN library_artists AS artist ON artist.id = album.artist_id
     WHERE media.source = 'aurral' AND media.path = ? AND media.available = 1
     LIMIT 1`,
    )
    .get(filePath);
  return track && trackAgreesWithRecord(track, record) ? track : null;
}
