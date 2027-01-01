import fs from "node:fs/promises";
import * as v from "valibot";
import { normalizeTextList } from "../../../lib/flows.ts";
import type { RequestUser } from "../../middleware/requestUser.ts";
import { logger } from "../logger.ts";
import { toQueueTracks } from "../queueTracks.ts";
import { websocketService } from "../websocketService.ts";
import {
  actionTarget,
  PluginTargetMissing,
  type PluginActionTargetInput,
} from "./pluginContext.ts";
import {
  PLUGIN_HOST_FEATURES,
  pluginActionResultSchema,
  pluginSettingValues,
  type PluginRefreshTarget,
} from "./pluginContract.ts";
import { callPlugin, PluginError, stopPlugin } from "./pluginHost.ts";
import {
  DEFAULT_PLUGIN_PRIORITY,
  manifestHomePage,
  manifestHasPages,
  manifestSearchConfig,
  pluginCapabilities,
  pluginDataFolder,
  pluginFolder,
  pluginsDir,
  scanPluginFolders,
  type PluginManifest,
} from "./pluginManifest.ts";
import {
  canShowPluginSection,
  resolvePluginDestination,
  type ResolvedPluginDestination,
} from "./pluginPages.ts";
import {
  ALBUM_PRIORITY,
  EXCLUSIVE_ALBUMS,
  activePlugin,
  activePlugins,
  forgetPlugin,
  hasPersonalSettings,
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
  withPluginUserContext,
  type InstalledPlugin,
  type PluginSettingValues,
} from "./pluginStore.ts";
import {
  clearPluginUserSettings,
  listPluginUserPreferences,
  readPluginUserSettingsRaw,
  redactPluginUserSettings,
  savePluginUserPreference,
  savePluginUserSettings,
  validateFieldValues,
} from "./pluginUserStore.ts";

const ACTION_TIMEOUT_MS = 2 * 60_000;
const BACKGROUND_ACTION_TIMEOUT_MS = 30 * 60_000;
const TEST_TIMEOUT_MS = 30_000;
const SUGGEST_TIMEOUT_MS = 10_000;
const MAX_SUGGESTIONS = 10;
const MAX_TEXT_SETTING = 2000;

const message = v.optional(v.pipe(v.string(), v.maxLength(500)));
export const messageResult = v.nullish(v.looseObject({ message }));
export const actionResult = pluginActionResultSchema;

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

function pluginSettings(manifest: PluginManifest): PluginManifest["settings"] {
  const { albums, tracks, keeps } = manifest.downloadSource ?? {};
  const added: PluginManifest["settings"] = [];
  if (albums && tracks) {
    added.push({
      key: ALBUM_PRIORITY,
      label: "Album priority",
      type: "number",
      required: false,
      suggest: false,
      min: 1,
      max: 1000,
      help: "Empty uses the plugin's priority for albums too. Lower numbers go first.",
    });
  }
  if (keeps) {
    added.push({
      key: EXCLUSIVE_ALBUMS,
      label: `Use ${manifest.name} exclusively for albums`,
      type: "boolean",
      required: false,
      suggest: false,
      help: "Aurral won’t try other sources for missing or incomplete albums. Single tracks, playlists and Flows still use your other sources.",
    });
  }
  return [...manifest.settings, ...added];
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
    manifest: { ...installed.manifest, settings: pluginSettings(installed.manifest) },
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
    hostFeatures: [...PLUGIN_HOST_FEATURES],
    safeMode: isSafeMode(),
    safeModeForced: isSafeModeForced(),
    updatesCheckedAt: pluginUpdatesCheckedAt(),
    plugins: folders.map((folder) => summarizePluginFolder(folder, stored.get(folder.id))),
  };
}

const SETTING_VALUE = {
  text: v.pipe(v.string(), v.maxLength(MAX_TEXT_SETTING)),
  password: v.pipe(v.string(), v.maxLength(MAX_TEXT_SETTING)),
  folder: v.pipe(v.string(), v.trim(), v.maxLength(MAX_TEXT_SETTING)),
  select: v.pipe(v.string(), v.maxLength(MAX_TEXT_SETTING)),
  number: v.pipe(v.number(), v.finite()),
  boolean: v.boolean(),
  tags: v.pipe(
    v.string(),
    v.transform((value) => normalizeTextList(value.split(",")).join(", ")),
    v.maxLength(MAX_TEXT_SETTING),
  ),
};

