import { useMutation, useQuery } from "@tanstack/react-query";
import { parseResponse } from "hono/client";
import { useAuth } from "../contexts/AuthContext";
import { discoveryClient } from "../utils/api/clients/discovery.ts";
import { queryClient, queryKeys } from "../queryClient.ts";
import { getApiErrorMessage } from "../utils/api/errors.ts";

const nearby = discoveryClient["nearby-shows"];
type LocationChoice = Parameters<typeof nearby.location.$put>[0]["json"];

export function useNearbyShows({ enabled = true }: { enabled?: boolean } = {}) {
  const { user } = useAuth();
  const queryKey = queryKeys.nearbyShows(user?.id);
  const query = useQuery({
    queryKey,
    queryFn: ({ signal }) => parseResponse(nearby.$get({ query: {} }, { init: { signal } })),
    enabled,
    staleTime: 5 * 60 * 1000,
  });
  const change = useMutation({
    mutationFn: (json: LocationChoice) => parseResponse(nearby.location.$put({ json })),
    onSuccess: async () => {
      await Promise.all([
        queryClient.invalidateQueries({ queryKey }),
        queryClient.invalidateQueries({ queryKey: queryKeys.artistShows() }),
      ]);
    },
  });
  const location = query.data?.location;
  const error = change.error ?? query.error;
  return {
    data: query.data,
    loading: query.isLoading,
    error: error ? getApiErrorMessage(error, "Couldn’t load nearby shows.") : null,
    locationLabel: location?.label || location?.postalCode || "your area",
    control: {
      location,
      disabled: change.isPending,
      onChange: change.mutate,
    },
  };
}
