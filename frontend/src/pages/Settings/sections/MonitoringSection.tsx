import { useState } from "react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { parseResponse, type InferResponseType } from "hono/client";
import { DotLoader } from "../../../components/DotLoader";
import { ChevronRight } from "../../../components/icons";
import { LibraryChoice } from "../components/LibraryChoice";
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
  SettingsRow,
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

const hasCustomWindow = (rules: MonitoringDefaults["rules"]) =>
  !rules.newReleases || rules.catalog === "since" || rules.catalog === "latest";

const sameRules = (left: unknown, right: unknown) => JSON.stringify(left) === JSON.stringify(right);

const shortDate = (timestamp: number) => formatDate(new Date(timestamp), { dateStyle: "medium" });

function describeDefaults({ artistCount, updatedAt }: MonitoringDefaults) {
  const note = artistCount
    ? plural(artistCount, "artist uses", "artists use") + " these defaults."
    : "Applies when you follow an artist.";
  return updatedAt ? note + " Changed " + shortDate(updatedAt) + "." : note;
}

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

function RulesReview({
  review,
  busy,
  save,
  edit,
}: {
  review: MonitoringPreview;
  busy: boolean;
  save: () => void;
  edit: () => void;
}) {
  const downloads = describeDownloadCount({
    releases: review.releaseCount,
    tracks: review.trackCount,
  });
  return (
    <SettingsGroup title="Review changes">
      <SettingsRow
        label={plural(review.artistCount, "artist uses", "artists use") + " these defaults"}
        help={describeMonitoringRules(review.rules)}
      />
      <SettingsNote>
        {downloads ? `Aurral will download ${downloads}.` : "No new downloads right now."} Music you
        own, exclusions and individual artist rules stay as they are.
      </SettingsNote>
      {review.failedArtistCount ? (
        <SettingsNote tone="warning">
          {plural(review.failedArtistCount, "artist")} could not be checked. Aurral will try again
          tomorrow.
        </SettingsNote>
      ) : null}
      <SettingsActions>
        <button type="button" className="btn btn-secondary btn-sm" disabled={busy} onClick={edit}>
          Edit rules
        </button>
        <button type="button" className="btn btn-primary btn-sm" disabled={busy} onClick={save}>
          {busy ? <DotLoader size="xs" label={null} /> : null}
          Apply rules
        </button>
      </SettingsActions>
    </SettingsGroup>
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
      await parseResponse(
        libraryMonitoringClient.monitoring.defaults.$put({
          json: { rules: review?.rules ?? rules },
        }),
      );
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

  if (review)
    return <RulesReview review={review} busy={busy} save={save} edit={() => setReview(null)} />;

  const invalid = !rules.newReleases && rules.catalog === "none" && !rules.topTracks;
  const scope = rules.newReleases ? rules.catalog : null;
  return (
    <SettingsGroup title="What to download" note={describeDefaults(defaults)}>
      <LibraryChoice
        name="release-window"
        label="New releases only"
        detail="Download matching releases as they come out."
        checked={scope === "none"}
        disabled={busy}
        onSelect={() => setRules({ ...rules, catalog: "none", newReleases: true })}
      />
      <LibraryChoice
        name="release-window"
        label="Existing and new releases"
        detail="Also download missing releases from the back catalogue."
        checked={scope === "all"}
        disabled={busy}
        onSelect={() => setRules({ ...rules, catalog: "all", newReleases: true })}
      />
      <details className="library-disclosure">
        <summary className="settings-service">
          <span className="settings-service__name">
            Advanced{hasCustomWindow(rules) ? " · Custom rules" : ""}
            <span className="settings-service__detail">{describeMonitoringRules(rules)}</span>
          </span>
          <ChevronRight className="settings-service__chevron" aria-hidden="true" />
        </summary>
        <MonitoringRulesFields rules={rules} disabled={busy} onChange={setRules} />
      </details>
      {invalid ? (
        <SettingsNote tone="warning">
          Choose a back catalogue, new releases or top tracks.
        </SettingsNote>
      ) : null}
      <SettingsActions>
        <button
          type="button"
          className="btn btn-primary btn-sm"
          disabled={!changed || busy || invalid}
          onClick={reviewChanges}
        >
          {busy ? <DotLoader size="xs" label={null} /> : null}
          {defaults.artistCount ? "Review changes" : "Save rules"}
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
    <SettingsGroup title="Followed artists">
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
        name="Excluded music"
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

  let body = (
    <>
      {exclusions.map((exclusion) => (
        <SettingsRow
          key={exclusion.id}
          label={exclusion.title}
          help={[
            exclusion.artistName || "Unknown artist",
            exclusion.kind === "album" ? "Release" : "Track",
            exclusion.createdAt ? shortDate(exclusion.createdAt) : null,
          ]
            .filter(Boolean)
            .join(" · ")}
        >
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            disabled={allow.isPending}
            onClick={() => allow.mutate(exclusion)}
          >
            {allow.isPending && allow.variables.id === exclusion.id ? (
              <DotLoader size="xs" label={null} />
            ) : null}
            Allow again
          </button>
        </SettingsRow>
      ))}
    </>
  );
  if (query.isPending || query.isError) {
    body = <QueryFallback query={query} what="removed releases" />;
  } else if (exclusions.length === 0) {
    body = <p className="settings-group__note">No deleted releases or tracks.</p>;
  }

  return (
    <SettingsPage title="Excluded music" back="Library">
      <SettingsGroup note="Deleted releases and tracks stay excluded until you request them or allow them again.">
        {body}
      </SettingsGroup>
    </SettingsPage>
  );
}
