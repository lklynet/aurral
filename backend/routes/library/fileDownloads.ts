import { Hono } from "hono";
import { requireStreamAuth } from "../../middleware/guards.ts";
import type { AppEnv } from "../../middleware/requestUser.ts";
import { validate } from "../../middleware/validate.ts";
import { hasPermission, issueStreamToken } from "../../services/auth.ts";
import {
  downloadQuery,
  resolveDownloadableAlbum,
  resolveDownloadableTrack,
  sendDownload,
} from "../../services/fileDownloadService.ts";
import { sendViaNode } from "../shared/sendViaNode.ts";

export default new Hono<AppEnv>()
  .basePath("/library/file-downloads")
  .use("*", requireStreamAuth, async (c, next) => {
    const user = c.get("user");
    if (user && !hasPermission(user, "downloadFiles")) {
      return c.json({ error: "Forbidden", message: "Downloads are disabled" }, 403);
    }
    await next();
  })
  .post("/token", (c) => {
    c.header("Cache-Control", "no-store");
    return c.json({ token: issueStreamToken(c.get("user") ?? null) });
  })
  .get("/track/:albumId/:trackId", validate("query", downloadQuery), async (c) => {
    const target = resolveDownloadableTrack(c.req.param("albumId"), c.req.param("trackId"));
    const sent = target && (await sendViaNode(c, sendDownload, target, c.req.valid("query")));
    return sent || c.json({ error: "Track file missing" }, 404);
  })
  .get("/album/:albumId", validate("query", downloadQuery), async (c) => {
    const target = resolveDownloadableAlbum(c.req.param("albumId"));
    const sent = target && (await sendViaNode(c, sendDownload, target, c.req.valid("query")));
    return sent || c.json({ error: "Album files missing" }, 404);
  });
