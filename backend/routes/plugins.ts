import { Hono, type Context, type Input } from "hono";
import * as v from "valibot";
import { requireAdmin, requireAuth } from "../middleware/guards.ts";
import type { AppEnv } from "../middleware/requestUser.ts";
import { validate } from "../middleware/validate.ts";
import { stopAllPlugins } from "../services/plugins/pluginHost.ts";
import {
  createPluginDevKey,
  listPluginDevKeys,
  revokePluginDevKey,
} from "../services/plugins/pluginDevKeys.ts";
import {
  discardPluginLink,
  fetchOfficialCatalog,
  inspectPluginLink,
  installOfficialPlugin,
  installPluginLink,
  updateAllPlugins,
  updatePluginFromSource,
} from "../services/plugins/pluginInstaller.ts";
import {
  listPluginActions,
  listPlugins,
  PluginRequestError,
  removePlugin,
  runPluginAction,
  suggestPluginActionInput,
  suggestPluginSetting,
  testPlugin,
  updatePlugin,
} from "../services/plugins/pluginService.ts";
import { activePlugins, setSafeMode } from "../services/plugins/pluginStore.ts";
import { listPluginImportLists } from "../services/plugins/pluginImportList.ts";
import { hasAlbumGroupsPlugin, pluginAlbumGroups } from "../services/plugins/pluginAlbumGroups.ts";
import { PLUGIN_ACTION_MAX_TRACKS } from "../../lib/pluginActions.ts";

const pluginParam = v.object({ id: v.string() });
const reference = v.union([v.pipe(v.string(), v.minLength(1)), v.number()]);
const actionParam = v.object({ id: v.string(), action: v.string() });
const settingParam = v.object({ id: v.string(), key: v.string() });
const actionTargetFields = {
  playlistId: v.optional(v.pipe(v.string(), v.minLength(1))),
  albumId: v.optional(reference),
  artistId: v.optional(reference),
  trackIds: v.optional(
    v.pipe(v.array(reference), v.minLength(1), v.maxLength(PLUGIN_ACTION_MAX_TRACKS)),
  ),
};
const actionText = v.pipe(v.string(), v.maxLength(2000));
const httpsUrl = v.pipe(v.string(), v.trim(), v.url(), v.startsWith("https://"));

async function answer<Env extends AppEnv, Path extends string, In extends Input, Result>(
  c: Context<Env, Path, In>,
  run: () => Result | Promise<Result>,
) {
  try {
    return c.json(await run(), 200);
  } catch (error) {
    if (error instanceof PluginRequestError) return c.json({ error: error.message }, error.status);
    throw error;
  }
}

