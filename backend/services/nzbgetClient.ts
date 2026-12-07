import * as v from "valibot";
import { dbOps } from "../db/helpers/index.ts";
import { normalizeBaseUrl, normalizeInteger, sanitizeNzbName } from "./usenetClientCommon.ts";
import { http } from "../../lib/http.ts";
import { isFailedNzbgetJob, removeNzbgetDownloadFolder } from "./nzbgetCleanup.ts";
import { asAppError } from "../../lib/errors.ts";
import { lenient, lenientText, readOne } from "./integrationData.ts";
import type { StoredIntegrations } from "../db/helpers/settings.ts";

const rpcResponseSchema = v.looseObject({
  result: v.optional(v.unknown()),
  error: v.nullish(
    v.looseObject({ message: v.optional(v.string()), Message: v.optional(v.string()) }),
  ),
});

export const nzbgetSettings = Object.freeze({
  key: "nzbget",
  label: "NZBGet",
  subtitle: "Usenet",
  enabledDefault: false,
  testRequiresEnabled: true,
  fields: Object.freeze([
    Object.freeze({ key: "enabled", label: "Enable NZBGet", type: "toggle" }),
    Object.freeze({
      key: "url",
      label: "Server URL",
      type: "url",
      required: true,
      section: "Connection",
      placeholder: "http://localhost:6789",
    }),
    Object.freeze({
      key: "username",
      label: "Username",
      type: "text",
      section: "Connection",
    }),
    Object.freeze({
      key: "password",
      label: "Password",
      type: "password",
      secret: true,
      section: "Connection",
    }),
    Object.freeze({ key: "category", label: "Category", type: "text", section: "Downloads" }),
    Object.freeze({
      key: "priority",
      label: "Track priority",
      type: "number",
      min: 1,
      max: 1000,
      advanced: true,
    }),
    Object.freeze({
      key: "albumPriority",
      label: "Album priority",
      type: "number",
      min: 1,
      max: 1000,
      advanced: true,
      hint: "Empty uses track priority.",
    }),
    Object.freeze({
      key: "completedPath",
      label: "Completed download path",
      type: "text",
      section: "Advanced",
      advanced: true,
      placeholder: "/downloads/completed",
    }),
  ]),
  defaults: Object.freeze({
    enabled: false,
    url: "",
    username: "",
    password: "",
    category: "aurral",
    priority: 20,
    completedPath: "",
  }),
  validation: Object.freeze({ required: ["url"], url: ["url"] }),
  testConnection: true,
});

type NzbgetConfig = NonNullable<StoredIntegrations["nzbget"]>;
type NzbId = number | string | null | undefined;
type NzbgetDirectories = Awaited<ReturnType<NzbgetClient["getDownloadDirectories"]>>;

const nzbgetStatusSchema = v.fallback(
  v.looseObject({
    DownloadPaused: lenient(v.boolean()),
    DownloadRateLo: lenient(v.number()),
    DownloadRate: lenient(v.number()),
  }),
  {},
);

const nzbgetConfigEntrySchema = v.looseObject({
  Name: lenientText,
  name: lenientText,
  Value: lenientText,
  value: lenientText,
});
type NzbgetConfigEntry = v.InferOutput<typeof nzbgetConfigEntrySchema>;

const nzbgetQueueItemSchema = v.looseObject({
  NZBID: lenient(v.number()),
  NZBName: lenientText,
});

const nzbgetHistoryItemSchema = v.looseObject({
  NZBID: lenient(v.number()),
  NZBName: lenientText,
  ID: lenient(v.number()),
  DestDir: lenientText,
  FinalDir: lenient(v.nullish(v.string())),
  Status: lenient(v.nullish(v.string())),
  Category: lenient(v.nullish(v.string())),
});
type NzbgetHistoryItem = v.InferOutput<typeof nzbgetHistoryItemSchema>;

const nzbgetVersionSchema = v.fallback(v.string(), "");
const nzbgetConfigListSchema = v.fallback(v.array(nzbgetConfigEntrySchema), []);
const nzbgetQueueListSchema = v.fallback(v.array(nzbgetQueueItemSchema), []);
const nzbgetHistoryListSchema = v.fallback(v.array(nzbgetHistoryItemSchema), []);

