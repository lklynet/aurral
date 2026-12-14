import fs from "node:fs/promises";
import * as v from "valibot";
import { normalizeTextList } from "../../../lib/flows.ts";
import { isPublicUrl } from "../../../lib/publicUrl.ts";
import type { RequestUser } from "../../middleware/requestUser.ts";
import { logger } from "../logger.ts";
import { websocketService } from "../websocketService.ts";
import {
  actionTarget,
  PluginTargetMissing,
  type PluginActionTargetInput,
} from "./pluginContext.ts";
import { callPlugin, PluginError, stopPlugin } from "./pluginHost.ts";
import {
  DEFAULT_PLUGIN_PRIORITY,
  pluginCapabilities,
  pluginDataFolder,
  pluginFolder,
  pluginsDir,
  scanPluginFolders,
  type PluginManifest,
} from "./pluginManifest.ts";
import {
  activePlugin,
  activePlugins,
  forgetPlugin,
  isCapabilityOn,
  whilePluginTests,
  isPluginReady,
  isSafeMode,
  isSafeModeForced,
  pluginUpdatesCheckedAt,
  pluginInput,
  readPlugin,
  readPlugins,
  recordInstalledPlugins,
  savePlugin,
  type InstalledPlugin,
  type PluginSettingValues,
} from "./pluginStore.ts";

const ACTION_TIMEOUT_MS = 2 * 60_000;
const BACKGROUND_ACTION_TIMEOUT_MS = 30 * 60_000;
const TEST_TIMEOUT_MS = 30_000;
const SUGGEST_TIMEOUT_MS = 10_000;
const MAX_SUGGESTIONS = 10;
const MAX_TEXT_SETTING = 2000;
export { DEFAULT_PLUGIN_PRIORITY };

const message = v.optional(v.pipe(v.string(), v.maxLength(500)));
export const messageResult = v.nullish(v.looseObject({ message }));
const safeUrl = v.pipe(
  v.string(),
  v.maxLength(2048),
  v.check((value) => {
    if (!isPublicUrl(value)) return false;
    const url = new URL(value);
    return !url.username && !url.password;
  }),
);
const link = v.object({
  title: v.pipe(v.string(), v.trim(), v.nonEmpty(), v.maxLength(300)),
  url: safeUrl,
  subtitle: v.optional(v.pipe(v.string(), v.maxLength(100))),
  timestamp: v.optional(v.pipe(v.number(), v.safeInteger())),
});
export const actionResult = v.nullish(
  v.object({
    message,
    links: v.optional(v.pipe(v.array(link), v.maxLength(20))),
    open: v.optional(safeUrl),
  }),
);

const MAX_SUGGESTION_LENGTH = 200;
export const suggestionsResult = v.array(v.string());

export class PluginRequestError extends Error {
  declare status: 400 | 403 | 404 | 409 | 502;
  constructor(status: PluginRequestError["status"], message: string) {
    super(message);
    this.status = status;
  }
}

export async function refreshInstalledPlugins() {
  const folders = await scanPluginFolders();
  for (const id of recordInstalledPlugins(folders)) stopPlugin(id);
  return folders;
}

function formatPluginUpdateSummary(installed: InstalledPlugin, update: PluginManifest | null) {
  if (!update) return null;
  const currentKeys = new Set(
    pluginCapabilities(installed.manifest).map((capability) => capability.key),
  );
  return {
    version: update.version,
    adds: pluginCapabilities(update).filter((capability) => !currentKeys.has(capability.key)),
  };
}

function summarizeUninstalledPluginFolder(
  folder: Awaited<ReturnType<typeof refreshInstalledPlugins>>[number],
  sourceUrl: string | null,
) {
  const settings: InstalledPlugin["settings"] = {};
  return {
    id: folder.id,
    manifest: folder.manifest,
    error: folder.error,
    enabled: false,
    ready: false,
    settings,
    priority: folder.manifest?.priority ?? DEFAULT_PLUGIN_PRIORITY,
    lastError: null,
    sourceUrl,
    update: null,
    capabilities: [],
  };
}

function summarizePluginFolder(
  folder: Awaited<ReturnType<typeof refreshInstalledPlugins>>[number],
  plugin: ReturnType<typeof readPlugins>[number] | undefined,
) {
  const installed =
    folder.manifest && plugin?.manifest ? { ...plugin, manifest: folder.manifest } : null;
  if (!installed) {
    return summarizeUninstalledPluginFolder(folder, plugin?.sourceUrl ?? null);
  }
  return {
    id: folder.id,
    manifest: folder.manifest,
    error: folder.error,
    enabled: installed.enabled,
    ready: isPluginReady(installed),
    settings: installed.settings,
    priority: installed.priority,
    lastError: installed.lastError,
    sourceUrl: plugin?.sourceUrl ?? null,
    update: formatPluginUpdateSummary(installed, plugin?.update ?? null),
    capabilities: pluginCapabilities(installed.manifest).map((capability) => ({
      ...capability,
      enabled: isCapabilityOn(installed, capability.key),
    })),
  };
}