export default new Hono<AppEnv>()
  .basePath("/plugins")
  .get("/", requireAuth, requireAdmin, async (c) => c.json(await listPlugins(), 200))
  .put(
    "/safe-mode",
    requireAuth,
    requireAdmin,
    validate("json", v.object({ enabled: v.boolean() })),
    (c) => {
      const { enabled } = c.req.valid("json");
      setSafeMode(enabled);
      if (enabled) stopAllPlugins();
      return c.json({ safeMode: enabled }, 200);
    },
  )
  .get("/actions", requireAuth, (c) => {
    const plugins = activePlugins();
    return c.json(
      {
        actions: listPluginActions(c.var.user, plugins),
        albumGroups: hasAlbumGroupsPlugin(plugins),
      },
      200,
    );
  })
  .get("/import-lists", requireAuth, (c) => c.json({ importLists: listPluginImportLists() }, 200))
  .get("/album-groups/:albumId", requireAuth, (c) =>
    answer(c, () => pluginAlbumGroups(c.var.user, c.req.param("albumId"))),
  )
  .get("/catalog", requireAuth, requireAdmin, (c) =>
    answer(c, () => fetchOfficialCatalog({ force: c.req.query("refresh") === "1" })),
  )
  .post(
    "/catalog/install",
    requireAuth,
    requireAdmin,
    validate("json", v.object({ id: v.pipe(v.string(), v.minLength(1)) })),
    (c) => answer(c, () => installOfficialPlugin(c.req.valid("json").id)),
  )
  .post(
    "/install/inspect",
    requireAuth,
    requireAdmin,
    validate("json", v.object({ url: httpsUrl })),
    (c) => answer(c, () => inspectPluginLink(c.req.valid("json").url)),
  )
  .post(
    "/install",
    requireAuth,
    requireAdmin,
    validate(
      "json",
      v.object({
        token: v.pipe(v.string(), v.minLength(1)),
        ids: v.pipe(v.array(v.string()), v.minLength(1), v.maxLength(100)),
      }),
    ),
    (c) => {
      const { token, ids } = c.req.valid("json");
      return answer(c, () => installPluginLink(token, ids));
    },
  )
  .delete(
    "/install/:token",
    requireAuth,
    requireAdmin,
    validate("param", v.object({ token: v.string() })),
    async (c) => {
      await discardPluginLink(c.req.valid("param").token);
      return c.json({ ok: true }, 200);
    },
  )
  .get("/dev-keys", requireAuth, requireAdmin, (c) => c.json({ keys: listPluginDevKeys() }, 200))
  .post("/dev-keys", requireAuth, requireAdmin, (c) => c.json(createPluginDevKey(), 200))
  .delete(
    "/dev-keys/:keyId",
    requireAuth,
    requireAdmin,
    validate("param", v.object({ keyId: v.pipe(v.string(), v.toNumber(), v.integer()) })),
    (c) => {
      revokePluginDevKey(c.req.valid("param").keyId);
      return c.json({ ok: true }, 200);
    },
  )
  .put(
    "/:id",
    requireAuth,
    requireAdmin,
    validate("param", pluginParam),
    validate(
      "json",
      v.object({
        enabled: v.optional(v.boolean()),
        settings: v.optional(v.record(v.string(), v.unknown())),
        priority: v.optional(v.pipe(v.number(), v.integer(), v.minValue(1), v.maxValue(1000))),
        capabilities: v.optional(v.record(v.string(), v.boolean())),
      }),
    ),
    (c) =>
      answer(c, () => {
        updatePlugin(c.req.valid("param").id, c.req.valid("json"));
        return { ok: true };
      }),
  )
  .delete("/:id", requireAuth, requireAdmin, validate("param", pluginParam), (c) =>
    answer(c, async () => {
      await removePlugin(c.req.valid("param").id);
      return { ok: true };
    }),
  )
  .post(
    "/:id/settings/:key/suggest",
    requireAuth,
    requireAdmin,
    validate("param", settingParam),
    validate("json", v.object({ query: actionText })),
    (c) => {
      const { id, key } = c.req.valid("param");
      return answer(c, () => suggestPluginSetting(id, key, c.req.valid("json").query));
    },
  )
  .post("/:id/test", requireAuth, requireAdmin, validate("param", pluginParam), (c) =>
    answer(c, () => testPlugin(c.req.valid("param").id)),
  )
  .post("/updates", requireAuth, requireAdmin, (c) => answer(c, updateAllPlugins))
  .post("/:id/update", requireAuth, requireAdmin, validate("param", pluginParam), (c) =>
    answer(c, () => updatePluginFromSource(c.req.valid("param").id)),
  )
  .post(
    "/:id/actions/:action",
    requireAuth,
    validate("param", actionParam),
    validate("json", v.object({ ...actionTargetFields, input: v.optional(actionText) })),
    (c) => {
      const { id, action } = c.req.valid("param");
      return answer(c, () => runPluginAction(c.var.user, id, action, c.req.valid("json")));
    },
  )
  .post(
    "/:id/actions/:action/suggest",
    requireAuth,
    validate("param", actionParam),
    validate("json", v.object({ ...actionTargetFields, query: actionText })),
    (c) => {
      const { id, action } = c.req.valid("param");
      return answer(c, () => suggestPluginActionInput(c.var.user, id, action, c.req.valid("json")));
    },
  );
