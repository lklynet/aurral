import { randomUUID } from "node:crypto";
import * as v from "valibot";
import { dbOps } from "../db/helpers/index.ts";
import { normalizeBaseUrl, normalizeInteger, sanitizeNzbName } from "./usenetClientCommon.ts";
import { http } from "../../lib/http.ts";
import { removeSabnzbdDownloadFolder } from "./usenetCleanup.ts";
import { asAppError } from "../../lib/errors.ts";
import { lenient, lenientCount, readOne } from "./integrationData.ts";
import { wholePercent } from "./download/downloadSource.ts";

const SABNZBD_API_CLIENTS = {
  sabnzbd: { name: "SABnzbd", apiPath: "/api" },
  tidarr: { name: "Tidarr", apiPath: "/api/sabnzbd/api" },
} as const;

type SabnzbdApiClientKey = keyof typeof SABNZBD_API_CLIENTS;

type SabnzbdConfig = {
  enabled?: boolean;
  url?: string | null;
  apiKey?: string | null;
  category?: string | null;
  priority?: number | string | null;
};

type SabnzbdConnection = {
  ok: boolean;
  configured: boolean;
  connected: boolean;
  message: string;
  warning?: boolean;
  version?: string | null;
  downloadPath?: string | null;
  directories?: Awaited<ReturnType<SabnzbdClient["getDownloadDirectories"]>>;
};

const slotSchema = v.looseObject({
  nzo_id: v.string(),
  storage: v.nullish(v.string()),
  path: lenient(v.nullable(v.string())),
  name: lenient(v.nullable(v.string())),
  category: lenient(v.nullable(v.string())),
  status: v.optional(v.string()),
  percentage: lenientCount,
  labels: lenient(v.array(v.string())),
});
const slotsSchema = v.optional(v.looseObject({ slots: v.optional(v.array(slotSchema)) }));
const configEntrySchema = v.fallback(
  v.looseObject({
    name: lenient(v.unknown()),
    value: lenient(v.unknown()),
    dir: lenient(v.unknown()),
  }),
  {},
);
const configSectionSchema = lenient(
  v.union([v.array(configEntrySchema), v.record(v.string(), v.unknown())]),
);
type ConfigSection = v.InferOutput<typeof configSectionSchema>;
const sabnzbdResponseSchema = v.looseObject({
  status: v.optional(v.unknown()),
  error: v.optional(v.unknown()),
  value: v.optional(v.unknown()),
  version: v.optional(v.string()),
  nzo_ids: v.optional(v.array(v.string())),
  queue: slotsSchema,
  history: slotsSchema,
  config: v.optional(v.looseObject({ misc: configSectionSchema, categories: configSectionSchema })),
});

type SabnzbdSlot = v.InferOutput<typeof slotSchema>;
type SabnzbdJob = Partial<Pick<SabnzbdSlot, "nzo_id" | "storage">> & {
  path?: string | null;
  name?: string | null;
  category?: string | null;
  status?: string | null;
};
type NzbId = string | number | null | undefined;

const connectionCache = new Map<
  SabnzbdApiClientKey,
  { checkedAt: number; result: SabnzbdConnection; settingsKey: string }
>();
let folderCleanup: Promise<unknown> = Promise.resolve();

function normalizeStoragePath(value: unknown) {
  const normalized = String(value || "")
    .trim()
    .replace(/\\/g, "/")
    .replace(/\/+$/, "");
  return process.platform === "win32" ? normalized.toLowerCase() : normalized;
}

function getSettings(key: SabnzbdApiClientKey, config: SabnzbdConfig | null = null) {
  const sabnzbd: SabnzbdConfig = config || dbOps.getSettings().integrations[key] || {};
  return {
    enabled: sabnzbd.enabled === true,
    url: normalizeBaseUrl(sabnzbd.url),
    apiKey: String(sabnzbd.apiKey || "").trim(),
    category: String(sabnzbd.category || "aurral").trim(),
    priority: normalizeInteger(sabnzbd.priority, 20),
  };
}

