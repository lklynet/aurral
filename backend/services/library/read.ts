import { db } from "../../config/db-sqlite.ts";
import { selectCanonicalFile } from "../canonicalFileSelector.ts";
import { getLibraryManagementEntry } from "../libraryManagementStore.ts";
import {
  getLibraryArtistProjection,
  getLibraryForAlbumReferences,
  getLibraryForArtistReferences,
  getLibraryPage,
  type LibraryTrackFile,
} from "../libraryQueryService.ts";
import { getTrackFavoriteCounts } from "../subsonicLibraryService.ts";
import { monitoringToken } from "../monitoring.ts";
import {
  getMonitoringDefaults,
  isAlbumMonitoringExcluded,
  readArtistMonitoring,
} from "../monitoringStore.ts";
import {
  albumConflict,
  isLibraryFailure,
  parsePositiveIntId,
  type LibraryAlbumRecord,
  type LibraryArtistRecord,
  type LibraryCollection,
  type LibraryFailure,
  type LibraryTrackRecord,
} from "./shared.ts";

export type LibraryArtistProjection = NonNullable<ReturnType<typeof libraryArtistFallback>>;
export type MappedLibraryAlbum = ReturnType<typeof mapLibraryAlbum>;

const orNull = (value: string | null | undefined) => value || null;
const orFallback = (value: string | null | undefined, fallback: string) => value || fallback;

const fileQuality = (file: LibraryTrackFile | null) =>
  file?.quality?.audioFormat ?? file?.quality?.quality?.name ?? file?.quality?.format ?? null;

const queueQuality = (file: LibraryTrackFile) =>
  file.quality?.quality?.name ?? file.quality?.audioFormat ?? null;

function computeAlbumStats(album: LibraryAlbumRecord, tracks: LibraryTrackRecord[]) {
  const albumTracks = tracks.filter((track) => album.trackIds.includes(track.id));
  const availableFiles = albumTracks.flatMap((track) => {
    const file = selectCanonicalFile(track.files, album.id, album.managed);
    return file?.available ? [file] : [];
  });
  const trackCount = albumTracks.length;
  const sizeOnDisk = availableFiles.reduce(
    (total, file) => total + (file.source === "friend" ? 0 : Number(file.size || 0)),
    0,
  );
  return {
    trackCount,
    trackFileCount: availableFiles.length,
    sizeOnDisk,
    percentOfTracks: trackCount > 0 ? Math.round((availableFiles.length / trackCount) * 100) : 0,
  };
}

export function mapLibraryAlbum(
  album: LibraryAlbumRecord,
  artist: Pick<LibraryArtistRecord, "name" | "mbid"> | undefined,
  tracks: LibraryTrackRecord[] = [],
) {
  return {
    id: String(album.id),
    artistId: String(album.artistId),
    artistName: orNull(artist?.name) ?? orNull(album.albumArtist),
    artistMbid: orNull(artist?.mbid),
    mbid: orNull(album.mbid),
    releaseGroupMbid: orNull(album.releaseGroupMbid),
    albumName: album.title,
    title: album.title,
    addedAt: orNull(album.metadata?.added),
    releaseDate: orNull(album.releaseDate),
    monitored: album.monitored === true,
    managed: Boolean(album.managed),
    monitorMode: orNull(album.monitorMode),
    sources: album.sources,
    available: Boolean(album.available),
    statistics: computeAlbumStats(album, tracks),
  };
}

function trackFileFields(file: LibraryTrackFile | null) {
  const available = Boolean(file?.available);
  return {
    path: file?.path ?? null,
    hasFile: available,
    available,
    source: file?.source ?? null,
    size: Number(file?.size ?? 0),
    quality: fileQuality(file),
  };
}

const relationMonitored = (
  track: LibraryTrackRecord,
  relation: LibraryTrackRecord["albums"][number] | undefined,
) => (relation ? relation.monitored !== false : track.monitored !== false);

