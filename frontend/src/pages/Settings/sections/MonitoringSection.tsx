import { useState } from "react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { parseResponse, type InferResponseType } from "hono/client";
import { DotLoader } from "../../../components/DotLoader";
import { MonitoringRulesFields } from "../../../components/MonitoringRulesFields";
import { queryClient, queryKeys } from "../../../queryClient.ts";
import type { MonitoringExclusion } from "../../../../../backend/services/monitoringStore.ts";
import { libraryMonitoringClient } from "../../../utils/api/clients/libraryMonitoring.ts";
import { slowLibraryFetch } from "../../../utils/api/endpoints/library.ts";
import { describeMonitoringError } from "../../../utils/monitoring.ts";
import { formatDate } from "../../../utils/dateTime";
import {
  describeDownloadCount,
  describeMonitoringRules,
  plural,
} from "../../../utils/monitoringRules.ts";
import { useServerSettings } from "../SettingsProviders";
import {
  SettingsActions,
  SettingsGroup,
  SettingsNote,
  SettingsPage,
  SettingsServiceRow,
} from "../SettingsLayout";

type MonitoringDefaults = InferResponseType<
  typeof libraryMonitoringClient.monitoring.defaults.$get,
  200
>;
type MonitoringPreview = InferResponseType<
  typeof libraryMonitoringClient.monitoring.defaults.preview.$post,
  200
>;

const sameRules = (left: unknown, right: unknown) => JSON.stringify(left) === JSON.stringify(right);

const shortDate = (timestamp: number) => formatDate(new Date(timestamp), { dateStyle: "medium" });

function useMonitoringDefaults() {
  return useQuery({
    queryKey: queryKeys.monitoringDefaults,
    queryFn: ({ signal }) =>
      parseResponse(
        libraryMonitoringClient.monitoring.defaults.$get(undefined, { init: { signal } }),
      ),
  });
}

function useMonitoringExclusions() {
  return useQuery({
    queryKey: queryKeys.monitoringExclusions(null),
    queryFn: ({ signal }) =>
      parseResponse(
        libraryMonitoringClient.monitoring.exclusions.$get({ query: {} }, { init: { signal } }),
      ),
  });
}

function QueryFallback({
  query,
  what,
}: {
  query: { isError: boolean; refetch: () => unknown };
  what: string;
}) {
  if (!query.isError) {
    return (
      <p className="settings-loading">
        <DotLoader size="sm" label={null} /> Loading…
      </p>
    );
  }
  return (
    <SettingsNote tone="warning">
      Couldn&apos;t load {what}.{" "}
      <button type="button" className="settings-link" onClick={() => query.refetch()}>
        Try again
      </button>
    </SettingsNote>
  );
}

function DefaultRulesForm({ defaults }: { defaults: MonitoringDefaults }) {
  const { showSuccess, showError } = useServerSettings();
  const [rules, setRules] = useState(defaults.rules);
  const [review, setReview] = useState<MonitoringPreview | null>(null);
  const [busy, setBusy] = useState(false);
  const changed = !sameRules(rules, defaults.rules);

  const save = async () => {
    setBusy(true);
    try {
      await parseResponse(libraryMonitoringClient.monitoring.defaults.$put({ json: { rules } }));
      const artistCount = review?.artistCount ?? defaults.artistCount;
      showSuccess(
        artistCount
          ? `Default rules saved. Aurral is applying them to ${plural(artistCount, "artist")}.`
          : "Default rules saved",
      );
      setReview(null);
      await queryClient.invalidateQueries({ queryKey: queryKeys.monitoringDefaults });
    } catch (error) {
      showError(
        `Could not save the default rules. Nothing changed. ${describeMonitoringError(error, "Try again.")}`,
      );
    } finally {
      setBusy(false);
    }
  };

  const reviewChanges = async () => {
    if (!defaults.artistCount) {
      await save();
      return;
    }
    setBusy(true);
    try {
      setReview(
        await parseResponse(
          libraryMonitoringClient.monitoring.defaults.preview.$post(
            { json: { rules } },
            { fetch: slowLibraryFetch },
          ),
        ),
      );
    } catch (error) {
      showError(
        `Could not check the new rules. Nothing changed. ${describeMonitoringError(error, "Try again.")}`,
      );
    } finally {
      setBusy(false);
    }
  };

  const downloads = review
    ? describeDownloadCount({ releases: review.releaseCount, tracks: review.trackCount })
    : "";

  return (
    <SettingsGroup
      note={`Used by ${plural(defaults.artistCount, "artist")}.${defaults.updatedAt ? ` Changed ${shortDate(defaults.updatedAt)}.` : ""}`}
    >
      <MonitoringRulesFields
        rules={rules}
        disabled={busy}
        onChange={(next) => {
          setRules(next);
          setReview(null);
        }}
      />
      {review ? (
        <SettingsNote>
          {plural(review.artistCount, "artist uses", "artists use")} the default rules.
          {downloads
            ? ` Aurral will download ${downloads} for them.`
            : " Nothing new downloads for them now."}
          {review.failedArtistCount
            ? ` ${plural(review.failedArtistCount, "artist")} could not be checked and will be checked again tomorrow.`
            : ""}{" "}
          Releases and tracks already in your library stay.
        </SettingsNote>
      ) : null}
      <SettingsActions>
        <button
          type="button"
          className="btn btn-primary btn-sm"
          disabled={!changed || busy}
          onClick={review ? save : reviewChanges}
        >
          {busy ? <DotLoader size="xs" label={null} /> : null}
          {review ? `Apply to ${plural(review.artistCount, "artist")}` : "Save"}
        </button>
      </SettingsActions>
    </SettingsGroup>
  );
}

