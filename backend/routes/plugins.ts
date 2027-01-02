import { Hono, type Context, type Input } from "hono";
import * as v from "valibot";
import { noCache } from "../middleware/cacheHeaders.ts";
import { requireAdmin, requireAuth, requireUserAccount } from "../middleware/guards.ts";
import type { AppEnv } from "../middleware/requestUser.ts";
import { validate } from "../middleware/validate.ts";
import { stopAllPlugins } from "../services/plugins/pluginHost.ts";
import { createScopedKey, listScopedKeys, revokeScopedKey } from "../services/scopedKeys.ts";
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
  PLUGIN_SECTION_PLACEMENTS,
  pluginSettingValues,
} from "../services/plugins/pluginContract.ts";
import {
  listPluginPlacements,
  loadPluginPage,
  loadPluginSections,
} from "../services/plugins/pluginPages.ts";
import { searchPlugins } from "../services/plugins/pluginSearch.ts";
import {
  disconnectPersonalPluginSettings,
  listPersonalPlugins,
  listPluginActions,
  listPlugins,
  PluginRequestError,
  removePlugin,
  runPluginAction,
  suggestPluginActionInput,
  testPlugin,
  updatePersonalPluginSettings,
  updatePlugin,
  updateUserPluginPreferences,
} from "../services/plugins/pluginService.ts";
import { activePlugins, setSafeMode } from "../services/plugins/pluginStore.ts";
import { listPluginImportLists } from "../services/plugins/pluginImportList.ts";
import { hasAlbumGroupsPlugin, pluginAlbumGroups } from "../services/plugins/pluginAlbumGroups.ts";
import { PLUGIN_ACTION_MAX_TRACKS } from "../../lib/pluginActions.ts";

const pluginParam = v.object({ id: v.string() });
const reference = v.union([v.pipe(v.string(), v.minLength(1)), v.number()]);
const actionParam = v.object({ id: v.string(), action: v.string() });
const actionTargetFields = {
  playlistId: v.optional(v.pipe(v.string(), v.minLength(1))),
  albumId: v.optional(reference),
  releaseGroupMbid: v.optional(v.string()),
  albumTitle: v.optional(v.string()),
  artistName: v.optional(v.string()),
  artistId: v.optional(reference),
  trackIds: v.optional(
    v.pipe(v.array(reference), v.minLength(1), v.maxLength(PLUGIN_ACTION_MAX_TRACKS)),
  ),
  page: v.optional(v.pipe(v.string(), v.minLength(1), v.maxLength(200))),
  itemId: v.optional(v.pipe(v.string(), v.minLength(1), v.maxLength(120))),
  placement: v.optional(v.picklist(PLUGIN_SECTION_PLACEMENTS)),
  sectionId: v.optional(v.pipe(v.string(), v.minLength(1), v.maxLength(120))),
  payload: v.optional(pluginSettingValues),
};
const actionText = v.pipe(v.string(), v.maxLength(2000));
const httpsUrl = v.pipe(v.string(), v.trim(), v.url(), v.startsWith("https://"));
const sectionQuery = v.object({
  artistId: v.optional(v.string()),
  artistMbid: v.optional(v.string()),
  artistName: v.optional(v.string()),
  albumId: v.optional(v.string()),
  releaseGroupMbid: v.optional(v.string()),
  albumTitle: v.optional(v.string()),
  playlistId: v.optional(v.string()),
});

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
        placements: listPluginPlacements(c.var.user, plugins),
      },
      200,
    );
  })
  .get("/personal", requireAuth, requireUserAccount, (c) =>
    c.json({ plugins: listPersonalPlugins(c.var.user) }, 200),
  )
  .get("/import-lists", requireAuth, (c) => c.json({ importLists: listPluginImportLists() }, 200))
  .get("/album-groups/:albumId", requireAuth, (c) =>
    answer(c, () => pluginAlbumGroups(c.var.user, c.req.param("albumId"))),
  )
  .get(
    "/sections/:placement",
    requireAuth,
    validate("param", v.object({ placement: v.picklist(PLUGIN_SECTION_PLACEMENTS) })),
    validate("query", sectionQuery),
    (c) =>
      answer(c, () =>
        loadPluginSections(c.var.user, c.req.valid("param").placement, c.req.valid("query")),
      ),
  )
  .get(
    "/search",
    requireAuth,
    noCache,
    validate("query", v.object({ q: v.optional(v.string(), "") })),
    (c) =>
      answer(c, () =>
        searchPlugins(c.var.user, c.req.valid("query").q, { signal: c.req.raw.signal }),
      ),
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
  .get("/dev-keys", requireAuth, requireAdmin, (c) =>
    c.json({ keys: listScopedKeys("plugins") }, 200),
  )
  .post("/dev-keys", requireAuth, requireAdmin, (c) => c.json(createScopedKey("plugins"), 200))
  .delete(
    "/dev-keys/:keyId",
    requireAuth,
    requireAdmin,
    validate("param", v.object({ keyId: v.pipe(v.string(), v.toNumber(), v.integer()) })),
    (c) => {
      revokeScopedKey("plugins", c.req.valid("param").keyId);
      return c.json({ ok: true }, 200);
    },
  )
  .get(
    "/:id/page",
    requireAuth,
    noCache,
    validate("param", pluginParam),
    validate("query", v.object({ key: v.pipe(v.string(), v.minLength(1), v.maxLength(200)) })),
    (c) =>
      answer(c, () =>
        loadPluginPage(c.var.user, c.req.valid("param").id, c.req.valid("query").key),
      ),
  )
  .put(
    "/:id/personal-settings",
    requireAuth,
    requireUserAccount,
    validate("param", pluginParam),
    validate(
      "json",
      v.object({
        settings: v.optional(v.record(v.string(), v.unknown())),
        clearSecrets: v.optional(v.array(v.string())),
      }),
    ),
    (c) =>
      answer(c, () =>
        updatePersonalPluginSettings(c.var.user, c.req.valid("param").id, c.req.valid("json")),
      ),
  )
  .delete(
    "/:id/personal-settings",
    requireAuth,
    requireUserAccount,
    validate("param", pluginParam),
    (c) => answer(c, () => disconnectPersonalPluginSettings(c.var.user, c.req.valid("param").id)),
  )
  .put(
    "/:id/preferences",
    requireAuth,
    requireUserAccount,
    validate("param", pluginParam),
    validate(
      "json",
      v.object({
        pinned: v.optional(v.boolean()),
        hiddenPlacements: v.optional(v.array(v.string())),
      }),
    ),
    (c) =>
      answer(c, () =>
        updateUserPluginPreferences(c.var.user, c.req.valid("param").id, c.req.valid("json")),
      ),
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
    validate(
      "json",
      v.object({
        ...actionTargetFields,
        input: v.optional(actionText),
        values: v.optional(v.record(v.string(), v.unknown())),
      }),
    ),
    (c) => {
      const { id, action } = c.req.valid("param");
      return answer(c, () => runPluginAction(c.var.user, id, action, c.req.valid("json")));
    },
  )
  .post(
    "/:id/actions/:action/suggest",
    requireAuth,
    validate("param", actionParam),
    validate(
      "json",
      v.object({
        ...actionTargetFields,
        query: actionText,
        field: v.optional(v.pipe(v.string(), v.minLength(1), v.maxLength(40))),
      }),
    ),
    (c) => {
      const { id, action } = c.req.valid("param");
      return answer(c, () => suggestPluginActionInput(c.var.user, id, action, c.req.valid("json")));
    },
  );
