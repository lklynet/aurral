import crypto from "crypto";
import * as v from "valibot";
import { db, dbHelpers, getDatabaseDataVersion } from "../../config/db-sqlite.ts";
import { decryptIntegrations, encryptIntegrations } from "../../config/encryption.ts";
import { normalizePathMappings, syncPathMappings } from "../../services/pathMappings.ts";
import {
  syncDownloadFolderPath,
  validateDownloadFolderPath,
} from "../../services/downloadFolderConfig.ts";
import { normalizeDateTimeFormat } from "../../config/constants.ts";
import type { defaultData } from "../../config/constants.ts";
import { normalizeQualityProfile } from "../../services/qualityProfileModel.ts";
import { flowPlaylistConfig } from "../../services/playlists/flowPlaylistConfig.ts";
import type { SettingsRow } from "../rows.ts";
import type { CacheOps } from "./cache.ts";
import type { DiscoveryCacheOps } from "./discovery.ts";
import type { ArtistOverrideOps } from "./overrides.ts";
import type { AurralHistoryOps } from "./history.ts";
import type { InboxOps } from "./inbox.ts";
import {
  readIntegrationSettings,
  warnUnreadableIntegrationSettings,
  type StoredIntegrations,
} from "./integrationSettings.ts";
import { lenient } from "./storedSchemas.ts";

export type { StoredIntegrations } from "./integrationSettings.ts";

export type SettingsPlaylistWorker = ReturnType<typeof normalizePlaylistWorkerSettings>;

type SettingsInbox = typeof defaultData.settings.inbox;

const flag = lenient(v.boolean());

const securitySchema = v.looseObject({
  localNetworkBypass: lenient(v.looseObject({ enabled: flag })),
  aurralAccounts: flag,
  defaultPermissions: lenient(v.record(v.string(), v.boolean())),
});

type StoredSecurity = v.InferOutput<typeof securitySchema>;

export interface StoredPlaylistWorker {
  concurrency?: unknown;
  retryPausedPlaylistIds?: unknown;
  paused?: unknown;
}

const inboxSchema = v.looseObject({
  releases: flag,
  shows: flag,
  news: flag,
  recommendedNews: flag,
  discoveries: flag,
});

type StoredInbox = v.InferOutput<typeof inboxSchema>;

export type QualityProfile = ReturnType<typeof normalizeQualityProfile>;

export interface AppSettings {
  integrations: StoredIntegrations;
  dateTimeFormat: string;
  qualityProfile: QualityProfile;
  security: StoredSecurity;
  downloadFolderPath: string | null;
  pathMappings: ReturnType<typeof normalizePathMappings>;
  playlistWorker: SettingsPlaylistWorker;
  inbox: SettingsInbox;
  onboardingComplete: boolean;
}

export interface SettingsUpdate {
  integrations?: StoredIntegrations;
  dateTimeFormat?: string | null;
  qualityProfile?: unknown;
  security?: StoredSecurity;
  inbox?: StoredInbox;
  downloadFolderPath?: string | null;
  pathMappings?: unknown;
  flows?: unknown;
  staticPlaylists?: unknown;
  playlistWorker?: StoredPlaylistWorker;
  onboardingComplete?: boolean;
}

export interface SettingsOps {
  invalidateSettingsCache: () => void;
  getJSONSetting: <Schema extends v.GenericSchema>(
    key: string,
    schema: Schema,
  ) => v.InferOutput<Schema> | null;
  setJSONSetting: (key: string, value: unknown) => void;
  getUserDiscoverLayout: (userId: number) => unknown;
  setUserDiscoverLayout: (userId: number, layout: unknown) => void;
  getUserTheme: (userId: number) => unknown;
  getUserPlaylistOrder: (userId: number) => string[];
  setUserPlaylistOrder: (userId: number, ids: string[]) => void;
  setUserTheme: (userId: number, theme: unknown) => void;
  deleteUserSettings: (userId: number) => void;
  getSettings: () => AppSettings;
  updateSettings: (settings: SettingsUpdate) => void;
}

export type DbOps = SettingsOps &
  CacheOps &
  DiscoveryCacheOps &
  ArtistOverrideOps &
  AurralHistoryOps &
  InboxOps;

const getSettingStmt = db.prepare<[string], Pick<SettingsRow, "value">>(
  "SELECT value FROM settings WHERE key = ?",
);
const SETTINGS_KEYS = [
  "_encryptionKey",
  "integrations",
  "dateTimeFormat",
  "security",
  "downloadFolderPath",
  "pathMappings",
  "playlistWorker",
  "inbox",
  "onboardingComplete",
  "qualityProfile",
] as const;
const getSettingsBatchStmt = db.prepare<[], Pick<SettingsRow, "key" | "value">>(
  `SELECT key, value FROM settings WHERE key IN (${SETTINGS_KEYS.map((key) => `'${key}'`).join(", ")})`,
);
const upsertSettingStmt = db.prepare<[string, string | null]>(
  "INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)",
);
const deleteSettingStmt = db.prepare<[string]>("DELETE FROM settings WHERE key = ?");
const deleteSettingsByPrefixStmt = db.prepare<[string]>(
  "DELETE FROM settings WHERE key LIKE ? || '%'",
);

