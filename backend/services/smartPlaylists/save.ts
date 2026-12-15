import { isOwnKey } from "../../../lib/ownKey.ts";
import { randomUUID } from "node:crypto";
import type { SmartRecipe } from "../../../lib/smartPlaylist.ts";
import { withPlaylistMutationLock } from "../downloadJobs/downloadLocks.ts";
import {
  flowPlaylistConfig,
  type StaticPlaylist,
  invalidateFlowPlaylistConfigCache,
} from "../playlists/flowPlaylistConfig.ts";
import { playlistManager } from "../playlists/playlistManager.ts";
import { smartTracks } from "./query.ts";

export function ownedSmartPlaylist(userId: number, id: string) {
  const playlist = flowPlaylistConfig.getStaticPlaylist(id);
  return playlist?.ownerUserId === userId && playlist.importSource?.recipe ? playlist : null;
}

function storedSettings(playlist: ReturnType<typeof ownedSmartPlaylist>) {
  const recipe = playlist?.importSource?.recipe;
  return recipe ? { recipe, name: playlist.name } : null;
}

function playlistTrack(track: ReturnType<typeof smartTracks>[number]) {
  return {
    trackName: track.title,
    artistName: track.artist,
    albumName: track.album,
    trackMbid: track.trackMbid,
    artistMbid: track.artistMbid,
    albumMbid: track.albumMbid,
    libraryTrackId: track.libraryTrackId,
    libraryAlbumId: track.libraryAlbumId,
    durationMs: track.durationMs,
  };
}

function unchanged(playlist: StaticPlaylist, tracks: ReturnType<typeof playlistTrack>[]) {
  return (
    tracks.length === playlist.tracks.length &&
    tracks.every((track, i) => {
      const current = playlist.tracks[i];
      return (
        current &&
        Object.keys(track).every((key) => isOwnKey(track, key) && current[key] === track[key])
      );
    })
  );
}

export function saveSmartPlaylist(
  userId: number,
  id?: string,
  edit?: { name: string; recipe: SmartRecipe },
) {
  const playlistId = id ?? randomUUID();
  return withPlaylistMutationLock(playlistId, () => {
    invalidateFlowPlaylistConfigCache();
    const current = id ? ownedSmartPlaylist(userId, id) : null;
    if (id && !current) return null;
    const settings = edit ?? storedSettings(current);
    if (!settings) return null;
    const { recipe, name } = settings;
    const tracks = smartTracks(userId, recipe).map(playlistTrack);
    if (current && !edit && unchanged(current, tracks)) {
      flowPlaylistConfig.recordUnchangedSync(playlistId, Date.now());
      return { playlistId, trackCount: tracks.length };
    }
    const importSource = {
      provider: "smart",
      recipe,
      syncEnabled: true,
      syncIntervalHours: 1,
      lastSyncAt: Date.now(),
      lastSyncTrackCount: tracks.length,
    };
    const data = { name, tracks, importSource };
    const saved = current
      ? flowPlaylistConfig.updateStaticPlaylist(playlistId, data)
      : flowPlaylistConfig.createStaticPlaylist({ ...data, id: playlistId, ownerUserId: userId });
    if (!saved) return null;
    playlistManager.requestPlaylistSync([playlistId]);
    return { playlistId, trackCount: saved.tracks.length };
  });
}
