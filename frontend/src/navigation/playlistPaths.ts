import { catalogIdentity } from "../../../lib/catalogFavorite.ts";
import type { StaticPlaylist } from "../utils/playlistStats";
import { browsePlaylistSource, type BrowseProvider } from "../../../lib/browsePlaylists.ts";

export const isPlaylistsPath = (pathname: string) => /^\/library\/playlists(\/|$)/.test(pathname);
export const playlistPath = (id: string | number) => `/library/playlists/${encodeURIComponent(id)}`;
export const flowPath = (id: string | number) => `/flows/${encodeURIComponent(id)}`;
export const browsePlaylistPath = (provider: BrowseProvider, playlistId: string) =>
  `/discover/playlists/${provider}/${encodeURIComponent(playlistId)}`;

export function syncedPlaylistLookup(
  playlists: readonly StaticPlaylist[],
  userId: number | null | undefined,
) {
  const result = new Map<string, StaticPlaylist>();
  for (const playlist of playlists) {
    if (userId == null || playlist.ownerUserId !== userId) continue;
    const source = browsePlaylistSource(playlist.importSource);
    if (source) result.set(catalogIdentity({ kind: "playlist", ...source }), playlist);
  }
  return ({ provider, id }: { provider: BrowseProvider; id: string }) =>
    result.get(catalogIdentity({ kind: "playlist", provider, id }));
}
