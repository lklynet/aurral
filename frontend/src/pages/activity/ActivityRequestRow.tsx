import { useState } from "react";
import { useMutation } from "@tanstack/react-query";
import { parseResponse } from "hono/client";
import { isCancelableDownload, type ActivityRequest } from "../../../../lib/activity.ts";
import { ChevronDown, ChevronRight, MoreHorizontal } from "../../components/icons";
import { LibraryItemMenu, groupMenuItems } from "../../components/LibraryItemMenu";
import { playlistPath, flowPath } from "../../navigation/playlistPaths";
import RouteLink from "../../components/RouteLink";
import { useTrackPlayback } from "../../hooks/useTrackPlayback";
import { playbackAction } from "../../components/playbackAction";
import { normalizeQueueTrack } from "../../utils/audioQueue";
import { useAuth } from "../../contexts/AuthContext";
import { useToast } from "../../contexts/ToastContext";
import { Cover, Label, Line, activityResult } from "./ActivitySummary";
import { getApiErrorMessage } from "../../utils/api/errors.ts";
import { playlistJobsClient } from "../../utils/api/clients/playlistJobs.ts";
import {
  getPlaylistArtworkUrl,
  getStagingStreamUrl,
  withAuthenticatedTrackArtwork,
} from "../../utils/api/playlistUrls.ts";
import { playlistStatusQueryOptions } from "../../utils/playlistOrderQuery.ts";
import { queryClient } from "../../queryClient.ts";
import {
  describeRequestCause,
  formatReviewReasonSummary,
  formatTimelineTime,
} from "./activityListUtils.ts";
import {
  refreshActivity,
  searchWanted,
  type Group,
  type Screen,
  type Wanted,
} from "./activityData.ts";
import ActivityInfoModal from "./ActivityInfoModal";
import ManualMissingSearchModal from "./ManualMissingSearchModal";

export function GroupRow({ group, children }: { group: Group; children: React.ReactNode }) {
  const [expanded, setExpanded] = useState(false);
  const { added, remaining } = group;
  if (group.key.startsWith("import:"))
    return (
      <div className="activity-item">
        <Cover item={group} />
        <Label title={group.title} subtitle={group.subtitle} />
        <span className="activity-result">{remaining.toLocaleString()} tracks</span>
      </div>
    );
  const left = remaining === 1 ? "1 track left" : remaining.toLocaleString() + " tracks left";
  const total = (added ?? 0) + remaining;
  return (
    <>
      <button
        type="button"
        className="activity-item"
        aria-expanded={expanded}
        onClick={() => setExpanded(!expanded)}
      >
        <Cover
          item={group.playlistId ? { artworkUrl: getPlaylistArtworkUrl(group.playlistId) } : group}
        />
        <Label title={group.title} subtitle={group.subtitle} />
        <span className="activity-result">
          {added !== null && total > 1 ? (
            <>
              {added.toLocaleString()} of {total.toLocaleString()}
              <Line percent={(100 * added) / total} />
            </>
          ) : (
            left
          )}
        </span>
        {expanded ? <ChevronDown aria-hidden="true" /> : <ChevronRight aria-hidden="true" />}
      </button>
      {expanded && <div className="activity-tracks">{children}</div>}
    </>
  );
}

function Preview({ item, id }: { item: ActivityRequest; id: string }) {
  const { playback } = useTrackPlayback();
  const control = playback(
    normalizeQueueTrack({
      id,
      src: getStagingStreamUrl(id),
      title: item.trackName || "Track",
      artist: item.artistName || "Artist",
      album: item.albumName || "",
      albumMbid: item.albumMbid,
      isPreview: true,
    }),
  );
  if (!control.onPlay) return null;
  const { Icon, label } = playbackAction(control);
  return (
    <button
      type="button"
      className="btn btn-ghost"
      onClick={control.onPlay}
      aria-label={label}
      aria-pressed={control.playing}
    >
      <Icon />
      {label}
    </button>
  );
}

type Modal = "info" | "manual" | null;
function canManualPickMissing(item: ActivityRequest) {
  if (item.upgrade) return false;
  return item.status === "failed" || (item.status === "cancelled" && !item.requestGroupId);
}

function jobOptions(item: ActivityRequest, access: boolean, trackRetries: boolean) {
  const cancel = item.canControl && isCancelableDownload(item);
  const retry =
    access && item.canControl && (cancel || ["failed", "cancelled"].includes(item.status));
  const manual = access && item.canControl && canManualPickMissing(item);
  const stopWatching = trackRetries && item.canStopWatching;
  const stopLabel = cancel ? "Cancel download" : "Stop watching track";
  return { cancel, retry, manual, stopLabel: cancel || stopWatching ? stopLabel : null };
}

