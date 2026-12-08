import fs from "node:fs";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import * as v from "valibot";
import { dbOps } from "../db/helpers/index.ts";
import { readIntegrationSettings } from "../db/helpers/integrationSettings.ts";
import type { AppSettings, StoredIntegrations } from "../db/helpers/settings.ts";
import { DATE_TIME_FORMATS, defaultData } from "../config/constants.ts";
import { reconcileLocalNetworkBypassSetting } from "./auth.ts";
import { validateExternalUrl } from "./urlValidator.ts";
import { hasUsableSignInMethod } from "./authMethods.ts";
import { websocketService } from "./websocketService.ts";
import { resolveDownloadRoot } from "./downloadPaths.ts";
import { resolveYtdlpStagingRoot, validateDownloadFolderPath } from "./downloadFolderConfig.ts";
import { normalizePathMappings } from "./pathMappings.ts";
import { isUsenetClientKey, type UsenetClientKey } from "./usenetClientCommon.ts";
import { readOnlyFolderOverlapping } from "./libraryFolders.ts";
import { scheduleLibraryScan } from "./libraryScanWorker.ts";
import { logger } from "./logger.ts";
import { getNewsSettings, normalizeNewsFeeds, normalizeNewsGroups } from "./apiClients/config.ts";
import { normalizeQualityProfile } from "./qualityProfileModel.ts";
import { asAppError } from "../../lib/errors.ts";
import { downloadClientRegistry } from "./download/downloadClientSettings.ts";
import { enqueueSystemTask } from "./jobs/systemTasks.ts";

const objectValue = v.record(v.string(), v.unknown());
const asObject = (value: unknown) => (v.is(objectValue, value) ? value : undefined);

export const appSettingsPatch = v.object({
  qualityProfile: v.optional(v.unknown()),
  integrations: v.optional(objectValue),
  downloadFolderPath: v.optional(v.nullable(v.string())),
  pathMappings: v.optional(v.unknown()),
  security: v.optional(objectValue),
  inbox: v.optional(objectValue),
  dateTimeFormat: v.optional(v.unknown()),
});

const INTEGRATION_KEYS = [
  "slskd",
  "prowlarr",
  "nzbget",
  "sabnzbd",
  "tidarr",
  "qbittorrent",
  "ytdlp",
  "deemix",
  "ticketmaster",
  "news",
  "metadata",
  "general",
  "google",
];

function mergeIntegrations(existing: StoredIntegrations, input: StoredIntegrations) {
  const merged = { ...existing, ...input };
  for (const key of INTEGRATION_KEYS) {
    const patch = asObject(input[key]);
    merged[key] = patch ? { ...asObject(existing[key]), ...patch } : existing[key];
  }
  return merged;
}

const clampedInteger = (value: unknown, min: number, max: number, fallback: number) => {
  const parsed = Number.parseInt(String(value), 10);
  return Number.isFinite(parsed) ? Math.min(max, Math.max(min, parsed)) : fallback;
};

const optionalPriority = (value: unknown) => {
  const parsed = Number.parseInt(String(value), 10);
  return Number.isFinite(parsed) ? Math.min(1000, Math.max(1, parsed)) : undefined;
};

export function readAppSettings() {
  const settings = dbOps.getSettings();
  settings.integrations.metadata = {
    baseUrl: String(settings.integrations.metadata?.baseUrl || "")
      .trim()
      .replace(/\/+$/, ""),
  };
  settings.security = {
    ...settings.security,
    localNetworkBypass: {
      enabled: settings.security.localNetworkBypass?.enabled === true,
    },
  };
  const { password: _slskdPassword, ...publicSlskd } = settings.integrations.slskd || {};
  return {
    ...settings,
    downloadFolderPath: settings.downloadFolderPath || resolveDownloadRoot(),
    integrations: {
      ...settings.integrations,
      ...(settings.integrations.slskd && { slskd: publicSlskd }),
      news: getNewsSettings(),
      ytdlp: {
        ...(settings.integrations.ytdlp || {}),
        stagingPath: resolveYtdlpStagingRoot(settings.integrations.ytdlp?.stagingPath),
      },
    },
  };
}

