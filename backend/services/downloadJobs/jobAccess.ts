import { db } from "../../config/db-sqlite.ts";
import type { PlaylistTracksRow } from "../../db/rows.ts";
import { canAccessCollections, hasPermission } from "../../../lib/permissions.ts";
import { getTrackJobRequesterId } from "../aurralHistoryService.ts";
import { flowPlaylistConfig } from "../playlists/flowPlaylistConfig.ts";
import type { RequestUser } from "../../middleware/requestUser.ts";
import type { DownloadJob } from "./downloadTracker.ts";

export const LIBRARY_JOB_TYPE = "library";

export function canAccessStaticPlaylist(user: RequestUser | undefined, id: string) {
  const playlist = flowPlaylistConfig.getStaticPlaylistDetails(id);
  return !!playlist && flowPlaylistConfig.canUserAccessStaticPlaylist(user, playlist);
}

export const canAccessPlaylistType = (
  user: RequestUser | undefined,
  playlistType: string | null | undefined,
) => {
  const key = String(playlistType || "").trim();
  if (!key) return false;
  const flow = flowPlaylistConfig.getFlow(key);
  return flow
    ? flowPlaylistConfig.canUserAccessFlow(user, flow)
    : canAccessStaticPlaylist(user, key);
};

export const canAccessJobType = (
  user: RequestUser | undefined,
  playlistType: string | null | undefined,
) => playlistType === LIBRARY_JOB_TYPE || canAccessPlaylistType(user, playlistType);

const jobMemberships = db.prepare<
  [string],
  Pick<PlaylistTracksRow, "canonical_job_id" | "playlist_id">
>(`
  SELECT canonical_job_id, playlist_id FROM playlist_tracks
  WHERE canonical_job_id IN (SELECT value FROM json_each(?))
`);

export function playlistAccessFor(user: RequestUser | undefined) {
  const access = new Map<string, boolean>();
  const canAccessStatic = (id: string) => {
    const cached = access.get(id);
    if (cached !== undefined) return cached;
    const allowed = canAccessStaticPlaylist(user, id);
    access.set(id, allowed);
    return allowed;
  };
  const accessibleJobs = (jobs: Iterable<DownloadJob>) => {
    const allowed = new Set<string>();
    const remaining: string[] = [];
    const byType = new Map<string, boolean>();
    for (const job of jobs) {
      const type = job.playlistType;
      if (!byType.has(type)) {
        byType.set(type, type !== LIBRARY_JOB_TYPE && canAccessPlaylistType(user, type));
      }
      if (byType.get(type)) allowed.add(job.id);
      else remaining.push(job.id);
    }
    if (remaining.length) {
      for (const row of jobMemberships.all(JSON.stringify(remaining))) {
        if (row.canonical_job_id && canAccessStatic(row.playlist_id))
          allowed.add(row.canonical_job_id);
      }
    }
    return allowed;
  };
  return { canAccessStatic, accessibleJobs };
}

export const canAccessJob = (user: RequestUser | undefined, job: DownloadJob) =>
  playlistAccessFor(user).accessibleJobs([job]).has(job.id);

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
  return jobType !== LIBRARY_JOB_TYPE && canAccessCollections(user) && canAccess(jobType);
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
    canReview: user.role === "admin" || (canControl && hasPermission(user, "addAlbum")),
  };
};
