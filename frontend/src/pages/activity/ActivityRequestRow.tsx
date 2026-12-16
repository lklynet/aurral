import { useState } from "react";
import { useMutation } from "@tanstack/react-query";
import { parseResponse } from "hono/client";
import { isCancelableDownload, type ActivityRequest } from "../../../../lib/activity.ts";
import { Check, ChevronRight, Music } from "../../components/icons";
import RouteLink from "../../components/RouteLink";
import { useTrackPlayback } from "../../hooks/useTrackPlayback";
import { playbackAction } from "../../components/playbackAction";
import { normalizeQueueTrack } from "../../utils/audioQueue";
import { useAuth } from "../../contexts/AuthContext";
import { useToast } from "../../contexts/ToastContext";
import { buildAuthenticatedApiUrl } from "../../utils/api/core.ts";
import { getApiErrorMessage } from "../../utils/api/errors.ts";
import { playlistJobsClient } from "../../utils/api/clients/playlistJobs.ts";
import {
  getPlaylistArtworkUrl,
  getStagingStreamUrl,
  withAuthenticatedTrackArtwork,
} from "../../utils/api/playlistUrls.ts";
import { playlistStatusQueryOptions } from "../../utils/playlistOrderQuery.ts";
import { queryClient } from "../../queryClient.ts";
import { formatReviewReasonSummary, formatTimelineTime } from "./activityListUtils.ts";
import { refreshActivity, searchWanted, type Group, type Wanted } from "./activityData.ts";
import ActivityInfoModal from "./ActivityInfoModal";
import ManualMissingSearchModal from "./ManualMissingSearchModal";

export function Cover({
  item,
}: {
  item: { albumMbid?: string | null; libraryAlbumId?: string | null; artworkUrl?: string | null };
}) {
  const [failed, setFailed] = useState<string>();
  let src = item.artworkUrl;
  if (!src && item.albumMbid)
    src = buildAuthenticatedApiUrl(
      `/artists/release-group/${encodeURIComponent(item.albumMbid)}/cover/image`,
    );
  if (!src && item.libraryAlbumId)
    src = buildAuthenticatedApiUrl(`/library/albums/${item.libraryAlbumId}/cover`, { w: 96 });
  return (
    <span className="activity-cover">
      {src && failed !== src ? (
        <img loading="lazy" alt="" src={src} onError={() => setFailed(src)} />
      ) : (
        <Music aria-hidden="true" />
      )}
    </span>
  );
}

export function Label({ title, subtitle }: { title: string; subtitle?: string | null }) {
  return (
    <span className="activity-label">
      <strong>{title}</strong>
      {subtitle && <small>{subtitle}</small>}
    </span>
  );
}

export function Line({ percent }: { percent: number }) {
  return (
    <span className="activity-line">
      <span style={{ width: percent + "%" }} />
    </span>
  );
}

export function GroupRow({ group, open }: { group: Group; open: () => void }) {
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
    <button type="button" className="activity-item" onClick={open}>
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
      <ChevronRight aria-hidden="true" />
    </button>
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
  const { Icon, label, shortLabel } = playbackAction(control);
  return (
    <button type="button" className="btn btn-ghost" onClick={control.onPlay} aria-label={label}>
      <Icon />
      {shortLabel ?? label}
    </button>
  );
}

function result(item: ActivityRequest) {
  if (item.status === "completed" && item.kind === "track_download")
    return (
      <span className="activity-added">
        <Check />
        {item.upgrade ? "Upgraded" : "Added"}
      </span>
    );
  if (item.status === "blocked") return "Review";
  if (item.status === "processing" && item.progress != null)
    return (
      <>
        {item.progress}%
        <Line percent={item.progress} />
      </>
    );
  if (item.status === "failed") return item.statusLabel === "Not found" ? "Not found" : "Failed";
  return item.statusLabel || item.status;
}

type Modal = "info" | "manual" | null;
function jobOptions(item: ActivityRequest, access: boolean, trackRetries: boolean) {
  const cancel = item.canControl && isCancelableDownload(item);
  const retry =
    access && item.canControl && (cancel || ["failed", "cancelled"].includes(item.status));
  const manual = access && item.canControl && item.status === "failed" && !item.upgrade;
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
    <>
      <p>{formatReviewReasonSummary(item.subtitle)}</p>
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
    </>
  );
}

export default function ActivityRequestRow({
  item,
  time = false,
}: {
  item: ActivityRequest;
  time?: boolean;
}) {
  const [modal, setModal] = useState<Modal>(null);
  const review = item.status === "blocked" && item.canReview && item.jobId;
  const title = item.trackName || item.albumName || item.title;
  const subtitle = item.artistName || item.subtitle;
  return (
    <div className={review ? "activity-decision" : undefined}>
      <button className="activity-item" type="button" onClick={() => setModal("info")}>
        <Cover item={item} />
        <Label
          title={title}
          subtitle={
            time
              ? [subtitle, formatTimelineTime(item.requestedAt)].filter(Boolean).join(" · ")
              : subtitle
          }
        />
        {review ? <ChevronRight /> : <span className="activity-result">{result(item)}</span>}
      </button>
      {review && <Review item={item} id={review} />}
      {modal && <JobActions modal={modal} item={item} setModal={setModal} />}
    </div>
  );
}

export function WantedRow({ job }: { job: Wanted }) {
  const [modal, setModal] = useState<Modal>(null);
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
  return (
    <>
      <button type="button" className="activity-item" onClick={() => setModal("info")}>
        <Cover item={withAuthenticatedTrackArtwork(job)} />
        <Label title={job.trackName} subtitle={job.artistName} />
        <span className="activity-result">{upgrade ? job.qualityLabel : "Missing"}</span>
        <ChevronRight />
      </button>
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
            {!upgrade && (
              <button className="btn btn-secondary" onClick={() => setModal("manual")}>
                Choose a download
              </button>
            )}
          </div>
        </ActivityInfoModal>
      )}
      {modal === "manual" && (
        <ManualMissingSearchModal
          job={job}
          onClose={() => setModal(null)}
          onQueued={refreshActivity}
          onLocalFile={refreshActivity}
        />
      )}
    </>
  );
}
