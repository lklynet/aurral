import { hasPermission } from "../auth.ts";
import { getTrackJobRequesterId } from "../aurralHistoryService.ts";
import { flowPlaylistConfig } from "../playlists/flowPlaylistConfig.ts";
import type { RequestUser } from "../../middleware/requestUser.ts";
import type { DownloadJob } from "./downloadTracker.ts";

export const LIBRARY_JOB_TYPE = "library";

export const canAccessPlaylistType = (
  user: RequestUser | undefined,
  playlistType: string | null | undefined,
) => {
  const key = String(playlistType || "").trim();
  if (!key) return false;
  const flow = flowPlaylistConfig.getFlow(key);
  if (flow) {
    return flowPlaylistConfig.canUserAccessFlow(user, flow);
  }
  const staticPlaylist = flowPlaylistConfig.getStaticPlaylistDetails(key);
  if (staticPlaylist) {
    return flowPlaylistConfig.canUserAccessStaticPlaylist(user, staticPlaylist);
  }
  return false;
};

export const canAccessJobType = (
  user: RequestUser | undefined,
  playlistType: string | null | undefined,
) => playlistType === LIBRARY_JOB_TYPE || canAccessPlaylistType(user, playlistType);

export const canAccessJob = (user: RequestUser | undefined, job: DownloadJob) =>
  canAccessPlaylistType(user, job.playlistType) ||
  flowPlaylistConfig
    .getStaticPlaylistsForUser(user)
    .some((playlist) =>
      playlist.tracks.some((track) => String(track.canonicalJobId || "") === String(job.id || "")),
    );

type RequesterId = string | number | null | undefined;

export const canControlJob = (
  user: RequestUser,
  job: Pick<DownloadJob, "id" | "playlistType" | "playlistId">,
  getRequesterId: () => RequesterId = () => getTrackJobRequesterId(job.id),
  canAccess = (id: string) => canAccessJobType(user, id),
) => {
  const jobType = job.playlistId || job.playlistType;
  if (user.role === "admin") return canAccess(jobType);
  if (job.playlistType === LIBRARY_JOB_TYPE && String(getRequesterId()) === String(user.id)) {
    return true;
  }
  return (
    jobType !== LIBRARY_JOB_TYPE && hasPermission(user, "accessPlaylists") && canAccess(jobType)
  );
};

export const jobActionsFor = (
  user: RequestUser,
  job: Pick<DownloadJob, "id" | "playlistType" | "playlistId">,
  getRequesterId?: () => RequesterId,
  canAccess?: (id: string) => boolean,
) => {
  const canControl = canControlJob(user, job, getRequesterId, canAccess);
  return {
    canControl,
    canReview: user.role === "admin" || (canControl && hasPermission(user, "accessPlaylists")),
  };
};