function getSettingsKey(settings: { url: string; apiKey: string }) {
  return JSON.stringify([settings.url, settings.apiKey]);
}

function buildUrl(url: string | null | undefined, apiPath: string, apiKey: string) {
  const base = normalizeBaseUrl(url);
  if (!base) return "";
  return `${base}${apiPath}?apikey=${encodeURIComponent(apiKey)}&output=json`;
}

function buildNzbUpload(fileName: string, content: Buffer) {
  const boundary = `aurral-${randomUUID()}`;
  const header =
    `--${boundary}\r\nContent-Disposition: form-data; name="name"; ` +
    `filename="${fileName.replace(/"/g, "")}"\r\nContent-Type: application/x-nzb\r\n\r\n`;
  return {
    contentType: `multipart/form-data; boundary=${boundary}`,
    body: Buffer.concat([
      Buffer.from(header),
      Buffer.from(content),
      Buffer.from(`\r\n--${boundary}--\r\n`),
    ]),
  };
}

function readConfigValue(entries: ConfigSection, name: string) {
  const key = String(name || "").toLowerCase();
  if (Array.isArray(entries)) {
    const entry = entries.find((item) => String(item.name || "").toLowerCase() === key);
    return String(entry?.value ?? "");
  }
  for (const [k, value] of Object.entries(entries ?? {})) {
    if (k.toLowerCase() === key) return String(value ?? "");
  }
  return "";
}

function readCategoryDirectory(entries: ConfigSection, category: unknown) {
  const wanted = String(category || "")
    .trim()
    .toLowerCase();
  if (!wanted) return null;
  const categories = Array.isArray(entries)
    ? entries
    : Object.values(entries ?? {}).map((entry) => v.parse(configEntrySchema, entry));
  const match = categories.find(
    (entry) =>
      String(entry.name || "")
        .trim()
        .toLowerCase() === wanted,
  );
  return typeof match?.dir === "string" ? match.dir.trim() : null;
}

const sharesStorage = (item: SabnzbdJob, others: string[]) => {
  const storage = normalizeStoragePath(item.storage);
  return Boolean(storage) && others.some((other) => normalizeStoragePath(other) === storage);
};

export class SabnzbdClient {
  declare key: SabnzbdApiClientKey;
  declare name: string;
  declare apiPath: string;
  declare _config: SabnzbdConfig | null;

  constructor(config: SabnzbdConfig | null = null, key: SabnzbdApiClientKey = "sabnzbd") {
    this.key = key;
    this.name = SABNZBD_API_CLIENTS[key].name;
    this.apiPath = SABNZBD_API_CLIENTS[key].apiPath;
    this._config = config;
  }

  updateConfig(config: SabnzbdConfig | null = null) {
    this._config = config;
  }

  _getSettings() {
    return getSettings(this.key, this._config);
  }

  _apiUrl() {
    const settings = this._getSettings();
    return buildUrl(settings.url, this.apiPath, settings.apiKey);
  }

  isConfigured() {
    const { enabled, url, apiKey } = this._getSettings();
    return enabled && !!url && !!apiKey;
  }

  getStatus() {
    const settings = this._getSettings();
    const cached = connectionCache.get(this.key);
    return {
      enabled: settings.enabled,
      configured: this.isConfigured(),
      connected: cached?.settingsKey === getSettingsKey(settings) && cached.result.connected,
    };
  }