interface NzbgetConnection {
  ok: boolean;
  configured: boolean;
  connected: boolean;
  message: string;
  version?: string;
  downloadPaused?: boolean;
  downloadRate?: number;
  downloadPath?: string | null;
  directories?: NzbgetDirectories;
}

let connectionCache: {
  checkedAt: number;
  result: NzbgetConnection | null;
  settingsKey: string | null;
} = { checkedAt: 0, result: null, settingsKey: null };
let folderCleanup: Promise<unknown> = Promise.resolve();

function getSettings(config: NzbgetConfig | null = null) {
  const nzbget = config || dbOps.getSettings()?.integrations?.nzbget || {};
  return {
    enabled: nzbget.enabled === true,
    url: normalizeBaseUrl(nzbget.url),
    username: String(nzbget.username || "").trim(),
    password: String(nzbget.password || ""),
    category: String(nzbget.category || "aurral").trim(),
    priority: normalizeInteger(nzbget.priority, 20),
    completedPath: String(nzbget.completedPath || "").trim(),
  };
}

function getSettingsKey(settings: ReturnType<typeof getSettings>) {
  return JSON.stringify([settings.url, settings.username, settings.password]);
}

function buildRpcUrl(baseUrl: string) {
  const url = normalizeBaseUrl(baseUrl);
  if (!url) return "";
  if (/\/jsonrpc$/i.test(url)) return url;
  return `${url}/jsonrpc`;
}

function buildAuthFromCredentials(username: string, password: string) {
  if (!username && !password) return undefined;
  return { username, password };
}

function readConfigValue(configEntries: NzbgetConfigEntry[], name: string) {
  const key = String(name || "").toLowerCase();
  const entry = (Array.isArray(configEntries) ? configEntries : []).find(
    (item) => String(item?.Name || item?.name || "").toLowerCase() === key,
  );
  return entry?.Value ?? entry?.value ?? "";
}

const movedFolder = (item: NzbgetHistoryItem) => {
  const finalDir = String(item.FinalDir || "").trim();
  return isFailedNzbgetJob(item) && finalDir !== String(item.DestDir || "").trim() ? finalDir : "";
};

export class NzbgetClient {
  declare key: "nzbget";
  declare name: string;
  declare _config: NzbgetConfig | null;

  constructor(config: NzbgetConfig | null = null) {
    this.key = "nzbget";
    this.name = "NZBGet";
    this._config = config;
  }

  updateConfig(config: NzbgetConfig | null = null) {
    this._config = config;
  }

  _getSettings() {
    return getSettings(this._config);
  }

  isConfigured() {
    const { enabled, url } = this._getSettings();
    return enabled && !!url;
  }

  getStatus() {
    const settings = this._getSettings();
    const cached =
      connectionCache.settingsKey === getSettingsKey(settings) ? connectionCache.result : null;
    return {
      enabled: settings.enabled,
      configured: this.isConfigured(),
      connected: cached?.connected === true,
      downloadPaused: cached?.downloadPaused === true,
      downloadPath: cached?.downloadPath || settings.completedPath || null,
    };
  }

  async rpc(method: string, params: unknown[] = []): Promise<unknown> {
    const { url, username, password } = this._getSettings();
    const rpcUrl = buildRpcUrl(url);
    if (!rpcUrl) throw new Error("NZBGet not configured");
    const response = await http.post(
      rpcUrl,
      {
        jsonrpc: "2.0",
        method,
        params,
        id: Date.now(),
      },
      {
        timeoutMs: 45000,
        basicAuth: buildAuthFromCredentials(username, password),
        headers: {
          Accept: "application/json",
        },
      },
    );
    if (response.status !== 200) {
      throw new Error(`NZBGet ${method} failed: HTTP ${response.status}`);
    }
    const { result, error } = readOne(rpcResponseSchema, response.data, {
      service: "NZBGet",
      endpoint: method,
    });
    if (error) {
      throw new Error(
        `NZBGet ${method} failed: ${error.message || error.Message || JSON.stringify(error)}`,
      );
    }
    return result;
  }

