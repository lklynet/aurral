import { resolveTrackPerformer } from "../../lib/artistCredit.ts";
import { creditNamesArtist } from "../../lib/artistCreditMatch.ts";
import { UUID_REGEX } from "../../lib/uuid.ts";
import { db } from "../config/db-sqlite.ts";
import { selectCanonicalFile } from "./canonicalFileSelector.ts";
import { buildCustomArtworkUrl, getCustomArtworkMap } from "./customArtworkService.ts";
import { buildLibraryArtworkUrl, getLibraryArtworkVersions } from "./libraryArtwork.ts";
import {
  getLibraryForArtistReferences,
  getLibraryForPerformerTracks,
  getLibraryForTrackIds,
} from "./libraryQueryService.ts";
import { findAlbumForTrack, resolveLibraryTracks } from "./libraryTrackLookup.ts";
import type { PlaylistTrackInput } from "./playlists/playlistTracks.ts";
import { buildPublicLibrary } from "./publicLibrary.ts";

type QueueTrackRecord = {
  id: number;
  title: string | null;
  artistName: string | null;
  trackArtistMbid?: string | null;
  trackArtistMbids?: string[] | null;
  trackLibraryArtistId?: number | null;
  mbid: string | null;
  albumId: number;
  albumTitle: string | null;
  albumMbid: string | null;
  albumReleaseGroupMbid: string | null;
  artistId?: number | null;
  artistMbid?: string | null;
  ownerArtistName?: string | null;
  streamFormat?: string | null;
  quality?: { quality?: { name?: string | null } | null; audioFormat?: string | null } | null;
  durationMs?: number | null;
  lufs?: number | null;
  trackArtworkUrl: string | null;
  albumCoverUrl: string | null;
};

const text = (value: unknown) => String(value ?? "").trim();
const lower = (value: unknown) => text(value).toLocaleLowerCase();

function resolveQueuePerformer(record: QueueTrackRecord) {
  const performer = resolveTrackPerformer(
    { artistName: record.artistName, artistMbid: record.trackArtistMbid },
    { artistName: record.ownerArtistName, artistMbid: record.artistMbid },
  );
  const albumMbid = lower(record.artistMbid);
  const creditName = text(record.artistName);
  const ownsAlbumMbid = Boolean(albumMbid) && lower(performer.mbid) === albumMbid;
  if (!ownsAlbumMbid || !creditName || creditNamesArtist(creditName, record.ownerArtistName)) {
    return performer;
  }
  const ownMbid =
    (record.trackArtistMbids ?? []).map(text).find((mbid) => mbid && lower(mbid) !== albumMbid) ??
    null;
  return { ...performer, mbid: ownMbid, inheritedAlbumArtist: false };
}

function resolveQueueLibraryArtistId(
  record: QueueTrackRecord,
  performer: { mbid: string | null; inheritedAlbumArtist: boolean },
): number | null {
  if (performer.inheritedAlbumArtist) return record.artistId ?? null;
  if (!performer.mbid) return null;
  if (lower(performer.mbid) === lower(record.trackArtistMbid)) {
    return record.trackLibraryArtistId ?? null;
  }
  return lower(performer.mbid) === lower(record.artistMbid) ? (record.artistId ?? null) : null;
}

const firstTruthy = (...values: (string | null | undefined)[]) =>
  values.find((value) => Boolean(value)) ?? null;

const orNull = <T>(value: T | null | undefined) => value ?? null;

export function buildQueueTrack(record: QueueTrackRecord) {
  const performer = resolveQueuePerformer(record);
  const artistMbids = record.trackArtistMbids?.length ? record.trackArtistMbids : undefined;
  return {
    id: String(record.id),
    title: firstTruthy(record.title) ?? "Unknown Track",
    artist: firstTruthy(record.artistName, record.ownerArtistName) ?? "Unknown Artist",
    album: firstTruthy(record.albumTitle) ?? "Unknown Album",
    streamPath: `/library/stream/${encodeURIComponent(record.albumId)}/${encodeURIComponent(record.id)}`,
    streamFormat: firstTruthy(record.streamFormat),
    quality: firstTruthy(record.quality?.quality?.name, record.quality?.audioFormat),
    durationMs: orNull(record.durationMs),
    ...(record.lufs != null && { lufs: record.lufs }),
    artistMbid: performer.mbid,
    ...(artistMbids && { artistMbids }),
    albumMbid: firstTruthy(record.albumReleaseGroupMbid, record.albumMbid),
    trackMbid: orNull(record.mbid),
    libraryTrackId: record.id,
    libraryAlbumId: record.albumId,
    libraryArtistId: resolveQueueLibraryArtistId(record, performer),
    artworkUrl: firstTruthy(record.trackArtworkUrl, record.albumCoverUrl),
    artworkSource: record.trackArtworkUrl ? ("track" as const) : ("album" as const),
  };
}