function isReadableFile(filePath: string) {
  try {
    fs.accessSync(filePath, fs.constants.R_OK);
    return fs.statSync(filePath).isFile();
  } catch {
    return false;
  }
}

function normalizeOptionalExternalUrl(
  rawValue: unknown,
  label: string,
  { stripTrailingSlashes = true }: { stripTrailingSlashes?: boolean } = {},
): { ok: false; error: string } | { ok: true; url: string } {
  const trimmed = String(rawValue || "").trim();
  if (!trimmed) return { ok: true, url: "" };
  const validation = validateExternalUrl(trimmed);
  if (!validation.valid) return { ok: false, error: `Invalid ${label}: ${validation.error}` };
  return {
    ok: true,
    url: stripTrailingSlashes ? validation.url.replace(/\/+$/, "") : validation.url,
  };
}

const trimmedStringOrEmpty = (value: unknown) => (typeof value === "string" ? value.trim() : "");

function normalizeProwlarrPatch(
  integrations: StoredIntegrations,
  currentSettings: AppSettings,
): string | null {
  const prowlarr = asObject(integrations.prowlarr);
  if (!prowlarr) return null;
  const nextProwlarr = { ...(currentSettings.integrations.prowlarr || {}), ...prowlarr };
  const url = normalizeOptionalExternalUrl(nextProwlarr.url, "Prowlarr URL");
  if (!url.ok) return url.error;
  nextProwlarr.url = url.url;
  nextProwlarr.enabled = nextProwlarr.enabled === true;
  nextProwlarr.apiKey = trimmedStringOrEmpty(nextProwlarr.apiKey);
  const indexers = asObject(nextProwlarr.indexers) ?? {};
  nextProwlarr.indexers = Object.fromEntries(
    Object.entries(indexers)
      .map(
        ([id, value]):
          | [string, { enabled: boolean; priority: number; downloadClient?: UsenetClientKey }]
          | null => {
          const parsedId = Number.parseInt(id, 10);
          if (!Number.isFinite(parsedId)) return null;
          const entry = asObject(value);
          const downloadClient = entry?.downloadClient;
          return [
            String(parsedId),
            {
              enabled: entry?.enabled !== false,
              priority: clampedInteger(entry?.priority, 1, 1000, 25),
              ...(isUsenetClientKey(downloadClient) && { downloadClient }),
            },
          ];
        },
      )
      .filter((entry): entry is NonNullable<typeof entry> => Boolean(entry)),
  );
  integrations.prowlarr = nextProwlarr;
  return null;
}

function normalizeNzbgetPatch(
  integrations: StoredIntegrations,
  currentSettings: AppSettings,
): string | null {
  const nzbget = asObject(integrations.nzbget);
  if (!nzbget) return null;
  const nextNzbget = { ...(currentSettings.integrations.nzbget || {}), ...nzbget };
  const url = normalizeOptionalExternalUrl(nextNzbget.url, "NZBGet URL");
  if (!url.ok) return url.error;
  nextNzbget.url = url.url;
  nextNzbget.enabled = nextNzbget.enabled === true;
  nextNzbget.username = trimmedStringOrEmpty(nextNzbget.username);
  nextNzbget.password = typeof nextNzbget.password === "string" ? nextNzbget.password : "";
  nextNzbget.category = String(nextNzbget.category || "aurral").trim() || "aurral";
  nextNzbget.priority = clampedInteger(nextNzbget.priority, 1, 1000, 20);
  nextNzbget.albumPriority = optionalPriority(nextNzbget.albumPriority);
  nextNzbget.completedPath = trimmedStringOrEmpty(nextNzbget.completedPath);
  integrations.nzbget = nextNzbget;
  return null;
}

