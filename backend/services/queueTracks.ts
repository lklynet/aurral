import { resolveTrackPerformer } from "../../lib/artistCredit.ts";
import { selectCanonicalFile } from "./canonicalFileSelector.ts";
import { buildCustomArtworkUrl } from "./customArtworkService.ts";
import { buildLibraryArtworkUrl, getLibraryArtworkVersions } from "./libraryArtwork.ts";
import { getLibraryForArtistReferences, getLibraryForTrackIds } from "./libraryQueryService.ts";
import { findAlbumForTrack, resolveLibraryTracks } from "./libraryTrackLookup.ts";
import type { PlaylistTrackInput } from "./playlists/playlistTracks.ts";
import { buildPublicLibrary } from "./publicLibrary.ts";

export type QueueTrackRecord = {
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
  trackArtworkUrl: string | null;
  albumCoverUrl: string | null;
};

export function buildQueueTrack(record: QueueTrackRecord) {
  const performer = resolveTrackPerformer(
    { artistName: record.artistName, artistMbid: record.trackArtistMbid },
    { artistName: record.ownerArtistName, artistMbid: record.artistMbid },
  );
  const trackArtistMbid = record.trackArtistMbid ?? null;
  const artistMbid = performer.mbid;
  const artistMbids = record.trackArtistMbids?.length ? record.trackArtistMbids : undefined;
  const libraryArtistId = trackArtistMbid
    ? (record.trackLibraryArtistId ??
      (trackArtistMbid === record.artistMbid ? (record.artistId ?? null) : null))
    : performer.inheritedAlbumArtist
      ? (record.artistId ?? null)
      : null;
  return {
    id: String(record.id),
    title: record.title || "Unknown Track",
    artist: record.artistName || record.ownerArtistName || "Unknown Artist",
    album: record.albumTitle || "Unknown Album",
    streamPath: `/library/stream/${encodeURIComponent(record.albumId)}/${encodeURIComponent(record.id)}`,
    streamFormat: record.streamFormat || null,
    quality: record.quality?.quality?.name || record.quality?.audioFormat || null,
    durationMs: record.durationMs ?? null,
    artistMbid,
    ...(artistMbids && { artistMbids }),
    albumMbid: record.albumReleaseGroupMbid || record.albumMbid || null,
    trackMbid: record.mbid ?? null,
    libraryTrackId: record.id,
    libraryAlbumId: record.albumId,
    libraryArtistId,
    artworkUrl: record.trackArtworkUrl || record.albumCoverUrl,
    artworkSource: record.trackArtworkUrl ? ("track" as const) : ("album" as const),
  };
}

export function toQueueTracks(trackIds: number[]) {
  const library = buildPublicLibrary(getLibraryForTrackIds({ ids: trackIds, availableOnly: true }));
  const artists = new Map(library.artists.map((artist) => [artist.id, artist]));
  const albums = new Map(library.albums.map((album) => [album.id, album]));
  const tracks = new Map(library.tracks.map((track) => [track.id, track]));
  return trackIds.flatMap((trackId) => {
    const track = tracks.get(trackId);
    const playable = (track?.albums ?? []).flatMap(({ albumId }) => {
      const album = albums.get(albumId);
      const file = album && selectCanonicalFile(track?.files, album.id, Boolean(album.managed));
      return album && file?.available ? [{ album, file }] : [];
    });
    const [first] = playable;
    if (!track || !first) return [];
    const { album, file } = first;
    const artist = artists.get(album.artistId);
    const artworkUrl = "artworkUrl" in track ? track.artworkUrl : null;
    return [
      buildQueueTrack({
        id: track.id,
        title: track.title,
        artistName: track.artistName,
        trackArtistMbid: track.artistMbid ?? null,
        trackArtistMbids: track.artistMbids ?? null,
        trackLibraryArtistId: track.libraryArtistId ?? null,
        mbid: track.mbid,
        albumId: album.id,
        albumTitle: album.title,
        albumMbid: album.mbid,
        albumReleaseGroupMbid: album.releaseGroupMbid,
        artistId: artist?.id ?? null,
        artistMbid: artist?.mbid ?? null,
        ownerArtistName: artist?.name ?? null,
        streamFormat: file.format || null,
        quality: file.quality ?? null,
        durationMs: file.durationMs ?? null,
        trackArtworkUrl: artworkUrl,
        albumCoverUrl: album.coverUrl,
      }),
    ];
  });
}

export function artistQueueTracks(reference: string) {
  const { albums, tracks } = getLibraryForArtistReferences({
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
  return toQueueTracks([...new Set(trackIds)]);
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
    trackArtworkUrl: trackArtworkFor(library, track.id),
    albumCoverUrl: albumCoverFor(library, album.id, albumVersion),
  });
}

export function withOwnedTracks<T extends PlaylistTrackInput>(tracks: T[]) {
  const matches = resolveLibraryTracks(tracks);
  const resolved = matches.map((match) => {
    if (!match || match.file.source === "flow" || match.file.source === "friend") return null;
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
