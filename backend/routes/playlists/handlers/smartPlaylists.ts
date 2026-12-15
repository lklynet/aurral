import { Hono } from "hono";
import * as v from "valibot";
import {
  smartRecipeSchema,
  smartGroups,
  isTextField,
  creditRoles,
} from "../../../../lib/smartPlaylist.ts";
import type { AppEnv } from "../../../middleware/requestUser.ts";
import { validate } from "../../../middleware/validate.ts";
import {
  smartOptions,
  seedTracks,
  smartTracks,
  smartValues,
} from "../../../services/smartPlaylists/query.ts";
import { ownedSmartPlaylist, saveSmartPlaylist } from "../../../services/smartPlaylists/save.ts";
import { requirePlaylistAccess } from "./utils.ts";

const id = v.optional(v.pipe(v.string(), v.nonEmpty()));
const edit = v.object({
  id,
  name: v.pipe(v.string(), v.trim(), v.nonEmpty(), v.maxLength(200)),
  recipe: smartRecipeSchema,
});

export const smartPlaylistRoutes = new Hono<AppEnv>()
  .get("/", requirePlaylistAccess, validate("query", v.object({ id })), (c) => {
    const { id } = c.req.valid("query");
    const user = c.var.user.id;
    const recipe = id ? ownedSmartPlaylist(user, id)?.importSource?.recipe : null;
    if (id && !recipe) return c.json({ error: "Smart playlist not found" }, 404);
    return c.json(
      {
        ...smartOptions(user),
        recipe: recipe ?? null,
        seeds: recipe?.seeds.length ? seedTracks("", recipe.seeds) : [],
      },
      200,
    );
  })
  .get(
    "/values",
    requirePlaylistAccess,
    validate(
      "query",
      v.object({
        field: v.picklist(Object.values(smartGroups).flat().filter(isTextField)),
        q: v.optional(v.pipe(v.string(), v.trim(), v.maxLength(180))),
        role: v.optional(v.picklist(creditRoles)),
        offset: v.optional(v.pipe(v.string(), v.toNumber(), v.safeInteger(), v.minValue(0))),
      }),
    ),
    (c) => c.json(smartValues(c.req.valid("query")), 200),
  )
  .get(
    "/songs",
    requirePlaylistAccess,
    validate("query", v.object({ q: v.pipe(v.string(), v.trim(), v.maxLength(180)) })),
    (c) => c.json({ tracks: seedTracks(c.req.valid("query").q, []) }, 200),
  )
  .post("/preview", requirePlaylistAccess, validate("json", smartRecipeSchema), (c) =>
    c.json({ tracks: smartTracks(c.var.user.id, c.req.valid("json")) }, 200),
  )
  .post("/", requirePlaylistAccess, validate("json", edit), async (c) => {
    const data = c.req.valid("json");
    const saved = await saveSmartPlaylist(c.var.user.id, data.id, data);
    return saved ? c.json(saved, 200) : c.json({ error: "Smart playlist not found" }, 404);
  });