function normalizeSlskdPatch(
  integrations: StoredIntegrations,
  currentSettings: AppSettings,
): string | null {
  const slskd = asObject(integrations.slskd);
  if (!slskd) return null;
  const existingSlskd = currentSettings.integrations.slskd || {};
  const nextSlskd = { ...existingSlskd, ...slskd };
  const url = normalizeOptionalExternalUrl(nextSlskd.url, "slskd URL");
  if (!url.ok) return url.error;
  nextSlskd.url = url.url;
  nextSlskd.apiKey = trimmedStringOrEmpty(nextSlskd.apiKey);
  nextSlskd.enabled = nextSlskd.enabled === true;
  nextSlskd.priority = clampedInteger(nextSlskd.priority, 1, 1000, 10);
  nextSlskd.albumPriority = optionalPriority(nextSlskd.albumPriority);
  if (slskd.password === undefined && existingSlskd.password !== undefined) {
    nextSlskd.password = existingSlskd.password;
  }
  if (nextSlskd.mode !== "managed" && nextSlskd.mode !== "external") {
    Reflect.deleteProperty(nextSlskd, "mode");
  }
  integrations.slskd = nextSlskd;
  return null;
}

function normalizeSabnzbdAndTidarrPatch(
  integrations: StoredIntegrations,
  currentSettings: AppSettings,
): string | null {
  const sabnzbd = asObject(integrations.sabnzbd);
  if (sabnzbd) {
    const nextSabnzbd = { ...(currentSettings.integrations.sabnzbd || {}), ...sabnzbd };
    const url = normalizeOptionalExternalUrl(nextSabnzbd.url, "SABnzbd URL");
    if (!url.ok) return url.error;
    nextSabnzbd.url = url.url;
    nextSabnzbd.apiKey = trimmedStringOrEmpty(nextSabnzbd.apiKey);
    nextSabnzbd.enabled = nextSabnzbd.enabled === true;
    nextSabnzbd.category = String(nextSabnzbd.category || "aurral").trim() || "aurral";
    nextSabnzbd.priority = clampedInteger(nextSabnzbd.priority, 1, 1000, 20);
    nextSabnzbd.albumPriority = optionalPriority(nextSabnzbd.albumPriority);
    integrations.sabnzbd = nextSabnzbd;
  }
  const tidarr = asObject(integrations.tidarr);
  if (tidarr) {
    const nextTidarr = { ...(currentSettings.integrations.tidarr || {}), ...tidarr };
    const url = normalizeOptionalExternalUrl(nextTidarr.url, "Tidarr URL");
    if (!url.ok) return url.error;
    nextTidarr.url = url.url;
    nextTidarr.apiKey = trimmedStringOrEmpty(nextTidarr.apiKey);
    nextTidarr.enabled = nextTidarr.enabled === true;
    nextTidarr.priority = clampedInteger(nextTidarr.priority, 1, 1000, 20);
    nextTidarr.albumPriority = optionalPriority(nextTidarr.albumPriority);
    integrations.tidarr = nextTidarr;
  }
  return null;
}

function normalizeDeemixPatch(
  integrations: StoredIntegrations,
  currentSettings: AppSettings,
): string | null {
  const deemix = asObject(integrations.deemix);
  if (!deemix) return null;
  const nextDeemix = { ...(currentSettings.integrations.deemix || {}), ...deemix };
  const url = normalizeOptionalExternalUrl(nextDeemix.url, "deemix URL");
  if (!url.ok) return url.error;
  nextDeemix.url = url.url;
  nextDeemix.enabled = nextDeemix.enabled === true;
  const bitrate = Number.parseInt(String(nextDeemix.bitrate), 10);
  nextDeemix.bitrate = [1, 3, 9].includes(bitrate) ? bitrate : 9;
  nextDeemix.priority = clampedInteger(nextDeemix.priority, 1, 1000, 15);
  nextDeemix.albumPriority = optionalPriority(nextDeemix.albumPriority);
  integrations.deemix = nextDeemix;
  return null;
}