export function DefaultRulesPage() {
  const query = useMonitoringDefaults();
  const defaults = query.data;
  return (
    <SettingsPage title="Default rules" back="Library">
      {defaults ? (
        <DefaultRulesForm key={defaults.updatedAt ?? 0} defaults={defaults} />
      ) : (
        <QueryFallback query={query} what="the default rules" />
      )}
    </SettingsPage>
  );
}

export function MonitoringGroup() {
  const defaultsQuery = useMonitoringDefaults();
  const exclusionsQuery = useMonitoringExclusions();
  const defaults = defaultsQuery.data;
  const exclusions = exclusionsQuery.data;
  return (
    <SettingsGroup title="Monitoring">
      <SettingsServiceRow
        to="library/monitoring"
        name="Default rules"
        detail={defaults ? describeMonitoringRules(defaults.rules) || undefined : undefined}
        status={
          defaults
            ? {
                label: plural(defaults.artistCount, "artist"),
                tone: defaults.artistCount ? "default" : "muted",
              }
            : null
        }
      />
      <SettingsServiceRow
        to="library/excluded"
        name="Removed from monitoring"
        status={
          exclusions
            ? {
                label: exclusions.length ? `${exclusions.length} excluded` : "None",
                tone: exclusions.length ? "default" : "muted",
              }
            : null
        }
      />
    </SettingsGroup>
  );
}

export function RemovedMonitoringPage() {
  const { showError } = useServerSettings();
  const query = useMonitoringExclusions();
  const allow = useMutation({
    mutationFn: (exclusion: MonitoringExclusion) =>
      parseResponse(
        libraryMonitoringClient.monitoring.exclusions[":id"].$delete({
          param: { id: encodeURIComponent(exclusion.id) },
        }),
      ),
    onSuccess: () =>
      queryClient.invalidateQueries({ queryKey: queryKeys.monitoringExclusionsPrefix }),
    onError: (error, exclusion) =>
      showError(
        `Could not allow ${exclusion.title} again. Nothing changed. ${describeMonitoringError(error, "Try again.")}`,
      ),
  });
  const exclusions = query.data ?? [];

  return (
    <SettingsPage title="Removed from monitoring" back="Library">
      <SettingsGroup note="Deleted releases and tracks stay excluded until you request them or allow them again.">
        {query.isPending || query.isError ? (
          <QueryFallback query={query} what="removed releases" />
        ) : exclusions.length === 0 ? (
          <p className="settings-group__note">No deleted releases or tracks.</p>
        ) : (
          <div className="settings-table-wrap">
            <table className="settings-table">
              <thead>
                <tr>
                  <th scope="col">Title</th>
                  <th scope="col">Artist</th>
                  <th scope="col">Type</th>
                  <th scope="col">Removed</th>
                  <th scope="col" className="settings-table__actions">
                    <span className="sr-only">Actions</span>
                  </th>
                </tr>
              </thead>
              <tbody>
                {exclusions.map((exclusion) => (
                  <tr key={exclusion.id}>
                    <td>{exclusion.title}</td>
                    <td className="settings-row__value">
                      {exclusion.artistName || "Unknown artist"}
                    </td>
                    <td className="settings-row__value">
                      {exclusion.kind === "album" ? "Release" : "Track"}
                    </td>
                    <td className="settings-row__value">
                      {exclusion.createdAt ? shortDate(exclusion.createdAt) : ""}
                    </td>
                    <td className="settings-table__actions">
                      <button
                        type="button"
                        className="btn btn-secondary btn-sm"
                        disabled={allow.isPending}
                        onClick={() => allow.mutate(exclusion)}
                      >
                        {allow.isPending && allow.variables?.id === exclusion.id ? (
                          <DotLoader size="xs" label={null} />
                        ) : null}
                        Allow again
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </SettingsGroup>
    </SettingsPage>
  );
}