function normalizePlaylistWorkerSettings(raw: StoredPlaylistWorker | null | undefined) {
  const worker: StoredPlaylistWorker = raw && typeof raw === "object" ? raw : {};
  const parsedConcurrency = Number(worker.concurrency);
  const concurrency =
    Number.isFinite(parsedConcurrency) && parsedConcurrency >= 1
      ? Math.min(3, Math.floor(parsedConcurrency))
      : 2;
  const retryPausedPlaylistIds = Array.isArray(worker.retryPausedPlaylistIds)
    ? [
        ...new Set(
          worker.retryPausedPlaylistIds.map((entry) => String(entry || "").trim()).filter(Boolean),
        ),
      ]
    : [];
  return {
    concurrency,
    retryPausedPlaylistIds,
    paused: worker.paused === true,
  };
}

function getOrCreateEncryptionKey() {
  const row = getSettingStmt.get("_encryptionKey");
  if (row?.value) {
    return Buffer.from(row.value, "base64");
  }
  const key = crypto.randomBytes(32);
  upsertSettingStmt.run("_encryptionKey", key.toString("base64"));
  return key;
}

let settingsCache: AppSettings | null = null;
let settingsCacheTime = 0;
let settingsCacheDataVersion = -1;
const SETTINGS_CACHE_TTL = 60000;

function readWorkerDataVersion() {
  return process.env.AURRAL_BACKGROUND_WORKER_GROUP
    ? getDatabaseDataVersion()
    : settingsCacheDataVersion;
}