  async api(
    mode: string,
    params: Record<string, string | number | null | undefined> = {},
    { file = null }: { file?: ReturnType<typeof buildNzbUpload> | null } = {},
  ) {
    const base = this._apiUrl();
    const entries: [string, string | number | null | undefined][] = [
      ["mode", mode],
      ...Object.entries(params),
    ];
    const query = entries
      .filter(([, value]) => value != null && value !== "")
      .map(([key, value]) => `${encodeURIComponent(key)}=${encodeURIComponent(String(value))}`)
      .join("&");
    const response = file
      ? await http.post(`${base}&${query}`, file.body, {
          timeoutMs: 45000,
          headers: { "Content-Type": file.contentType },
        })
      : await http.get(`${base}&${query}`, { timeoutMs: 45000 });
    if (response.status !== 200) {
      throw new Error(`${this.name} ${mode} failed: HTTP ${response.status}`);
    }
    return readOne(sabnzbdResponseSchema, response.data, { service: this.name, endpoint: mode });
  }

  async appendNzb({
    name,
    content,
    category,
  }: {
    name: string | undefined;
    content: Buffer | null | undefined;
    category?: string | null;
  }) {
    const settings = this._getSettings();
    if (!content?.length) throw new Error(`${this.name} append requires an NZB file`);
    const nzbName = `${sanitizeNzbName(name)}.nzb`;
    const result = await this.api(
      "addfile",
      {
        nzbname: nzbName,
        cat: category ?? settings.category,
        priority: -100,
        pp: 3,
      },
      { file: buildNzbUpload(nzbName, content) },
    );
    if (!result.nzo_ids || result.nzo_ids.length === 0) {
      throw new Error(
        `${this.name} rejected the NZB${result.error ? `: ${String(result.error)}` : ""}`,
      );
    }
    return {
      nzbId: String(result.nzo_ids[0]),
      nzbName,
    };
  }

  async getQueueItem(nzoId: NzbId) {
    const id = String(nzoId || "").trim();
    if (!id) return null;
    const result = await this.api("queue", { nzo_ids: id });
    const slots = result.queue?.slots || [];
    return slots.find((s: SabnzbdSlot) => String(s.nzo_id) === id) || null;
  }

  // SABnzbd pauses a download it has no password for. The only sign of it in
  // the queue is one of the slot's labels, written in SABnzbd's own language.
  async _lockedIds(slots: SabnzbdSlot[]) {
    const labelled = slots.filter((slot) => slot.status === "Paused" && slot.labels?.length);
    if (this.key !== "sabnzbd" || labelled.length === 0) return new Set<string>();
    const translated = await this.api("translate", { value: "ENCRYPTED" }).catch(() => null);
    const names = ["ENCRYPTED", translated?.value];
    return new Set(
      labelled
        .filter((slot) => slot.labels?.some((label) => names.includes(label)))
        .map((slot) => slot.nzo_id),
    );
  }

  async needsPassword(slot: SabnzbdSlot) {
    return (await this._lockedIds([slot])).has(slot.nzo_id);
  }

  // Leaves out a download that needs a password, since it can't finish.
  async queued() {
    const slots = (await this.api("queue")).queue?.slots ?? [];
    const locked = await this._lockedIds(slots);
    return new Map(
      slots
        .filter((slot) => !locked.has(slot.nzo_id))
        .map((slot) => [String(slot.nzo_id), wholePercent(Number(slot.percentage), 100)]),
    );
  }

  async getHistoryItem(nzoId: NzbId) {
    const id = String(nzoId || "").trim();
    if (!id) return null;
    const result = await this.api("history", { nzo_ids: id });
    const slots = result.history?.slots || [];
    return slots.find((s: SabnzbdSlot) => String(s.nzo_id) === id) || null;
  }