  async version() {
    return readOne(nzbgetVersionSchema, await this.rpc("version", []), {
      service: "NZBGet",
      endpoint: "version",
    });
  }

  async status() {
    return readOne(nzbgetStatusSchema, await this.rpc("status", []), {
      service: "NZBGet",
      endpoint: "status",
    });
  }

  async config() {
    return readOne(nzbgetConfigListSchema, await this.rpc("config", []), {
      service: "NZBGet",
      endpoint: "config",
    });
  }

  async listGroups() {
    return readOne(nzbgetQueueListSchema, await this.rpc("listgroups", [0]), {
      service: "NZBGet",
      endpoint: "listgroups",
    });
  }

  async history(includeHidden = false) {
    return readOne(nzbgetHistoryListSchema, await this.rpc("history", [includeHidden === true]), {
      service: "NZBGet",
      endpoint: "history",
    });
  }

  async appendNzb({
    name,
    content,
    category,
    addToTop = false,
    dupeKey = "",
    dupeScore = 0,
    dupeMode = "FORCE",
    autoCategory = false,
    ppParameters = [],
  }: {
    name: string | undefined;
    content: Buffer | null | undefined;
    category?: string | null;
    addToTop?: boolean;
    dupeKey?: string;
    dupeScore?: number;
    dupeMode?: string;
    autoCategory?: boolean;
    ppParameters?: unknown[];
  }) {
    const settings = this._getSettings();
    if (!content?.length) throw new Error("NZBGet append requires an NZB file");
    const nzbName = `${sanitizeNzbName(name)}.nzb`;
    const result = await this.rpc("append", [
      nzbName,
      Buffer.from(content).toString("base64"),
      category ?? settings.category,
      0,
      addToTop === true,
      false,
      String(dupeKey || ""),
      normalizeInteger(dupeScore, 0),
      String(dupeMode || "FORCE"),
      autoCategory === true,
      Array.isArray(ppParameters) ? ppParameters : [],
    ]);
    const nzbId = normalizeInteger(result, 0);
    if (nzbId <= 0) {
      throw new Error("NZBGet rejected the NZB");
    }
    return {
      nzbId,
      nzbName,
    };
  }

  async getQueueItem(nzbId: NzbId) {
    const id = normalizeInteger(nzbId, null);
    if (id == null) return null;
    const groups = await this.listGroups();
    return groups.find((group) => normalizeInteger(group?.NZBID, null) === id) || null;
  }

  async queuedIds() {
    return (await this.listGroups()).map((group) => String(normalizeInteger(group.NZBID, null)));
  }

  async getHistoryItem(nzbId: NzbId) {
    const id = normalizeInteger(nzbId, null);
    if (id == null) return null;
    const items = await this.history(false);
    return items.find((item) => normalizeInteger(item?.NZBID ?? item?.ID, null) === id) || null;
  }

  async deleteQueueItem(nzbId: NzbId) {
    return this.editItem("GroupFinalDelete", nzbId);
  }

  // NZBGet keeps a finished download's files, so Aurral deletes its folder
  // first. If that fails, the history entry stays for a manual cleanup.
  // Cleanups run one at a time so two downloads that share a folder cannot
  // each leave it to the other.
  async deleteHistoryItem(
    nzbId: NzbId,
    {
      deleteFiles = false,
      historyItem = null,
    }: { deleteFiles?: boolean; historyItem?: NzbgetHistoryItem | null } = {},
  ) {
    const settings = this._getSettings();
    if (!deleteFiles) return this.editItem("HistoryFinalDelete", nzbId);
    const cleanup = folderCleanup.then(async () => {
      const item = historyItem || (await this.getHistoryItem(nzbId));
      if (item && !(await this.sharesDownloadFolder(item))) {
        await removeNzbgetDownloadFolder(
          (await this.sharesFinalFolder(item)) ? { ...item, FinalDir: "" } : item,
          await this.getDownloadDirectories(),
          settings.category,
        );
      }
      return this.editItem("HistoryFinalDelete", nzbId);
    });
    folderCleanup = cleanup.catch(() => {});
    return cleanup;
  }

