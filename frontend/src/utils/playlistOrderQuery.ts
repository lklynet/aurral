import { queryOptions } from "@tanstack/react-query";
import { parseResponse } from "hono/client";
import { queryKeys } from "../queryClient.ts";
import { playlistJobsClient } from "./api/clients/playlistJobs.ts";
import { usersClient } from "./api/clients/users.ts";

export const playlistOrderQueryOptions = (userId: string | number | null | undefined) =>
  queryOptions({
    queryKey: queryKeys.myPlaylistOrder(userId),
    queryFn: ({ signal }) =>
      parseResponse(usersClient.me["playlist-order"].$get({}, { init: { signal } })),
    enabled: userId != null,
    staleTime: 60 * 60 * 1000,
  });

export const playlistStatusQueryOptions = () =>
  queryOptions({
    queryKey: queryKeys.playlistStatus,
    queryFn: ({ signal }) =>
      parseResponse(playlistJobsClient.status.$get(undefined, { init: { signal } })),
    staleTime: 4_000,
  });
