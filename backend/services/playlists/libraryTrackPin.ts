import { db } from "../../config/db-sqlite.ts";
import { linkIndexedLibraryFiles } from "./playlistLibrary.ts";
import type { PlaylistTrackInput } from "./playlistTracks.ts";

type PinnedInput = PlaylistTrackInput & { libraryTrackId?: unknown; libraryAlbumId?: unknown };

const positiveId = (value: unknown) => {
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
};

const fileForTrack = db.prepare<[number, number | null, number | null], { path: string }>(`
  SELECT media.path
  FROM library_media_files AS media
  WHERE media.track_id = ? AND media.available = 1 AND media.source != 'flow'
    AND (? IS NULL OR media.album_id = ?)
  ORDER BY (media.source = 'aurral') DESC, media.id
  LIMIT 1
`);

// A client that knows which Library track it means sends its id. The entry is a
// membership of that track, so the indexed copy's metadata wins over the copy in
// the body: the same recording can sit on a compilation under another title.
export async function hydrateLibraryTrackPins<T extends object = PlaylistTrackInput>(
  tracks: unknown,
  ownerUserId: unknown,
): Promise<T[]> {
  const withPaths = (Array.isArray(tracks) ? tracks : []).map((entry) => {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) return entry;
    const track = entry as PinnedInput;
    const trackId = positiveId(track.libraryTrackId);
    if (!trackId) return track;
    const albumId = positiveId(track.libraryAlbumId);
    const file = fileForTrack.get(trackId, albumId, albumId);
    return file ? { ...track, path: file.path } : track;
  });
  return (await linkIndexedLibraryFiles(withPaths, ownerUserId)) as T[];
}
