import { useSubmittingTrack } from "./useAddTrackToLibrary";
import { parseResponse } from "hono/client";
import { useLocation, useNavigate } from "react-router";
import { useAuth } from "../contexts/AuthContext";
import { useToast } from "../contexts/ToastContext";
import { activitySearch } from "../navigation/activityNavConfig";
import { queryClient, queryKeys } from "../queryClient";
import type { ActiveDownloadTrack, DownloadStatus } from "../utils/activeDownloads";
import { playlistJobsClient } from "../utils/api/clients/playlistJobs";
import { prepareTrackDownload, refreshActiveDownloads } from "../utils/api/endpoints/library";
import { getApiErrorMessage } from "../utils/api/errors";
import { trackDownloadActionLabel } from "../utils/trackDownloadLabel";
import { useActiveDownloads } from "./useActiveDownloads";

export type TrackDownloadAction = {
  status?: DownloadStatus;
  label: string;
  disabled: boolean;
  onSelect: () => void;
  onPrepare?: () => void;
  onPrepareNow?: () => void;
  onCancelPrepare?: () => void;
};

const retrying = new Set<string>();
const PREPARE_DEBOUNCE_MS = 40;
const PREPARE_COOLDOWN_MS = 5 * 60_000;
const preparedTracks = new Map<string, number>();
let pendingPrepareTimer: ReturnType<typeof setTimeout> | null = null;

function firstNonEmpty(...values: (string | null | undefined)[]) {
  for (const value of values) {
    const trimmed = String(value || "").trim();
    if (trimmed) return trimmed;
  }
  return undefined;
}

function buildPreparePayload(track: ActiveDownloadTrack) {
  const artistName = firstNonEmpty(track.artistName, track.artist);
  const trackName = firstNonEmpty(track.trackName, track.title);
  if (!artistName || !trackName) return null;
  return {
    artistName,
    trackName,
    albumName: firstNonEmpty(track.albumName, track.album),
    albumMbid: firstNonEmpty(track.albumMbid),
    artistMbid: firstNonEmpty(track.artistMbid),
    releaseMbid: firstNonEmpty(track.releaseMbid),
    durationMs: track.durationMs,
    trackMbid: firstNonEmpty(
      track.trackMbid,
      track.mbid,
      track.recordingId,
      track.foreignRecordingId,
    ),
  };
}

function cancelScheduledPrepare() {
  if (!pendingPrepareTimer) return;
  clearTimeout(pendingPrepareTimer);
  pendingPrepareTimer = null;
}

function prepareTrackKey(payload: NonNullable<ReturnType<typeof buildPreparePayload>>) {
  return `${payload.artistName.toLowerCase()}\0${payload.trackName.toLowerCase()}\0${(payload.albumName || "").toLowerCase()}`;
}

function dispatchTrackPrepare(
  payload: NonNullable<ReturnType<typeof buildPreparePayload>>,
  key: string,
) {
  const now = Date.now();
  for (const [trackKey, expiry] of preparedTracks) {
    if (expiry <= now) preparedTracks.delete(trackKey);
  }
  preparedTracks.set(key, now + PREPARE_COOLDOWN_MS);
  void prepareTrackDownload(payload);
}

function scheduleTrackPrepare(track: ActiveDownloadTrack) {
  const payload = buildPreparePayload(track);
  if (!payload) return;
  const key = prepareTrackKey(payload);
  const expiresAt = preparedTracks.get(key);
  if (expiresAt && expiresAt > Date.now()) return;
  cancelScheduledPrepare();
  pendingPrepareTimer = setTimeout(() => {
    pendingPrepareTimer = null;
    dispatchTrackPrepare(payload, key);
  }, PREPARE_DEBOUNCE_MS);
}

function triggerTrackPrepare(track: ActiveDownloadTrack) {
  const payload = buildPreparePayload(track);
  if (!payload) return;
  const key = prepareTrackKey(payload);
  const expiresAt = preparedTracks.get(key);
  if (expiresAt && expiresAt > Date.now()) return;
  cancelScheduledPrepare();
  dispatchTrackPrepare(payload, key);
}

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
  const { hasFeature } = useAuth();
  const { trackDownload } = useActiveDownloads();
  const isSubmitting = useSubmittingTrack();
  const { showError } = useToast();
  const navigate = useNavigate();
  const location = useLocation();
  const canPrepare = hasFeature("trackDownloadPrepare");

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
    return {
      status,
      label: trackDownloadActionLabel(status),
      disabled: !!status,
      onSelect: () => {
        cancelScheduledPrepare();
        onAdd();
      },
      ...(!status &&
        canPrepare && {
          onPrepare: () => scheduleTrackPrepare(track),
          onPrepareNow: () => triggerTrackPrepare(track),
          onCancelPrepare: cancelScheduledPrepare,
        }),
    };
  };
}
