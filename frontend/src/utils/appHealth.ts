import { parseResponse, type InferResponseType } from "hono/client";
import { healthClient } from "./api/clients/health.ts";
import { queryClient, queryKeys } from "../queryClient.ts";
import { activeServer, HOSTED, updateActiveServer } from "./server.ts";
import {
  clearBootBootstrap,
  clearBootLibraryHome,
  clearBootResponses,
  consumeBootBootstrap,
} from "./bootPrefetch.ts";
import { clearCachedBootstrap, writeCachedBootstrap } from "./authBootstrapCache.ts";
import { clearStaleViews } from "./staleViewCache.ts";

export type BootstrapPayload = InferResponseType<typeof healthClient.bootstrap.$get, 200>;
export type HealthResponse = InferResponseType<typeof healthClient.$get, 200>;

export const fetchHealth = (signal?: AbortSignal) =>
  parseResponse(healthClient.$get({}, { init: { signal } }));

export const refetchHealth = () =>
  queryClient.fetchQuery({
    queryKey: queryKeys.appHealth,
    queryFn: ({ signal }) => fetchHealth(signal),
    staleTime: 0,
  });

export const invalidateBootstrapCache = () => {
  clearBootBootstrap();
  clearBootLibraryHome();
  clearBootResponses();
  clearCachedBootstrap();
  clearStaleViews();
  queryClient.removeQueries({ queryKey: queryKeys.authBootstrap });
};

export const getBootstrapStatus = () =>
  queryClient.fetchQuery({
    queryKey: queryKeys.authBootstrap,
    queryFn: async ({ signal }) => {
      const preloaded = consumeBootBootstrap();
      const preloadedPayload = preloaded ? await preloaded : null;
      const bootstrap =
        preloadedPayload && typeof preloadedPayload === "object" && "status" in preloadedPayload
          ? preloadedPayload
          : await parseResponse(healthClient.bootstrap.$get({}, { init: { signal } }));
      const username = bootstrap.user?.username;
      if (HOSTED && username && username !== activeServer?.username) {
        updateActiveServer({ username });
      }
      writeCachedBootstrap(bootstrap);
      return bootstrap;
    },
    staleTime: 25_000,
  });