type PublicLibrary = ReturnType<typeof buildPublicLibrary>;
type PublicArtist = PublicLibrary["artists"][number];
type PublicAlbum = PublicLibrary["albums"][number];
type PublicTrack = PublicLibrary["tracks"][number];

function selectPlayableQueueTrack(
  track: PublicTrack | undefined,
  albums: Map<number, PublicAlbum>,
  preferredAlbum?: number | null,
) {
  if (!track) return null;
  const copies = preferredAlbum
    ? track.albums.toSorted(
        (a, b) => Number(b.albumId === preferredAlbum) - Number(a.albumId === preferredAlbum),
      )
    : track.albums;
  for (const { albumId } of copies) {
    const album = albums.get(albumId);
    const file = album && selectCanonicalFile(track.files, album.id, Boolean(album.managed));
    if (album && file?.available) return { album, file };
  }
  return null;
}

function buildQueueTrackFromLibraryEntry(
  track: PublicTrack,
  album: PublicAlbum,
  file: NonNullable<ReturnType<typeof selectCanonicalFile>>,
  artist: PublicArtist | undefined,
) {
  return buildQueueTrack({
    id: track.id,
    title: track.title,
    artistName: track.artistName,
    trackArtistMbid: orNull(track.artistMbid),
    trackArtistMbids: orNull(track.artistMbids),
    trackLibraryArtistId: orNull(track.libraryArtistId),
    mbid: track.mbid,
    albumId: album.id,
    albumTitle: album.title,
    albumMbid: album.mbid,
    albumReleaseGroupMbid: album.releaseGroupMbid,
    artistId: orNull(artist?.id),
    artistMbid: orNull(artist?.mbid),
    ownerArtistName: orNull(artist?.name),
    streamFormat: firstTruthy(file.format),
    quality: orNull(file.quality),
    durationMs: orNull(file.durationMs),
    lufs: file.lufs,
    trackArtworkUrl: "artworkUrl" in track ? track.artworkUrl : null,
    albumCoverUrl: album.coverUrl,
  });
}

export function queueTrackLookup(trackIds: number[], source?: "local") {
  const library = buildPublicLibrary(
    getLibraryForTrackIds({ ids: trackIds, availableOnly: true, source }),
  );
  const artists = new Map(library.artists.map((artist) => [artist.id, artist]));
  const albums = new Map(library.albums.map((album) => [album.id, album]));
  const tracks = new Map(library.tracks.map((track) => [track.id, track]));
  return (
    trackId: number,
    preferredAlbum?: number | null,
    fileId?: number,
    matchedFileId?: number | null,
  ) => {
    const original = tracks.get(trackId);
    const track =
      original && matchedFileId
        ? { ...original, files: original.files.filter((file) => file.id === matchedFileId) }
        : original;
    const match = selectPlayableQueueTrack(track, albums, preferredAlbum);
    if (!track || !match || (fileId !== undefined && fileId !== match.file.id)) return null;
    return buildQueueTrackFromLibraryEntry(
      track,
      match.album,
      match.file,
      artists.get(match.album.artistId),
    );
  };
}

export function toQueueTracks(trackIds: number[], fileIds?: Map<number, number>) {
  const lookup = queueTrackLookup(trackIds);
  return trackIds.flatMap((trackId) => {
    const fileId = fileIds?.get(trackId);
    if (fileIds && fileId === undefined) return [];
    const track = lookup(trackId, null, fileId);
    return track ? [track] : [];
  });
}

type ArtistAppearsOnTrack = ReturnType<typeof buildQueueTrack> & {
  albumArtist: string | null;
};

type ScopedPerformerLibrary = ReturnType<typeof getLibraryForPerformerTracks>;
type ScopedPerformerAlbum = ScopedPerformerLibrary["albums"][number];
type ScopedPerformerArtist = ScopedPerformerLibrary["artists"][number];

function isExternalAppearanceAlbum(
  album: ScopedPerformerAlbum,
  ownerArtist: ScopedPerformerArtist | undefined,
  {
    artistId,
    normalizedMbid,
    excludeAlbumIds,
  }: {
    artistId: number | null;
    normalizedMbid: string;
    excludeAlbumIds: ReadonlySet<number> | null;
  },
) {
  if (excludeAlbumIds?.has(album.id)) return false;
  if (artistId != null && album.artistId === artistId) return false;
  if (!normalizedMbid) return true;
  if (lower(ownerArtist?.mbid) === normalizedMbid) return false;
  return !album.creditedArtistMbids?.some((id) => lower(id) === normalizedMbid);
}