function normalizeYtdlpPatch(
  integrations: StoredIntegrations,
  currentSettings: AppSettings,
): string | null {
  const ytdlp = asObject(integrations.ytdlp);
  if (!ytdlp) return null;
  const nextYtdlp = { ...(currentSettings.integrations.ytdlp || {}), ...ytdlp };
  nextYtdlp.enabled = nextYtdlp.enabled !== false;
  nextYtdlp.priority = clampedInteger(nextYtdlp.priority, 1, 1000, 50);
  const stagingPath = resolveYtdlpStagingRoot(nextYtdlp.stagingPath);
  const validation = validateDownloadFolderPath(stagingPath, undefined, { create: true });
  if (!validation.valid) return `Invalid yt-dlp staging path: ${validation.error}`;
  nextYtdlp.stagingPath = validation.path;
  const cookiesPath = String(nextYtdlp.cookiesPath || "").trim();
  nextYtdlp.cookiesPath = cookiesPath;
  if (
    cookiesPath &&
    cookiesPath !== currentSettings.integrations.ytdlp?.cookiesPath &&
    !isReadableFile(cookiesPath)
  ) {
    return `Cannot read the yt-dlp cookies file ${nextYtdlp.cookiesPath}`;
  }
  Reflect.deleteProperty(nextYtdlp, "binaryPath");
  Reflect.deleteProperty(nextYtdlp, "audioFormat");
  integrations.ytdlp = nextYtdlp;
  return null;
}

function normalizeMetadataNewsAndGooglePatch(
  integrations: StoredIntegrations,
  currentSettings: AppSettings,
): string | null {
  const metadata = asObject(integrations.metadata);
  if (metadata) {
    const nextMetadata = { ...(currentSettings.integrations.metadata || {}), ...metadata };
    const url = normalizeOptionalExternalUrl(nextMetadata.baseUrl, "metadata base URL");
    if (!url.ok) return url.error;
    nextMetadata.baseUrl = url.url;
    integrations.metadata = nextMetadata;
  }
  const news = asObject(integrations.news);
  if (news) {
    const nextNews = { ...(currentSettings.integrations.news || {}), ...news };
    nextNews.enabled = nextNews.enabled !== false;
    nextNews.feeds = normalizeNewsFeeds(nextNews.feeds);
    nextNews.groups = normalizeNewsGroups(nextNews.groups);
    integrations.news = nextNews;
  }
  const google = asObject(integrations.google);
  if (google?.redirectUri !== undefined) {
    const url = normalizeOptionalExternalUrl(google.redirectUri, "Google redirect URI", {
      stripTrailingSlashes: false,
    });
    if (!url.ok) return url.error;
    google.redirectUri = url.url;
  }
  return null;
}

function normalizeIntegrationPatch(
  integrations: StoredIntegrations,
  currentSettings: AppSettings,
): string | null {
  const normalizers = [
    normalizeMetadataNewsAndGooglePatch,
    normalizeProwlarrPatch,
    normalizeNzbgetPatch,
    normalizeSlskdPatch,
    normalizeSabnzbdAndTidarrPatch,
    normalizeDeemixPatch,
    normalizeYtdlpPatch,
  ];
  for (const normalize of normalizers) {
    const error = normalize(integrations, currentSettings);
    if (error) return error;
  }
  return null;
}

function buildUpdatedInbox(
  currentInbox: AppSettings["inbox"],
  inbox: v.InferOutput<typeof appSettingsPatch>["inbox"],
) {
  if (inbox === undefined) return currentInbox;
  return {
    ...currentInbox,
    ...inbox,
    releases: inbox.releases !== false,
    shows: inbox.shows !== false,
    news: inbox.news !== false,
    recommendedNews: inbox.recommendedNews === true,
    discoveries: inbox.discoveries !== false,
  };
}

