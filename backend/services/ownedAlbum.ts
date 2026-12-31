import { db } from "../config/db-sqlite.ts";
import type { LibraryAlbumsRow } from "../db/rows.ts";
import { getCachedAlbumByMbidSync } from "./providers/metadataProvider.ts";
import { titleMatchText } from "./trackMatching/nativeMatcher.ts";
import { coreAlbumTitle } from "./trackMatching/titleText.ts";

type OwnedAlbum = Pick<LibraryAlbumsRow, "id" | "title" | "release_date"> & {
  releaseGroupMbid: string;
  releaseMbid: string | null;
};
type PickedAlbum = {
  trackMbid?: string | null;
  trackName: string;
  albumMbid?: string | null;
  albumName?: string | null;
};

const albumsListingStmt = db.prepare<[string], OwnedAlbum & { recording: string }>(
  `SELECT DISTINCT lower(track.mbid) AS recording, album.id, album.title, album.release_date,
     album.release_group_mbid AS releaseGroupMbid, album.mbid AS releaseMbid
   FROM library_tracks AS track
   JOIN library_album_tracks AS link ON link.track_id = track.id
   JOIN library_albums AS album ON album.id = link.album_id
   WHERE track.mbid COLLATE NOCASE IN (SELECT value FROM json_each(?))
     AND album.release_group_mbid IS NOT NULL
     AND EXISTS (
       SELECT 1 FROM library_media_files AS media
       WHERE media.album_id = album.id AND media.available = 1
         AND media.source IN ('aurral', 'readonly')
     )`,
);

// Search results carry no release type, so an album nobody has opened yet
// counts as a single when it is named after the song.
function isSingle({ albumMbid, albumName, trackName }: PickedAlbum) {
  if (!albumMbid && !albumName) return true;
  const type = albumMbid ? getCachedAlbumByMbidSync(albumMbid)?.type : null;
  if (type) return type === "Single";
  const album = titleMatchText(coreAlbumTitle(albumName));
  return Boolean(album) && `${titleMatchText(trackName)} `.startsWith(`${album} `);
}

/**
 * The Library album each song belongs on when the album picked for it is a
 * single, or none: the one album with music in the Library that lists the
 * recording. Two such albums leave the pick alone. Local reads only.
 */
export function ownedAlbumsForSongs(songs: readonly PickedAlbum[]): (OwnedAlbum | null)[] {
  const recordings = songs.flatMap(({ trackMbid }) => (trackMbid ? [trackMbid.toLowerCase()] : []));
  if (recordings.length === 0) return songs.map(() => null);
  const listing = new Map<string, OwnedAlbum[]>();
  for (const { recording, ...album } of albumsListingStmt.all(JSON.stringify(recordings))) {
    listing.set(recording, [...(listing.get(recording) ?? []), album]);
  }
  return songs.map((song) => {
    const [album, ...others] = listing.get(song.trackMbid?.toLowerCase() ?? "") ?? [];
    if (!album || others.length > 0 || album.releaseGroupMbid === song.albumMbid) return null;
    return isSingle(song) ? album : null;
  });
}