export function getArtistAppearsOnTracks({
  artistId = null,
  mbid = null,
  name = null,
  revision,
  excludeAlbumIds = null,
}: {
  artistId?: number | null;
  mbid?: string | null;
  name?: string | null;
  revision?: number;
  excludeAlbumIds?: ReadonlySet<number> | null;
}): ArtistAppearsOnTrack[] {
  const { artists, albums, tracks } = getLibraryForPerformerTracks({
    artistId,
    mbid,
    name,
    revision,
    source: "all",
    availableOnly: true,
  });
  if (!tracks.length) return [];
  const filter = { artistId, normalizedMbid: lower(mbid), excludeAlbumIds };
  const artistsById = new Map(artists.map((artist) => [artist.id, artist]));
  const albumsById = new Map(albums.map((album) => [album.id, album]));
  const candidates = tracks.flatMap((track) =>
    track.albums.flatMap(({ albumId }) => {
      const album = albumsById.get(albumId);
      if (!album) return [];
      const ownerArtist = artistsById.get(album.artistId);
      if (!isExternalAppearanceAlbum(album, ownerArtist, filter)) return [];
      const file = selectCanonicalFile(track.files, album.id, Boolean(album.managed));
      return file?.available ? [{ track, album, ownerArtist, file }] : [];
    }),
  );
  if (!candidates.length) return [];
  const albumIds = [...new Set(candidates.map(({ album }) => album.id))];
  const trackIds = [...new Set(candidates.map(({ track }) => track.id))];
  const albumVersions = getLibraryArtworkVersions("album", albumIds);
  const customAlbumArtwork = getCustomArtworkMap("album", albumIds);
  const customTrackArtwork = getCustomArtworkMap("track", trackIds);
  return candidates
    .map(({ track, album, ownerArtist, file }) => {
      const customTrack = customTrackArtwork.get(String(track.id));
      const customAlbum = customAlbumArtwork.get(String(album.id));
      const albumCoverUrl = customAlbum
        ? buildCustomArtworkUrl("album", album.id, customAlbum)
        : buildLibraryArtworkUrl("album", album.id, albumVersions.get(String(album.id)));
      return {
        ...buildQueueTrack({
          id: track.id,
          title: track.title,
          artistName: track.artistName,
          trackArtistMbid: orNull(track.artistMbid),
          trackArtistMbids: orNull(track.artistMbids),
          trackLibraryArtistId: orNull(track.libraryArtistId),
          mbid: track.mbid,
          albumId: album.id,
          albumTitle: album.title,
          albumMbid: album.mbid,
          albumReleaseGroupMbid: album.releaseGroupMbid,
          artistId: orNull(ownerArtist?.id),
          artistMbid: orNull(ownerArtist?.mbid),
          ownerArtistName: orNull(ownerArtist?.name ?? album.albumArtist),
          streamFormat: firstTruthy(file.format),
          quality: orNull(file.quality),
          durationMs: orNull(file.durationMs),
          lufs: file.lufs,
          trackArtworkUrl: customTrack
            ? buildCustomArtworkUrl("track", track.id, customTrack)
            : null,
          albumCoverUrl,
        }),
        albumArtist: firstTruthy(ownerArtist?.name, album.albumArtist),
      };
    })
    .sort(
      (left, right) =>
        left.title.localeCompare(right.title) ||
        left.album.localeCompare(right.album) ||
        left.libraryAlbumId - right.libraryAlbumId ||
        left.libraryTrackId - right.libraryTrackId,
    );
}

export function artistQueueTracks(reference: string) {
  const { artists, albums, tracks } = getLibraryForArtistReferences({
    references: [reference],
    source: "all",
    availableOnly: true,
  });
  const tracksById = new Map(tracks.map((track) => [track.id, track]));
  const trackIds = albums
    .toSorted(
      (left, right) =>
        (left.releaseDate ?? "").localeCompare(right.releaseDate ?? "") ||
        left.title.localeCompare(right.title),
    )
    .flatMap((album) =>
      album.trackIds
        .map((id) => ({
          id,
          position: tracksById.get(id)?.albums.find((entry) => entry.albumId === album.id),
        }))
        .toSorted(
          (left, right) =>
            (left.position?.discNumber ?? 0) - (right.position?.discNumber ?? 0) ||
            (left.position?.trackNumber ?? 0) - (right.position?.trackNumber ?? 0),
        )
        .map(({ id }) => id),
    );
  const owned = toQueueTracks([...new Set(trackIds)]);
  const seenTrackIds = new Set(owned.map((track) => track.libraryTrackId));
  const resolvedArtist = artists[0] ?? null;
  const trimmedRef = text(reference);
  const appearances = getArtistAppearsOnTracks({
    artistId: resolvedArtist?.id ?? null,
    mbid: resolvedArtist?.mbid ?? (UUID_REGEX.test(trimmedRef) ? trimmedRef : null),
    name: resolvedArtist?.name ?? (UUID_REGEX.test(trimmedRef) ? null : trimmedRef || null),
    excludeAlbumIds: new Set(albums.map((album) => album.id)),
  });
  const extra = appearances
    .filter((track) => {
      if (seenTrackIds.has(track.libraryTrackId)) return false;
      seenTrackIds.add(track.libraryTrackId);
      return true;
    })
    .map(({ albumArtist: _albumArtist, ...queueTrack }) => queueTrack);
  return [...owned, ...extra];
}

