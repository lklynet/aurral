import { useState, useEffect, useMemo } from "react";
import { useQuery } from "@tanstack/react-query";
import { parseResponse, type InferResponseType } from "hono/client";
import { libraryMiscClient } from "../utils/api/clients/libraryMisc.ts";
import type { ArtistsInLibrary } from "../utils/api/endpoints/library.ts";
import { useNearbyShows } from "../hooks/useNearbyShows";
import { useAfterPaint } from "../hooks/useAfterPaint.ts";
import {
  readStoredRecentlyAdded,
  writeStoredRecentlyAdded,
  readStoredRecentReleases,
  writeStoredRecentReleases,
  getStoredRecentlyAddedAt,
  getStoredRecentReleasesAt,
} from "../utils/discoverUtils";
import { hydrateBootDiscoverHome } from "../utils/discoverHomeHydrate.ts";
import { useDiscoveryRecommendations } from "./useDiscoveryRecommendations";

import { useWebSocketChannel } from "../hooks/useWebSocket";
import { useToast } from "../contexts/ToastContext";
import { useAuth } from "../contexts/AuthContext";
import { queryClient, queryKeys } from "../queryClient.ts";
import type { RecentRelease } from "./useReleaseAlbumAction.ts";

type RecentlyAdded = InferResponseType<typeof libraryMiscClient.recent.$get, 200>;

function useStoredLibraryFeeds(
  userId: number | string | undefined,
  showError: (message: string) => void,
) {
  const recentlyAddedInitial = useMemo(
    () => readStoredRecentlyAdded(userId) || undefined,
    [userId],
  );
  const recentReleasesInitial = useMemo(
    () => readStoredRecentReleases(userId) || undefined,
    [userId],
  );
  const recentlyAddedQuery = useQuery({
    queryKey: queryKeys.recentlyAdded(userId),
    queryFn: ({ signal }) =>
      parseResponse(libraryMiscClient.recent.$get(undefined, { init: { signal } })),
    initialData: recentlyAddedInitial,
    initialDataUpdatedAt: recentlyAddedInitial ? getStoredRecentlyAddedAt(userId) : undefined,
    staleTime: 5 * 60 * 1000,
  });
  const recentReleasesQuery = useQuery({
    queryKey: queryKeys.recentReleases(userId),
    queryFn: ({ signal }) =>
      parseResponse(libraryMiscClient["recent-releases"].$get(undefined, { init: { signal } })),
    initialData: recentReleasesInitial,
    initialDataUpdatedAt: recentReleasesInitial ? getStoredRecentReleasesAt(userId) : undefined,
    staleTime: 5 * 60 * 1000,
  });

  useEffect(() => {
    if (recentlyAddedQuery.data) writeStoredRecentlyAdded(recentlyAddedQuery.data, userId);
  }, [userId, recentlyAddedQuery.data]);

  useEffect(() => {
    if (recentReleasesQuery.data) writeStoredRecentReleases(recentReleasesQuery.data, userId);
  }, [userId, recentReleasesQuery.data]);

  useEffect(() => {
    if (recentlyAddedQuery.error)
      showError(recentlyAddedQuery.error.message || "Failed to load recently added");
  }, [recentlyAddedQuery.error, showError]);

  useEffect(() => {
    if (recentReleasesQuery.error)
      showError(recentReleasesQuery.error.message || "Failed to load recent releases");
  }, [recentReleasesQuery.error, showError]);

  const recentlyAdded: RecentlyAdded = recentlyAddedQuery.data || [];
  const recentReleases: RecentRelease[] = recentReleasesQuery.data || [];
  return {
    recentlyAdded,
    recentlyAddedPending: recentlyAddedQuery.isPending,
    recentReleases,
    recentReleasesPending: recentReleasesQuery.isPending,
  };
}

export function useDiscoverData() {
  const { user: authUser, bootstrap } = useAuth();
  const { showError } = useToast();
  const afterPaint = useAfterPaint();
  const [hydratedHome] = useState(() => hydrateBootDiscoverHome(authUser?.id));
  const ticketmasterConfigured = bootstrap?.ticketmasterConfigured === true;
  const {
    data: nearbyShowsData,
    loading: nearbyShowsLoading,
    error: nearbyShowsError,
    locationMode: nearbyLocationMode,
    appliedZip: appliedNearbyZip,
    appliedCountry: appliedNearbyCountry,
    setLocationMode: setNearbyLocationMode,
    setAppliedZip: setAppliedNearbyZip,
  } = useNearbyShows({ enabled: afterPaint && ticketmasterConfigured });

  const { data, error, discoveryStatus, artistFeedbackLookup, handleDiscoveryFeedback } =
    useDiscoveryRecommendations();
  const { recentlyAdded, recentlyAddedPending, recentReleases, recentReleasesPending } =
    useStoredLibraryFeeds(authUser?.id, showError);
  const [libraryLookup, setLibraryLookup] = useState<ArtistsInLibrary>(
    () => hydratedHome?.libraryLookup ?? {},
  );

  useWebSocketChannel("library", (msg) => {
    if (msg.type === "library_scan_completed") {
      queryClient.invalidateQueries({
        queryKey: queryKeys.recentlyAdded(authUser?.id),
      });
    }
    if (msg.type !== "release_metadata_refreshed") return;
    queryClient.invalidateQueries({ queryKey: queryKeys.releases() });
  });

  return {
    authUser,
    data,
    hasInitialServerLayout: hydratedHome !== null,
    initialServerLayout: hydratedHome?.layout ?? null,
    recentlyAdded,
    recentlyAddedPending,
    recentReleases,
    recentReleasesPending,
    error,
    libraryLookup,
    setLibraryLookup,
    artistFeedbackLookup,
    nearbyShowsData,
    ticketmasterConfigured,
    nearbyShowsLoading,
    nearbyShowsError,
    nearbyLocationMode,
    appliedNearbyCountry,
    setNearbyLocationMode,
    appliedNearbyZip,
    setAppliedNearbyZip,
    discoveryStatus,
    handleDiscoveryFeedback,
  };
}
