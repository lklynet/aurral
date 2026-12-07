import { db } from "../../config/db-sqlite.ts";
import type { LibraryAlbumsRow, LibraryArtistsRow } from "../../db/rows.ts";
import { findSharedTrack, type ShareManifest } from "../../../lib/shareManifest.ts";
import { getLibraryForTrackMatches } from "../libraryQueryService.ts";
import { albumPath } from "../../../lib/albumPath.ts";

function resolveAlbumDestination(manifest: ShareManifest, artistId: number | null) {
  const album = db
    .prepare<
      [string | null, string, number | null, string | null, string | null],
      Pick<LibraryAlbumsRow, "id" | "release_group_mbid">
    >(
      `SELECT id, release_group_mbid FROM library_albums WHERE release_group_mbid = ?
       OR (title = ? COLLATE NOCASE AND artist_id = ? AND (? IS NULL OR release_group_mbid IS NULL))
       ORDER BY CASE WHEN release_group_mbid = ? THEN 0 ELSE 1 END, id LIMIT 1`,
    )
    .get(manifest.albumMbid, manifest.title, artistId, manifest.albumMbid, manifest.albumMbid);
  if (album) return albumPath(album.release_group_mbid || album.id);
  return manifest.albumMbid ? albumPath(manifest.albumMbid) : null;
}

function resolveTrackDestination(manifest: ShareManifest) {
  const requested = manifest.tracks[0] || {
    title: manifest.title,
    artistName: manifest.artistName,
    albumTitle: manifest.albumTitle,
    trackMbid: manifest.trackMbid,
    albumMbid: manifest.albumMbid,
    releaseMbid: null,
  };
  const library = getLibraryForTrackMatches({
    mbids: [requested.trackMbid],
    titles: [requested.title],
  });
  const candidates = library.tracks.flatMap((track) =>
    track.albums.flatMap((entry) => {
      const album = library.albums.find((item) => item.id === entry.albumId);
      if (!album) return [];
      const artist = library.artists.find((item) => item.id === album.artistId);
      return [
        {
          id: track.id,
          albumId: album.id,
          title: track.title,
          artistName: track.artistName || artist?.name || "",
          trackMbid: track.mbid,
          albumMbid: album.releaseGroupMbid,
          releaseMbid: album.mbid,
          albumTitle: album.title,
        },
      ];
    }),
  );
  const track = findSharedTrack(candidates, requested);
  return track ? albumPath(track.albumMbid || track.albumId, { track: track.id }) : null;
}

export function shareDestination(manifest: ShareManifest) {
  const artist = db
    .prepare<[string | null, string, string | null, string | null], Pick<LibraryArtistsRow, "id">>(
      `SELECT id FROM library_artists WHERE mbid = ?
       OR (name = ? COLLATE NOCASE AND (? IS NULL OR mbid IS NULL))
       ORDER BY CASE WHEN mbid = ? THEN 0 ELSE 1 END, id LIMIT 1`,
    )
    .get(manifest.artistMbid, manifest.artistName, manifest.artistMbid, manifest.artistMbid);
  if (manifest.kind === "artist") {
    if (artist) return `/library/artist/${artist.id}`;
    if (manifest.artistMbid) return `/artist/${manifest.artistMbid}`;
  }
  if (manifest.kind === "album") {
    const destination = resolveAlbumDestination(manifest, artist?.id || null);
    if (destination) return destination;
  }
  if (manifest.kind === "track") {
    const destination = resolveTrackDestination(manifest);
    if (destination) return destination;
  }
  return `/search?q=${encodeURIComponent(
    [manifest.title, manifest.artistName]
      .filter((value, index, values) => value && values.indexOf(value) === index)
      .join(" "),
  )}`;
}
