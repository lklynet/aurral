import { lazy, Suspense } from "react";
import { useQuery } from "@tanstack/react-query";
import { parseResponse } from "hono/client";
import { useAuth } from "../contexts/AuthContext";
import { useAfterPaint } from "../hooks/useAfterPaint.ts";
import { usePluginPlacements } from "../hooks/usePluginActions.ts";
import { queryKeys } from "../queryClient.ts";
import { pluginsClient } from "../utils/api/clients/plugins.ts";

const PluginSectionList = lazy(async () => {
  const [module] = await Promise.all([
    import("./PluginSectionList.tsx"),
    import("./PluginSectionList.css"),
  ]);
  return module;
});

type Placement = "artist" | "album" | "playlist" | "discover";

type Target = {
  artistId?: string | number | null;
  artistMbid?: string | null;
  artistName?: string | null;
  albumId?: string | number | null;
  releaseGroupMbid?: string | null;
  albumTitle?: string | null;
  playlistId?: string | null;
};

const SECTIONS_STALE_MS = 2 * 60_000;

function buildSectionQueryParams(target: Target) {
  const params: Record<string, string> = {};
  for (const [key, value] of Object.entries(target) as [
    string,
    string | number | null | undefined,
  ][]) {
    if (value !== undefined && value !== null && value !== "") {
      params[key] = String(value);
    }
  }
  return params;
}

export default function PluginContextualSections({
  placement,
  target = {},
}: {
  placement: Placement;
  target?: Target;
}) {
  const { user, hasFeature } = useAuth();
  const afterPaint = useAfterPaint();
  const placements = usePluginPlacements();
  const queryParams = buildSectionQueryParams(target);
  const hasTarget = placement === "discover" || Object.keys(queryParams).length > 0;
  const enabled = Boolean(
    afterPaint &&
    user &&
    hasFeature("pluginSections") &&
    placements.sections[placement] &&
    hasTarget,
  );

  const { data } = useQuery({
    queryKey: queryKeys.pluginSections(user?.id, placement, JSON.stringify(queryParams)),
    enabled,
    staleTime: SECTIONS_STALE_MS,
    retry: false,
    queryFn: ({ signal }) =>
      parseResponse(
        pluginsClient.sections[":placement"].$get(
          { param: { placement }, query: queryParams },
          { init: { signal } },
        ),
      ),
  });

  const groups = data?.groups ?? [];
  if (!groups.length) return null;

  const titles = groups
    .flatMap((group) => group.sections.map((section) => section.title ?? ""))
    .filter(Boolean);
  const showSourceLabel = groups.length > 1 || new Set(titles).size < titles.length;

  return (
    <div className="plugin-contextual">
      <Suspense fallback={null}>
        {groups.map((group) => (
          <PluginSectionList
            key={group.pluginId}
            pluginId={group.pluginId}
            pluginName={group.pluginName}
            origin={{ placement }}
            sections={group.sections}
            showSourceLabel={showSourceLabel}
          />
        ))}
      </Suspense>
    </div>
  );
}
