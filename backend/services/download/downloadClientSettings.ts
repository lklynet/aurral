import * as v from "valibot";
import { isOwnKey } from "../../../lib/ownKey.ts";
import { USENET_CLIENT_KEYS, isUsenetClientKey } from "../usenetClientCommon.ts";
import { dbOps } from "../../db/helpers/index.ts";
import { SlskdClient, slskdClient } from "../slskdClient.ts";
import { NzbgetClient, nzbgetClient } from "../nzbgetClient.ts";
import { SabnzbdClient, sabnzbdClient } from "../sabnzbdClient.ts";
import { TidarrClient, tidarrClient } from "../tidarrClient.ts";
import { YtdlpClient, ytdlpClient } from "../ytdlpClient.ts";
import { DeemixClient, deemixClient } from "../deemixClient.ts";
import { QbittorrentClient, qbittorrentClient } from "../qbittorrentClient.ts";

type SettingField = {
  key: string;
  label: string;
  type: "toggle" | "url" | "text" | "password" | "number" | "select" | "path";
  required?: boolean;
  secret?: boolean;
  section?: string;
  placeholder?: string;
  hint?: string;
  min?: number;
  max?: number;
  advanced?: boolean;
  options?: { value: string; label: string }[];
};

const toggleField = (label: string): SettingField => ({
  key: "enabled",
  label: `Enable ${label}`,
  type: "toggle",
});

const urlField = (placeholder: string, hint?: string): SettingField => ({
  key: "url",
  label: "Server URL",
  type: "url",
  required: true,
  section: "Connection",
  placeholder,
  ...(hint && { hint }),
});

const apiKeyField = (extra: Partial<SettingField> = {}): SettingField => ({
  key: "apiKey",
  label: "API key",
  type: "password",
  secret: true,
  section: "Connection",
  ...extra,
});

const credentialFields: SettingField[] = [
  { key: "username", label: "Username", type: "text", section: "Connection" },
  { key: "password", label: "Password", type: "password", secret: true, section: "Connection" },
];

const categoryField: SettingField = {
  key: "category",
  label: "Category",
  type: "text",
  section: "Downloads",
};

const priorityFields: SettingField[] = [
  { key: "priority", label: "Track priority", type: "number", min: 1, max: 1000, advanced: true },
  {
    key: "albumPriority",
    label: "Album priority",
    type: "number",
    min: 1,
    max: 1000,
    advanced: true,
    hint: "Empty uses track priority.",
  },
];

const definitions = {
  slskd: {
    key: "slskd",
    label: "slskd",
    subtitle: "Soulseek",
    enabledDefault: false,
    testRequiresEnabled: false,
    fields: [
      toggleField("slskd"),
      urlField("http://localhost:5030"),
      apiKeyField({ hint: "Leave blank if slskd authentication is disabled." }),
      ...priorityFields,
    ],
    defaults: { enabled: false, url: "", apiKey: "", priority: 10 },
    validation: { required: ["url"], url: ["url"] },
    testConnection: true,
  },
  ytdlp: {
    key: "ytdlp",
    label: "yt-dlp",
    subtitle: "YouTube / web",
    enabledDefault: true,
    healthKey: "ytdlpConfigured",
    testRequiresEnabled: false,
    fields: [
      toggleField("yt-dlp"),
      {
        key: "priority",
        label: "Source priority",
        type: "number",
        min: 1,
        max: 1000,
        advanced: true,
      },
      {
        key: "stagingPath",
        label: "Staging path",
        type: "path",
        section: "Downloads",
        hint: "Temporary downloads stay here until imported.",
      },
      {
        key: "cookiesPath",
        label: "Cookies file",
        type: "text",
        section: "Downloads",
        placeholder: "/config/cookies.txt",
        hint: "A cookies.txt for YouTube when it asks to confirm you are not a bot.",
      },
    ],
    defaults: { enabled: true, priority: 50, stagingPath: "", cookiesPath: "" },
    validation: { required: [] as string[], url: [] as string[] },
    testConnection: true,
  },
  nzbget: {
    key: "nzbget",
    label: "NZBGet",
    subtitle: "Usenet",
    enabledDefault: false,
    testRequiresEnabled: true,
    fields: [
      toggleField("NZBGet"),
      urlField("http://localhost:6789"),
      ...credentialFields,
      categoryField,
      ...priorityFields,
      {
        key: "completedPath",
        label: "Completed download path",
        type: "text",
        section: "Advanced",
        advanced: true,
        placeholder: "/downloads/completed",
      },
    ],
    defaults: {
      enabled: false,
      url: "",
      username: "",
      password: "",
      category: "aurral",
      priority: 20,
      completedPath: "",
    },
    validation: { required: ["url"], url: ["url"] },
    testConnection: true,
  },
  sabnzbd: {
    key: "sabnzbd",
    label: "SABnzbd",
    subtitle: "Usenet",
    enabledDefault: false,
    testRequiresEnabled: true,
    fields: [
      toggleField("SABnzbd"),
      urlField("http://localhost:8080"),
      apiKeyField({ required: true }),
      categoryField,
      ...priorityFields,
    ],
    defaults: { enabled: false, url: "", apiKey: "", category: "aurral", priority: 20 },
    validation: { required: ["url", "apiKey"], url: ["url"] },
    testConnection: true,
  },
  tidarr: {
    key: "tidarr",
    label: "Tidarr",
    subtitle: "Tidal",
    enabledDefault: false,
    testRequiresEnabled: true,
    fields: [
      toggleField("Tidarr"),
      urlField("http://localhost:8484"),
      apiKeyField({ required: true }),
      ...priorityFields,
    ],
    defaults: { enabled: false, url: "", apiKey: "", priority: 20 },
    validation: { required: ["url", "apiKey"], url: ["url"] },
    testConnection: true,
  },
  deemix: {
    key: "deemix",
    label: "deemix",
    subtitle: "Deezer",
    enabledDefault: false,
    healthKey: "deemixConfigured",
    testRequiresEnabled: true,
    fields: [
      toggleField("deemix"),
      urlField("http://localhost:6595", "Sign in to deemix with your ARL first."),
      {
        key: "bitrate",
        label: "Bitrate",
        type: "select",
        section: "Downloads",
        options: [
          { value: "9", label: "FLAC" },
          { value: "3", label: "MP3 320" },
          { value: "1", label: "MP3 128" },
        ],
      },
      ...priorityFields,
    ],
    defaults: { enabled: false, url: "", bitrate: 9, priority: 15 },
    validation: { required: ["url"], url: ["url"] },
    testConnection: true,
  },
  qbittorrent: {
    key: "qbittorrent",
    label: "qBittorrent",
    subtitle: "Torrents",
    enabledDefault: false,
    testRequiresEnabled: true,
    fields: [
      toggleField("qBittorrent"),
      urlField("http://localhost:8080"),
      ...credentialFields,
      categoryField,
      ...priorityFields,
    ],
    defaults: {
      enabled: false,
      url: "",
      username: "",
      password: "",
      category: "aurral",
      priority: 30,
    },
    validation: { required: ["url"], url: ["url"] },
    testConnection: true,
  },
} as const;

