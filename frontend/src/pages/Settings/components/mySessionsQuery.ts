import { queryOptions } from "@tanstack/react-query";
import { parseResponse } from "hono/client";
import { queryKeys } from "../../../queryClient.ts";
import { authClient } from "../../../utils/api/clients/auth.ts";

export const mySessionsQuery = (userId: number) =>
  queryOptions({
    queryKey: queryKeys.mySessions(userId),
    queryFn: ({ signal }) => parseResponse(authClient.sessions.$get({}, { init: { signal } })),
  });
