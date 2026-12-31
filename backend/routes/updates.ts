import { Hono } from "hono";
import { requireAdmin, requireAuth } from "../middleware/guards.ts";
import type { AppEnv } from "../middleware/requestUser.ts";
import { getManagedSlskdAvailableUpdate } from "../services/managedSlskd.ts";
import { getSelfUpdate, startSelfUpdate } from "../services/selfUpdate.ts";
import { getAvailableUpdate } from "../services/updates.ts";

export default new Hono<AppEnv>()
  .basePath("/updates")
  .use(requireAuth)
  .get("/", (c) =>
    c.json(
      {
        update: getAvailableUpdate(),
        slskdUpdate: getManagedSlskdAvailableUpdate(),
        selfUpdate: c.var.user.role === "admin" ? getSelfUpdate() : null,
      },
      200,
    ),
  )
  .post("/install", requireAdmin, async (c) => {
    if (await startSelfUpdate()) return c.json({ updating: true }, 202);
    const message = 'Couldn\'t start the update. Run "aurral update" on the server instead.';
    return c.json({ error: message }, 409);
  });
