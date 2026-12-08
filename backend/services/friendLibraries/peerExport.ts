import { createHash } from "node:crypto";
import { db, getLibraryExportRevision } from "../../config/db-sqlite.ts";
import type {
  LibraryAlbumsRow,
  LibraryArtistsRow,
  LibraryMediaFilesRow,
  LibraryTracksRow,
} from "../../db/rows.ts";

export type PeerManifestArtist = {
  id: number;
  mbid: string | null;
  name: string;
  sortName: string | null;
};

export type PeerManifestAlbum = {
  id: number;
  artistId: number;
  mbid: string | null;
  releaseGroupMbid: string | null;
  title: string;
  albumArtist: string | null;
  releaseDate: string | null;
};

export type PeerManifestTrack = {
  id: number;
  albumId: number;
  mbid: string | null;
  title: string;
  artistName: string | null;
  artistMbid?: string | null;
  artistMbids?: string[];
  artistTag: string | null;
  discNumber: number;
  trackNumber: number;
  format: string | null;
  size: number;
  durationMs: number | null;
  mtimeMs: number | null;
};

export type PeerLibraryManifest = {
  revision: number;
  artists: PeerManifestArtist[];
  albums: PeerManifestAlbum[];
  tracks: PeerManifestTrack[];
};

function hashManifestContent(
  artists: PeerManifestArtist[],
  albums: PeerManifestAlbum[],
  tracks: PeerManifestTrack[],
) {
  const digest = createHash("sha256").update(JSON.stringify({ artists, albums, tracks })).digest();
  return digest.readUIntBE(0, 6) || 1;
}

type ExportTrackRow = {
  artist_id: LibraryArtistsRow["id"];
  artist_mbid: LibraryArtistsRow["mbid"];
  artist_name: LibraryArtistsRow["name"];
  artist_sort_name: LibraryArtistsRow["sort_name"];
  album_id: LibraryAlbumsRow["id"];
  album_mbid: LibraryAlbumsRow["mbid"];
  album_release_group_mbid: LibraryAlbumsRow["release_group_mbid"];
  album_title: LibraryAlbumsRow["title"];
  album_artist: LibraryAlbumsRow["album_artist"];
  album_release_date: LibraryAlbumsRow["release_date"];
  track_id: LibraryTracksRow["id"];
  track_mbid: LibraryTracksRow["mbid"];
  track_title: LibraryTracksRow["title"];
  track_artist_name: LibraryTracksRow["artist_name"];
  track_artist_mbid: LibraryTracksRow["artist_mbid"];
  track_artist_mbids_json: LibraryTracksRow["artist_mbids_json"];
  disc_number: number;
  track_number: number;
  media_source: LibraryMediaFilesRow["source"];
  media_path: LibraryMediaFilesRow["path"];
  media_format: LibraryMediaFilesRow["format"];
  media_size: LibraryMediaFilesRow["size"];
  media_duration_ms: LibraryMediaFilesRow["duration_ms"];
  media_mtime_ms: LibraryMediaFilesRow["mtime_ms"];
  media_artist_tag: LibraryMediaFilesRow["artist_tag"];
};

const exportRowsStmt = db.prepare<[], ExportTrackRow>(`
  SELECT
    artist.id AS artist_id,
    artist.mbid AS artist_mbid,
    artist.name AS artist_name,
    artist.sort_name AS artist_sort_name,
    album.id AS album_id,
    album.mbid AS album_mbid,
    album.release_group_mbid AS album_release_group_mbid,
    album.title AS album_title,
    album.album_artist AS album_artist,
    album.release_date AS album_release_date,
    track.id AS track_id,
    track.mbid AS track_mbid,
    track.title AS track_title,
    track.artist_name AS track_artist_name,
    track.artist_mbid AS track_artist_mbid,
    track.artist_mbids_json AS track_artist_mbids_json,
    album_track.disc_number,
    album_track.track_number,
    media.source AS media_source,
    media.path AS media_path,
    media.format AS media_format,
    media.size AS media_size,
    media.duration_ms AS media_duration_ms,
    media.mtime_ms AS media_mtime_ms,
    media.artist_tag AS media_artist_tag
  FROM library_media_files AS media
  JOIN library_tracks AS track ON track.id = media.track_id
  JOIN library_album_tracks AS album_track
    ON album_track.track_id = track.id
    AND (
      media.album_id = album_track.album_id
      OR (
        media.album_id IS NULL
        AND NOT EXISTS (
          SELECT 1
          FROM library_media_files AS friend_media
          WHERE friend_media.album_id = album_track.album_id
            AND friend_media.source = 'friend'
        )
      )
    )
  JOIN library_albums AS album ON album.id = album_track.album_id
  JOIN library_artists AS artist ON artist.id = album.artist_id
  WHERE media.source IN ('aurral', 'readonly')
    AND media.available = 1
  ORDER BY
    album.id,
    album_track.disc_number,
    album_track.track_number,
    track.id,
    CASE WHEN media.album_id = album.id THEN 0 ELSE 1 END,
    CASE WHEN media.source = 'aurral' THEN 0 ELSE 1 END,
    media.path
`);

