import { normalizeDateTimeFormat } from "../../utils/dateTime.ts";
import type {
  QualityProfile,
  StoredIntegrations,
} from "../../../../backend/db/helpers/settings.ts";
import type { InferResponseType } from "hono/client";
import type { settingsClient } from "../../utils/api/clients/settings.ts";

export const DEFAULT_METADATA_BASE_URL = "https://data.aurral.org";

export type SavedSettings =
  | Partial<InferResponseType<typeof settingsClient.$get, 200>>
  | Partial<InferResponseType<typeof settingsClient.$post, 200>>;

function normalizeDownloadIntegrations(raw: StoredIntegrations | undefined) {
  return {
    slskd: {
      enabled: false,
      url: "",
      apiKey: "",
      priority: 10,
      preferredFormat: "flac",
      preferredFormatStrict: false,
      ...raw?.slskd,
    },
    prowlarr: {
      enabled: false,
      url: "",
      apiKey: "",
      indexers: {},
      ...raw?.prowlarr,
    },
    nzbget: {
      enabled: false,
      url: "",
      username: "",
      password: "",
      category: "aurral",
      priority: 20,
      completedPath: "",
      ...raw?.nzbget,
    },
    sabnzbd: {
      enabled: false,
      url: "",
      apiKey: "",
      category: "aurral",
      priority: 20,
      ...raw?.sabnzbd,
    },
    tidarr: {
      enabled: false,
      url: "",
      apiKey: "",
      priority: 20,
      ...raw?.tidarr,
    },
    qbittorrent: {
      enabled: false,
      url: "",
      username: "",
      password: "",
      category: "aurral",
      priority: 30,
      ...raw?.qbittorrent,
    },
    ytdlp: {
      enabled: true,
      priority: 50,
      stagingPath: "",
      cookiesPath: "",
      ...raw?.ytdlp,
    },
    deemix: {
      enabled: false,
      url: "",
      bitrate: 9,
      priority: 15,
      ...raw?.deemix,
    },
  };
}

function normalizeIntegrations(raw: StoredIntegrations | undefined) {
  const metadata: NonNullable<StoredIntegrations["metadata"]> = raw?.metadata ?? {};
  return {
    ...normalizeDownloadIntegrations(raw),
    ticketmaster: {
      apiKey: "",
      searchRadiusMiles: 250,
      ...raw?.ticketmaster,
    },
    metadata: { baseUrl: metadata.baseUrl ?? "" },
    ...(raw?.google && { google: raw.google }),
    general: raw?.general ?? {},
    webhooks: raw?.webhooks ?? [],
  };
}

export const normalizeSettings = (savedSettings: SavedSettings) => {
  const qualityProfile: Partial<QualityProfile> | undefined = savedSettings.qualityProfile;
  return {
    ...savedSettings,
    dateTimeFormat: normalizeDateTimeFormat(savedSettings.dateTimeFormat),
    downloadFolderPath: String(savedSettings.downloadFolderPath || "").trim(),
    pathMappings: Array.isArray(savedSettings.pathMappings) ? savedSettings.pathMappings : [],
    qualityProfile,
    security: {
      ...savedSettings.security,
      localNetworkBypass: {
        enabled: savedSettings.security?.localNetworkBypass?.enabled === true,
      },
    },
    integrations: normalizeIntegrations(savedSettings.integrations),
  };
};

export const checkForChanges = (newSettings: unknown, originalSettings: unknown) => {
  if (!originalSettings) return false;
  return JSON.stringify(newSettings) !== JSON.stringify(originalSettings);
};

export type SettingsState = ReturnType<typeof normalizeSettings>;
