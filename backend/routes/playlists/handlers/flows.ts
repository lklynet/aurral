import { Hono } from "hono";
import * as v from "valibot";
import { downloadTracker } from "../../../services/downloadJobs/downloadTracker.ts";
import { playlistManager } from "../../../services/playlists/playlistManager.ts";
import { flowPlaylistConfig } from "../../../services/playlists/flowPlaylistConfig.ts";
import { playlistOperationQueue } from "../../../services/playlists/playlistOperationQueue.ts";
import { buildLidarrImportListItems } from "../../../services/lidarrImportListFeed.ts";
import { withPlaylistMutationLock } from "../../../services/downloadJobs/downloadLocks.ts";
import {
  DEFAULT_LIMIT,
  flowPayloadError,
  markFlowMutationToken,
  isFlowMutationTokenCurrent,
  restoreFlowMutationToken,
  getAccessibleFlow,
  queueFlowSideEffect,
  enqueueResearchTrack,
  requireFlowAccess,
  requirePlaylistAccess,
  requireDownload,
} from "./utils.ts";
import { hasPermission } from "../../../../lib/permissions.ts";
import {
  markPlaylistDownloadWorkCancelled,
  restoreMarkedPlaylistDownloadWork,
} from "../../../services/downloadJobs/downloadCancellationService.ts";
import {
  buildFlowFromTemplate,
  flowTemplateCover,
  listFlowTemplates,
} from "../../../services/flows/flowTemplates.ts";
import { getDiscoverPlaylistPreset } from "../../../config/discoverPlaylistPresets.ts";
import { browseCoverFile } from "../../../services/discovery/browseCovers.ts";
import { sendImageFile } from "../../shared/sendImageFile.ts";
import { saveFlowAsStaticPlaylist } from "../../../services/flows/staticPlaylistFromFlow.ts";
import { asAppError } from "../../../../lib/errors.ts";
import {
  getDownloadSourceNotConfiguredMessage,
  isAnyDownloadSourceConfigured,
} from "../../../services/downloadSourceService.ts";
import { validate } from "../../../middleware/validate.ts";
import { errorStatus } from "../../shared/errorStatus.ts";
import type { AppEnv } from "../../../middleware/requestUser.ts";

const count = v.union([v.number(), v.string()]);
const flowFields = {
  mix: v.nullish(
    v.object({
      discover: v.nullish(count),
      mix: v.nullish(count),
      trending: v.nullish(count),
      focus: v.nullish(count),
      newReleases: v.nullish(count),
      plugins: v.nullish(count),
    }),
  ),
  pluginCounts: v.nullish(v.record(v.string(), count)),
  size: v.nullish(count),
  deepDive: v.nullish(v.boolean()),
  recentListening: v.optional(v.boolean()),
  recordHistory: v.optional(v.boolean()),
  autoDownload: v.optional(v.boolean()),
  yearFrom: v.nullish(count),
  yearTo: v.nullish(count),
  tags: v.nullish(v.array(v.string())),
  excludeTags: v.nullish(v.array(v.string())),
  relatedArtists: v.nullish(v.array(v.string())),
  scheduleDays: v.nullish(v.array(count)),
  scheduleTime: v.nullish(v.string()),
};
const flowCreate = v.object({
  ...flowFields,
  name: v.nullish(v.string(), ""),
  templateId: v.nullish(v.string()),
});
const flowUpdate = v.object({
  ...flowFields,
  name: v.optional(v.string()),
  showInLibrary: v.optional(v.boolean()),
});

