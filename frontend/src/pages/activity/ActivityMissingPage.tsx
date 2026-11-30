import { useCallback, useEffect, useMemo, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { getApiErrorMessage, getApiErrorText } from "../../utils/api/errors.ts";
import {
  AlertCircle,
  ArrowUpCircle,
  CheckCircle2,
  Info,
  ListFilter,
  RotateCcw,
  Search,
} from "../../components/icons";
import { DotLoader } from "../../components/DotLoader";
import { SkeletonActivityList, SkeletonStatus } from "../../components/Skeletons";
import TooltipButton from "../../components/TooltipButton";
import { useToast } from "../../contexts/ToastContext";
import { formatDateTime } from "../../utils/dateTime.ts";
import { useSearchParams } from "react-router";
import { PageSectionMobileNav } from "../../components/PageSectionMobileNav";
import { parseResponse } from "hono/client";
import { flowsClient } from "../../utils/api/clients/flows.ts";
import { playlistJobsClient } from "../../utils/api/clients/playlistJobs.ts";
import { staticPlaylistsClient } from "../../utils/api/clients/staticPlaylists.ts";
import { withAuthenticatedTrackArtwork } from "../../utils/api/playlistUrls.ts";
import { queryClient, queryKeys } from "../../queryClient.ts";
import { usePlaylistStatusQuery } from "../../hooks/usePlaylistStatusQuery.ts";
import { buildWantedPath, WANTED_VIEWS } from "../../navigation/activityNavConfig";
import ActivityToolbar from "./ActivityToolbar";
import ActivityInfoModal from "./ActivityInfoModal";
import ManualMissingSearchModal from "./ManualMissingSearchModal";
import {
  getMissingJobKey,
  isCutoffUnmetJob,
  isMissingJob,
  sortMissingJobs,
} from "./activityMissingUtils.ts";
import Tooltip from "../../components/Tooltip";
import type { PlaylistStatus } from "../../utils/playlistStats.ts";
import StatePanel from "../../components/StatePanel";
import Pagination from "../../components/Pagination";
import { useClampPage, usePageParam } from "../../hooks/usePageParam.ts";

const WANTED_PAGE_SIZE = 25;

type MissingActionState = "working" | "queued";

const fetchMissingJobs = (signal?: AbortSignal) =>
  parseResponse(playlistJobsClient.jobs.$get({ query: {} }, { init: { signal } })).then((jobs) =>
    jobs.map(withAuthenticatedTrackArtwork),
  );

type MissingPageJob = Awaited<ReturnType<typeof fetchMissingJobs>>[number];

type MissingInfoJob = MissingPageJob & { playlistName: string };

const toPlaylistInfo = (status: PlaylistStatus | undefined) => {
  const entries = [
    ...(Array.isArray(status?.flows) ? status.flows : []).map((entry) => ({
      ...entry,
      kind: "flow",
    })),
    ...(Array.isArray(status?.staticPlaylists) ? status.staticPlaylists : []).map((entry) => ({
      ...entry,
      kind: "playlist",
    })),
  ];
  return new Map(entries.map((entry) => [String(entry.id), entry]));
};

type JobDateInput = string | number | null | undefined;

type PlaylistInfo =
  ReturnType<typeof toPlaylistInfo> extends Map<string, infer Entry> ? Entry : never;

const toJobDate = (value: JobDateInput) => {
  if (value == null || (typeof value === "string" && !value.trim())) return null;
  const numericValue = Number(value);
  const date = new Date(Number.isFinite(numericValue) ? numericValue : value);
  return Number.isNaN(date.getTime()) ? null : date;
};

const formatJobDate = (value: JobDateInput) => {
  const date = toJobDate(value);
  if (!date) return "";
  return formatDateTime(date, {
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  });
};

function MissingJobRow({
  job,
  playlist,
  actionState,
  onAction,
  onInfo,
  onManualSearch,
}: {
  job: MissingPageJob;
  playlist: PlaylistInfo | undefined;
  actionState: MissingActionState | "";
  onAction: (job: MissingPageJob) => void;
  onInfo: (job: MissingInfoJob) => void;
  onManualSearch: (job: MissingPageJob) => void;
}) {
  const isMissing = isMissingJob(job);
  const isWorking = actionState === "working";
  const isQueued = actionState === "queued";
  const operationLabel = playlist?.name || "Aurral operation";
  const meta = [job.artistName, job.albumName].filter(Boolean).join(" · ") || operationLabel;
  const hint = isWorking
    ? isMissing
      ? "Adding re-search to Queue"
      : "Adding upgrade search to Queue"
    : isQueued
      ? "Upgrade search is in Queue"
      : isMissing
        ? job.error || operationLabel
        : `${job.qualityLabel || "Unknown quality"} · ${
            job.qualityState === "below-floor" ? "Below cutoff" : "Upgrade available"
          }`;
  const statusLabel = isWorking
    ? isMissing
      ? "Re-searching"
      : "Queuing upgrade"
    : isMissing
      ? "Missing"
      : isQueued
        ? "Upgrade queued"
        : "Cutoff unmet";
  const StatusIcon = isMissing ? AlertCircle : ArrowUpCircle;

  return (
    <article className="activity-row">
      <Tooltip content={statusLabel}>
        <span
          className={`activity-row__status activity-row__status--${isMissing ? "failed" : "pending"}`}
          aria-label={statusLabel}
        >
          <StatusIcon aria-hidden="true" />
        </span>
      </Tooltip>
      <div className="activity-row__details">
        <Tooltip content={job.trackName || "Unknown track"}>
          <h2 className="activity-row__title">{job.trackName || "Unknown track"}</h2>
        </Tooltip>
        <Tooltip content={meta}>
          <p className="activity-row__meta">{meta}</p>
        </Tooltip>
        <Tooltip content={job.error || hint}>
          <p className="activity-row__hint">{hint}</p>
        </Tooltip>
      </div>
      <span
        className={`activity-row__status-label activity-row__status-label--${isMissing ? "failed" : "pending"}`}
      >
        {statusLabel}
      </span>
      <time className="activity-row__time" dateTime={toJobDate(job.createdAt)?.toISOString()}>
        {formatJobDate(job.createdAt)}
      </time>
      <div className="activity-row__actions">
        {isMissing ? (
          <TooltipButton
            className="native-library-icon-button"
            onClick={() => onManualSearch(job)}
            disabled={isWorking}
            label="Choose a download manually"
          >
            <ListFilter aria-hidden="true" />
          </TooltipButton>
        ) : null}
        <TooltipButton
          className="native-library-icon-button"
          onClick={() => onAction(job)}
          disabled={isWorking || isQueued}
          label={
            isWorking
              ? "Queuing search"
              : isMissing
                ? "Re-search track"
                : isQueued
                  ? "Upgrade queued"
                  : "Search for upgrade"
          }
        >
          {isWorking ? (
            <DotLoader size="sm" label={null} />
          ) : isMissing ? (
            <RotateCcw aria-hidden="true" />
          ) : (
            <Search aria-hidden="true" />
          )}
        </TooltipButton>
        <TooltipButton
          className="native-library-icon-button"
          onClick={() => onInfo({ ...job, playlistName: operationLabel })}
          label={`Show ${job.trackName || "track"} details`}
        >
          <Info aria-hidden="true" />
        </TooltipButton>
      </div>
    </article>
  );
}

export default function ActivityMissingPage() {
  const [searchParams] = useSearchParams();
  const { showError, showSuccess } = useToast();
  const [infoJob, setInfoJob] = useState<MissingInfoJob | null>(null);
  const [manualSearchJob, setManualSearchJob] = useState<MissingPageJob | null>(null);
  const [actionStates, setActionStates] = useState<Record<string, MissingActionState>>({});
  const [filterValue, setFilterValue] = useState("");
  const [searchingAll, setSearchingAll] = useState(false);
  const [pageIndex, setPageIndex] = usePageParam();
  const jobsQueryKey = queryKeys.playlistJobs();
  const jobsQuery = useQuery({
    queryKey: jobsQueryKey,
    queryFn: ({ signal }) => fetchMissingJobs(signal),
    staleTime: 15_000,
  });
  const statusQuery = usePlaylistStatusQuery();
  const allJobs = useMemo(() => jobsQuery.data ?? [], [jobsQuery.data]);
  const playlistInfo = useMemo(() => toPlaylistInfo(statusQuery.data), [statusQuery.data]);
  const jobs = useMemo(() => {
    const upgradeJobIds = new Set(
      allJobs
        .filter((job) => job?.upgradeForJobId && ["pending", "downloading"].includes(job.status))
        .map((job) => String(job.upgradeForJobId)),
    );
    return allJobs
      .filter((job) => isMissingJob(job) || isCutoffUnmetJob(job))
      .map((job) => ({ ...job, upgradeQueued: upgradeJobIds.has(String(job.id)) }))
      .sort(sortMissingJobs);
  }, [allJobs]);
  const loading = jobsQuery.isPending || statusQuery.isPending;
  const error =
    getApiErrorText(jobsQuery.error, "message") ||
    getApiErrorText(statusQuery.error, "message") ||
    jobsQuery.error?.message ||
    statusQuery.error?.message ||
    "";
  const activeTab = searchParams.get("tab") === "cutoff" ? "cutoff" : "missing";
  const showingCutoff = activeTab === "cutoff";
  const filterPlaceholder = showingCutoff ? "Filter cutoff unmet" : "Filter missing tracks";
  const hasFilter = filterValue.trim().length > 0;
  const wantedMobileNav = (
    <PageSectionMobileNav
      sections={WANTED_VIEWS}
      activeId={activeTab}
      label="Wanted"
      getSectionPath={buildWantedPath}
      selectId="wanted-view-select"
    />
  );

  useEffect(() => {
    const jobsByKey = new Map(jobs.map((job) => [getMissingJobKey(job), job]));
    setActionStates((current) => {
      const next: Record<string, MissingActionState> = {};
      for (const [id, state] of Object.entries(current)) {
        if (state === "working") next[id] = state;
        else if (jobsByKey.get(id)?.upgradeQueued) next[id] = "queued";
      }
      for (const job of jobs) {
        if (job.upgradeQueued) next[getMissingJobKey(job)] = "queued";
      }
      return next;
    });
  }, [jobs]);

  const loadJobs = useCallback(async () => {
    await Promise.all([jobsQuery.refetch(), statusQuery.fetchStatus()]);
  }, [jobsQuery, statusQuery]);

  const visibleJobs = useMemo(() => {
    const query = filterValue.trim().toLocaleLowerCase();
    return jobs.filter((job) => {
      if (showingCutoff ? !isCutoffUnmetJob(job) : !isMissingJob(job)) return false;
      if (!query) return true;
      return [job.trackName, job.artistName, job.albumName, job.error]
        .filter(Boolean)
        .join(" ")
        .toLocaleLowerCase()
        .includes(query);
    });
  }, [filterValue, jobs, showingCutoff]);
  const pageCount = Math.ceil(visibleJobs.length / WANTED_PAGE_SIZE);
  useClampPage(pageIndex, loading ? undefined : Math.max(pageCount, 1), setPageIndex);
  const pagedJobs = visibleJobs.slice(
    (pageIndex - 1) * WANTED_PAGE_SIZE,
    pageIndex * WANTED_PAGE_SIZE,
  );
  const changeFilter = (value: string) => {
    setFilterValue(value);
    if (pageIndex > 1) setPageIndex(1, { replace: true });
  };
  const hasWantedJobs = jobs.some((job) =>
    showingCutoff ? isCutoffUnmetJob(job) : isMissingJob(job),
  );
  const actionableJobs = jobs.filter((job) =>
    showingCutoff ? isCutoffUnmetJob(job) && !job.upgradeQueued : isMissingJob(job),
  );
  const hasActionableJobs = actionableJobs.length > 0;
  const allUpgradesQueued = showingCutoff && hasWantedJobs && !hasActionableJobs;

  const handleAction = async (job: MissingPageJob) => {
    const id = getMissingJobKey(job);
    if (!id || actionStates[id]) return;
    const isMissing = isMissingJob(job);
    setActionStates((current) => ({ ...current, [id]: "working" }));
    try {
      if (isMissing) {
        const playlist = playlistInfo.get(String(job.playlistType));
        const playlistId = encodeURIComponent(job.playlistType);
        const jobId = encodeURIComponent(job.id);
        await parseResponse(
          playlist?.kind === "playlist"
            ? staticPlaylistsClient["static-playlists"][":playlistId"].tracks[
                ":jobId"
              ].research.$post({ param: { playlistId, jobId } })
            : flowsClient.flows[":flowId"].tracks[":jobId"].research.$post({
                param: { flowId: playlistId, jobId },
              }),
        );
        queryClient.setQueryData<MissingPageJob[]>(jobsQueryKey, (current) =>
          (current ?? []).filter((entry) => getMissingJobKey(entry) !== id),
        );
        setActionStates((current) => {
          const next = { ...current };
          delete next[id];
          return next;
        });
        showSuccess(`Re-searching ${job.trackName || "track"}`);
      } else {
        await parseResponse(
          playlistJobsClient["quality-upgrades"][":playlistId"][":jobId"].$post({
            param: {
              playlistId: encodeURIComponent(job.playlistType),
              jobId: encodeURIComponent(job.id),
            },
          }),
        );
        setActionStates((current) => ({ ...current, [id]: "queued" }));
        showSuccess(`Upgrade search queued for ${job.trackName || "track"}`);
      }
    } catch (requestError) {
      setActionStates((current) => {
        const next = { ...current };
        delete next[id];
        return next;
      });
      showError(
        getApiErrorMessage(
          requestError,
          isMissing ? "Failed to re-search track" : "Failed to search for an upgrade",
        ),
      );
    }
  };

  const handleSearchAll = useCallback(async () => {
    if (searchingAll || !hasActionableJobs) return;
    setSearchingAll(true);
    setActionStates((current) =>
      Object.fromEntries([
        ...Object.entries(current),
        ...actionableJobs.map((job) => [getMissingJobKey(job), "working"] as const),
      ]),
    );
    try {
      if (showingCutoff) {
        await parseResponse(playlistJobsClient["quality-upgrades"].$post());
        setActionStates((current) => ({
          ...current,
          ...Object.fromEntries(actionableJobs.map((job) => [getMissingJobKey(job), "queued"])),
        }));
        showSuccess("Searching for upgrades in the background");
      } else {
        await parseResponse(playlistJobsClient["research-missing"].$post());
        const ids = new Set(actionableJobs.map(getMissingJobKey));
        queryClient.setQueryData<MissingPageJob[]>(queryKeys.playlistJobs(), (current) =>
          (current ?? []).filter((entry) => !ids.has(getMissingJobKey(entry))),
        );
        setActionStates((current) => {
          const next = { ...current };
          for (const id of ids) delete next[id];
          return next;
        });
        showSuccess(`Re-searching ${ids.size} missing track${ids.size === 1 ? "" : "s"}`);
      }
    } catch (requestError) {
      setActionStates((current) => {
        const next = { ...current };
        for (const job of actionableJobs) {
          const id = getMissingJobKey(job);
          if (next[id] === "working") delete next[id];
        }
        return next;
      });
      showError(
        getApiErrorMessage(
          requestError,
          showingCutoff ? "Failed to search for upgrades" : "Failed to re-search missing tracks",
        ),
      );
    } finally {
      setSearchingAll(false);
    }
  }, [actionableJobs, hasActionableJobs, searchingAll, showingCutoff, showError, showSuccess]);

  const searchAllButton = (
    <button
      type="button"
      className="btn btn-secondary activity-toolbar__action"
      onClick={handleSearchAll}
      disabled={searchingAll || !hasActionableJobs}
      aria-busy={searchingAll}
    >
      {searchingAll ? (
        <DotLoader size="sm" label={null} />
      ) : showingCutoff ? (
        <ArrowUpCircle aria-hidden="true" />
      ) : (
        <RotateCcw aria-hidden="true" />
      )}
      <span>
        {searchingAll
          ? showingCutoff
            ? "Queuing upgrades"
            : "Re-searching all"
          : allUpgradesQueued
            ? "Upgrades queued"
            : "Search all"}
      </span>
    </button>
  );

  if (loading) {
    return (
      <section className="activity-page__missing" aria-label="Wanted tracks">
        {wantedMobileNav}
        <ActivityToolbar
          filterValue={filterValue}
          onFilterChange={changeFilter}
          action={searchAllButton}
          placeholder={filterPlaceholder}
        />
        <SkeletonStatus label="Loading wanted tracks">
          <SkeletonActivityList count={8} hint actions={3} />
        </SkeletonStatus>
      </section>
    );
  }

  return (
    <section className="activity-page__missing" aria-label="Wanted tracks">
      {wantedMobileNav}
      <ActivityToolbar
        filterValue={filterValue}
        onFilterChange={changeFilter}
        action={searchAllButton}
        placeholder={filterPlaceholder}
      />
      {error ? (
        <StatePanel
          role="alert"
          icon={<AlertCircle />}
          title="Couldn’t load wanted tracks"
          message={error}
          onRetry={() => loadJobs()}
        />
      ) : null}

      {!error && visibleJobs.length === 0 ? (
        <StatePanel
          icon={<CheckCircle2 className="artist-icon-lg" />}
          title={
            hasFilter
              ? "No tracks match your filter"
              : showingCutoff
                ? "No cutoff gaps"
                : "No missing tracks"
          }
          message={
            hasFilter
              ? `${showingCutoff ? "No cutoff-unmet" : "No missing"} tracks match your filter.`
              : showingCutoff
                ? "All Aurral tracks meet the quality cutoff."
                : "Every requested track is available or in progress."
          }
        />
      ) : null}

      {!error && visibleJobs.length > 0 ? (
        <div className="activity-list">
          {pagedJobs.map((job) => (
            <MissingJobRow
              key={getMissingJobKey(job)}
              job={job}
              playlist={playlistInfo.get(String(job.playlistType))}
              actionState={
                actionStates[getMissingJobKey(job)] || (job.upgradeQueued ? "queued" : "")
              }
              onAction={handleAction}
              onInfo={setInfoJob}
              onManualSearch={setManualSearchJob}
            />
          ))}
          <Pagination
            page={pageIndex}
            pageCount={pageCount}
            label={`${showingCutoff ? "Cutoff unmet" : "Missing"} pages`}
            onChange={setPageIndex}
          />
        </div>
      ) : null}
      <ActivityInfoModal item={infoJob} onClose={() => setInfoJob(null)} />
      <ManualMissingSearchModal
        job={manualSearchJob}
        onClose={() => setManualSearchJob(null)}
        onQueued={(job) => {
          const id = getMissingJobKey(job);
          queryClient.setQueryData<MissingPageJob[]>(jobsQueryKey, (current) =>
            (current ?? []).filter((entry) => getMissingJobKey(entry) !== id),
          );
          showSuccess(`Downloading ${job.trackName || "selected track"}`);
        }}
        onLocalFile={(job) => {
          const id = getMissingJobKey(job);
          queryClient.setQueryData<MissingPageJob[]>(jobsQueryKey, (current) =>
            (current ?? []).filter((entry) => getMissingJobKey(entry) !== id),
          );
          showSuccess(`Added ${job.trackName || "selected track"}`);
        }}
      />
    </section>
  );
}
