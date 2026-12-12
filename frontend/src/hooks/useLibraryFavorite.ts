import { useMutation, useMutationState } from "@tanstack/react-query";
import { useAuth } from "../contexts/AuthContext";
import { useToast } from "../contexts/ToastContext";
import { queryClient, queryKeys } from "../queryClient";
import { updateLibraryFavorites } from "../utils/api/endpoints/library";
import { getApiErrorText } from "../utils/api/errors";
import { showFavoriteRemoved } from "../utils/favoriteUndo";

type Change = { id: string; starred: boolean };
type Favorite = { id: string; active: boolean; apply: (active: boolean) => void };

function favoriteChange(variables: unknown) {
  if (
    !variables ||
    typeof variables !== "object" ||
    !("id" in variables) ||
    !("starred" in variables)
  )
    return null;
  const { id, starred } = variables;
  return typeof id === "string" && typeof starred === "boolean" ? { id, starred } : null;
}

export function useFavoriteChanges(id?: string) {
  const { user } = useAuth();
  const mutationKey = ["library-favorite", user?.id];
  const pending = useMutationState({
    filters: {
      mutationKey,
      status: "pending",
      predicate: ({ state }) => id === undefined || favoriteChange(state.variables)?.id === id,
    },
    select: ({ state }) => favoriteChange(state.variables),
  });
  return { mutationKey, pending };
}

export function useLibraryFavorite({ demo = false, fromLibrary = false } = {}) {
  const toast = useToast();
  const { mutationKey, pending } = useFavoriteChanges();
  const { mutateAsync } = useMutation({
    mutationKey,
    mutationFn: ({ id, starred }: Change) => updateLibraryFavorites([id], starred),
  });
  const refreshLibrary = () =>
    queryClient.invalidateQueries({
      queryKey: queryKeys.libraryViewPrefix,
      refetchType: fromLibrary ? "none" : "active",
    });

  return (name: string, { id, active, apply }: Favorite) => {
    const saving = pending.find((change) => change?.id === id);
    return {
      active: saving?.starred ?? active,
      pending: Boolean(saving),
      onToggle: async (source?: "menu") => {
        if (!id || id.endsWith(":") || saving) return;
        const starred = !active;
        if (demo) {
          apply(starred);
          return;
        }
        try {
          const result = await mutateAsync({ id, starred });
          apply(starred);
          void refreshLibrary();
          if (starred && source === "menu") toast.showSuccess(`Added ${name} to favorites`);
          if (!starred) {
            showFavoriteRemoved(toast, {
              name,
              removed: result.removed,
              restore: () => apply(true),
              revert: () => apply(false),
              onRestored: refreshLibrary,
            });
          }
        } catch (error) {
          toast.showError(
            `Couldn’t update favorites for ${name}. ${getApiErrorText(error, "message") || "Try again."}`,
          );
        }
      },
    };
  };
}