function JobActions({
  item,
  modal,
  setModal,
}: {
  item: ActivityRequest;
  modal: Modal;
  setModal: (value: Modal) => void;
}) {
  const jobId = item.jobId;
  const { hasPermission, hasFeature } = useAuth();
  const { showError } = useToast();
  const { cancel, retry, manual, stopLabel } = jobOptions(
    item,
    hasPermission("addAlbum"),
    hasFeature("trackRetries"),
  );
  const action = useMutation({
    mutationFn: async (key: "cancel" | "retry") => {
      if (!jobId) return;
      const param = { jobId: encodeURIComponent(jobId) };
      const routes = playlistJobsClient.jobs[":jobId"];
      if (key === "retry") await parseResponse(routes.retry.$post({ param }));
      else await parseResponse(routes.cancel.$post({ param }));
    },
    onSuccess: () => {
      setModal(null);
      refreshActivity();
    },
    onError: (error) => showError(getApiErrorMessage(error, "Couldn’t update the download.")),
  });
  return (
    <>
      {modal === "info" && (
        <ActivityInfoModal item={item} onClose={() => setModal(null)}>
          <div className="activity-choices">
            {item.href && (
              <RouteLink className="btn btn-secondary" to={item.href}>
                Open
              </RouteLink>
            )}
            {jobId && !item.jobRemoved && (
              <>
                {retry && (
                  <button
                    className="btn btn-secondary"
                    disabled={action.isPending}
                    onClick={() => action.mutate("retry")}
                  >
                    {cancel ? "Restart" : "Retry"}
                  </button>
                )}
                {manual && (
                  <button className="btn btn-secondary" onClick={() => setModal("manual")}>
                    Choose a download
                  </button>
                )}
                {stopLabel && (
                  <button
                    className="btn btn-ghost"
                    disabled={action.isPending}
                    onClick={() => action.mutate("cancel")}
                  >
                    {stopLabel}
                  </button>
                )}
              </>
            )}
          </div>
        </ActivityInfoModal>
      )}
      {modal === "manual" && jobId && (
        <ManualMissingSearchModal
          job={{ id: jobId, trackName: item.trackName, artistName: item.artistName }}
          onClose={() => setModal(null)}
          onQueued={refreshActivity}
          mode={item.status === "blocked" ? "review" : "missing"}
          onLocalFile={refreshActivity}
        />
      )}
    </>
  );
}
function Review({ item, id }: { item: ActivityRequest; id: string }) {
  const { showError } = useToast();
  const action = useMutation({
    mutationFn: (key: "approve" | "deny") =>
      parseResponse(
        playlistJobsClient.jobs[":jobId"][key].$post({ param: { jobId: encodeURIComponent(id) } }),
      ),
    onSuccess: refreshActivity,
    onError: (error) => showError(getApiErrorMessage(error, "Couldn’t review this download.")),
  });
  return (
    <div className="activity-choices">
      <Preview item={item} id={id} />
      <button
        className="btn btn-primary"
        disabled={action.isPending}
        onClick={() => action.mutate("approve")}
      >
        Keep
      </button>
      <button
        className="btn btn-secondary"
        disabled={action.isPending}
        onClick={() => action.mutate("deny")}
      >
        Find another
      </button>
    </div>
  );
}

function requestSubtitle(item: ActivityRequest, review: boolean, screen: Screen) {
  if (screen.view === "group")
    return screen.group.artistName === item.artistName ? null : item.artistName;
  return [
    item.artistName || (!review && item.subtitle),
    describeRequestCause(item),
    screen.view === "history" && formatTimelineTime(item.requestedAt),
  ]
    .filter(Boolean)
    .join(" · ");
}

function RequestMenu({
  item,
  title,
  review,
  setModal,
}: {
  item: ActivityRequest;
  title: string;
  review: boolean;
  setModal: (value: Modal) => void;
}) {
  const { hasFeature } = useAuth();
  const source = item.cause;
  const collection = source?.kind === "playlist" || source?.kind === "flow";
  return (
    <LibraryItemMenu
      label={title}
      triggerIcon={<MoreHorizontal />}
      items={groupMenuItems([
        { id: "details", label: "View details", onSelect: () => setModal("info") },
        collection && source.playlistId
          ? {
              id: "source",
              label: source.kind === "playlist" ? "Open playlist" : "Open Flow",
              to:
                source.kind === "playlist"
                  ? playlistPath(source.playlistId)
                  : flowPath(source.playlistId),
            }
          : null,
        review && hasFeature("activityQueue")
          ? { id: "manual", label: "Choose a download", onSelect: () => setModal("manual") }
          : null,
      ])}
    />
  );
}

