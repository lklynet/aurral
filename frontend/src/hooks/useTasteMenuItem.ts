import { useQuery } from "@tanstack/react-query";
import { parseResponse } from "hono/client";
import { MinusCircle, PlusCircle } from "../components/icons";
import type { LibraryMenuItem } from "../components/LibraryItemMenu";
import { useAuth } from "../contexts/AuthContext";
import { useToast } from "../contexts/ToastContext";
import { queryClient, queryKeys } from "../queryClient";
import { playEventsClient } from "../utils/api/clients/playEvents";

const api = playEventsClient["taste-exclusions"];

export function useTasteMenuItem() {
  const { user, hasFeature } = useAuth();
  const { showError, showSuccess } = useToast();
  const queryKey = queryKeys.tasteExclusions(user?.id);
  const enabled = user?.id != null && hasFeature("tasteProfile");
  const { data } = useQuery({
    queryKey,
    enabled,
    refetchOnWindowFocus: true,
    staleTime: 60_000,
    queryFn: async ({ signal }) =>
      new Set(await parseResponse(api.$get(undefined, { init: { signal } }))),
  });

  return (key: string | undefined): LibraryMenuItem | null => {
    if (!enabled || !data || !key) return null;
    const excluded = data.has(key);
    return {
      id: "taste-profile",
      label: excluded ? "Include in taste profile" : "Exclude from taste profile",
      icon: excluded ? PlusCircle : MinusCircle,
      onSelect: async () => {
        try {
          await parseResponse(api.$put({ json: { key, excluded: !excluded } }));
          queryClient.setQueryData(queryKey, (current: Set<string> | undefined) => {
            const next = new Set(current);
            if (excluded) next.delete(key);
            else next.add(key);
            return next;
          });
          showSuccess(excluded ? "Included in taste profile" : "Excluded from taste profile");
        } catch {
          showError("Couldn’t update your taste profile. Try again.");
        }
      },
    };
  };
}