export async function listPlugins() {
  const folders = await refreshInstalledPlugins();
  const stored = new Map(readPlugins().map((plugin) => [plugin.id, plugin]));
  return {
    folder: pluginsDir(),
    safeMode: isSafeMode(),
    safeModeForced: isSafeModeForced(),
    updatesCheckedAt: pluginUpdatesCheckedAt(),
    plugins: folders.map((folder) => summarizePluginFolder(folder, stored.get(folder.id))),
  };
}

const SETTING_VALUE = {
  text: v.pipe(v.string(), v.maxLength(MAX_TEXT_SETTING)),
  password: v.pipe(v.string(), v.maxLength(MAX_TEXT_SETTING)),
  number: v.pipe(v.number(), v.finite()),
  boolean: v.boolean(),
  tags: v.pipe(
    v.string(),
    v.maxLength(MAX_TEXT_SETTING),
    v.transform((value) => normalizeTextList(value.split(",")).join(", ")),
  ),
};

function readSettingsInput(manifest: PluginManifest, input: Record<string, unknown>) {
  const values: PluginSettingValues = {};
  for (const setting of manifest.settings) {
    const value = input[setting.key];
    if (value === undefined || value === null || value === "") continue;
    const parsed = v.safeParse(SETTING_VALUE[setting.type], value);
    if (!parsed.success)
      throw new PluginRequestError(400, `${setting.label}: ${parsed.issues[0].message}`);
    values[setting.key] = parsed.output;
  }
  return values;
}

function readCapabilitiesInput(plugin: InstalledPlugin, input: Record<string, boolean>): string[] {
  const keys = new Set(pluginCapabilities(plugin.manifest).map((capability) => capability.key));
  const disabled = new Set(plugin.disabled.filter((key) => keys.has(key)));
  for (const [key, on] of Object.entries(input)) {
    if (!keys.has(key))
      throw new PluginRequestError(400, `${key} isn't one of this plugin's capabilities`);
    if (on) disabled.delete(key);
    else disabled.add(key);
  }
  return [...disabled];
}

function installedPlugin(id: string) {
  const plugin = readPlugin(id);
  if (!plugin?.manifest) throw new PluginRequestError(404, "Plugin not found");
  return { ...plugin, manifest: plugin.manifest };
}

export function updatePlugin(
  id: string,
  patch: {
    enabled?: boolean;
    settings?: Record<string, unknown>;
    priority?: number;
    capabilities?: Record<string, boolean>;
  },
) {
  const plugin = installedPlugin(id);
  savePlugin(plugin, {
    ...(patch.enabled !== undefined && { enabled: patch.enabled }),
    ...(patch.priority !== undefined && { priority: patch.priority }),
    ...(patch.settings && {
      settings: readSettingsInput(plugin.manifest, { ...plugin.settings, ...patch.settings }),
    }),
    ...(patch.capabilities && { disabled: readCapabilitiesInput(plugin, patch.capabilities) }),
  });
  if (patch.enabled === false) stopPlugin(id);
  logger.info(
    `plugin:${id}`,
    patch.enabled === undefined
      ? "Plugin settings saved"
      : `Plugin turned ${patch.enabled ? "on" : "off"}`,
  );
}

export async function removePlugin(id: string) {
  if (!(await scanPluginFolders()).some((folder) => folder.id === id))
    throw new PluginRequestError(404, "Plugin not found");
  stopPlugin(id);
  await fs.rm(pluginFolder(id), { recursive: true, force: true });
  await fs.rm(pluginDataFolder(id), { recursive: true, force: true });
  forgetPlugin(id);
  logger.info(`plugin:${id}`, "Plugin removed");
}

export async function testPlugin(id: string, { countFailures = true } = {}) {
  const plugin = installedPlugin(id);
  if (!plugin.manifest.test) throw new PluginRequestError(400, "This plugin has no test");
  if (isSafeMode()) throw new PluginRequestError(409, "Turn off safe mode to test plugins");
  try {
    const result = await whilePluginTests(id, () =>
      callPlugin(
        plugin,
        { path: "test", input: pluginInput(plugin) },
        messageResult,
        TEST_TIMEOUT_MS,
        { countFailures },
      ),
    );
    return { message: result?.message?.trim() || "Connected" };
  } catch (error) {
    if (!(error instanceof PluginError)) throw error;
    throw new PluginRequestError(502, error.message);
  }
}

const canUse = (action: PluginManifest["actions"][number], user: RequestUser) =>
  !action.admin || user.role === "admin";