function buildUpdatedSecurity(
  currentSecurity: AppSettings["security"],
  security: v.InferOutput<typeof appSettingsPatch>["security"],
) {
  if (security === undefined) return currentSecurity;
  const localNetworkBypass = asObject(security.localNetworkBypass);
  const baseBypass =
    currentSecurity.localNetworkBypass || defaultData.settings.security.localNetworkBypass;
  return {
    ...currentSecurity,
    ...security,
    localNetworkBypass: localNetworkBypass
      ? {
          ...baseBypass,
          ...localNetworkBypass,
          enabled: localNetworkBypass.enabled === true,
        }
      : baseBypass,
  };
}

function buildUpdatedQualityProfile(
  currentQualityProfile: AppSettings["qualityProfile"],
  input: v.InferOutput<typeof appSettingsPatch>,
) {
  const { qualityProfile, integrations } = input;
  if (qualityProfile === undefined) return currentQualityProfile;
  const merged =
    qualityProfile && typeof qualityProfile === "object" && !Array.isArray(qualityProfile)
      ? { ...currentQualityProfile, ...qualityProfile }
      : qualityProfile;
  return normalizeQualityProfile(merged, asObject(integrations?.slskd));
}

function buildUpdatedAppSettings(
  currentSettings: AppSettings,
  input: v.InferOutput<typeof appSettingsPatch>,
  mergedIntegrations: StoredIntegrations,
): AppSettings {
  const { downloadFolderPath, pathMappings, security, inbox, dateTimeFormat } = input;
  return {
    ...currentSettings,
    dateTimeFormat:
      typeof dateTimeFormat === "string"
        ? dateTimeFormat
        : currentSettings.dateTimeFormat || defaultData.settings.dateTimeFormat,
    qualityProfile: buildUpdatedQualityProfile(currentSettings.qualityProfile, input),
    downloadFolderPath:
      downloadFolderPath !== undefined
        ? downloadFolderPath
        : currentSettings.downloadFolderPath || null,
    pathMappings:
      pathMappings !== undefined
        ? normalizePathMappings(pathMappings)
        : currentSettings.pathMappings,
    integrations: mergedIntegrations,
    inbox: buildUpdatedInbox(currentSettings.inbox, inbox),
    security: buildUpdatedSecurity(currentSettings.security, security),
  };
}

function validateAppSettingsRequest(
  input: v.InferOutput<typeof appSettingsPatch>,
  libraryFolder: string,
) {
  const { dateTimeFormat, downloadFolderPath } = input;
  if (
    dateTimeFormat !== undefined &&
    (typeof dateTimeFormat !== "string" || !DATE_TIME_FORMATS.includes(dateTimeFormat))
  ) {
    return "Invalid date and time format";
  }
  const requestedFolder = typeof downloadFolderPath === "string" ? downloadFolderPath.trim() : "";
  const readOnlyOverlap =
    requestedFolder && path.resolve(requestedFolder) !== libraryFolder
      ? readOnlyFolderOverlapping(requestedFolder)
      : null;
  if (readOnlyOverlap) {
    return `The Library folder cannot overlap the read-only folder ${readOnlyOverlap}. Choose another folder, or remove the read-only folder in Settings → Library.`;
  }
  return null;
}

function wouldLockOutAdminByDisablingAccounts(
  accountsBefore: boolean,
  accountsAfter: boolean,
  actingUserId: number | undefined,
) {
  return (
    accountsBefore &&
    !accountsAfter &&
    Boolean(actingUserId && actingUserId > 0) &&
    hasUsableSignInMethod(actingUserId ?? 0) &&
    !hasUsableSignInMethod(actingUserId ?? 0, { excludeHubSignIn: true })
  );
}

