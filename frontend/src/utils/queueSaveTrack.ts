import type { QueueTrackInput } from "./audioQueue";

export function queueSaveTrack(track: QueueTrackInput) {
  return {
    id: String(track.id),
    artistName: track.artist || "",
    trackName: track.title || "",
    artworkUrl: track.artwork ?? track.artworkUrl,
    albumName: track.album,
    artistMbid: track.artistMbid,
    albumMbid: track.albumMbid,
    trackMbid: track.trackMbid,
    libraryTrackId: track.libraryTrackId,
    libraryAlbumId: track.libraryAlbumId,
  };
}

export type PlaylistSaveTrack = ReturnType<typeof queueSaveTrack>;
