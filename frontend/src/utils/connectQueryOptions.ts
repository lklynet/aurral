import { queryOptions } from "@tanstack/react-query";
import { parseResponse } from "hono/client";
import { queryKeys } from "../queryClient.ts";
import { connectClient } from "./api/clients/connect.ts";

type MaybeId = string | number | null | undefined;

export const connectStatusQueryOptions = queryOptions({
  queryKey: queryKeys.connectStatus,
  queryFn: ({ signal }) => parseResponse(connectClient.$get({}, { init: { signal } })),
});

export const connectAccountQueryOptions = (userId: MaybeId) =>
  queryOptions({
    queryKey: queryKeys.connectAccount(userId),
    queryFn: ({ signal }) => parseResponse(connectClient.account.$get({}, { init: { signal } })),
  });
