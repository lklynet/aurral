import { db } from "../../config/db-sqlite.ts";

const positiveId = (value: unknown) => {
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
};

const fileForTrack = db.prepare<[number, number | null], { path: string }>(`
  SELECT path FROM library_media_files
  WHERE track_id = ? AND available = 1 AND source != 'flow'
  ORDER BY (album_id IS ?) DESC, (source = 'aurral') DESC, path
  LIMIT 1
`);

export function pinnedLibraryPath(track: { libraryTrackId?: unknown; libraryAlbumId?: unknown }) {
  const trackId = positiveId(track.libraryTrackId);
  return (trackId && fileForTrack.get(trackId, positiveId(track.libraryAlbumId))?.path) || null;
}