function validateSettingConstraints(
  setting: PluginManifest["settings"][number],
  output: PluginSettingValues[string],
) {
  if (setting.type === "select" && !setting.options?.some((option) => option.value === output)) {
    throw new PluginRequestError(400, `${setting.label}: choose a valid option`);
  }
  if (setting.type === "number" && typeof output === "number") {
    if (setting.min !== undefined && output < setting.min) {
      throw new PluginRequestError(400, `${setting.label}: must be at least ${setting.min}`);
    }
    if (setting.max !== undefined && output > setting.max) {
      throw new PluginRequestError(400, `${setting.label}: must be at most ${setting.max}`);
    }
  }
}

function readSettingsInput(manifest: PluginManifest, input: Record<string, unknown>) {
  const values: PluginSettingValues = {};
  for (const setting of pluginSettings(manifest)) {
    const value = input[setting.key];
    if (value === undefined || value === null || value === "") continue;
    const parsed = v.safeParse(SETTING_VALUE[setting.type], value);
    if (!parsed.success)
      throw new PluginRequestError(400, `${setting.label}: ${parsed.issues[0].message}`);
    validateSettingConstraints(setting, parsed.output);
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
      .filter(
        (action) =>
          action.target !== "page" &&
          canUse(action, user) &&
          isCapabilityOn(plugin, `action:${action.id}`),
      )
      .map((action) => ({
        pluginId: plugin.id,
        pluginName: plugin.manifest.name,
        id: action.id,
        label: action.label,
        target: action.target,
        input: action.input,
        ...(action.fields.length > 0 && { fields: action.fields }),
        ...(action.confirm && { confirm: action.confirm }),
      })),
  );
}

