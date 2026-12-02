import { isVariousArtistsCredit } from "../../lib/artistCredit.ts";
import { selectCanonicalFile } from "./canonicalFileSelector.ts";
import { getLibraryForArtistReferences, getLibraryForTrackIds } from "./libraryQueryService.ts";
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
  artistId: number | null;
  artistMbid: string | null;
  ownerArtistName: string | null;
  streamFormat: string | null;
  quality: { quality?: { name?: string | null } | null; audioFormat?: string | null } | null;
  durationMs: number | null;
  trackArtworkUrl: string | null;
  albumCoverUrl: string | null;
};

export function buildQueueTrack(record: QueueTrackRecord) {
  const creditedToArtist =
    !isVariousArtistsCredit(record.ownerArtistName, record.artistMbid) &&
    (!record.artistName ||
      record.artistName.toLowerCase() === (record.ownerArtistName ?? "").toLowerCase());
  const trackArtistMbid = record.trackArtistMbid ?? null;
  const artistMbid = trackArtistMbid || (creditedToArtist ? (record.artistMbid ?? null) : null);
  const artistMbids = record.trackArtistMbids?.length ? record.trackArtistMbids : undefined;
  const libraryArtistId = trackArtistMbid
    ? (record.trackLibraryArtistId ??
      (trackArtistMbid === record.artistMbid ? (record.artistId ?? null) : null))
    : creditedToArtist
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
