import { Hono } from "hono";
import { createMiddleware } from "hono/factory";
import type { AppEnv } from "../../middleware/requestUser.ts";
import { forgetUserMixes } from "../../services/discovery/mixes.ts";
import admin from "./handlers/admin.ts";
import blockedTags from "./handlers/blockedTags.ts";
import playlists from "./handlers/playlists.ts";
import feedback from "./handlers/feedback.ts";
import main from "./handlers/main.ts";
import preferences from "./handlers/preferences.ts";
import shows from "./handlers/shows.ts";
import spotifyImport from "./handlers/spotifyImport.ts";
import tags from "./handlers/tags.ts";
import trending from "./handlers/trending.ts";

const onTasteChange = createMiddleware<AppEnv>(async (c, next) => {
  await next();
  if (c.req.method !== "GET" && c.res.ok && c.var.user) forgetUserMixes(c.var.user.id);
});

export default new Hono<AppEnv>()
  .basePath("/discover")
  .use("/feedback/*", onTasteChange)
  .use("/blocked-tags", onTasteChange)
  .route("/", admin)
  .route("/", main)
  .route("/", tags)
  .route("/", feedback)
  .route("/", blockedTags)
  .route("/", playlists)
  .route("/", trending)
  .route("/", shows)
  .route("/", spotifyImport)
  .route("/", preferences);
