import {
  downloadTracker,
  linksLibraryFileIntoFlow,
} from "../../../services/downloadJobs/downloadTracker.ts";
import { asAppError } from "../../../../lib/errors.ts";
import { DEFAULT_FLOW_SIZE } from "../../../../lib/flows.ts";
import { flowPlaylistConfig } from "../../../services/playlists/flowPlaylistConfig.ts";
import { playlistOperationQueue } from "../../../services/playlists/playlistOperationQueue.ts";
import {
  createPlaylistOperationToken,
  getLatestPlaylistOperationToken,
  markLatestPlaylistOperationToken,
  restorePlaylistOperationToken,
} from "../../../services/playlists/playlistOperations.ts";
import { splitFlowTotal } from "../../../../lib/flows.ts";
import { logger } from "../../../services/logger.ts";
import { isDownloadJobCancelled } from "../../../services/downloadJobs/downloadCancellation.ts";
import { canAccessCollections } from "../../../../lib/permissions.ts";
import {
  canAccessJob,
  canAccessJobType,
  canControlJob,
  canAccessPlaylistType,
} from "../../../services/downloadJobs/jobAccess.ts";
import { requirePermission } from "../../../middleware/guards.ts";
import { createMiddleware } from "hono/factory";
import * as v from "valibot";
import type { Context } from "hono";
import type { DownloadJob } from "../../../services/downloadJobs/downloadTracker.ts";
import type { AppEnv, RequestUser } from "../../../middleware/requestUser.ts";

export const requireFlowAccess = requirePermission("accessFlows");
export const requireCollectionAccess = requirePermission("accessPlaylists", "accessFlows");
export const requireDownload = requirePermission("addAlbum");
export const requirePlaylistAccess = requirePermission("accessPlaylists");

export const requirePlaylistAccessIfSignedIn = createMiddleware<AppEnv>(async (c, next) => {
  const user = c.get("user");
  if (user && !canAccessCollections(user)) {
    return c.json({ error: "Forbidden", message: "Permission required: accessPlaylists" }, 403);
  }
  await next();
});

export const DEFAULT_LIMIT = DEFAULT_FLOW_SIZE;

const fourDigitYear = (label: string) =>
  v.optional(
    v.pipe(
      v.unknown(),
      v.transform((value) =>
        value == null || String(value).trim() === "" ? null : Math.trunc(Number(value)),
      ),
      v.nullable(
        v.pipe(
          v.number(`${label} must be a 4-digit year`),
          v.minValue(1000, `${label} must be a 4-digit year`),
          v.maxValue(9999, `${label} must be a 4-digit year`),
        ),
      ),
    ),
  );

const hasText = (values: unknown) =>
  Array.isArray(values) && values.some((value) => String(value ?? "").trim() !== "");

const flowRules = v.pipe(
  v.looseObject({
    name: v.pipe(v.string("name is required"), v.trim(), v.nonEmpty("name is required")),
    size: v.pipe(
      v.union([v.number(), v.string()], "size must be a positive number"),
      v.transform(Number),
      v.number("size must be a positive number"),
      v.finite("size must be a positive number"),
      v.gtValue(0, "size must be a positive number"),
    ),
    mix: v.nullish(v.record(v.string(), v.unknown())),
    scheduleDays: v.pipe(
      v.array(v.unknown(), "scheduleDays must include at least one day"),
      v.nonEmpty("scheduleDays must include at least one day"),
    ),
    yearFrom: fourDigitYear("yearFrom"),
    yearTo: fourDigitYear("yearTo"),
  }),
  v.check(
    ({ mix, size }) => splitFlowTotal(mix, Math.round(size)) != null,
    "at least one source must be enabled",
  ),
  v.check(
    (flow) =>
      !splitFlowTotal(flow.mix, Math.round(flow.size))?.focus ||
      flow.recentListening === true ||
      hasText(flow.tags) ||
      hasText(flow.relatedArtists),
    "Focus needs a tag, a similar artist, or recent listening",
  ),
);

export const flowPayloadError = (payload: unknown) => {
  const result = v.safeParse(flowRules, payload);
  return result.success ? null : result.issues[0].message;
};

export const markFlowMutationToken = (flowId: string) => {
  const tokenScope = `flow:${flowId}:mutation`;
  const previousToken = getLatestPlaylistOperationToken(tokenScope);
  const token = createPlaylistOperationToken();
  markLatestPlaylistOperationToken(tokenScope, token);
  return { token, tokenScope, previousToken };
};

type FlowMutation = ReturnType<typeof markFlowMutationToken>;

export const isFlowMutationTokenCurrent = (mutation: FlowMutation) =>
  Boolean(mutation.token) &&
  getLatestPlaylistOperationToken(mutation.tokenScope) === mutation.token;

export const restoreFlowMutationToken = (mutation: FlowMutation) =>
  restorePlaylistOperationToken({
    scope: mutation.tokenScope,
    token: mutation.token,
    previousToken: mutation.previousToken,
  });

