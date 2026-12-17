import { db } from "../../config/db-sqlite.ts";
import { toQueueTracks, withOwnedTracks } from "../queueTracks.ts";
import { normalizePlaylistTrack } from "../playlists/playlistTracks.ts";
import { getDiscoveryPlaylist } from "./discoveryPlaylists.ts";
import { getCatalogPlaylist } from "./catalogPlaylists.ts";
import { browseCoverUrl } from "./browseCovers.ts";
import { getUserMix } from "./mixes.ts";
import type { LibraryMediaFilesRow } from "../../db/rows.ts";
import type { PlaylistUpdateCadence } from "../../../lib/browsePlaylists.ts";

export { withOwnedTracks };

export type AurralProvider = "discovery" | "mix";

type QueueTrack = ReturnType<typeof toQueueTracks>[number];

const notFound = (message: string) =>
  Object.assign(new Error(message), { statusCode: 404, code: "PLAYLIST_NOT_FOUND" });

const ownedFileStmt = db.prepare<[number, number], Pick<LibraryMediaFilesRow, "path">>(
  `SELECT path FROM library_media_files
   WHERE track_id = ? AND album_id = ? AND available = 1 AND source != 'flow' LIMIT 1`,
);

const fromQueueTrack = (track: QueueTrack) => ({
  artistName: track.artist,
  trackName: track.title,
  albumName: track.album,
  durationMs: track.durationMs,
  preview_url: null,
  artworkUrl: track.artworkUrl,
  deezerAlbumId: null,
  owned: track,
});

export async function getAurralPlaylist(provider: AurralProvider, userId: number, id: string) {
  if (provider === "discovery") {
    const personal = getDiscoveryPlaylist(userId, id);
    if (personal) {
      return {
        ...personal,
        provider,
        updatedAt: new Date(personal.builtAt).toISOString(),
        updateCadence: "weekly" as PlaylistUpdateCadence,
        tracks: withOwnedTracks(personal.tracks),
      };
    }
    const catalog = await getCatalogPlaylist(userId, id);
    if (!catalog) throw notFound("This playlist isn't available anymore");
    return {
      ...catalog,
      provider,
      updatedAt: null,
      updateCadence: catalog.updateCadence,
      tracks: withOwnedTracks(catalog.tracks),
    };
  }
  const mix = await getUserMix(userId, id);
  if (!mix) throw notFound("This mix isn't available anymore");
  const { reasons, updatedAt, ...details } = mix;
  const updateCadence: PlaylistUpdateCadence = id.startsWith("sound-") ? "weekly" : "daily";
  return {
    ...details,
    provider,
    updatedAt: updatedAt != null ? new Date(updatedAt).toISOString() : null,
    updateCadence,
    tracks: toQueueTracks(mix.trackIds).map((track) => ({
      ...fromQueueTrack(track),
      ...(reasons && { reason: reasons.get(track.libraryTrackId) ?? null }),
    })),
  };
}

export async function importAurralPlaylist(
  provider: AurralProvider,
  userId: number | undefined,
  id: string,
) {
  if (userId === undefined) throw notFound("This playlist has no owner");
  return toImportedAurralPlaylist(await getAurralPlaylist(provider, userId, id));
}

export function toImportedAurralPlaylist(playlist: Awaited<ReturnType<typeof getAurralPlaylist>>) {
  const { provider, id } = playlist;
  const tracks = playlist.tracks.flatMap((track) => {
    const normalized = normalizePlaylistTrack({ ...track, reason: null });
    if (!normalized) return [];
    const file =
      track.owned && ownedFileStmt.get(track.owned.libraryTrackId, track.owned.libraryAlbumId);
    return [file ? { ...normalized, path: file.path } : normalized];
  });
  return {
    id,
    name: playlist.name,
    description: playlist.description,
    ...("cover" in playlist && { artworkUrl: browseCoverUrl(provider, id, playlist.cover) }),
    tracks,
    stats: {
      sourceItems: playlist.tracks.length,
      incomplete: playlist.tracks.length - tracks.length,
      duplicate: 0,
    },
  };
}
