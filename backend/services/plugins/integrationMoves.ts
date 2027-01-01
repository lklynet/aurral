import path from "node:path";
import * as v from "valibot";
import { dbOps } from "../../db/helpers/index.ts";
import type { StoredIntegrations } from "../../db/helpers/settings.ts";
import { http } from "../../../lib/http.ts";
import { asAppError } from "../../../lib/errors.ts";
import { logger } from "../logger.ts";
import { getPathMappings, resolveLocalPath } from "../pathMappings.ts";
import { normalizeBaseUrl } from "../usenetClientCommon.ts";
import { installOfficialPlugin } from "./pluginInstaller.ts";
import { refreshInstalledPlugins, updatePlugin } from "./pluginService.ts";
import { ALBUM_PRIORITY, readPlugin, type PluginSettingValues } from "./pluginStore.ts";

const DEEMIX_TIMEOUT_MS = 10_000;

export const MOVED_INTEGRATIONS = ["tidarr", "deemix"] as const;
type MovedIntegration = (typeof MOVED_INTEGRATIONS)[number];
type FillPlugin = (stored: StoredIntegrations) => Promise<PluginSettingValues>;

const deemixSettings = v.object({
  settings: v.object({ downloadLocation: v.pipe(v.string(), v.trim(), v.nonEmpty()) }),
});

// Integrations that were built in and are now official plugins, each with how its old settings
// fill the plugin's. Their settings stay readable until every install has moved.
const MOVES: Record<MovedIntegration, FillPlugin> = {
  tidarr: async ({ tidarr }) => ({
    url: tidarr?.url ?? "",
    apiKey: tidarr?.apiKey ?? "",
    folder: folderSeenHere("tidarr", "/downloads"),
  }),
  deemix: async ({ deemix }) => {
    const url = normalizeBaseUrl(deemix?.url);
    const response = await http.get(`${url}/api/getSettings`, {
      timeoutMs: DEEMIX_TIMEOUT_MS,
    });
    const { downloadLocation } = v.parse(deemixSettings, response.data).settings;
    return {
      url,
      bitrate: deemix?.bitrate === 3 || deemix?.bitrate === 1 ? String(deemix.bitrate) : "9",
      folder: folderSeenHere("deemix", downloadLocation),
    };
  },
};

export const isMovedIntegration = (id: unknown): id is MovedIntegration =>
  MOVED_INTEGRATIONS.some((moved) => moved === id);

// A mapping made for this client wins over a folder here that happens to have the same name, so
// this maps a file inside the folder, as each download was.
function folderSeenHere(id: MovedIntegration, reported: string) {
  const own = getPathMappings(id).filter((mapping) => mapping.source === id);
  if (own.length === 0) return resolveLocalPath(reported, getPathMappings(id));
  return path.dirname(resolveLocalPath(path.join(reported, "aurral"), own));
}

const isInUse = (id: MovedIntegration) => {
  const settings = dbOps.getSettings().integrations[id];
  return settings?.enabled === true && Boolean(settings.url);
};

export const integrationsWaitingToMove = () => MOVED_INTEGRATIONS.filter(isInUse);

async function turnOnPlugin(id: MovedIntegration) {
  const { integrations } = dbOps.getSettings();
  const stored = integrations[id];
  await refreshInstalledPlugins();
  if (!stored || readPlugin(id)?.enabled) return;
  const settings = await MOVES[id](integrations);
  if (!readPlugin(id)?.manifest) await installOfficialPlugin(id);
  updatePlugin(id, {
    enabled: true,
    ...(stored.priority !== undefined && { priority: stored.priority }),
    settings: {
      ...settings,
      ...(stored.albumPriority !== undefined && { [ALBUM_PRIORITY]: stored.albumPriority }),
      ...readPlugin(id)?.settings,
    },
  });
}

function forgetIntegration(id: MovedIntegration) {
  const { integrations, pathMappings } = dbOps.getSettings();
  const { [id]: _moved, ...left } = integrations;
  dbOps.updateSettings({
    integrations: left,
    pathMappings: pathMappings.filter((mapping) => mapping.source !== id),
  });
}

export async function moveIntegrationsToPlugins() {
  const stored = MOVED_INTEGRATIONS.filter((id) => dbOps.getSettings().integrations[id]);
  if (stored.length === 0) return;
  for (const id of stored) {
    try {
      if (isInUse(id)) {
        await turnOnPlugin(id);
        logger.info(`plugin:${id}`, "Moved the built-in integration to its plugin");
      }
      forgetIntegration(id);
    } catch (error) {
      logger.warn(`plugin:${id}`, "Couldn't move the built-in integration to its plugin yet", {
        message: asAppError(error)?.message || String(error),
      });
    }
  }
}
