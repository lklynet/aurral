import { lazy, Suspense } from "react";
import { useQuery } from "@tanstack/react-query";
import { parseResponse } from "hono/client";
import { useAuth } from "../contexts/AuthContext";
import { useAfterPaint } from "../hooks/useAfterPaint.ts";
import { queryKeys } from "../queryClient";
import { discoveryClient } from "../utils/api/clients/discovery";

const MusicNeighborCard = lazy(() => import("./MusicNeighborCard"));

const loadNeighbor = (signal: AbortSignal) =>
  parseResponse(discoveryClient["music-neighbor"].$get({}, { init: { signal } }));

export function MusicNeighbor() {
  const { user, hasFeature } = useAuth();
  const afterPaint = useAfterPaint();
  const { data } = useQuery({
    queryKey: [...queryKeys.listenBrainz(user?.id), "neighbor"],
    queryFn: ({ signal }) => loadNeighbor(signal),
    enabled: afterPaint && !!user && hasFeature("listenBrainzPicks"),
    staleTime: (query) => (query.state.data?.neighbor ? 60 * 60 * 1000 : 60_000),
  });
  if (!data?.neighbor) return null;
  return (
    <Suspense fallback={null}>
      <MusicNeighborCard key={data.neighbor.username} neighbor={data.neighbor} />
    </Suspense>
  );
}
