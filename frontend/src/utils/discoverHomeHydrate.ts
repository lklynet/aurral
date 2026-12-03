import type { InferResponseType } from "hono/client";
import { queryClient, queryKeys } from "../queryClient.ts";
import type { discoveryClient } from "./api/clients/discovery.ts";
import { clearBootDiscoverHome, peekBootDiscoverHome } from "./bootPrefetch.ts";
import { normalizeDiscoveryData } from "./discoverUtils.ts";
import { normalizeDiscoveryFeedbackList } from "./discoveryFeedback.ts";

export type DiscoverHomePayload = InferResponseType<typeof discoveryClient.home.$get, 200>;

export function hydrateBootDiscoverHome(
  userId: number | null | undefined,
): DiscoverHomePayload | null {
  const raw = peekBootDiscoverHome();
  if (!raw || typeof raw !== "object" || !("discover" in raw) || !("recentlyAdded" in raw)) {
    return null;
  }
  clearBootDiscoverHome();
  const home = raw as DiscoverHomePayload;
  queryClient.setQueryData(queryKeys.discovery(userId), normalizeDiscoveryData(home.discover));
  queryClient.setQueryData(queryKeys.discoveryStatus(userId), home.status);
  queryClient.setQueryData(
    queryKeys.tasteFeedback(userId),
    normalizeDiscoveryFeedbackList({ feedback: home.feedback }),
  );
  queryClient.setQueryData(queryKeys.recentlyAdded(userId), home.recentlyAdded);
  queryClient.setQueryData(queryKeys.recentReleases(userId), home.recentReleases);
  for (const [id, inLibrary] of Object.entries(home.libraryLookup || {})) {
    queryClient.setQueryData(queryKeys.libraryLookup(id), inLibrary);
  }
  return home;
}
