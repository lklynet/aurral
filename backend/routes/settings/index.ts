import { Hono } from "hono";
import * as v from "valibot";
import { SUPPORTER_PUBLIC_KEY, verifySupporterKey } from "../../../lib/supporterKey.ts";
import { dbOps, userOps } from "../../db/helpers/index.ts";
import { noCache } from "../../middleware/cacheHeaders.ts";
import { requireAdmin, requireAuth, requireUserAccount } from "../../middleware/guards.ts";
import { validate } from "../../middleware/validate.ts";
import type { AppEnv } from "../../middleware/requestUser.ts";
import { appSettingsPatch, readAppSettings, saveAppSettings } from "../../services/appSettings.ts";
import { logger } from "../../services/logger.ts";
import { asAppError } from "../../../lib/errors.ts";
import { playlistManager } from "../../services/playlists/playlistManager.ts";

function supporterStatus(userId: number) {
  const supporter = dbOps.getJSONSetting("supporter", v.boolean()) === true;
  return { supporter, showPrompt: !supporter && userOps.showSupporterPrompt(userId) };
}

export default new Hono<AppEnv>()
  .basePath("/settings")
  .get("/supporter", requireAuth, noCache, (c) => c.json(supporterStatus(c.var.user.id), 200))
  .put(
    "/supporter/reminder",
    requireAuth,
    requireUserAccount,
    validate("json", v.object({ reminder: v.picklist(["later", "never"]) })),
    (c) => {
      userOps.dismissSupporterPrompt(c.var.user.id, c.req.valid("json").reminder);
      return c.json(supporterStatus(c.var.user.id), 200);
    },
  )
  .put(
    "/supporter",
    requireAuth,
    requireAdmin,
    validate("json", v.object({ key: v.nullable(v.pipe(v.string(), v.trim(), v.maxLength(256))) })),
    async (c) => {
      const { key } = c.req.valid("json");
      if (key !== null && !(await verifySupporterKey(key, SUPPORTER_PUBLIC_KEY))) {
        return c.json({ error: "That key didn’t work. Check that you copied the whole key." }, 400);
      }
      dbOps.setJSONSetting("supporter", key !== null);
      return c.json(supporterStatus(c.var.user.id), 200);
    },
  )
  .get("/", requireAuth, requireAdmin, noCache, (c) => {
    try {
      return c.json(readAppSettings(), 200);
    } catch (error) {
      logger.error("settings", "Settings GET error:", error ?? undefined);
      return c.json(
        { error: "Failed to fetch settings", message: asAppError(error)?.message },
        500,
      );
    }
  })
  .post("/", requireAuth, requireAdmin, validate("json", appSettingsPatch), async (c) => {
    try {
      const result = await saveAppSettings(c.req.valid("json"), {
        deferTransportChange: c.var.viaConnect === true,
        actingUserId: c.var.user.id,
      });
      if ("error" in result) return c.json({ error: result.error }, 400);
      return c.json(result.settings, 200);
    } catch (error) {
      logger.error("settings", "Settings POST error:", error ?? undefined);
      return c.json({ error: "Failed to save settings", message: asAppError(error)?.message }, 500);
    }
  })
  .get("/playlist-files", requireAuth, requireAdmin, (c) =>
    c.json({ folder: playlistManager.libraryRoot }, 200),
  )
  .get("/tasks", requireAuth, requireAdmin, noCache, async (c) => {
    try {
      const { getTaskStatus } = await import("../../services/jobs/status.ts");
      return c.json(await getTaskStatus(), 200);
    } catch (error) {
      return c.json(
        { error: "Failed to get task status", message: asAppError(error)?.message },
        500,
      );
    }
  })
  .post("/tasks/clear-stale", requireAuth, requireAdmin, noCache, async (c) => {
    try {
      const { clearStaleJobs, getTaskStatus } = await import("../../services/jobs/status.ts");
      return c.json({ ...clearStaleJobs(), tasks: await getTaskStatus() }, 200);
    } catch (error) {
      return c.json(
        { error: "Failed to clear stuck jobs", message: asAppError(error)?.message },
        500,
      );
    }
  })
  .get("/storage-health", requireAuth, requireAdmin, noCache, async (c) => {
    try {
      const { getStorageHealthSnapshot } = await import("../../services/storageHealthService.ts");
      const result = getStorageHealthSnapshot() || {
        ok: null,
        partial: false,
        checkedAt: null,
        sections: [],
        unavailable: true,
      };
      return c.json({ success: result.ok === true, ...result }, 200);
    } catch (error) {
      logger.error("settings", "Storage health check error:", error ?? undefined);
      return c.json(
        { error: "Storage health check failed", message: asAppError(error)?.message },
        500,
      );
    }
  })
  .post("/storage-health/check", requireAuth, requireAdmin, noCache, async (c) => {
    try {
      const { runStorageHealthCheck } = await import("../../services/storageHealthService.ts");
      const result = await runStorageHealthCheck({ force: true });
      return c.json({ success: result.ok, ...result }, 200);
    } catch (error) {
      logger.error("settings", "Storage health check error:", error ?? undefined);
      return c.json(
        { error: "Storage health check failed", message: asAppError(error)?.message },
        500,
      );
    }
  });
