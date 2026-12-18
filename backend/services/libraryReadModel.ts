import {
  getLibraryForAlbumReferences,
  getLibraryForArtists,
  getLibraryTrackPath,
  type LibraryTrackFile,
} from "./libraryQueryService.ts";
import { getManagementMap } from "./libraryManagementStore.ts";
import { selectCanonicalFile } from "./canonicalFileSelector.ts";
import type { LibraryMetadata } from "./libraryMetadata.ts";
import { isAlbumMonitored } from "./albumOwnership.ts";

type ManagementByEntityId = ReturnType<typeof getManagementMap>;

type LibraryArtistRecord = {
  id: number;
  identityKey: string;
  mbid: string | null;
  name: string;
  sortName: string | null;
  metadata: LibraryMetadata | null;
  source?: string | null;
  sources?: string[];
  available: boolean;
  albumCount?: number;
  trackCount?: number;
  sizeOnDisk?: number;
};

type LibraryAlbumRecord = {
  id: number;
  identityKey: string;
  mbid: string | null;
  releaseGroupMbid: string | null;
  artistId: number;
  title: string;
  albumArtist: string | null;
  releaseDate: string | null;
  metadata: LibraryMetadata | null;
  managed?: boolean;
  source?: string | null;
  trackIds: number[];
  sources: string[];
  available: boolean;
};

type LibraryTrackRecord = {
  id: number;
  identityKey: string;
  mbid: string | null;
  title: string;
  artistName: string | null;
  artistMbid?: string | null;
  artistMbids?: string[];
  libraryArtistId?: number | null;
  metadata: LibraryMetadata | null;
  monitored: boolean;
  albums: { albumId: number; discNumber: number; trackNumber: number; monitored?: boolean }[];
  files: LibraryTrackFile[];
  sources: string[];
  available: boolean;
};

type LibraryReadInput = {
  artists: LibraryArtistRecord[];
  albums: LibraryAlbumRecord[];
  tracks: LibraryTrackRecord[];
};

type ReadArtist = ReturnType<typeof buildArtist>;
type ReadAlbum = ReturnType<typeof buildAlbum>;
type ReadTrack = ReturnType<typeof buildTrack>;

const singleSource = (source: string | null | undefined, sources: string[] | undefined) =>
  source || (sources?.length === 1 ? sources[0] : null);

const albumFiles = (track: LibraryTrackRecord, albumId: number) =>
  track.files.filter((file) => file.albumId == null || file.albumId === albumId);

const recordMatches = (record: ReadArtist, reference: unknown) => {
  const value = String(reference ?? "").trim();
  if (!value) return false;
  return [record.id, record.mbid, record.identityKey].some(
    (candidate) => String(candidate ?? "").trim() === value,
  );
};

const artistStatistics = (artist: LibraryArtistRecord, artistAlbums: ReadAlbum[]) => {
  if (artist.albumCount !== undefined) {
    return {
      albumCount: Number(artist.albumCount || 0),
      trackCount: Number(artist.trackCount || 0),
      sizeOnDisk: Number(artist.sizeOnDisk || 0),
    };
  }
  return {
    albumCount: artistAlbums.length,
    trackCount: artistAlbums.reduce((count, album) => count + album.trackIds.length, 0),
    sizeOnDisk: artistAlbums.reduce((total, album) => total + album.statistics.sizeOnDisk, 0),
  };
};

const buildArtist = (
  artist: LibraryArtistRecord,
  albumsByArtistId: Map<number, ReadAlbum[]>,
  managementByArtistId: ManagementByEntityId = new Map(),
) => {
  const artistAlbums = albumsByArtistId.get(artist.id) ?? [];
  const management = managementByArtistId.get(Number(artist.id)) ?? null;
  return {
    id: artist.id,
    identityKey: artist.identityKey,
    source: singleSource(artist.source, artist.sources),
    managed: Boolean(management),
    monitorMode: management?.monitorMode ?? null,
    mbid: artist.mbid,
    artistName: artist.name,
    name: artist.name,
    sortName: artist.sortName,
    addedAt: null,
    monitored: Boolean(artist.metadata?.monitored),
    statistics: artistStatistics(artist, artistAlbums),
    sources: artist.sources,
    available: artist.available,
  };
};

const albumStatistics = (album: LibraryAlbumRecord, albumTracks: LibraryTrackRecord[]) => {
  const sizeOnDisk = albumTracks.reduce((total, track) => {
    const file = selectCanonicalFile(track.files, album.id, album.managed);
    return total + (file?.available && file.source !== "friend" ? Number(file.size || 0) : 0);
  }, 0);
  const trackFileCount = albumTracks.filter((track) =>
    albumFiles(track, album.id).some((file) => file.available),
  ).length;
  return {
    trackCount: albumTracks.length,
    trackFileCount,
    sizeOnDisk,
    percentOfTracks: albumTracks.length > 0 && trackFileCount === albumTracks.length ? 100 : 0,
  };
};

const isTrackListComplete = (
  album: LibraryAlbumRecord,
  management: ManagementByEntityId extends Map<number, infer V> ? V | null : never,
) =>
  !management ||
  album.metadata?.trackListComplete === true ||
  Boolean(album.metadata?.trackList?.release);

