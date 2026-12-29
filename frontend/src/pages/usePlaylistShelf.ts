import { GUEST } from "../utils/server.ts";
import { parseResponse, type InferResponseType } from "hono/client";
import { discoveryClient } from "../utils/api/clients/discovery";
import { queryKeys } from "../queryClient";
import { useEffect, useMemo } from "react";
import { useQuery } from "@tanstack/react-query";
import type { BrowseShelfPlaylist } from "./DiscoverPlaylistSection";
import { syncedPlaylistLookup } from "../navigation/playlistPaths";
import { usePlaylistArtwork } from "../hooks/usePlaylistArtwork";
import { useAfterPaint } from "../hooks/useAfterPaint.ts";
import type { PlaylistStatus, StaticPlaylist } from "../utils/playlistStats";
import { useAuth } from "../contexts/AuthContext";
import {
  communityPlaylistsQueryOptions,
  madeForYouQueryOptions,
  exploreQueryOptions,
  playlistStatusQueryOptions,
} from "../queryOptions.ts";
import { readStaleView, writeStaleView } from "../utils/staleViewCache.ts";
import { isRecord } from "../../../lib/isRecord.ts";
import {
  type BrowseProvider,
  withCommunityPicks,
  listeningPeriods,
} from "../../../lib/browsePlaylists.ts";

type MadeForYouResponse = InferResponseType<
  (typeof discoveryClient)["playlists"]["made-for-you"]["$get"],
  200
>;
type ExploreResponse = InferResponseType<
  (typeof discoveryClient)["playlists"]["explore"]["$get"],
  200
>;

const isMadeForYouResponse = (value: unknown): value is MadeForYouResponse =>
  isRecord(value) && Array.isArray(value.mixes) && Array.isArray(value.discovery);

const isExploreResponse = (value: unknown): value is ExploreResponse =>
  isRecord(value) && Array.isArray(value.forYou);

export function useMadeForYou({ enabled = true } = {}) {
  const { user } = useAuth();
  const cacheKey = !GUEST && user?.id != null ? `discover:made-for-you:${user.id}` : null;
  const initialData = useMemo(
    () => (cacheKey ? (readStaleView(cacheKey, isMadeForYouResponse) ?? undefined) : undefined),
    [cacheKey],
  );
  const query = useQuery({
    ...madeForYouQueryOptions(user?.id),
    enabled: !GUEST && !!user && enabled,
    initialData,
    initialDataUpdatedAt: 0,
    refetchInterval: () => {
      const now = new Date();
      const next = new Date(now);
      const nextPeriod = listeningPeriods.find(({ hour }) => hour > now.getHours());
      next.setHours(nextPeriod?.hour ?? 24 + listeningPeriods[0].hour, 0, 0, 0);
      return next.getTime() - now.getTime();
    },
  });
  useEffect(() => {
    if (cacheKey && query.data && query.dataUpdatedAt > 0) writeStaleView(cacheKey, query.data);
  }, [cacheKey, query.data, query.dataUpdatedAt]);
  return query;
}

function useExploreShelfQuery(
  userId: number | string | null | undefined,
  categoryId: string | undefined,
  canFetch: boolean,
) {
  const isHomeShelf = !categoryId;
  const exploreCacheKey =
    isHomeShelf && !GUEST && userId != null ? `discover:explore-home:${userId}` : null;
  const initialExplore = useMemo(
    () =>
      exploreCacheKey
        ? (readStaleView(exploreCacheKey, isExploreResponse) ?? undefined)
        : undefined,
    [exploreCacheKey],
  );
  const shelf = useQuery({
    ...exploreQueryOptions(userId, categoryId),
    enabled:
      userId != null && categoryId !== "made-for-you" && categoryId !== "community" && canFetch,
    initialData: initialExplore,
    initialDataUpdatedAt: 0,
  });
  useEffect(() => {
    if (exploreCacheKey && shelf.data && shelf.dataUpdatedAt > 0) {
      writeStaleView(exploreCacheKey, shelf.data);
    }
  }, [exploreCacheKey, shelf.data, shelf.dataUpdatedAt]);
  return shelf;
}

function buildForYouShelf(
  shelfData: ExploreResponse | undefined,
  madeForYouData: MadeForYouResponse | undefined,
  weeklyPlaylists: readonly BrowseShelfPlaylist[] | undefined,
  communityData: ReturnType<typeof useCommunityPlaylists>["data"],
): BrowseShelfPlaylist[] {
  const editorial: BrowseShelfPlaylist[] = [...(shelfData?.forYou ?? [])];
  for (const [i, playlist] of (madeForYouData?.discovery ?? []).entries())
    editorial.splice(i * 3, 0, playlist);
  for (const [i, mix] of (weeklyPlaylists ?? []).entries()) editorial.splice(i * 2, 0, mix);
  return communityData && "recommended" in communityData
    ? withCommunityPicks(editorial, communityData.playlists, communityData.recommended)
    : editorial;
}

export function usePlaylistShelf(categoryId?: string) {
  const { user, hasFeature } = useAuth();
  const afterPaint = useAfterPaint();
  const canFetch = Boolean(categoryId) || afterPaint;
  const shelf = useExploreShelfQuery(user?.id, categoryId, true);
  const featured = !categoryId || categoryId === "for-you";
  const madeForYou = useMadeForYou({
    enabled: (featured || categoryId === "made-for-you") && canFetch,
  });
  const community = useCommunityPlaylists((featured || categoryId === "community") && canFetch);
  const weekly = useQuery({
    queryKey: [...queryKeys.listenBrainz(user?.id), "weekly"],
    queryFn: ({ signal }) =>
      parseResponse(discoveryClient.playlists.listenbrainz.$get({}, { init: { signal } })),
    enabled: featured && !!user && hasFeature("listenBrainzPicks") && canFetch,
    staleTime: 60 * 60 * 1000,
  });
  const forYou = useMemo(
    () => buildForYouShelf(shelf.data, madeForYou.data, weekly.data?.playlists, community.data),
    [community.data, shelf.data, madeForYou.data, weekly.data],
  );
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
