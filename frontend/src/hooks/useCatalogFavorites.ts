import { useMutation, useQuery } from "@tanstack/react-query";
import { parseResponse, type InferRequestType } from "hono/client";
import { catalogIdentity } from "../../../lib/catalogFavorite.ts";
import { useAuth } from "../contexts/AuthContext";
import { useToast } from "../contexts/ToastContext";
import { queryClient, queryKeys } from "../queryClient";
import { discoveryClient } from "../utils/api/clients/discovery";
import { clearLibraryFavoritesCache, clearLibraryPageCache } from "../utils/api/endpoints/library";

const api = discoveryClient.favorites;
export type CatalogFavorite = InferRequestType<typeof api.$put>["json"]["item"];

export function useCatalogFavorites(enabled = true) {
  const { user } = useAuth();
  return useQuery({
    queryKey: [...queryKeys.catalogFavorites, user?.id],
    enabled: enabled && user?.id != null,
    staleTime: 60_000,
    queryFn: async ({ signal }) => {
      const { keys, favorites } = await parseResponse(api.$get(undefined, { init: { signal } }));
      return { keys: new Set(keys), favorites };
    },
  });
}

export function useCatalogFavoriteChange() {
  const toast = useToast();
  const { mutate, isPending } = useMutation({
    mutationFn: async (json: InferRequestType<typeof api.$put>["json"]) => {
      const result = await parseResponse(api.$put({ json }));
      clearLibraryFavoritesCache();
      clearLibraryPageCache();
      void queryClient.invalidateQueries({ queryKey: queryKeys.libraryFavorites });
      void queryClient.invalidateQueries({
        queryKey: queryKeys.libraryViewPrefix,
      });
      await queryClient.invalidateQueries({ queryKey: queryKeys.catalogFavorites });
      return result.starredAt;
    },
    onError: () => toast.showError("Couldn’t update favorites. Try again."),
    onSuccess: (starredAt, change) => {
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
  return { mutate, isPending };
}

export function useCatalogFavorite(item: CatalogFavorite | null) {
  const { mutate, isPending } = useCatalogFavoriteChange();
  const { data, isError, refetch } = useCatalogFavorites(Boolean(item));
  const active = !!item && !!data?.keys.has(item.kind + ":" + catalogIdentity(item));
  const toggle = () => {
    if (!data && isError) {
      void refetch();
      return;
    }
    if (item && data && !isPending) mutate({ item, starred: !active });
  };
  return { active, pending: isPending || (!data && !isError), toggle };
}
