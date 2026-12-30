import { db } from "../../config/db-sqlite.ts";

const positiveId = (value: unknown) => {
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
};

type PinnedTrack = { libraryTrackId?: unknown; libraryAlbumId?: unknown; matchedFileId?: unknown };

const fileForTrack = db.prepare<[number, number | null, number | null], { path: string }>(`
  SELECT path FROM library_media_files
  WHERE track_id = ? AND available = 1 AND source != 'flow'
    AND id = coalesce(?, id)
  ORDER BY (album_id IS ?) DESC, (source = 'aurral') DESC, path
  LIMIT 1
`);

const filesForTracksStmt = db.prepare<
  [string],
  { id: number; track_id: number; album_id: number | null; path: string }
>(`
  SELECT media.id, media.track_id, media.album_id, media.path
  FROM json_each(?) AS wanted
  CROSS JOIN library_media_files AS media
  WHERE media.track_id = wanted.value AND media.available = 1 AND media.source != 'flow'
  ORDER BY (media.source = 'aurral') DESC, media.path
`);

export function pinnedLibraryPath(track: PinnedTrack) {
  const trackId = positiveId(track.libraryTrackId);
  return (
    (trackId &&
      fileForTrack.get(trackId, positiveId(track.matchedFileId), positiveId(track.libraryAlbumId))
        ?.path) ||
    null
  );
}

export function pinnedLibraryPaths(tracks: readonly PinnedTrack[]) {
  const ids = [
    ...new Set(
      tracks
        .map((track) => positiveId(track.libraryTrackId))
        .filter((id): id is number => id != null),
    ),
  ];
  const byTrack = new Map<number, { id: number; albumId: number | null; path: string }[]>();
  if (ids.length === 0) return byTrack;
  for (const row of filesForTracksStmt.all(JSON.stringify(ids))) {
    const list = byTrack.get(row.track_id);
    const entry = { id: row.id, albumId: row.album_id, path: row.path };
    if (list) list.push(entry);
    else byTrack.set(row.track_id, [entry]);
  }
  return byTrack;
}

export function pickPinnedLibraryPath(
  byTrack: ReturnType<typeof pinnedLibraryPaths>,
  track: PinnedTrack,
) {
  const trackId = positiveId(track.libraryTrackId);
  if (!trackId) return null;
  const entries = byTrack.get(trackId);
  const first = entries?.[0];
  if (!first) return null;
  if (track.matchedFileId)
    return entries.find((entry) => entry.id === track.matchedFileId)?.path ?? null;
  const albumId = positiveId(track.libraryAlbumId);
  if (albumId != null) {
    const exact = entries.find((entry) => entry.albumId === albumId);
    if (exact) return exact.path;
  }
  return first.path;
}
