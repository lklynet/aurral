import { useMemo } from "react";
import { useQuery } from "@tanstack/react-query";
import type { BrowseShelfPlaylist } from "./DiscoverPlaylistSection";
import { syncedPlaylistLookup } from "../navigation/playlistPaths";
import { usePlaylistArtwork } from "../hooks/usePlaylistArtwork";
import type { PlaylistStatus, StaticPlaylist } from "../utils/playlistStats";
import { useAuth } from "../contexts/AuthContext";
import {
  communityPlaylistsQueryOptions,
  madeForYouQueryOptions,
  exploreQueryOptions,
  playlistStatusQueryOptions,
} from "../queryOptions.ts";
import {
  type BrowseProvider,
  withCommunityPicks,
  listeningPeriods,
} from "../../../lib/browsePlaylists.ts";

export function useMadeForYou({ enabled = true } = {}) {
  const { user } = useAuth();
  return useQuery({
    ...madeForYouQueryOptions(user?.id),
    enabled: !!user && enabled,
    refetchInterval: () => {
      const now = new Date();
      const next = new Date(now);
      const nextPeriod = listeningPeriods.find(({ hour }) => hour > now.getHours());
      next.setHours(nextPeriod?.hour ?? 24 + listeningPeriods[0].hour, 0, 0, 0);
      return next.getTime() - now.getTime();
    },
  });
}

export function usePlaylistShelf(categoryId?: string) {
  const { user } = useAuth();

  const shelf = useQuery({
    ...exploreQueryOptions(user?.id, categoryId),
    enabled: !!user && categoryId !== "made-for-you" && categoryId !== "community",
  });
  const featured = !categoryId || categoryId === "for-you";
  const madeForYou = useMadeForYou({ enabled: featured || categoryId === "made-for-you" });
  const community = useCommunityPlaylists(featured || categoryId === "community");
  const forYou = useMemo(() => {
    const shared = community.data;
    const editorial: BrowseShelfPlaylist[] = [...(shelf.data?.forYou ?? [])];
    for (const [i, playlist] of (madeForYou.data?.discovery ?? []).entries())
      editorial.splice(i * 3, 0, playlist);
    return shared && "recommended" in shared
      ? withCommunityPicks(editorial, shared.playlists, shared.recommended)
      : editorial;
  }, [community.data, shelf.data, madeForYou.data]);
  return { shelf, madeForYou, community, forYou };
}

export function useCommunityPlaylists(enabled = true) {
  const { user, hasFeature } = useAuth();
  return useQuery({
    ...communityPlaylistsQueryOptions(user?.id),
    enabled: enabled && !!user && hasFeature("communityPlaylists"),
  });
}

export type SyncedPlaylist = {
  playlist: StaticPlaylist;
  artworkUrl: string;
  stats?: PlaylistStatus["staticPlaylistStats"][string];
};

export function useSyncedPlaylists() {
  const { user, hasPermission } = useAuth();
  const { artworkUrlFor } = usePlaylistArtwork();
  const enabled = hasPermission("accessPlaylists");
  const { data, isPending } = useQuery({
    ...playlistStatusQueryOptions(),
    enabled,
    refetchOnMount: false,
    select: ({ staticPlaylists, staticPlaylistStats }) => ({
      staticPlaylists,
      staticPlaylistStats,
    }),
  });
  const lookup = useMemo(
    () => syncedPlaylistLookup(data?.staticPlaylists ?? [], user?.id),
    [data?.staticPlaylists, user?.id],
  );

  function findSynced({
    provider,
    id,
  }: {
    provider: BrowseProvider;
    id: string;
  }): SyncedPlaylist | undefined {
    if (!enabled) return;
    const playlist = lookup({ provider, id });
    if (!playlist) return;
    return {
      playlist,
      artworkUrl: artworkUrlFor(playlist.id),
      stats: data?.staticPlaylistStats[playlist.id],
    };
  }
  return {
    findSynced,
    loading: enabled && isPending,
    library: enabled ? data : undefined,
    artworkUrlFor,
  };
}

export const playlistCategoryPath = (id: string) => `/discover/playlists/${encodeURIComponent(id)}`;

export function explorePath(id = "home", section?: string) {
  const to = id === "home" ? "/discover/explore" : "/discover/explore/" + encodeURIComponent(id);
  return section ? to + "?section=" + encodeURIComponent(section) : to;
}