export function listPluginActions(user: RequestUser, plugins = activePlugins()) {
  return plugins.flatMap((plugin) =>
    plugin.manifest.actions
      .filter((action) => canUse(action, user) && isCapabilityOn(plugin, `action:${action.id}`))
      .map((action) => ({
        pluginId: plugin.id,
        pluginName: plugin.manifest.name,
        id: action.id,
        label: action.label,
        target: action.target,
        input: action.input,
      })),
  );
}

async function invokeAction(
  plugin: InstalledPlugin,
  action: PluginManifest["actions"][number],
  input: object,
  timeoutMs: number,
) {
  try {
    const result = await callPlugin(
      plugin,
      { path: `actions.${action.id}`, input },
      actionResult,
      timeoutMs,
    );
    return { ...result, message: result?.message?.trim() || `${action.label} finished` };
  } catch (error) {
    if (!(error instanceof PluginError)) throw error;
    throw new PluginRequestError(502, `${plugin.manifest.name}: ${error.message}`);
  }
}

function usableAction(user: RequestUser, pluginId: string, actionId: string) {
  const plugin = activePlugin(pluginId);
  const action = plugin?.manifest.actions.find((entry) => entry.id === actionId);
  if (!plugin || !action || !isCapabilityOn(plugin, `action:${action.id}`))
    throw new PluginRequestError(404, "Plugin action not found");
  if (!canUse(action, user)) throw new PluginRequestError(403, "Only admins can run this action");
  return { plugin, action };
}

async function actionInput(
  user: RequestUser,
  plugin: InstalledPlugin,
  action: PluginManifest["actions"][number],
  target: PluginActionTargetInput,
) {
  let context;
  try {
    context = await actionTarget(user, action.target, target);
  } catch (error) {
    if (error instanceof PluginTargetMissing) throw new PluginRequestError(404, error.message);
    throw error;
  }
  return {
    ...pluginInput(plugin),
    user: { id: user.id, username: user.username, role: user.role },
    ...context,
  };
}

export async function runPluginAction(
  user: RequestUser,
  pluginId: string,
  actionId: string,
  { input: text, ...target }: PluginActionTargetInput & { input?: string },
) {
  const { plugin, action } = usableAction(user, pluginId, actionId);
  const typed = text?.trim() ?? "";
  if (action.input && !typed) throw new PluginRequestError(400, `Enter ${action.input.label}`);
  const input = {
    ...(await actionInput(user, plugin, action, target)),
    ...(action.input && { input: typed }),
  };
  if (!action.background) {
    const { message, links, open } = await invokeAction(plugin, action, input, ACTION_TIMEOUT_MS);
    if (open) return { message, open };
    if (links?.length) return { message, links, artistMbid: input.artist?.mbid };
    return { message };
  }
  invokeAction(plugin, action, input, BACKGROUND_ACTION_TIMEOUT_MS).then(
    ({ message }) => finishBackgroundAction(user, true, message),
    (error: unknown) =>
      finishBackgroundAction(
        user,
        false,
        error instanceof Error ? error.message : `${action.label} failed`,
      ),
  );
  return { message: `${action.label} started` };
}

export async function suggestPluginActionInput(
  user: RequestUser,
  pluginId: string,
  actionId: string,
  { query, ...target }: PluginActionTargetInput & { query: string },
) {
  const { plugin, action } = usableAction(user, pluginId, actionId);
  if (!action.input?.suggest) throw new PluginRequestError(404, "Plugin action not found");
  const typed = query.trim();
  if (!typed) return { suggestions: [] };
  const input = { ...(await actionInput(user, plugin, action, target)), query: typed };
  return askForSuggestions(plugin, `suggest.${action.id}`, input);
}

export async function suggestPluginSetting(id: string, key: string, query: string) {
  const plugin = installedPlugin(id);
  const setting = plugin.manifest.settings.find((entry) => entry.key === key);
  if (setting?.suggest !== true) throw new PluginRequestError(404, "Plugin setting not found");
  const typed = query.trim();
  if (!typed || isSafeMode()) return { suggestions: [] };
  const input = { ...pluginInput(plugin), query: typed };
  return whilePluginTests(id, () => askForSuggestions(plugin, `settingSuggestions.${key}`, input));
}

async function askForSuggestions(plugin: InstalledPlugin, path: string, input: object) {
  try {
    const found = await callPlugin(plugin, { path, input }, suggestionsResult, SUGGEST_TIMEOUT_MS, {
      countFailures: false,
      logFailures: false,
      recordError: false,
      stopOnTimeout: false,
    });
    const names = found
      .map((name) => name.trim())
      .filter((name) => name && name.length <= MAX_SUGGESTION_LENGTH);
    return { suggestions: [...new Set(names)].slice(0, MAX_SUGGESTIONS) };
  } catch (error) {
    if (error instanceof PluginError) return { suggestions: [] };
    throw error;
  }
}

function finishBackgroundAction(user: RequestUser, ok: boolean, message: string) {
  websocketService.broadcast(
    "plugins",
    { type: "plugin_action_finished", ok, message },
    { userId: user.id },
  );
}