const factories = {
  slskd: () => new SlskdClient(),
  ytdlp: () => new YtdlpClient(),
  nzbget: () => new NzbgetClient(),
  sabnzbd: () => new SabnzbdClient(),
  tidarr: () => new TidarrClient(),
  deemix: () => new DeemixClient(),
  qbittorrent: () => new QbittorrentClient(),
};

const builtInClients = {
  slskd: slskdClient,
  ytdlp: ytdlpClient,
  nzbget: nzbgetClient,
  sabnzbd: sabnzbdClient,
  tidarr: tidarrClient,
  deemix: deemixClient,
  qbittorrent: qbittorrentClient,
};

type BuiltInDownloadClients = typeof builtInClients;
const configSchema = v.record(v.string(), v.unknown());

export const downloadClientRegistry = {
  updateConfig(integrations: Record<string, unknown> = {}) {
    for (const client of Object.values(builtInClients)) {
      const config = integrations[client.key];
      client.updateConfig(v.is(configSchema, config) ? config : {});
    }
  },
  get(key: unknown): BuiltInDownloadClients[keyof BuiltInDownloadClients] | null {
    const id = String(key || "");
    return isOwnKey(builtInClients, id) ? builtInClients[id] : null;
  },
  getAll() {
    return Object.values(builtInClients);
  },
};

export function getDownloadClientSettings() {
  return structuredClone(definitions);
}

export function getDownloadClient<Key extends keyof BuiltInDownloadClients>(
  key: Key,
): BuiltInDownloadClients[Key];
export function getDownloadClient(
  key: string | null,
): BuiltInDownloadClients[keyof BuiltInDownloadClients] | null;
export function getDownloadClient(key: string | null) {
  downloadClientRegistry.updateConfig(dbOps.getSettings().integrations);
  return downloadClientRegistry.get(key);
}

// Every built-in client with its current settings.
export function getDownloadClients() {
  downloadClientRegistry.updateConfig(dbOps.getSettings().integrations);
  return builtInClients;
}

export async function testDownloadClient(key: string, config: Record<string, unknown> = {}) {
  if (!isOwnKey(factories, key)) throw new Error(`Unknown download client: ${key}`);
  const client = factories[key]();
  client.updateConfig(config);
  return client.testConnection({ force: true });
}

export const usenetClientOf = (clients: BuiltInDownloadClients) =>
  USENET_CLIENT_KEYS.map((key) => clients[key]).find((client) => client.isConfigured()) ??
  clients.nzbget;

// A download remembers its client, so Tidarr's own downloads find it by key.
export function getUsenetClient(key: string | null = null) {
  if (key === "tidarr" || isUsenetClientKey(key)) return getDownloadClient(key);
  return usenetClientOf(getDownloadClients());
}