export const getAccessibleFlow = (user: RequestUser | undefined, flowId: string) =>
  flowPlaylistConfig.getFlowForUser(user, flowId);

export const getAccessibleStaticPlaylist = (user: RequestUser | undefined, playlistId: string) =>
  flowPlaylistConfig.getStaticPlaylistForUser(user, playlistId);

export { canAccessJob };

export const canManagePlaylistType = (
  user: RequestUser | undefined,
  playlistType: string | null | undefined,
) => {
  const staticPlaylist = flowPlaylistConfig.getStaticPlaylist(String(playlistType || "").trim());
  return staticPlaylist
    ? flowPlaylistConfig.canUserManageStaticPlaylist(user, staticPlaylist)
    : canAccessPlaylistType(user, playlistType);
};

export const ownerOnly = <E extends AppEnv>(c: Context<E>) =>
  c.json({ error: "Only the playlist owner can change this" }, 403);

export const filterJobsForUser = <T extends Pick<DownloadJob, "playlistId" | "playlistType">>(
  user: RequestUser | undefined,
  jobs: T[] | null | undefined,
) => {
  if (!Array.isArray(jobs) || jobs.length === 0) return [];
  const accessByType = new Map<string, boolean>();
  return jobs.filter((job) => {
    const key = job.playlistId || job.playlistType || "";
    const cached = accessByType.get(key);
    if (cached !== undefined) return cached;
    const allowed = canAccessJobType(user, key);
    accessByType.set(key, allowed);
    return allowed;
  });
};

export const queueFlowSideEffect = (kind: string, labelPrefix: string, flowId: string) => {
  const mutation = markFlowMutationToken(flowId);
  const { token, tokenScope } = mutation;
  playlistOperationQueue
    .enqueuePayload({
      kind,
      label: `${labelPrefix}:${flowId}`,
      flowId,
      tokenScope,
      token,
    })
    .catch((error) => {
      restoreFlowMutationToken(mutation);
      logger.error("flows", `Failed to ${labelPrefix} flow ${flowId}:`, {
        message: asAppError(error)?.message,
      });
    });
};

export function canAccessJobThroughPlaylist(
  user: RequestUser | undefined,
  job: DownloadJob,
  playlistId: unknown,
) {
  const safePlaylistId = String(playlistId || "").trim();
  if (!safePlaylistId) return filterJobsForUser(user, [job]).length > 0;
  if (!canAccessJobType(user, safePlaylistId)) return false;
  if (job.playlistType === safePlaylistId || job.playlistId === safePlaylistId) return true;
  const staticPlaylist = flowPlaylistConfig.getStaticPlaylist(safePlaylistId);
  return (
    staticPlaylist?.tracks.some(
      (track) => String(track.canonicalJobId || "") === String(job.id || ""),
    ) === true
  );
}

export function canChangeJobThroughPlaylist(
  user: RequestUser,
  job: DownloadJob,
  playlistId: unknown,
) {
  return (
    (job.playlistType !== "library" || canControlJob(user, job)) &&
    canAccessJobThroughPlaylist(user, job, playlistId)
  );
}

export const enqueueResearchTrack = async <E extends AppEnv>(
  c: Context<E>,
  user: RequestUser,
  playlistId: string,
  jobId: string,
  labelPrefix: string,
) => {
  if (!canAccessJobType(user, playlistId)) {
    return c.json({ error: "Playlist not found" }, 404);
  }

  const job = downloadTracker.getJob(jobId);
  if (!job || !canChangeJobThroughPlaylist(user, job, playlistId)) {
    return c.json({ error: "Track not found" }, 404);
  }

  if (job.status === "pending" || job.status === "downloading") {
    return c.json({ error: "Track is already being processed" }, 409);
  }
  if (job.status === "cancel_requested") {
    return c.json({ error: "Track cancellation is still in progress" }, 409);
  }
  if (job.requestGroupId && isDownloadJobCancelled(job.id)) {
    return c.json(
      { error: "Cancelled album tracks cannot be searched again. Request the album again." },
      409,
    );
  }
  if (await downloadTracker.isReplacementActive(job)) {
    return c.json({ error: "A search for this track is already running" }, 409);
  }
  if (linksLibraryFileIntoFlow(job)) {
    return c.json(
      { error: "This song plays a file from your Library, so the flow can't replace it." },
      409,
    );
  }

  const result = await playlistOperationQueue.enqueuePayload({
    kind: "static-playlist-research-track",
    label: `${labelPrefix}:${playlistId}:track:${jobId}:research`,
    playlistId,
    jobId,
  });

  return c.json(
    { success: true, jobId, playlistId, queued: true, operationId: result.operationId },
    200,
  );
};

export const importSettings = {
  name: v.string(),
  syncIntervalHours: v.nullish(v.union([v.number(), v.string()])),
  syncEnabled: v.nullish(v.boolean()),
  keepRemovedTracks: v.nullish(v.boolean()),
};