export default new Hono<AppEnv>()
  .basePath("/playlists")
  .post(
    "/start/:flowId",
    requireFlowAccess,
    validate("json", v.object({ limit: v.nullish(count) })),
    async (c) => {
      try {
        const flowId = c.req.param("flowId");
        const { limit } = c.req.valid("json");
        const flow = getAccessibleFlow(c.var.user, flowId);
        if (!flow) {
          return c.json({ error: "Flow not found" }, 404);
        }
        const { token, tokenScope } = markFlowMutationToken(flowId);
        const result = await playlistOperationQueue.enqueuePayload({
          kind: "manual-start-flow",
          label: `manual-start:${flowId}`,
          flowId,
          tokenScope,
          token,
          size:
            Number.isFinite(Number(limit)) && Number(limit) > 0
              ? Number(limit)
              : flow.size || DEFAULT_LIMIT,
        });

        return c.json(
          {
            success: true,
            flowId,
            queued: true,
            operationId: result.operationId,
          },
          200,
        );
      } catch (error) {
        return c.json({ error: "Failed to start flow", message: asAppError(error)?.message }, 500);
      }
    },
  )
  .get("/flow-templates", requireFlowAccess, async (c) => {
    try {
      return c.json({ templates: listFlowTemplates(c.var.user) }, 200);
    } catch (error) {
      return c.json(
        { error: "Failed to load flow templates", message: asAppError(error)?.message },
        500,
      );
    }
  })
  .get(
    "/flow-templates/:templateId/cover",
    requireFlowAccess,
    validate("query", v.object({ w: v.optional(v.string()) })),
    async (c) => {
      const template = getDiscoverPlaylistPreset(c.req.param("templateId"));
      if (!template) return c.json({ error: "Flow template not found" }, 404);
      try {
        const file = await browseCoverFile(flowTemplateCover(template));
        c.header("Cache-Control", "private, max-age=31536000, immutable");
        const sent = await sendImageFile(c, file, Number(c.req.valid("query").w), {
          contentType: "image/webp",
        });
        return sent || c.json({ error: "Cover not found" }, 404);
      } catch (error) {
        return c.json({ error: "Failed to draw cover", message: asAppError(error)?.message }, 500);
      }
    },
  )
  .post("/flows", requireFlowAccess, validate("json", flowCreate), async (c) => {
    try {
      const user = c.var.user;
      const ownerUserId = Number(user.id);
      if (!Number.isSafeInteger(ownerUserId) || ownerUserId <= 0) {
        return c.json(
          {
            error: "Flow ownership requires a real user",
            message: "Authenticate as a user account before creating a flow.",
          },
          400,
        );
      }
      const { templateId, ...fields } = c.req.valid("json");
      let payload = fields;
      if (templateId) {
        const template = buildFlowFromTemplate(user, templateId);
        if (fields.name.trim()) template.name = fields.name.trim();
        payload = template;
      }
      const validationError = flowPayloadError(payload);
      if (validationError) {
        return c.json({ error: validationError, message: validationError }, 400);
      }
      const flow = flowPlaylistConfig.createFlow({
        ...payload,
        autoDownload:
          hasPermission(user, "addAlbum") &&
          (fields.autoDownload ?? isAnyDownloadSourceConfigured()),
        ownerUserId,
      });
      await playlistManager.ensurePlaylistArtwork(flow.id);
      playlistManager.requestPlaylistSync([flow.id]);
      return c.json({ success: true, flow }, 200);
    } catch (error) {
      const failure = asAppError(error);
      if (failure?.statusCode) {
        return c.json({ error: failure.message, message: failure.message }, errorStatus(failure));
      }
      return c.json({ error: "Failed to create flow", message: failure?.message }, 500);
    }
  })
  .put("/flows/:flowId", requireFlowAccess, validate("json", flowUpdate), async (c) => {
    try {
      const flowId = c.req.param("flowId");
      const existingFlow = getAccessibleFlow(c.var.user, flowId);
      if (!existingFlow) {
        return c.json({ error: "Flow not found" }, 404);
      }
      const body = c.req.valid("json");
      const validationError = flowPayloadError({ ...existingFlow, ...body });
      if (validationError) {
        return c.json({ error: validationError, message: validationError }, 400);
      }
      const { yearFrom: _yearFrom, yearTo: _yearTo, ...updates } = body;
      const updated = await withPlaylistMutationLock(flowId, () =>
        flowPlaylistConfig.updateFlow(flowId, {
          ...updates,
          ...(!hasPermission(c.var.user, "addAlbum") && { autoDownload: false }),
          ...(Object.hasOwn(body, "yearFrom") && { yearFrom: body.yearFrom }),
          ...(Object.hasOwn(body, "yearTo") && { yearTo: body.yearTo }),
        }),
      );
      if (!updated) {
        return c.json({ error: "Flow not found" }, 404);
      }
      if (typeof body.showInLibrary === "boolean") {
        playlistManager.scheduleScanLibrary();
      }
      playlistManager.requestPlaylistSync([flowId]);
      return c.json({ success: true, flow: updated }, 200);
    } catch (error) {
      const failure = asAppError(error);
      return c.json({ error: "Failed to update flow", message: failure?.message }, 500);
    }
  })
  .delete("/flows/:flowId", requireFlowAccess, async (c) => {
    try {
      const flowId = c.req.param("flowId");
      if (!getAccessibleFlow(c.var.user, flowId)) {
        return c.json({ error: "Flow not found" }, 404);
      }
      const jobs = downloadTracker.getByPlaylistId(flowId);
      const cancellation = markPlaylistDownloadWorkCancelled(flowId, jobs);
      const mutation = markFlowMutationToken(flowId);
      let deleted;
      try {
        deleted = await playlistOperationQueue.enqueuePayload({
          kind: "delete-flow",
          label: `delete:${flowId}`,
          flowId,
          tokenScope: mutation.tokenScope,
          token: mutation.token,
        });
      } catch (error) {
        restoreMarkedPlaylistDownloadWork(flowId, cancellation);
        restoreFlowMutationToken(mutation);
        throw error;
      }
      return c.json({ success: true, flowId, queued: true, operationId: deleted.operationId }, 200);
    } catch (error) {
      return c.json({ error: "Failed to delete flow", message: asAppError(error)?.message }, 500);
    }
  })
  .put(
    "/flows/:flowId/enabled",
    requireFlowAccess,
    validate("json", v.object({ enabled: v.boolean() })),
    async (c) => {
      try {
        const flowId = c.req.param("flowId");
        const { enabled } = c.req.valid("json");
        const flow = getAccessibleFlow(c.var.user, flowId);
        if (!flow) {
          return c.json({ error: "Flow not found" }, 404);
        }

        if (enabled) {
          flowPlaylistConfig.setEnabled(flowId, true);
          flowPlaylistConfig.scheduleNextRun(flowId);
          playlistManager.requestPlaylistSync([flowId]);
          queueFlowSideEffect("enable-flow-refresh", "enable", flowId);
          return c.json(
            {
              success: true,
              flowId,
              enabled: true,
              message: "Flow enabled. Queuing tracks…",
            },
            200,
          );
        }
        const wasEnabled = flow.enabled === true;
        const jobs = downloadTracker.getByPlaylistId(flowId);
        const cancellation = markPlaylistDownloadWorkCancelled(flowId, jobs);
        flowPlaylistConfig.setEnabled(flowId, false);
        const mutation = markFlowMutationToken(flowId);

        let queued;
        try {
          queued = await playlistOperationQueue.enqueuePayload({
            kind: "disable-flow-cleanup",
            label: `disable:${flowId}`,
            flowId,
            tokenScope: mutation.tokenScope,
            token: mutation.token,
          });
        } catch (error) {
          if (!isFlowMutationTokenCurrent(mutation)) throw error;
          flowPlaylistConfig.setEnabled(flowId, wasEnabled);
          if (wasEnabled) flowPlaylistConfig.scheduleNextRun(flowId);
          restoreMarkedPlaylistDownloadWork(flowId, cancellation);
          restoreFlowMutationToken(mutation);
          throw error;
        }
        playlistManager.requestPlaylistSync([flowId]);
        return c.json(
          { success: true, flowId, enabled: false, queued: true, operationId: queued.operationId },
          200,
        );
      } catch (error) {
        return c.json({ error: "Failed to update flow", message: asAppError(error)?.message }, 500);
      }
    },
  )
  .post(
    "/flows/:flowId/static-playlist",
    requireFlowAccess,
    requirePlaylistAccess,
    validate("json", v.object({ name: v.nullish(v.string()) })),
    async (c) => {
      try {
        const flow = getAccessibleFlow(c.var.user, c.req.param("flowId"));
        if (!flow) {
          return c.json({ error: "Flow not found" }, 404);
        }
        const saved = await saveFlowAsStaticPlaylist(flow, {
          name: String(c.req.valid("json").name || "").trim() || `${flow.name} Static`,
          ownerUserId: flow.ownerUserId ?? c.var.user.id,
        });
        if (!saved) {
          return c.json(
            {
              error: "No completed tracks available",
              message: "Download at least one flow track before saving a playlist.",
            },
            400,
          );
        }
        return c.json({ success: true, ...saved }, 200);
      } catch (error) {
        const failure = asAppError(error);
        return c.json(
          { error: "Failed to create static playlist", message: failure?.message },
          500,
        );
      }
    },
  )
  .post("/flows/:flowId/download", requireFlowAccess, requireDownload, async (c) => {
    try {
      const flowId = c.req.param("flowId");
      if (!getAccessibleFlow(c.var.user, flowId)) {
        return c.json({ error: "Flow not found" }, 404);
      }
      if (!isAnyDownloadSourceConfigured()) {
        const message = getDownloadSourceNotConfiguredMessage();
        return c.json({ error: message, message }, 409);
      }
      const result = await playlistOperationQueue.enqueuePayload({
        kind: "flow-download-saved",
        label: `flow:${flowId}:download`,
        flowId,
      });
      return c.json({ success: true, flowId, queued: true, operationId: result.operationId }, 200);
    } catch (error) {
      return c.json(
        { error: "Failed to download flow tracks", message: asAppError(error)?.message },
        500,
      );
    }
  })
  .post("/flows/:flowId/tracks/:jobId/research", requireFlowAccess, requireDownload, async (c) => {
    try {
      return await enqueueResearchTrack(
        c,
        c.var.user,
        c.req.param("flowId"),
        c.req.param("jobId"),
        "flow",
      );
    } catch (error) {
      return c.json(
        { error: "Failed to re-search flow track", message: asAppError(error)?.message },
        500,
      );
    }
  })
  .get("/flows/:flowId/lidarr-import-list", requireFlowAccess, (c) => {
    const flowId = c.req.param("flowId");
    const flow = getAccessibleFlow(c.var.user, flowId);
    if (!flow) {
      return c.json({ error: "Flow not found" }, 404);
    }
    const ensured = flowPlaylistConfig.ensureLidarrFeedToken(flowId);
    if (!ensured?.lidarrFeedToken) {
      return c.json({ error: "Flow not found" }, 404);
    }
    return c.json(
      {
        token: ensured.lidarrFeedToken,
        itemCount: buildLidarrImportListItems(downloadTracker.getByPlaylistType(flowId)).length,
      },
      200,
    );
  });
