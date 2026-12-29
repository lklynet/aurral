import { useEffect, useMemo, useRef } from "react";
import { useQuery } from "@tanstack/react-query";
import { useAuth } from "../contexts/AuthContext";
import { useAfterPaint } from "../hooks/useAfterPaint.ts";
import { useArtistTasteFeedback } from "../hooks/useArtistTasteFeedback";
import { useDiscoveryStatus } from "../hooks/useDiscoveryStatus";
import { queryClient } from "../queryClient.ts";
import { discoveryQueryOptions } from "../queryOptions.ts";
import { hiddenArtistKeys } from "../../../lib/discoveryFeedback.ts";

import { readStoredDiscoveryData, writeStoredDiscoveryData } from "../utils/discoverUtils";
import { getApiErrorText } from "../utils/api/errors.ts";

export function useDiscoveryRecommendations() {
  const { user } = useAuth();
  const afterPaint = useAfterPaint();
  const options = discoveryQueryOptions(user?.id);
  const initialData = useMemo(() => readStoredDiscoveryData(user?.id) || undefined, [user?.id]);
  const discoveryQuery = useQuery({ ...options, initialData, initialDataUpdatedAt: 0 });
  const data = discoveryQuery.data || null;
  const { queryKey } = options;
  const {
    lookup: artistFeedbackLookup,
    submitFeedback: handleDiscoveryFeedback,
    feedbackList,
  } = useArtistTasteFeedback({ enabled: afterPaint });
  const hidden = useMemo(() => hiddenArtistKeys(feedbackList), [feedbackList]);
  const { status: discoveryStatus } = useDiscoveryStatus({ enabled: afterPaint });
  const previousDiscoveryStatusRef = useRef<typeof discoveryStatus>(null);

  useEffect(() => {
    if (data) writeStoredDiscoveryData(data, user?.id);
  }, [user?.id, data]);

  useEffect(() => {
    const previous = previousDiscoveryStatusRef.current;
    previousDiscoveryStatusRef.current = discoveryStatus;
    if (!previous || !discoveryStatus) return;
    const finished = previous.isUpdating && !discoveryStatus.isUpdating;
    if (finished || previous.lastUpdated !== discoveryStatus.lastUpdated) {
      queryClient.invalidateQueries({ queryKey });
    }
  }, [queryKey, discoveryStatus]);

  const error = discoveryQuery.error
    ? getApiErrorText(discoveryQuery.error, "message") || "Failed to load discovery data"
    : null;

  return {
    data,
    hidden,
    error,
    isPending: discoveryQuery.isPending,
    isFetching: discoveryQuery.isFetching,
    refetch: discoveryQuery.refetch,
    discoveryStatus,
    artistFeedbackLookup,
    handleDiscoveryFeedback,
  };
}