let cachedManifest: {
  exportRevision: number;
  manifest: PeerLibraryManifest;
} | null = null;

function parseTrackArtistMbids(raw: string | null) {
  if (!raw) return undefined;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return undefined;
    const ids = parsed.filter((entry): entry is string => typeof entry === "string");
    return ids.length ? ids : undefined;
  } catch {
    return undefined;
  }
}

export function buildPeerLibraryManifest(): PeerLibraryManifest {
  const exportRevision = getLibraryExportRevision();
  if (cachedManifest && cachedManifest.exportRevision === exportRevision) {
    return cachedManifest.manifest;
  }
  const artists = new Map<number, PeerManifestArtist>();
  const albums = new Map<number, PeerManifestAlbum>();
  const tracks: PeerManifestTrack[] = [];
  const seenAlbumTracks = new Set<string>();

  for (const row of exportRowsStmt.all()) {
    const key = `${row.album_id}:${row.track_id}`;
    if (seenAlbumTracks.has(key)) continue;
    seenAlbumTracks.add(key);

    if (!artists.has(row.artist_id)) {
      artists.set(row.artist_id, {
        id: row.artist_id,
        mbid: row.artist_mbid,
        name: row.artist_name,
        sortName: row.artist_sort_name,
      });
    }
    if (!albums.has(row.album_id)) {
      albums.set(row.album_id, {
        id: row.album_id,
        artistId: row.artist_id,
        mbid: row.album_mbid,
        releaseGroupMbid: row.album_release_group_mbid,
        title: row.album_title,
        albumArtist: row.album_artist,
        releaseDate: row.album_release_date,
      });
    }
    const trackArtistMbids = parseTrackArtistMbids(row.track_artist_mbids_json);
    tracks.push({
      id: row.track_id,
      albumId: row.album_id,
      mbid: row.track_mbid,
      title: row.track_title,
      artistName: row.track_artist_name,
      ...(row.track_artist_mbid && { artistMbid: row.track_artist_mbid }),
      ...(trackArtistMbids && { artistMbids: trackArtistMbids }),
      artistTag: row.media_artist_tag,
      discNumber: row.disc_number,
      trackNumber: row.track_number,
      format: row.media_format,
      size: row.media_size,
      durationMs: row.media_duration_ms,
      mtimeMs: row.media_mtime_ms,
    });
  }

  const artistList = [...artists.values()];
  const albumList = [...albums.values()];
  const manifest: PeerLibraryManifest = {
    revision: hashManifestContent(artistList, albumList, tracks),
    artists: artistList,
    albums: albumList,
    tracks,
  };
  cachedManifest = { exportRevision, manifest };
  return manifest;
}

const resolvePeerFileStmt = db.prepare<
  [number, number, number],
  Pick<LibraryMediaFilesRow, "path" | "format">
>(`
  SELECT media.path, media.format
  FROM library_media_files AS media
  WHERE media.track_id = ?
    AND (media.album_id = ? OR media.album_id IS NULL)
    AND media.source IN ('aurral', 'readonly')
    AND media.available = 1
  ORDER BY
    CASE WHEN media.album_id = ? THEN 0 ELSE 1 END,
    CASE WHEN media.source = 'aurral' THEN 0 ELSE 1 END,
    media.path
  LIMIT 1
`);

export function resolvePeerStreamFile(albumId: number, trackId: number) {
  if (!Number.isSafeInteger(albumId) || albumId <= 0) return null;
  if (!Number.isSafeInteger(trackId) || trackId <= 0) return null;
  return resolvePeerFileStmt.get(trackId, albumId, albumId) ?? null;
}

const hasLocalAlbumStmt = db
  .prepare<[number], number>(
    `SELECT 1 FROM library_album_tracks AS album_track
     JOIN library_media_files AS media
       ON media.track_id = album_track.track_id
       AND (media.album_id = album_track.album_id OR media.album_id IS NULL)
     WHERE album_track.album_id = ?
       AND media.source IN ('aurral', 'readonly')
       AND media.available = 1
     LIMIT 1`,
  )
  .pluck();

export function hasPeerLocalAlbum(albumId: number) {
  if (!Number.isSafeInteger(albumId) || albumId <= 0) return false;
  return Boolean(hasLocalAlbumStmt.get(albumId));
}