  // NZBGet moves a download into the folder named after it even when another
  // download of the same name already uses that folder. The last one removes it.
  // A failed download that NZBGet moved keeps its own intermediate folder, which
  // is named with its job id, so only its moved folder is shared by name.
  async sharesDownloadFolder(item: NzbgetHistoryItem) {
    const id = normalizeInteger(item.NZBID ?? item.ID, null);
    const isOther = (entry: NzbgetHistoryItem) =>
      normalizeInteger(entry?.NZBID ?? entry?.ID, null) !== id;
    const [queue, history] = await Promise.all([this.listGroups(), this.history(false)]);
    return (
      (!movedFolder(item) &&
        queue.some((entry) => isOther(entry) && entry.NZBName === item.NZBName)) ||
      history.some((entry) => isOther(entry) && entry.DestDir === item.DestDir)
    );
  }

  // The moved folder of a failed download can be used by another download of the
  // same name. It is left for the last of them to remove.
  async sharesFinalFolder(item: NzbgetHistoryItem) {
    const finalDir = movedFolder(item);
    if (!finalDir) return false;
    const id = normalizeInteger(item.NZBID ?? item.ID, null);
    const isOther = (entry: NzbgetHistoryItem) =>
      normalizeInteger(entry.NZBID ?? entry.ID, null) !== id;
    const [queue, history] = await Promise.all([this.listGroups(), this.history(false)]);
    return (
      queue.some((entry) => isOther(entry) && entry.NZBName === item.NZBName) ||
      history.some(
        (entry) => isOther(entry) && (entry.DestDir === finalDir || entry.FinalDir === finalDir),
      )
    );
  }

  async editItem(command: string, nzbId: NzbId) {
    const id = normalizeInteger(nzbId, 0);
    if (id <= 0) return false;
    return (await this.rpc("editqueue", [command, "", [id]])) === true;
  }

  async getDownloadDirectories() {
    const settings = this._getSettings();
    const config = await this.config().catch(() => []);
    const categoryEntry = config.find(
      (entry) =>
        /^Category\d+\.Name$/i.test(entry.Name || "") &&
        String(entry.Value || "").toLowerCase() === settings.category.toLowerCase(),
    );
    return {
      completedPath: settings.completedPath || "",
      categoryDestDir: categoryEntry
        ? readConfigValue(config, categoryEntry.Name!.replace(/\.Name$/i, ".DestDir"))
        : "",
      destDir: readConfigValue(config, "DestDir"),
      interDir: readConfigValue(config, "InterDir"),
      mainDir: readConfigValue(config, "MainDir"),
    };
  }

  async testConnection({ force = false }: { force?: boolean } = {}) {
    const settings = this._getSettings();
    if (!settings.enabled) {
      return {
        ok: false,
        configured: false,
        connected: false,
        message: "NZBGet is disabled",
      };
    }
    if (!settings.url) {
      return {
        ok: false,
        configured: false,
        connected: false,
        message: "NZBGet URL is required",
      };
    }
    const settingsKey = getSettingsKey(settings);
    if (
      !force &&
      connectionCache.settingsKey === settingsKey &&
      connectionCache.result &&
      Date.now() - connectionCache.checkedAt < 30000
    ) {
      return connectionCache.result;
    }
    try {
      const [version, status, directories] = await Promise.all([
        this.version(),
        this.status(),
        this.getDownloadDirectories(),
      ]);
      const result = {
        ok: true,
        configured: true,
        connected: true,
        version,
        downloadPaused: status?.DownloadPaused === true,
        downloadRate: Number(status?.DownloadRateLo ?? status?.DownloadRate ?? 0),
        downloadPath: directories.completedPath || directories.destDir || null,
        directories,
        message: `NZBGet is connected${version ? ` (v${version})` : ""}`,
      };
      connectionCache = { checkedAt: Date.now(), result, settingsKey };
      return result;
    } catch (error) {
      const result = {
        ok: false,
        configured: true,
        connected: false,
        message: asAppError(error)?.message || "Failed to reach NZBGet",
      };
      connectionCache = { checkedAt: Date.now(), result, settingsKey };
      return result;
    }
  }
}

export const nzbgetClient = new NzbgetClient();