function mapLibraryTrack(track: LibraryTrackRecord, album: LibraryAlbumRecord | undefined) {
  const file = selectCanonicalFile(track.files, album?.id, album?.managed);
  const relation = album ? track.albums.find((entry) => entry.albumId === album.id) : undefined;
  const albumMeta = album
    ? {
        albumId: String(album.id),
        artistId: String(album.artistId),
        managed: Boolean(album.managed),
        monitorMode: orNull(album.monitorMode),
      }
    : { albumId: null, artistId: null, managed: false, monitorMode: null };
  return {
    id: String(track.id),
    ...albumMeta,
    mbid: orNull(track.mbid),
    trackName: track.title,
    title: track.title,
    length: track.metadata?.durationMs || null,
    trackNumber: relation?.trackNumber ?? 0,
    discNumber: relation?.discNumber || 1,
    monitored: relationMonitored(track, relation),
    sources: track.sources,
    addedAt: orNull(track.metadata?.added),
    ...trackFileFields(file),
  };
}

export const libraryArtistFallback = (reference: unknown) =>
  getLibraryArtistProjection({ reference })[0] ?? null;

export const libraryForArtist = (
  reference: unknown,
  { includeSharedAlbums = false } = {},
): LibraryCollection =>
  getLibraryForArtistReferences({
    source: "all",
    availableOnly: false,
    references: [reference],
    includeSharedAlbums,
  });

export const libraryForAlbum = (reference: string | number | null | undefined): LibraryCollection =>
  getLibraryForAlbumReferences({ source: "all", availableOnly: false, references: [reference] });

export function libraryAlbumsForArtist(
  reference: unknown,
  options: { includeSharedAlbums?: boolean } = {},
) {
  const library = libraryForArtist(reference, options);
  const artistsById = new Map(library.artists.map((artist) => [artist.id, artist]));
  return library.albums.map((album) =>
    mapLibraryAlbum(album, artistsById.get(album.artistId), library.tracks),
  );
}

export function libraryAlbumForReference(reference: string | number | null | undefined) {
  const library = libraryForAlbum(reference);
  const album = library.albums[0];
  if (!album) return null;
  const artist = library.artists.find((entry) => entry.id === album.artistId);
  return mapLibraryAlbum(album, artist, library.tracks);
}

export function libraryTracksForAlbum(reference: string | number | null | undefined) {
  const library = libraryForAlbum(reference);
  const album = library.albums[0];
  if (!album) return [];
  return library.tracks
    .filter((track) => track.albums.some((entry) => entry.albumId === album.id))
    .map((track) => mapLibraryTrack(track, album));
}

export const getTracks = (albumId: string | number) =>
  albumId && albumId !== "undefined" ? libraryTracksForAlbum(albumId) : [];

const artistCountStmt = db.prepare<[], number>("SELECT COUNT(*) FROM library_artists").pluck();

export const getCachedArtistCount = () => Number(artistCountStmt.get() ?? 0);

const trackPlaylistUsage = db.prepare<
  [number, string],
  { playlists: number; otherPlaylists: number; identity_key: string }
>(`
  SELECT t.identity_key, count(DISTINCT p.id) AS playlists,
         count(DISTINCT p.id) FILTER (WHERE p.owner_user_id != ?) AS otherPlaylists
  FROM library_tracks t
  LEFT JOIN playlist_tracks pt ON pt.library_track_id = t.id
  LEFT JOIN playlists p ON p.id = pt.playlist_id
  WHERE t.id = ?
  GROUP BY t.id
`);

export function getTrackUsage(trackId: string, userId: number) {
  const track = trackPlaylistUsage.get(userId, trackId);
  if (!track) return null;
  const { identity_key, ...playlists } = track;
  return { ...playlists, ...getTrackFavoriteCounts(identity_key, userId) };
}

