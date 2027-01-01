import { useMutation, useQuery } from "@tanstack/react-query";
import { parseResponse, type InferRequestType } from "hono/client";
import { catalogIdentity } from "../../../lib/catalogIdentity.ts";
import { GUEST } from "../utils/server.ts";
import { useAuth } from "../contexts/AuthContext";
import { useAfterPaint } from "./useAfterPaint.ts";
import { useToast } from "../contexts/ToastContext";
import { queryClient, queryKeys } from "../queryClient";
import { getApiErrorText } from "../utils/api/errors";
import { discoveryClient } from "../utils/api/clients/discovery";
import { clearLibraryFavoritesCache, clearLibraryPageCache } from "../utils/api/endpoints/library";
import { useFavoriteChanges } from "./useLibraryFavorite";

const api = discoveryClient.favorites;
type Change = InferRequestType<typeof api.$put>["json"];
export type CatalogFavorite = Change["item"];

const favoriteKey = (item: CatalogFavorite) => item.kind + ":" + catalogIdentity(item);

export function useCatalogFavorites(enabled = true) {
  const { user } = useAuth();
  const afterPaint = useAfterPaint();
  return useQuery({
    queryKey: [...queryKeys.catalogFavorites, user?.id],
    enabled: enabled && afterPaint && user?.id != null,
    staleTime: 60_000,
    queryFn: async ({ signal }) => {
      const { keys, favorites } = await parseResponse(api.$get(undefined, { init: { signal } }));
      return { keys: new Set(keys), favorites };
    },
  });
}

export function useCatalogFavoriteChange(key = "") {
  const { user } = useAuth();
  const toast = useToast();
  const { mutationKey, pending } = useFavoriteChanges(key);
  const { mutate, isPending } = useMutation({
    mutationKey,
    mutationFn: async ({ item, starred, starredAt }: Change & { id: string; source?: "menu" }) => {
      const result = await parseResponse(api.$put({ json: { item, starred, starredAt } }));
      clearLibraryFavoritesCache();
      clearLibraryPageCache();
      void queryClient.invalidateQueries({ queryKey: queryKeys.libraryFavorites });
      void queryClient.invalidateQueries({
        queryKey: queryKeys.libraryViewPrefix,
      });
      if (item.kind === "playlist" && item.provider !== "mix") {
        const queryKey =
          item.provider === "community"
            ? queryKeys.communityPlaylists(user?.id)
            : queryKeys.playlistShelf(user?.id);
        void queryClient.invalidateQueries({ queryKey, refetchType: "none" });
      }
      await queryClient.invalidateQueries({ queryKey: queryKeys.catalogFavorites });
      return result.starredAt;
    },
    onError: (error) =>
      toast.showError(
        (GUEST && getApiErrorText(error, "message")) || "Couldn’t update favorites. Try again.",
      ),
    onSuccess: (starredAt, change) => {
      if (change.starred && change.source === "menu" && !change.starredAt) {
        toast.showSuccess(`Added ${change.item.name} to favorites`);
      }
      if (change.starred || !starredAt) return;
      toast.addToast(
        {
          message: "Removed " + change.item.name + " from favorites",
          action: { label: "Undo", onClick: () => mutate({ ...change, starred: true, starredAt }) },
          duration: 8000,
        },
        "success",
      );
    },
  });
  return {
    mutate: (change: Change, source?: "menu") =>
      mutate({ ...change, source, id: favoriteKey(change.item) }),
    isPending: isPending || pending.length > 0,
    saving: pending[0]?.starred,
  };
}

export function useCatalogFavoriteControls(enabled: boolean) {
  const { mutate } = useCatalogFavoriteChange();
  const { pending } = useFavoriteChanges();
  const { data, isError, refetch } = useCatalogFavorites(enabled);
  return (item: CatalogFavorite) => {
    const key = favoriteKey(item);
    const saving = pending.find((change) => change?.id === key);
    const active = saving?.starred ?? Boolean(data?.keys.has(key));
    return {
      active,
      pending: Boolean(saving) || (!data && !isError),
      onToggle: (source?: "menu") => {
        if (!data) void refetch();
        else if (!saving) mutate({ item, starred: !active }, source);
      },
    };
  };
}

export function useCatalogFavorite(item: CatalogFavorite | null, image?: string | null) {
  const key = item ? favoriteKey(item) : "";
  const { mutate, isPending, saving } = useCatalogFavoriteChange(key);
  const { data, isError, refetch } = useCatalogFavorites(Boolean(item));
  const active = saving ?? Boolean(data?.keys.has(key));
  const onToggle = (source?: "menu") => {
    if (!data && isError) {
      void refetch();
      return;
    }
    if (item && data && !isPending) {
      const favorite = GUEST && image ? { ...item, image } : item;
      mutate({ item: favorite, starred: !active }, source);
    }
  };
  return { active, pending: isPending || (!data && !isError), onToggle };
}
