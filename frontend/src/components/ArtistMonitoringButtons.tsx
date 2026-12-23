import { GUEST } from "../utils/server.ts";
import { lazy, Suspense, useState } from "react";
import { skipToken, useQuery } from "@tanstack/react-query";
import { parseResponse, type InferResponseType } from "hono/client";
import { SlidersHorizontal, UserMinus, UserPlus } from "./icons";

const ArtistMonitoringRulesDialog = lazy(() =>
  import("./ArtistMonitoringRulesDialog").then((module) => ({
    default: module.ArtistMonitoringRulesDialog,
  })),
);
import { useToast } from "../contexts/ToastContext";
import { queryClient, queryKeys } from "../queryClient.ts";
import { libraryArtistsClient } from "../utils/api/clients/libraryArtists.ts";
import { updateLibraryArtist } from "../utils/api/endpoints/library.ts";
import { describeMonitoringError } from "../utils/monitoring.ts";
import {
  buildArtistMonitoringItems,
  describeArtistMonitoringChange,
  isArtistMonitored,
} from "../utils/artistMonitoring.ts";

type MonitoringData = InferResponseType<
  (typeof libraryArtistsClient.artists)[":mbid"]["monitoring"]["$get"],
  200
>;
type MonitoringRequest = Parameters<
  Parameters<typeof buildArtistMonitoringItems>[0]["onSelect"]
>[0];

interface UseArtistMonitoringOptions {
  mbid: string | null | undefined;
  artistName?: string;
  canChange?: boolean;
  canAdd?: boolean;
  onChanged?: (() => unknown) | null;
}

const isUnchanged = (state: MonitoringData | null, { monitoring }: MonitoringRequest) => {
  if (!state || state.added === false) return monitoring.monitored === false;
  const { monitored, useDefault, rules } = monitoring;
  if (monitored !== isArtistMonitored(state)) return false;
  return useDefault === undefined && rules === undefined;
};

const optimisticState = (existing: MonitoringData | undefined, request: MonitoringRequest) => {
  if (!existing) return existing;
  const { monitored, useDefault } = request.monitoring;
  return {
    ...existing,
    added: true,
    monitored,
    ...(monitored && { useDefault: useDefault !== false }),
  };
};

const canMonitorArtist = (state: MonitoringData | null, canChange: boolean, canAdd: boolean) => {
  if (!state) return false;
  return canChange && (state.added || canAdd);
};

const inFlightArtistMbids = new Set<string>();

export function useArtistMonitoring(options: UseArtistMonitoringOptions) {
  const { mbid, artistName = "", canChange = false, canAdd = false, onChanged = null } = options;
  const { showSuccess, showError } = useToast();
  const [pending, setPending] = useState(false);
  const [rulesOpen, setRulesOpen] = useState(false);
  const monitoringQuery = useQuery({
    queryKey: queryKeys.artistMonitoring(mbid),
    queryFn: mbid
      ? ({ signal }) =>
          parseResponse(
            libraryArtistsClient.artists[":mbid"].monitoring.$get(
              { param: { mbid: encodeURIComponent(mbid) } },
              { init: { signal } },
            ),
          )
      : skipToken,
    enabled: !GUEST,
    staleTime: 0,
  });
  const state = monitoringQuery.data || null;
  const name = artistName || "this artist";

  const choose = async (request: MonitoringRequest) => {
    if (!mbid || inFlightArtistMbids.has(mbid)) return false;
    if (isUnchanged(state, request)) return true;
    const queryKey = queryKeys.artistMonitoring(mbid);
    const adding = state?.added === false;
    inFlightArtistMbids.add(mbid);
    setPending(true);
    await queryClient.cancelQueries({ queryKey });
    const previous = queryClient.getQueryData(queryKey);
    const optimistic = queryClient.setQueryData<MonitoringData>(queryKey, (existing) =>
      optimisticState(existing, request),
    );
    try {
      const response = await updateLibraryArtist(mbid, { ...request, artistName: name });
      if (adding) queryClient.setQueryData(queryKeys.libraryLookup(mbid), true);
      showSuccess(describeArtistMonitoringChange({ name, request, response }));
      await queryClient.invalidateQueries({ queryKey: queryKeys.libraryArtist(mbid) });
      await onChanged?.();
      return true;
    } catch (error) {
      if (queryClient.getQueryData(queryKey) === optimistic)
        queryClient.setQueryData(queryKey, previous);
      showError(
        `Could not ${adding ? "add" : "update download rules for"} ${name}. ${adding ? "Nothing was added." : "Nothing changed."} ${describeMonitoringError(error, "Try again.")}`,
      );
      return false;
    } finally {
      inFlightArtistMbids.delete(mbid);
      setPending(false);
      void queryClient.invalidateQueries({ queryKey });
    }
  };

  const reason = (() => {
    if (monitoringQuery.isError)
      return "Could not check whether you follow this artist. Reload the page to try again.";
    if (!state) return "Checking follow status";
    return null;
  })();

  const canMonitor = canMonitorArtist(state, canChange, canAdd);
  const followIcon = isArtistMonitored(state) ? UserMinus : UserPlus;

  return {
    pending,
    reason,
    monitoringItems: canMonitor
      ? buildArtistMonitoringItems({
          state,
          onSelect: choose,
          onEditRules: () => setRulesOpen(true),
        }).map((item) => ({
          ...item,
          disabled: pending,
          icon: item.id === "monitor:rules" ? SlidersHorizontal : followIcon,
        }))
      : [],
    dialog:
      mbid && rulesOpen ? (
        <Suspense fallback={null}>
          <ArtistMonitoringRulesDialog
            open={rulesOpen}
            mbid={mbid}
            artistName={name}
            state={state}
            saving={pending}
            onClose={() => setRulesOpen(false)}
            onError={showError}
            onSave={async (monitoring) => {
              if (await choose({ monitoring })) setRulesOpen(false);
            }}
          />
        </Suspense>
      ) : null,
  };
}