async function invokeAction(
  plugin: InstalledPlugin,
  user: RequestUser,
  action: PluginManifest["actions"][number],
  targetContext: object,
  extra: object,
  timeoutMs: number,
) {
  try {
    const result = await withPluginUserContext(
      plugin,
      user,
      { scope: "act", ttlMs: timeoutMs },
      (userContext) =>
        callPlugin(
          plugin,
          {
            path: `actions.${action.id}`,
            input: { ...pluginInput(plugin), ...userContext, ...targetContext, ...extra },
          },
          actionResult,
          timeoutMs,
        ),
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

function pageActionContext(
  plugin: InstalledPlugin,
  user: RequestUser,
  target: PluginActionTargetInput,
) {
  const { page, placement, itemId, sectionId, payload } = target;
  if (Boolean(page) === Boolean(placement))
    throw new PluginRequestError(400, "Provide either a page or a section placement");
  if (placement && !canShowPluginSection(plugin, user, placement))
    throw new PluginRequestError(404, "Plugin section not found");
  if (page && (!manifestHasPages(plugin.manifest) || !isCapabilityOn(plugin, "pages")))
    throw new PluginRequestError(404, "Plugin page not found");
  return {
    ...(placement ? { placement } : { page }),
    ...(itemId && { itemId }),
    ...(sectionId && { sectionId }),
    ...(payload && { payload }),
  };
}

async function buildActionTargetContext(
  plugin: InstalledPlugin,
  user: RequestUser,
  action: PluginManifest["actions"][number],
  target: PluginActionTargetInput,
) {
  if (action.target === "page") return pageActionContext(plugin, user, target);
  try {
    return await actionTarget(user, action.target, target);
  } catch (error) {
    if (error instanceof PluginTargetMissing) throw new PluginRequestError(404, error.message);
    throw error;
  }
}

type RunPluginActionResponse =
  | { message: string; refresh?: PluginRefreshTarget }
  | { message: string; open: string; refresh?: PluginRefreshTarget }
  | {
      message: string;
      links: { title: string; url: string; subtitle?: string; timestamp?: number }[];
      artistMbid?: string | null;
      refresh?: PluginRefreshTarget;
    }
  | {
      message: string;
      destination: ResolvedPluginDestination;
      refresh?: PluginRefreshTarget;
    }
  | {
      message: string;
      playback: {
        mode: "play" | "queueNext" | "addToQueue";
        label?: string;
        tracks: ReturnType<typeof toQueueTracks>;
        totalTracks: number;
        unavailableTracks: number;
      };
      refresh?: PluginRefreshTarget;
    };

function parseActionValues(
  action: PluginManifest["actions"][number],
  rawValues: Record<string, unknown> | undefined,
): PluginSettingValues | undefined {
  if (action.fields.length) {
    const check = validateFieldValues(action.fields, rawValues ?? {}, { requireRequired: true });
    if (!check.ok) throw new PluginRequestError(400, check.message);
    return check.values;
  }
  if (!rawValues || !Object.keys(rawValues).length) return undefined;
  const parsed = v.safeParse(pluginSettingValues, rawValues);
  if (!parsed.success) throw new PluginRequestError(400, "Invalid form values");
  return parsed.output;
}

function formatForegroundActionResponse(
  plugin: InstalledPlugin,
  context: Awaited<ReturnType<typeof buildActionTargetContext>>,
  answered: Awaited<ReturnType<typeof invokeAction>>,
): RunPluginActionResponse {
  const { message, links, open, destination, playback, refresh } = answered;
  const base = { message, ...(refresh && { refresh }) };
  if (open) return { ...base, open };
  if (links?.length) {
    const artistMbid = "artist" in context ? context.artist?.mbid : undefined;
    return { ...base, links, artistMbid };
  }
  if (destination) {
    const resolved = resolvePluginDestination(plugin, destination);
    if (resolved) return { ...base, destination: resolved };
  }
  if (playback) {
    const tracks = toQueueTracks(playback.trackIds);
    return {
      ...base,
      playback: {
        mode: playback.mode,
        ...(playback.label && { label: playback.label }),
        tracks,
        totalTracks: playback.trackIds.length,
        unavailableTracks: playback.trackIds.length - tracks.length,
      },
    };
  }
  return base;
}

export async function runPluginAction(
  user: RequestUser,
  pluginId: string,
  actionId: string,
  {
    input: text,
    values: rawValues,
    ...target
  }: PluginActionTargetInput & { input?: string; values?: Record<string, unknown> },
): Promise<RunPluginActionResponse> {
  const { plugin, action } = usableAction(user, pluginId, actionId);
  const typed = text?.trim() ?? "";
  if (action.input && !typed) throw new PluginRequestError(400, `Enter ${action.input.label}`);
  const validatedValues = parseActionValues(action, rawValues);
  const context = await buildActionTargetContext(plugin, user, action, target);
  const extra = {
    ...(action.input && { input: typed }),
    ...(validatedValues && { values: validatedValues }),
  };

  if (!action.background) {
    const answered = await invokeAction(plugin, user, action, context, extra, ACTION_TIMEOUT_MS);
    return formatForegroundActionResponse(plugin, context, answered);
  }

  invokeAction(plugin, user, action, context, extra, BACKGROUND_ACTION_TIMEOUT_MS).then(
    ({ message, refresh }) => finishBackgroundAction(user, true, message, refresh),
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
  { query, field, ...target }: PluginActionTargetInput & { query: string; field?: string },
) {
  const { plugin, action } = usableAction(user, pluginId, actionId);
  const supportsSuggest =
    Boolean(action.input?.suggest) ||
    Boolean(field && action.fields.some((entry) => entry.key === field && entry.suggest)) ||
    action.target === "page";
  if (!supportsSuggest) throw new PluginRequestError(404, "Plugin action not found");
  const typed = query.trim();
  if (!typed) return { suggestions: [] };
  const context = await buildActionTargetContext(plugin, user, action, target);
  try {
    const found = await withPluginUserContext(
      plugin,
      user,
      { scope: "read", ttlMs: SUGGEST_TIMEOUT_MS },
      (userContext) =>
        callPlugin(
          plugin,
          {
            path: `suggest.${action.id}`,
            input: {
              ...pluginInput(plugin),
              ...userContext,
              ...context,
              query: typed,
              ...(field && { field }),
            },
          },
          suggestionsResult,
          SUGGEST_TIMEOUT_MS,
          { countFailures: false, logFailures: false, recordError: false, stopOnTimeout: false },
        ),
    );
    const names = found
      .map((name) => name.trim())
      .filter((name) => name && name.length <= MAX_SUGGESTION_LENGTH);
    return { suggestions: [...new Set(names)].slice(0, MAX_SUGGESTIONS) };
  } catch (error) {
    if (error instanceof PluginError) return { suggestions: [] };
    throw error;
  }
}

function finishBackgroundAction(
  user: RequestUser,
  ok: boolean,
  message: string,
  refresh?: PluginRefreshTarget,
) {
  websocketService.broadcast(
    "plugins",
    { type: "plugin_action_finished", ok, message, ...(refresh && { refresh }) },
    { userId: user.id },
  );
}

function personalPlacementsFor(plugin: InstalledPlugin) {
  const home = manifestHomePage(plugin.manifest);
  const hasHome = Boolean(home && isCapabilityOn(plugin, "pages"));
  const activeSections = plugin.manifest.sections.filter((placement) =>
    isCapabilityOn(plugin, `section:${placement}`),
  );
  const hasSearch = Boolean(
    manifestSearchConfig(plugin.manifest) && isCapabilityOn(plugin, "search"),
  );
  const placements: { key: string; label: string }[] = [
    ...(hasHome && home ? [{ key: "home", label: `${home.title} (Library & sidebar)` }] : []),
    ...activeSections.map((placement) => ({
      key: placement,
      label:
        placement === "discover"
          ? "Discover"
          : `${placement.slice(0, 1).toUpperCase()}${placement.slice(1)} pages`,
    })),
    ...(hasSearch ? [{ key: "search", label: "Search results" }] : []),
  ];
  return { home: hasHome && home ? { title: home.title, page: home.page } : null, placements };
}

export function listPersonalPlugins(user: RequestUser) {
  const plugins = activePlugins();
  const prefs = listPluginUserPreferences(user.id);
  return plugins.flatMap((plugin) => {
    const personalOn = hasPersonalSettings(plugin);
    const { home, placements } = personalPlacementsFor(plugin);
    if (!personalOn && !placements.length) return [];

    const raw = personalOn ? readPluginUserSettingsRaw(user.id, plugin.id) : {};
    const { values, configuredSecrets } = personalOn
      ? redactPluginUserSettings(plugin.manifest.personalSettings, raw)
      : { values: {}, configuredSecrets: [] };
    const pref = prefs.get(plugin.id) ?? {
      pluginId: plugin.id,
      pinned: false,
      hiddenPlacements: [],
    };
    return [
      {
        id: plugin.id,
        name: plugin.manifest.name,
        description: plugin.manifest.description ?? null,
        fields: personalOn ? plugin.manifest.personalSettings : [],
        values,
        configuredSecrets,
        home,
        pinned: pref.pinned,
        hiddenPlacements: pref.hiddenPlacements,
        placements,
      },
    ];
  });
}

export function updatePersonalPluginSettings(
  user: RequestUser,
  pluginId: string,
  input: { settings?: Record<string, unknown>; clearSecrets?: string[] },
) {
  const plugin = activePlugin(pluginId);
  if (!plugin || !hasPersonalSettings(plugin)) {
    throw new PluginRequestError(404, "Personal settings are not available for this plugin");
  }
  const existing = { ...readPluginUserSettingsRaw(user.id, plugin.id) };
  for (const key of input.clearSecrets ?? []) delete existing[key];
  const mergedInput: Record<string, unknown> = { ...existing, ...(input.settings ?? {}) };
  const check = validateFieldValues(plugin.manifest.personalSettings, mergedInput, {
    existing,
  });
  if (!check.ok) throw new PluginRequestError(400, check.message);
  savePluginUserSettings(user.id, plugin.id, check.values);
  return redactPluginUserSettings(plugin.manifest.personalSettings, check.values);
}

export function disconnectPersonalPluginSettings(user: RequestUser, pluginId: string) {
  const plugin = readPlugin(pluginId);
  if (!plugin?.manifest) throw new PluginRequestError(404, "Plugin not found");
  clearPluginUserSettings(user.id, pluginId);
  return { ok: true };
}

export function updateUserPluginPreferences(
  user: RequestUser,
  pluginId: string,
  patch: { pinned?: boolean; hiddenPlacements?: string[] },
) {
  const plugin = activePlugin(pluginId);
  if (!plugin) throw new PluginRequestError(404, "Plugin not found");
  const allowedPlacements = new Set<string>(["home", "search", ...plugin.manifest.sections]);
  const hiddenPlacements = patch.hiddenPlacements
    ? patch.hiddenPlacements.filter((entry) => allowedPlacements.has(entry))
    : undefined;
  return savePluginUserPreference(user.id, plugin.id, {
    ...(patch.pinned !== undefined && { pinned: patch.pinned }),
    ...(hiddenPlacements !== undefined && { hiddenPlacements }),
  });
}