export default function ActivityRequestRow({
  item,
  screen,
}: {
  item: ActivityRequest;
  screen: Screen;
}) {
  const [modal, setModal] = useState<Modal>(null);
  const review = item.status === "blocked" && item.canReview && item.jobId;
  const title = item.trackName || item.albumName || item.title;
  return (
    <div className={review ? "activity-decision" : "activity-row"}>
      <button className="activity-item" type="button" onClick={() => setModal("info")}>
        {screen.view !== "group" && <Cover item={item} />}
        <Label
          title={title}
          subtitle={requestSubtitle(item, !!review, screen)}
          reason={review ? formatReviewReasonSummary(item.subtitle) : undefined}
        />
        {!review && <span className="activity-result">{activityResult(item)}</span>}
      </button>
      {review && <Review item={item} id={review} />}
      <RequestMenu item={item} title={title} review={!!review} setModal={setModal} />
      {modal && <JobActions modal={modal} item={item} setModal={setModal} />}
    </div>
  );
}

export function WantedRow({ job }: { job: Wanted }) {
  const [modal, setModal] = useState<Modal>(null);
  const { hasPermission, hasFeature } = useAuth();
  const { showError, showSuccess } = useToast();
  const upgrade = job.status === "done";
  const search = useMutation({
    mutationFn: async () => {
      const playlists = queryClient.getQueryData(
        playlistStatusQueryOptions().queryKey,
      )?.staticPlaylists;
      await searchWanted(job, !!playlists?.some((p) => p.id === job.playlistType));
    },
    onSuccess: () => {
      setModal(null);
      showSuccess("Searching in the background");
      refreshActivity();
    },
    onError: (error) => showError(getApiErrorMessage(error, "Couldn’t start the search.")),
  });
  const canStopWatching =
    !upgrade && hasPermission("changeMonitoring") && hasFeature("stopWatchingMissing");
  const stopWatching = useMutation({
    mutationFn: () =>
      parseResponse(
        playlistJobsClient.jobs[":jobId"]["stop-watching"].$post({
          param: { jobId: encodeURIComponent(job.id) },
        }),
      ),
    onSuccess: () => {
      setModal(null);
      showSuccess(`Stopped watching ${job.trackName}`);
      refreshActivity();
    },
    onError: (error) => showError(getApiErrorMessage(error, "Couldn’t stop watching the track.")),
  });
  return (
    <>
      <div className="activity-row">
        <button type="button" className="activity-item" onClick={() => setModal("info")}>
          <Cover item={withAuthenticatedTrackArtwork(job)} />
          <Label title={job.trackName} subtitle={job.artistName} />
          <span className="activity-result">{upgrade ? job.qualityLabel : "Missing"}</span>
        </button>
        <button
          className="btn btn-secondary"
          disabled={search.isPending}
          onClick={() => search.mutate()}
        >
          {upgrade ? "Find upgrade" : "Search again"}
        </button>
        <LibraryItemMenu
          label={job.trackName}
          triggerIcon={<MoreHorizontal />}
          items={groupMenuItems([
            { id: "details", label: "View details", onSelect: () => setModal("info") },
            {
              id: "manual",
              label: "Choose a download",
              onSelect: () => setModal("manual"),
            },
            canStopWatching
              ? {
                  id: "stop-watching",
                  label: "Stop watching track",
                  disabled: stopWatching.isPending,
                  onSelect: () => stopWatching.mutate(),
                }
              : null,
          ])}
        />
      </div>
      {modal === "info" && (
        <ActivityInfoModal item={job} onClose={() => setModal(null)}>
          <div className="activity-choices">
            <button
              className="btn btn-primary"
              disabled={search.isPending}
              onClick={() => search.mutate()}
            >
              {upgrade ? "Find upgrade" : "Search again"}
            </button>
            <button className="btn btn-secondary" onClick={() => setModal("manual")}>
              Choose a download
            </button>
            {canStopWatching && (
              <button
                className="btn btn-ghost"
                disabled={stopWatching.isPending}
                onClick={() => stopWatching.mutate()}
              >
                Stop watching track
              </button>
            )}
          </div>
        </ActivityInfoModal>
      )}
      {modal === "manual" && (
        <ManualMissingSearchModal
          job={job}
          mode={upgrade ? "replacement" : "missing"}
          onClose={() => setModal(null)}
          onQueued={refreshActivity}
          onLocalFile={refreshActivity}
        />
      )}
    </>
  );
}