export function resolveManagedAlbum(albumId: unknown):
  | {
      album: LibraryAlbumRecord;
      artist: LibraryArtistRecord | undefined;
      library: LibraryCollection;
      mappedAlbum: MappedLibraryAlbum;
    }
  | LibraryFailure {
  const parsed = parsePositiveIntId(albumId, "Album ID");
  if (isLibraryFailure(parsed)) return parsed;
  const library = libraryForAlbum(parsed.id);
  const album = library.albums.find((entry) => entry.id === parsed.id);
  if (!album) return { error: "Album was not found in the library", statusCode: 404 };
  const artist = library.artists.find((entry) => entry.id === album.artistId);
  const mappedAlbum = mapLibraryAlbum(album, artist, library.tracks);
  return mappedAlbum.managed
    ? { album, artist, library, mappedAlbum }
    : albumConflict("Aurral does not manage this album");
}

export const albumWantsExpandedEdition = (albumMbid: string) =>
  libraryForAlbum(albumMbid).albums[0]?.metadata?.edition === "expanded";

export function albumEditionForArtist(artist: { id: string | number } | null) {
  const effective = artist ? readArtistMonitoring(Number(artist.id)) : null;
  return (effective?.rules || getMonitoringDefaults().rules).edition;
}

export function canAcquireMonitoredAlbum(
  artistMbid: string | null | undefined,
  albumMbid: string | null | undefined,
  expectedToken: string | null = null,
) {
  const artist = libraryArtistFallback(artistMbid);
  const effective = artist ? readArtistMonitoring(Number(artist.id)) : null;
  if (!effective) return false;
  if (expectedToken && monitoringToken(effective) !== expectedToken) return false;
  if (isAlbumMonitoringExcluded(albumMbid)) return false;
  const album = libraryAlbumForReference(albumMbid);
  const albumState = album ? getLibraryManagementEntry("album", Number(album.id)) : null;
  return albumState?.monitorMode !== "unmonitored";
}

function buildQueueEntry(
  album: LibraryAlbumRecord,
  artist: Pick<LibraryArtistRecord, "id" | "name"> | undefined,
  track: LibraryTrackRecord,
) {
  const file = selectCanonicalFile(track.files, album.id, album.managed);
  if (!file?.available) return null;
  const relation = track.albums.find((entry) => entry.albumId === album.id);
  const artistName = orNull(track.artistName) ?? orFallback(artist?.name, "Unknown Artist");
  return {
    id: `lib-${album.artistId}-${album.id}-${track.id}`,
    title: orFallback(track.title, "Unknown Track"),
    artist: artistName,
    album: orFallback(album.title, "Unknown Album"),
    streamPath: `/library/stream/${encodeURIComponent(album.id)}/${encodeURIComponent(track.id)}`,
    streamFormat: orNull(file.format),
    quality: queueQuality(file),
    trackNumber: relation?.trackNumber ?? 0,
  };
}

export function buildPlaybackQueueFromLibrary({
  artists = [],
  albums = [],
  tracks = [],
}: {
  artists?: Pick<LibraryArtistRecord, "id" | "name">[];
  albums?: LibraryAlbumRecord[];
  tracks?: LibraryTrackRecord[];
} = {}) {
  const artistsById = new Map(artists.map((artist) => [artist.id, artist]));
  const tracksById = new Map(tracks.map((track) => [track.id, track]));
  const queue = albums.flatMap((album) => {
    const artist = artistsById.get(album.artistId);
    return album.trackIds.flatMap((trackId) => {
      const track = tracksById.get(trackId);
      const entry = track ? buildQueueEntry(album, artist, track) : null;
      return entry ? [entry] : [];
    });
  });

  return queue.sort(
    (left, right) =>
      left.artist.localeCompare(right.artist) ||
      left.album.localeCompare(right.album) ||
      left.trackNumber - right.trackNumber,
  );
}

export const getPlaybackQueue = async ({ page = 1, pageSize = 100 } = {}) =>
  buildPlaybackQueueFromLibrary(
    getLibraryPage({ source: "all", availableOnly: true, kind: "tracks", page, pageSize }),
  );