async function applySavedSettingsSideEffects({
  currentSettings,
  updatedSettings,
  input,
  libraryFolder,
  newsBefore,
  accountsBefore,
  accountsAfter,
  deferTransportChange,
}: {
  currentSettings: AppSettings;
  updatedSettings: AppSettings;
  input: v.InferOutput<typeof appSettingsPatch>;
  libraryFolder: string;
  newsBefore: ReturnType<typeof getNewsSettings>;
  accountsBefore: boolean;
  accountsAfter: boolean;
  deferTransportChange: boolean;
}) {
  if (accountsBefore !== accountsAfter) {
    const { syncConnect } = await import("./connect/connectClient.ts");
    const synced = syncConnect({ deferTransportChange });
    if (!accountsAfter) await synced;
  }
  downloadClientRegistry.updateConfig(updatedSettings.integrations);
  const folderChanged = path.resolve(resolveDownloadRoot()) !== libraryFolder;
  if (folderChanged) scheduleLibraryScan();
  if (input.integrations?.slskd !== undefined || folderChanged) {
    void import("./managedSlskd.ts")
      .then(({ syncManagedSlskd }) => syncManagedSlskd())
      .catch((error) => {
        logger.warn("slskd", "Failed to sync managed slskd:", {
          message: asAppError(error)?.message,
        });
      });
  }
  try {
    const { refreshLibraryFileWatcher } = await import("./libraryFileWatcher.ts");
    await refreshLibraryFileWatcher();
  } catch (error) {
    logger.warn("settings", "Failed to refresh library file watcher:", {
      message: asAppError(error)?.message,
    });
  }
  if (
    input.qualityProfile !== undefined &&
    JSON.stringify(updatedSettings.qualityProfile) !==
      JSON.stringify(currentSettings.qualityProfile)
  ) {
    enqueueSystemTask({ kind: "quality-profile-refresh" }, { priority: -10 });
  }
  if (!isDeepStrictEqual(newsBefore, getNewsSettings())) {
    enqueueSystemTask({ kind: "news-refresh" });
  }
}

function stripPublicSlskdPassword(settings: AppSettings) {
  if (!settings.integrations.slskd) return settings;
  const { password: _slskdPassword, ...publicSlskd } = settings.integrations.slskd;
  return {
    ...settings,
    integrations: { ...settings.integrations, slskd: publicSlskd },
  };
}

export async function saveAppSettings(
  input: v.InferOutput<typeof appSettingsPatch>,
  {
    deferTransportChange = false,
    actingUserId,
  }: { deferTransportChange?: boolean; actingUserId?: number } = {},
) {
  const libraryFolder = path.resolve(resolveDownloadRoot());
  const validationError = validateAppSettingsRequest(input, libraryFolder);
  if (validationError) return { error: validationError };

  const currentSettings = dbOps.getSettings();
  const newsBefore = getNewsSettings();
  const localBypassWasEnabled = currentSettings.security.localNetworkBypass?.enabled === true;
  if (input.integrations) {
    const error = normalizeIntegrationPatch(input.integrations, currentSettings);
    if (error) return { error };
  }

  const mergedIntegrations = input.integrations
    ? mergeIntegrations(currentSettings.integrations, input.integrations)
    : currentSettings.integrations;

  const { unreadable } = readIntegrationSettings(mergedIntegrations);
  if (unreadable.length) {
    return { error: `Aurral can't save these integration settings: ${unreadable.join(", ")}` };
  }

  const updatedSettings = buildUpdatedAppSettings(currentSettings, input, mergedIntegrations);
  const accountsBefore = currentSettings.security.aurralAccounts !== false;
  const accountsAfter = updatedSettings.security.aurralAccounts !== false;
  if (wouldLockOutAdminByDisablingAccounts(accountsBefore, accountsAfter, actingUserId)) {
    return {
      error: "Set a local password in Profile before turning off aurral.org accounts.",
    };
  }

  dbOps.updateSettings(updatedSettings);
  await applySavedSettingsSideEffects({
    currentSettings,
    updatedSettings,
    input,
    libraryFolder,
    newsBefore,
    accountsBefore,
    accountsAfter,
    deferTransportChange,
  });
  const reconciled = reconcileLocalNetworkBypassSetting().settings;
  if (localBypassWasEnabled && reconciled.security.localNetworkBypass.enabled !== true) {
    websocketService.reconcileAuthState();
  }
  return { settings: stripPublicSlskdPassword(reconciled) };
}
