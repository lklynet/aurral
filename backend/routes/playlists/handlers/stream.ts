import { Hono } from "hono";
import { downloadTracker } from "../../../services/downloadJobs/downloadTracker.ts";
import {
  canAccessStaticPlaylist,
  jobActionsFor,
} from "../../../services/downloadJobs/jobAccess.ts";
import { resolveDirectLibraryPlaylistTrack } from "../../../services/playlists/playlistJobs.ts";
import { requireStreamAuth } from "../../../middleware/guards.ts";
import { noCache } from "../../../middleware/cacheHeaders.ts";
import { validate } from "../../../middleware/validate.ts";
import { streamQuery, streamSubsonicAudio } from "../../../services/subsonicTranscodeService.ts";
import { canAccessJob, requirePlaylistAccessIfSignedIn } from "./utils.ts";
import { playerStreamQuery, sendPlayerStream } from "../../shared/playerStream.ts";
import { sendViaNode } from "../../shared/sendViaNode.ts";
import type { AppEnv } from "../../../middleware/requestUser.ts";
import { deezerPreviewLinkFor } from "../../../services/apiClients/deezer.ts";

export default new Hono<AppEnv>()
  .basePath("/playlists")
  .get(
    "/stream/:jobId",
    noCache,
    requireStreamAuth,
    requirePlaylistAccessIfSignedIn,
    validate("query", playerStreamQuery),
    async (c) => {
      const stream = async (path: string) => {
        const sent = await sendPlayerStream(c, streamSubsonicAudio, path, c.req.valid("query"));
        return sent || c.json({ error: "Track file missing" }, 404);
      };
      const jobId = c.req.param("jobId");
      const job = downloadTracker.getJob(jobId);
      if (!job) {
        const direct = resolveDirectLibraryPlaylistTrack(jobId);
        if (!direct || !canAccessStaticPlaylist(c.get("user"), direct.playlistId)) {
          return c.json({ error: "Track not found" }, 404);
        }
        return stream(direct.finalPath);
      }
      if (!canAccessJob(c.get("user"), job)) {
        return c.json({ error: "Track not found" }, 404);
      }
      if (job.status === "saved") {
        if (c.req.valid("query").gapless) return c.json({ gapless: null });
        if (c.req.valid("query").smartRepeat) return c.json({ plan: null });
        const link = await deezerPreviewLinkFor(job).catch(() => null);
        return link ? c.redirect(link, 302) : c.json({ error: "No preview for this track" }, 404);
      }
      if (job.status !== "done") {
        return c.json({ error: "Track is not ready to stream" }, 400);
      }
      return stream(job.finalPath);
    },
  )
  .get(
    "/staging-stream/:jobId",
    noCache,
    requireStreamAuth,
    validate("query", streamQuery),
    async (c) => {
      const job = downloadTracker.getJob(c.req.param("jobId"));
      const user = c.get("user");
      if (
        !job ||
        job.status !== "blocked" ||
        !job.stagingPath ||
        (user && !jobActionsFor(user, job).canReview)
      ) {
        return c.json({ error: "Staging file not found" }, 404);
      }
      const sent = await sendViaNode(c, streamSubsonicAudio, job.stagingPath, c.req.valid("query"));
      return sent || c.json({ error: "Staging file no longer exists" }, 404);
    },
  );