  async deleteHistoryItem(
    nzoId: NzbId,
    {
      deleteFiles = false,
      historyItem = null,
    }: {
      deleteFiles?: boolean;
      historyItem?: SabnzbdJob | null;
    } = {},
  ) {
    const id = String(nzoId || "").trim();
    if (!id) return false;
    const removeHistory = async (deleteFiles = true) => {
      const result = await this.api("history", {
        name: "delete",
        value: id,
        del_files: deleteFiles ? 1 : 0,
      });
      return result.status === true;
    };
    if (!deleteFiles) return removeHistory();
    const settings = this._getSettings();
    const cleanup = folderCleanup.then(async () => {
      const item = historyItem || (await this.getHistoryItem(id));
      if (!item || this.deletesFailedFiles(item)) return removeHistory();
      const others = await this.otherStorages(item);
      if (!sharesStorage(item, others)) {
        const category = item.category || settings.category;
        await removeSabnzbdDownloadFolder(
          item,
          await this.getDownloadDirectories(category),
          category,
          this,
          others,
        );
      }
      // Completed files were already handled locally or belong to another job.
      return removeHistory(this.key !== "sabnzbd" || item.status !== "Completed");
    });
    folderCleanup = cleanup.catch(() => {});
    return cleanup;
  }

  async deleteQueueItem(nzoId: NzbId) {
    const id = String(nzoId || "").trim();
    if (!id) return false;
    const result = await this.api("queue", { name: "delete", value: id, del_files: 1 });
    return result.status === true;
  }

  deletesFailedFiles(item: SabnzbdJob) {
    return (
      this.key === "sabnzbd" &&
      item.status === "Failed" &&
      normalizeStoragePath(item.storage) === normalizeStoragePath(item.path)
    );
  }

  async otherStorages(item: SabnzbdJob) {
    const id = String(item.nzo_id || "").trim();
    const [queueResult, historyResult] = await Promise.all([
      this.api("queue"),
      this.api("history"),
    ]);
    return [...(queueResult.queue?.slots || []), ...(historyResult.history?.slots || [])]
      .filter((entry) => String(entry.nzo_id || "").trim() !== id)
      .map((entry) => String(entry.storage || "").trim())
      .filter(Boolean);
  }

  async sharesDownloadFolder(item: SabnzbdJob) {
    return sharesStorage(item, await this.otherStorages(item));
  }

  async getDownloadDirectories(category = this._getSettings().category) {
    const [miscResult, categoryResult] = await Promise.all([
      this.api("get_config", { section: "misc" }).catch(() => null),
      this.api("get_config", { section: "categories" }).catch(() => null),
    ]);
    const entries = miscResult?.config?.misc;
    return {
      completedPath: "",
      categoryDestDir: readCategoryDirectory(categoryResult?.config?.categories, category),
      destDir: readConfigValue(entries, "complete_dir"),
      interDir: "",
      mainDir: "",
    };
  }

  async _probeConnection(): Promise<SabnzbdConnection> {
    try {
      const [versionRes, directories] = await Promise.all([
        http.get(`${this._apiUrl()}&mode=version`, { timeoutMs: 15000 }),
        this.getDownloadDirectories(),
      ]);
      const version =
        readOne(sabnzbdResponseSchema, versionRes.data, { service: this.name, endpoint: "version" })
          .version || null;
      return {
        ok: true,
        configured: true,
        connected: true,
        version,
        downloadPath: directories.destDir || null,
        directories,
        message: `${this.name} is connected${version ? ` (v${version})` : ""}`,
      };
    } catch (error) {
      return {
        ok: false,
        configured: true,
        connected: false,
        message: asAppError(error)?.message || `Failed to reach ${this.name}`,
      };
    }
  }

  async testConnection({ force = false } = {}) {
    const settings = this._getSettings();
    if (!settings.enabled) {
      return {
        ok: false,
        configured: false,
        connected: false,
        message: `${this.name} is disabled`,
      };
    }
    if (!settings.url || !settings.apiKey) {
      return {
        ok: false,
        configured: false,
        connected: false,
        message: `${this.name} URL and API key are required`,
      };
    }
    const settingsKey = getSettingsKey(settings);
    const cached = connectionCache.get(this.key);
    if (!force && cached?.settingsKey === settingsKey && Date.now() - cached.checkedAt < 30000) {
      return cached.result;
    }
    const result = await this._probeConnection();
    connectionCache.set(this.key, { checkedAt: Date.now(), result, settingsKey });
    return result;
  }
}

export const sabnzbdClient = new SabnzbdClient();
