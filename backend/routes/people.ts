import { Hono } from "hono";
import * as v from "valibot";
import type { ProfileRange } from "../../lib/profileTelemetry.ts";
import { requireAuth, requireUserAccount } from "../middleware/guards.ts";
import type { AppEnv } from "../middleware/requestUser.ts";
import { validate } from "../middleware/validate.ts";
import { listPeople, personProfile } from "../services/localPeople.ts";
import { getPoolStats } from "../services/providers/metadataProvider.ts";

const rangeQuery = v.object({
  range: v.optional(v.picklist(["30d", "6m", "all"])),
});

export default new Hono<AppEnv>()
  .basePath("/people")
  .use(requireAuth, requireUserAccount)
  .get("/", (c) => c.json(listPeople(c.var.user.id)))
  .get("/pool-stats", async (c) => {
    const pool = await getPoolStats({ signal: c.req.raw.signal });
    return c.json({ pool }, 200);
  })
  .get("/:username", validate("query", rangeQuery), async (c) => {
    const range: ProfileRange = c.req.valid("query").range ?? "30d";
    const person = await personProfile(c.var.user, c.req.param("username"), Date.now(), range);
    return person ? c.json(person, 200) : c.json({ error: "Person not found" }, 404);
  });
