import { useCallback, useMemo } from "react";
import { useQuery } from "@tanstack/react-query";
import { playlistSourceKey } from "../../../lib/importProviders.ts";
import { useParams } from "react-router";
import { useAuth } from "../contexts/AuthContext";
import {
  communityPlaylistsQueryOptions,
  madeForYouQueryOptions,
  playlistShelfQueryOptions,
  playlistStatusQueryOptions,
} from "../queryOptions.ts";
import {
  BROWSE_IMPORT_PROVIDERS,
  type BrowseProvider,
  type ShelfScope,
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

export function usePlaylistShelf(scope?: ShelfScope) {
  const { user } = useAuth();
  const { categoryId } = useParams();
  const shelf = useQuery({
    ...playlistShelfQueryOptions(user?.id, scope, categoryId),
    enabled: !!user && categoryId !== "made-for-you" && categoryId !== "community",
  });
  const featured = !categoryId || categoryId === "for-you";
  const madeForYou = useMadeForYou({ enabled: featured || categoryId === "made-for-you" });
  const community = useCommunityPlaylists(featured || categoryId === "community");
  const forYou = useMemo(() => {
    const shared = community.data;
    const editorial = [...(shelf.data?.forYou ?? [])];
    for (const [i, playlist] of (madeForYou.data?.discovery ?? []).entries())
      editorial.splice(i * 3, 0, playlist);
    return shared && "recommended" in shared
      ? withCommunityPicks(editorial, shared.playlists, shared.recommended)
      : editorial;
  }, [community.data, shelf.data, madeForYou.data]);
  return { shelf, madeForYou, community, forYou };
}

function useCommunityPlaylists(enabled: boolean) {
  const { user, hasFeature } = useAuth();
  return useQuery({
    ...communityPlaylistsQueryOptions(user?.id),
    enabled: enabled && !!user && hasFeature("communityPlaylists"),
  });
}

export function useSyncedPlaylistIds() {
  const { user } = useAuth();
  const { data: playlists } = useQuery({
    ...playlistStatusQueryOptions(),
    enabled: false,
    select: (status) => status.staticPlaylists,
  });
  const ids = useMemo(() => {
    const result = new Map<string, string>();
    for (const { id, ownerUserId, importSource } of playlists ?? []) {
      if (ownerUserId === user?.id && importSource?.syncEnabled && importSource.externalId) {
        result.set(playlistSourceKey(importSource.provider, importSource.externalId), id);
      }
    }
    return result;
  }, [playlists, user?.id]);
  return useCallback(
    ({ provider, id }: { provider: BrowseProvider; id: string }) =>
      ids.get(playlistSourceKey(BROWSE_IMPORT_PROVIDERS[provider], id)),
    [ids],
  );
}

export const playlistCategoryPath = (id: string) => `/discover/playlists/${encodeURIComponent(id)}`;