export const settingsOps: SettingsOps = {
  invalidateSettingsCache() {
    settingsCache = null;
    settingsCacheTime = 0;
    settingsCacheDataVersion = -1;
  },

  getJSONSetting(key, schema) {
    return dbHelpers.readJSON(schema, getSettingStmt.get(key)?.value, key);
  },

  setJSONSetting(key, value) {
    upsertSettingStmt.run(key, dbHelpers.stringifyJSON(value));
  },

  getUserDiscoverLayout(userId) {
    return settingsOps.getJSONSetting(
      `user:${parseInt(String(userId), 10)}:discoverLayout`,
      v.unknown(),
    );
  },

  setUserDiscoverLayout(userId, layout) {
    settingsOps.setJSONSetting(`user:${parseInt(String(userId), 10)}:discoverLayout`, layout);
  },

  getUserTheme(userId) {
    return settingsOps.getJSONSetting(`user:${parseInt(String(userId), 10)}:theme`, v.unknown());
  },

  setUserTheme(userId, theme) {
    settingsOps.setJSONSetting(`user:${parseInt(String(userId), 10)}:theme`, theme);
  },

  getUserPlaylistOrder(userId) {
    return (
      settingsOps.getJSONSetting(
        `user:${parseInt(String(userId), 10)}:playlistOrder`,
        v.array(v.string()),
      ) ?? []
    );
  },

  setUserPlaylistOrder(userId, ids) {
    settingsOps.setJSONSetting(`user:${parseInt(String(userId), 10)}:playlistOrder`, ids);
  },

  deleteUserSettings(userId) {
    deleteSettingsByPrefixStmt.run(`user:${parseInt(String(userId), 10)}:`);
  },

  getSettings() {
    const now = Date.now();
    const dataVersion = readWorkerDataVersion();
    if (
      settingsCache &&
      now - settingsCacheTime < SETTINGS_CACHE_TTL &&
      dataVersion === settingsCacheDataVersion
    ) {
      return settingsCache;
    }

    const stored = new Map(getSettingsBatchStmt.all().map((row) => [row.key, row.value]));
    const rawKey = stored.get("_encryptionKey");
    const encKey = rawKey ? Buffer.from(rawKey, "base64") : getOrCreateEncryptionKey();
    const { integrations: decryptedIntegrations, unreadable } = readIntegrationSettings(
      decryptIntegrations(dbHelpers.parseJSON(stored.get("integrations")), encKey),
    );
    warnUnreadableIntegrationSettings(unreadable);
    const dateTimeFormat = stored.get("dateTimeFormat");
    const security = dbHelpers.readJSON(securitySchema, stored.get("security"), "security");
    const downloadFolderPath = stored.get("downloadFolderPath") || null;
    syncDownloadFolderPath(downloadFolderPath);
    const pathMappings = normalizePathMappings(
      dbHelpers.parseJSON(stored.get("pathMappings")) || [],
    );
    syncPathMappings(pathMappings);
    const playlistWorker = normalizePlaylistWorkerSettings(
      dbHelpers.readJSON(v.looseObject({}), stored.get("playlistWorker"), "playlistWorker"),
    );
    const inbox = dbHelpers.readJSON(inboxSchema, stored.get("inbox"), "inbox") || {};
    const onboardingComplete = stored.get("onboardingComplete") === "true";

    const storedQualityProfile = dbHelpers.parseJSON(stored.get("qualityProfile"));
    const qualityProfile = normalizeQualityProfile(
      storedQualityProfile,
      decryptedIntegrations.slskd,
    );
    if (storedQualityProfile == null) {
      upsertSettingStmt.run("qualityProfile", dbHelpers.stringifyJSON(qualityProfile));
    }
    const result = {
      integrations: decryptedIntegrations,
      dateTimeFormat: normalizeDateTimeFormat(dateTimeFormat),
      qualityProfile,
      security: security ?? { localNetworkBypass: { enabled: false } },
      downloadFolderPath: downloadFolderPath || null,
      pathMappings,
      playlistWorker,
      inbox: {
        releases: inbox.releases !== false,
        shows: inbox.shows !== false,
        news: inbox.news !== false,
        recommendedNews: inbox.recommendedNews === true,
        discoveries: inbox.discoveries !== false,
      },
      onboardingComplete: !!onboardingComplete,
    };
    settingsCache = result;
    settingsCacheTime = Date.now();
    settingsCacheDataVersion = dataVersion;
    return result;
  },

  updateSettings(settings) {
    settingsCache = null;
    const writeDownloadFolder = (rawPath: unknown) => {
      const normalized = String(rawPath || "").trim();
      if (!normalized) {
        deleteSettingStmt.run("downloadFolderPath");
        syncDownloadFolderPath(null);
        return;
      }
      const validation = validateDownloadFolderPath(normalized, undefined, { create: true });
      if (!validation.valid) throw new Error(validation.error);
      upsertSettingStmt.run("downloadFolderPath", validation.path);
      syncDownloadFolderPath(validation.path);
    };
    const writeStorageAndPlaylists = () => {
      if (settings.downloadFolderPath !== undefined)
        writeDownloadFolder(settings.downloadFolderPath);
      if (settings.pathMappings !== undefined) {
        const normalizedMappings = normalizePathMappings(settings.pathMappings);
        upsertSettingStmt.run("pathMappings", dbHelpers.stringifyJSON(normalizedMappings));
        syncPathMappings(normalizedMappings);
      }
      if (settings.flows !== undefined) flowPlaylistConfig.replaceFlows(settings.flows);
      if (settings.staticPlaylists !== undefined) {
        flowPlaylistConfig.replaceStaticPlaylists(settings.staticPlaylists);
      }
      if (settings.playlistWorker !== undefined) {
        upsertSettingStmt.run(
          "playlistWorker",
          dbHelpers.stringifyJSON(normalizePlaylistWorkerSettings(settings.playlistWorker)),
        );
      }
      if (settings.onboardingComplete !== undefined) {
        upsertSettingStmt.run("onboardingComplete", settings.onboardingComplete ? "true" : "false");
      }
    };
    const updateFn = db.transaction(() => {
      if (settings.integrations) {
        const encKey = getOrCreateEncryptionKey();
        const { integrations: savedIntegrations, unreadable } = readIntegrationSettings(
          settings.integrations,
        );
        warnUnreadableIntegrationSettings(unreadable);
        upsertSettingStmt.run(
          "integrations",
          dbHelpers.stringifyJSON(encryptIntegrations(savedIntegrations, encKey)),
        );
      }
      if (settings.dateTimeFormat !== undefined) {
        upsertSettingStmt.run("dateTimeFormat", normalizeDateTimeFormat(settings.dateTimeFormat));
      }
      if (settings.qualityProfile !== undefined) {
        upsertSettingStmt.run(
          "qualityProfile",
          dbHelpers.stringifyJSON(
            normalizeQualityProfile(settings.qualityProfile, settings.integrations?.slskd),
          ),
        );
      }
      if (settings.security !== undefined) {
        upsertSettingStmt.run("security", dbHelpers.stringifyJSON(settings.security));
      }
      if (settings.inbox !== undefined) {
        upsertSettingStmt.run(
          "inbox",
          dbHelpers.stringifyJSON({
            releases: settings.inbox.releases !== false,
            shows: settings.inbox.shows !== false,
            news: settings.inbox.news !== false,
            recommendedNews: settings.inbox.recommendedNews === true,
            discoveries: settings.inbox.discoveries !== false,
          }),
        );
      }
      writeStorageAndPlaylists();
    });
    updateFn();
  },
};

export function getSettingsEncryptionKey() {
  return getOrCreateEncryptionKey();
}