const buildAlbum = (
  album: LibraryAlbumRecord,
  artistsById: Map<number, LibraryArtistRecord>,
  tracksById: Map<number, LibraryTrackRecord>,
  managementByAlbumId: ManagementByEntityId = new Map(),
) => {
  const artist = artistsById.get(album.artistId);
  const albumTracks = album.trackIds
    .map((trackId) => tracksById.get(trackId))
    .filter((track): track is LibraryTrackRecord => Boolean(track));
  const management = managementByAlbumId.get(Number(album.id)) ?? null;
  return {
    id: album.id,
    identityKey: album.identityKey,
    source: singleSource(album.source, album.sources),
    managed: Boolean(management),
    monitorMode: management?.monitorMode ?? null,
    artistId: album.artistId,
    artistMbid: artist?.mbid || null,
    artistName: artist?.name || album.albumArtist,
    mbid: album.mbid,
    releaseGroupMbid: album.releaseGroupMbid || null,
    albumName: album.title,
    title: album.title,
    releaseDate: album.releaseDate,
    addedAt: null,
    monitored: isAlbumMonitored(album.metadata, management),
    trackListComplete: isTrackListComplete(album, management),
    statistics: albumStatistics(album, albumTracks),
    trackIds: [...album.trackIds],
    sources: album.sources,
    available: album.available,
  };
};

const trackFileFields = (file: LibraryTrackFile | null) => {
  if (!file) {
    return {
      durationMs: null,
      path: null,
      hasFile: false,
      available: false,
      size: 0,
      quality: null,
      streamFormat: null,
      source: null,
    };
  }
  const available = Boolean(file.available);
  return {
    durationMs: file.durationMs ?? null,
    path: file.path || null,
    hasFile: available,
    available,
    size: Number(file.size || 0),
    quality: file.quality || null,
    streamFormat: file.format || null,
    source: file.source || null,
    ...(file.friendLibraryId && { friendLibraryId: file.friendLibraryId }),
  };
};

const buildTrack = (track: LibraryTrackRecord, album: ReadAlbum) => {
  const file: LibraryTrackFile | null = selectCanonicalFile(track.files, album.id, album.managed);
  const relation = track.albums.find((entry) => entry.albumId === album.id);
  return {
    id: track.id,
    albumId: album.id,
    artistId: album.artistId,
    mbid: track.mbid,
    trackName: track.title,
    title: track.title,
    artistName: track.artistName || null,
    artistMbid: track.artistMbid ?? null,
    ...(track.artistMbids?.length && { artistMbids: track.artistMbids }),
    libraryArtistId: track.libraryArtistId ?? null,
    trackNumber: relation?.trackNumber || 0,
    discNumber: relation?.discNumber || 0,
    addedAt: null,
    managed: Boolean(album.managed),
    monitorMode: album.monitorMode ?? null,
    monitored: relation ? relation.monitored !== false : track.monitored !== false,
    sources: track.sources,
    ...trackFileFields(file),
  };
};

export function buildLibraryReadModel(library: LibraryReadInput) {
  const { artists, albums, tracks } = library;
  const artistsById = new Map(artists.map((artist) => [artist.id, artist]));
  const tracksById = new Map(tracks.map((track) => [track.id, track]));
  const management = {
    artist: getManagementMap("artist"),
    album: getManagementMap("album"),
  };
  const readAlbums = albums.map((album) =>
    buildAlbum(album, artistsById, tracksById, management.album),
  );
  const albumsByArtistId = new Map<number, ReadAlbum[]>();
  for (const album of readAlbums) {
    const artistAlbums = albumsByArtistId.get(album.artistId) ?? [];
    artistAlbums.push(album);
    albumsByArtistId.set(album.artistId, artistAlbums);
  }
  const readArtists = artists.map((artist) =>
    buildArtist(artist, albumsByArtistId, management.artist),
  );
  const readTracks = readAlbums.flatMap((album) =>
    album.trackIds
      .map((trackId) => tracksById.get(trackId))
      .filter((track): track is LibraryTrackRecord => Boolean(track))
      .map((track) => buildTrack(track, album)),
  );
  return { artists: readArtists, albums: readAlbums, tracks: readTracks };
}

export function getLibraryReadModelForArtists({
  source = "all",
  availableOnly = true,
  mbids = [],
  includeSharedAlbums = false,
}: {
  source?: unknown;
  availableOnly?: boolean;
  mbids?: string[];
  includeSharedAlbums?: boolean;
} = {}) {
  return buildLibraryReadModel(
    getLibraryForArtists({ source, availableOnly, mbids, includeSharedAlbums }),
  );
}

export function getLibraryReadModelForAlbumReferences({
  source = "all",
  availableOnly = true,
  references = [],
}: { source?: unknown; availableOnly?: boolean; references?: unknown[] } = {}) {
  return buildLibraryReadModel(getLibraryForAlbumReferences({ source, availableOnly, references }));
}

export function resolveLibraryTrackPath(albumReference: string, trackReference: string) {
  return getLibraryTrackPath(albumReference, trackReference);
}

export function findLibraryArtist(artists: ReadArtist[], reference: unknown) {
  return artists.find((artist) => recordMatches(artist, reference)) || null;
}

export function findLibraryTracksForAlbum(tracks: ReadTrack[], reference: unknown) {
  return tracks.filter((track) => String(track.albumId) === String(reference));
}
