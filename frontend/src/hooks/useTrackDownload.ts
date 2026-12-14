import { useSubmittingTrack } from "./useAddTrackToLibrary";
import { parseResponse } from "hono/client";
import { useLocation, useNavigate } from "react-router";
import { useToast } from "../contexts/ToastContext";
import { activitySearch } from "../navigation/activityNavConfig";
import { queryClient, queryKeys } from "../queryClient";
import type { ActiveDownloadTrack, DownloadStatus } from "../utils/activeDownloads";
import { playlistJobsClient } from "../utils/api/clients/playlistJobs";
import { refreshActiveDownloads } from "../utils/api/endpoints/library";
import { getApiErrorMessage } from "../utils/api/errors";
import { trackDownloadActionLabel } from "../utils/trackDownloadLabel";
import { useActiveDownloads } from "./useActiveDownloads";

export type TrackDownloadAction = {
  status?: DownloadStatus;
  label: string;
  disabled: boolean;
  onSelect: () => void;
};

const retrying = new Set<string>();

export async function retryTrack(jobId: string) {
  if (retrying.has(jobId)) return;
  retrying.add(jobId);
  try {
    await parseResponse(
      playlistJobsClient.jobs[":jobId"].retry.$post({
        param: { jobId: encodeURIComponent(jobId) },
      }),
    );
    void queryClient.invalidateQueries({ queryKey: ["activity"] });
    void queryClient.invalidateQueries({ queryKey: queryKeys.playlistStatus });
  } finally {
    await refreshActiveDownloads();
    retrying.delete(jobId);
  }
}

export function useTrackDownload() {
  const { trackDownload } = useActiveDownloads();
  const isSubmitting = useSubmittingTrack();
  const { showError } = useToast();
  const navigate = useNavigate();
  const location = useLocation();

  async function retry(jobId: string) {
    try {
      await retryTrack(jobId);
    } catch (error) {
      showError(getApiErrorMessage(error, "Couldn’t retry download"));
    }
  }

  function review(trackName: string | null | undefined) {
    const { pathname, search, hash } = location;
    const raw: unknown = location.state;
    const state = raw && typeof raw === "object" ? raw : {};
    void navigate(
      { pathname, search: activitySearch(search, "review"), hash },
      {
        state: { ...state, activityOpen: true, reviewTrack: trackName },
      },
    );
  }

  return (track: ActiveDownloadTrack, onAdd: () => void, saving = false): TrackDownloadAction => {
    const submitting = saving || isSubmitting(track);
    const job = trackDownload(track);
    const status = submitting ? "submitting" : job?.status;
    if (!submitting && job && "jobId" in job) {
      const { jobId } = job;
      const blocked = job.status === "blocked";
      return {
        status,
        label: trackDownloadActionLabel(status, !!jobId),
        disabled: !jobId,
        onSelect: () => {
          if (jobId) return blocked ? review(job.trackName) : void retry(jobId);
        },
      };
    }
    return { status, label: trackDownloadActionLabel(status), disabled: !!status, onSelect: onAdd };
  };
}
