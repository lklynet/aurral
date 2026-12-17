import { queryOptions, useQuery } from "@tanstack/react-query";
import { parseResponse } from "hono/client";
import { useAuth } from "../contexts/AuthContext";
import { queryKeys } from "../queryClient";
import { hubLinkClient } from "../utils/api/clients/hubLink.ts";

function useFriendsOptions(enabled: boolean) {
  const { user, hasFeature } = useAuth();
  return queryOptions({
    queryKey: queryKeys.friends(user?.id),
    queryFn: ({ signal }) => parseResponse(hubLinkClient.friends.$get({}, { init: { signal } })),
    enabled: enabled && !!user && hasFeature("friends"),
  });
}

export function useFriends(enabled = true) {
  return useQuery({ ...useFriendsOptions(enabled), staleTime: 0 });
}

export function useHasFriendRequests(enabled: boolean) {
  const options = useFriendsOptions(enabled);
  const { data } = useQuery({
    ...options,
    select: (lists) => lists.state === "linked" && lists.incoming.length > 0,
    refetchInterval: ({ state }) => (!state.data || state.data.state === "linked" ? 60_000 : false),
    refetchOnWindowFocus: true,
  });
  return data === true;
}
