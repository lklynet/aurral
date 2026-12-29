import { Hono } from "hono";
import { requireAuth } from "../middleware/guards.ts";
import type { AppEnv } from "../middleware/requestUser.ts";
import { getManagedSlskdAvailableUpdate } from "../services/managedSlskd.ts";
import { getAvailableUpdate } from "../services/updates.ts";

export default new Hono<AppEnv>().basePath("/updates").get("/", requireAuth, (c) =>
  c.json(
    {
      update: getAvailableUpdate(),
      slskdUpdate: getManagedSlskdAvailableUpdate(),
    },
    200,
  ),
);
