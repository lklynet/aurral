import { Hono } from "hono";
import { noCache } from "../middleware/cacheHeaders.ts";
import type { AppEnv } from "../middleware/requestUser.ts";
import { setupCookie } from "../services/setupLink.ts";

export default new Hono<AppEnv>().get("/setup/:token", noCache, (c) => {
  const cookie = setupCookie(c.req.param("token"));
  if (cookie) c.header("Set-Cookie", cookie);
  // Relative, so it also works behind a proxy that serves Aurral from a subfolder.
  return c.redirect("../../");
});