type ResolvedLibraryTrack = NonNullable<ReturnType<typeof resolveLibraryTracks>[number]>;

function albumCoverFor(
  library: ResolvedLibraryTrack["library"],
  albumId: number,
  albumVersion: string | undefined,
) {
  const customAlbumArt = library.customAlbumArtwork.get(String(albumId));
  return customAlbumArt
    ? buildCustomArtworkUrl("album", albumId, customAlbumArt)
    : buildLibraryArtworkUrl("album", albumId, albumVersion);
}

function trackArtworkFor(library: ResolvedLibraryTrack["library"], trackId: number) {
  const customTrackArt = library.customTrackArtwork.get(String(trackId));
  return customTrackArt ? buildCustomArtworkUrl("track", trackId, customTrackArt) : null;
}

function ownedQueueTrack(
  match: ResolvedLibraryTrack,
  album: NonNullable<ReturnType<ResolvedLibraryTrack["library"]["albumsById"]["get"]>>,
  albumVersion: string | undefined,
) {
  const { track, file, library } = match;
  const artist = library.artistsById.get(album.artistId);
  return buildQueueTrack({
    id: track.id,
    title: track.title,
    artistName: track.artistName,
    trackArtistMbid: track.artistMbid,
    trackArtistMbids: track.artistMbids,
    trackLibraryArtistId: track.libraryArtistId,
    mbid: track.mbid,
    albumId: album.id,
    albumTitle: album.title,
    albumMbid: album.mbid,
    albumReleaseGroupMbid: album.releaseGroupMbid,
    artistId: artist?.id,
    artistMbid: artist?.mbid,
    ownerArtistName: artist?.name,
    streamFormat: file.format,
    quality: file.quality,
    durationMs: file.durationMs,
    lufs: file.lufs,
    trackArtworkUrl: trackArtworkFor(library, track.id),
    albumCoverUrl: albumCoverFor(library, album.id, albumVersion),
  });
}

export type ReadyQueueTrack = ReturnType<typeof buildQueueTrack> & { jobId: string };

const completedDownloadsByPathStmt = db.prepare<
  [string],
  { job_id: string; id: number; track_id: number; album_id: number | null }
>(
  `SELECT job.id AS job_id, media.id, media.track_id, media.album_id
   FROM (SELECT DISTINCT value FROM json_each(?)) changed
   CROSS JOIN library_media_files media ON media.path = changed.value
   JOIN download_jobs job INDEXED BY idx_download_jobs_final_path ON job.final_path = media.path
   WHERE media.available = 1 AND media.source IN ('aurral', 'readonly')
     AND job.owner_type = 'library' AND job.status = 'done' AND job.upgrade_for_job_id IS NULL`,
);

export function readyQueueTracksForPaths(filePaths: string[]): ReadyQueueTrack[] {
  if (filePaths.length === 0) return [];
  const rows = completedDownloadsByPathStmt.all(JSON.stringify(filePaths));
  if (rows.length === 0) return [];
  const lookup = queueTrackLookup([...new Set(rows.map((row) => row.track_id))], "local");
  return rows.flatMap((row) => {
    const track = lookup(row.track_id, row.album_id, row.id);
    return track ? [{ ...track, jobId: row.job_id }] : [];
  });
}

export function withOwnedTracks<T extends PlaylistTrackInput>(tracks: T[]) {
  const matches = resolveLibraryTracks(tracks, { ownedOnly: true });
  const resolved = matches.map((match) => {
    if (!match) return null;
    const album =
      (match.file.albumId != null ? match.library.albumsById.get(match.file.albumId) : null) ??
      findAlbumForTrack(match.library, match.track);
    return album ? { match, album } : null;
  });
  const albumIds = [...new Set(resolved.flatMap((entry) => (entry ? [entry.album.id] : [])))];
  const albumVersions = albumIds.length
    ? getLibraryArtworkVersions("album", albumIds)
    : new Map<string, string>();
  return tracks.map((track, index) => {
    const entry = resolved[index];
    return {
      ...track,
      owned: entry
        ? ownedQueueTrack(entry.match, entry.album, albumVersions.get(String(entry.album.id)))
        : null,
    };
  });
}
