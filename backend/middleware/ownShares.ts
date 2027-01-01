import { createMiddleware } from "hono/factory";
import { createShareApp } from "../services/shareLinks/shareListener.ts";
import { servesOwnShares } from "../services/shareLinks/ownOrigin.ts";
import { anonymousRequestLimit } from "./rateLimit.ts";
import type { AppEnv } from "./requestUser.ts";

const shareApp = createShareApp();

// Serves shares on the main server when they use its own address. The web app owns /share/import.
export const ownShares = createMiddleware<AppEnv>(async (c, next) => {
  if (/^\/share\/import\/?$/.test(c.req.path) || !servesOwnShares()) return next();
  const limited = await anonymousRequestLimit(c, async () => {
    c.res = await shareApp.fetch(c.req.raw, { ...c.env, clientIp: c.get("clientIp") || "unknown" });
  });
  if (limited) return limited;
});
