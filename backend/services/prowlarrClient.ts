import * as v from "valibot";
import { createHttpClient, http } from "../../lib/http.ts";
import { dbOps } from "../db/helpers/index.ts";
import { asAppError } from "../../lib/errors.ts";
import { readMany, readOne } from "./integrationData.ts";
import { unknownList } from "../../lib/unknownList.ts";
import {
  isUsenetClientKey,
  normalizeBaseUrl,
  normalizeInteger,
  stripSearchApostrophes,
  type UsenetClientKey,
} from "./usenetClientCommon.ts";

const MUSIC_CATEGORY = 3000;
const MAX_RESULTS = 60;

const categoriesSchema = v.nullish(v.array(v.looseObject({ id: v.number() })));

const statusSchema = v.looseObject({
  appName: v.nullish(v.string()),
  version: v.nullish(v.string()),
});

const indexerSchema = v.looseObject({
  id: v.number(),
  name: v.nullish(v.string()),
  protocol: v.optional(v.string()),
  enable: v.optional(v.boolean()),
  supportsSearch: v.optional(v.boolean()),
  priority: v.optional(v.number()),
  fields: v.nullish(v.array(v.looseObject({ name: v.string(), value: v.optional(v.unknown()) }))),
  capabilities: v.nullish(
    v.looseObject({
      categories: categoriesSchema,
      musicSearchParams: v.nullish(v.array(v.string())),
    }),
  ),
});

const releaseSchema = v.looseObject({
  guid: v.nullish(v.string()),
  title: v.nullish(v.string()),
  size: v.optional(v.number()),
  files: v.nullish(v.number()),
  grabs: v.nullish(v.number()),
  indexerId: v.optional(v.number()),
  indexer: v.nullish(v.string()),
  publishDate: v.optional(v.string()),
  downloadUrl: v.nullish(v.string()),
  magnetUrl: v.nullish(v.string()),
  seeders: v.nullish(v.number()),
  protocol: v.optional(v.string()),
  categories: categoriesSchema,
});

type ProwlarrIndexer = v.InferOutput<typeof indexerSchema>;

type ProwlarrRelease = v.InferOutput<typeof releaseSchema>;

type ProwlarrIndexerOverride = {
  enabled: boolean;
  priority: number | null;
  downloadClient: UsenetClientKey | null;
};

const indexerOverrideInputSchema = v.fallback(
  v.looseObject({
    id: v.optional(v.unknown()),
    enabled: v.optional(v.unknown()),
    priority: v.optional(v.unknown()),
    downloadClient: v.optional(v.unknown()),
  }),
  {},
);

const normalizeIndexerOverride = (input: unknown) => {
  const entry = v.parse(indexerOverrideInputSchema, input);
  return {
    enabled: entry.enabled !== false,
    priority: normalizePositiveInteger(entry.priority, null),
    downloadClient: isUsenetClientKey(entry.downloadClient) ? entry.downloadClient : null,
  };
};

type ProwlarrSettings = ReturnType<typeof getSettings>;

type NormalizedIndexer = ReturnType<typeof normalizeIndexer>;

type ProwlarrConnectionStatus = {
  ok: boolean;
  configured: boolean;
  connected: boolean;
  message: string;
  version?: string | null;
  appName?: string;
  indexerCount?: number;
  usenetIndexerCount?: number;
  enabledUsenetIndexerCount?: number;
  indexers?: NormalizedIndexer[];
};

type Protocol = "usenet" | "torrent";

type ProwlarrSearchOptions = {
  protocol?: Protocol;
  indexers?: NormalizedIndexer[];
  type?: string;
  limit?: number;
  offset?: number;
};

let connectionCache: { checkedAt: number; result: ProwlarrConnectionStatus | null } = {
  checkedAt: 0,
  result: null,
};
let indexerCache: { key: string | null; at: number; indexers: ProwlarrIndexer[] } = {
  key: null,
  at: 0,
  indexers: [],
};
const INDEXER_CACHE_MS = 5 * 60 * 1000;
const SEARCH_TIMEOUT_MS = 120_000;
const NZB_LIMIT_FALLBACK_MS = 60 * 60 * 1000;
const NZB_LIMIT_MAX_MS = 24 * 60 * 60 * 1000;
const nzbLimitedUntil = new Map<string, number>();

function readRetryAfterMs(value: unknown) {
  const text = String(value ?? "").trim();
  const seconds = Number(text);
  const ms = Number.isFinite(seconds) ? seconds * 1000 : Date.parse(text) - Date.now();
  if (!text || !Number.isFinite(ms)) return NZB_LIMIT_FALLBACK_MS;
  return Math.min(Math.max(ms, 0), NZB_LIMIT_MAX_MS);
}

function nzbLimitError(indexer: string | null | undefined, until: number) {
  const minutes = Math.ceil((until - Date.now()) / 60000);
  const message = `${indexer || "The indexer"} has reached its NZB limit.`;
  if (minutes <= 0) return new Error(message);
  const wait =
    minutes >= 120
      ? `${Math.round(minutes / 60)} hours`
      : `${minutes} minute${minutes === 1 ? "" : "s"}`;
  return new Error(`${message} Aurral will ask it again in ${wait}.`);
}

function normalizePositiveInteger(value: unknown, fallback: number): number;
function normalizePositiveInteger(value: unknown, fallback: null): number | null;
function normalizePositiveInteger(value: unknown, fallback: number | null): number | null {
  const parsed = normalizeInteger(value, null);
  if (parsed == null || parsed <= 0) return fallback;
  return parsed;
}

function normalizeIndexerOverrides(value: unknown): Record<string, ProwlarrIndexerOverride> {
  if (Array.isArray(value)) {
    return Object.fromEntries(
      unknownList(value).flatMap((entry) => {
        const id = normalizeInteger(v.parse(indexerOverrideInputSchema, entry).id, null);
        return id == null ? [] : [[String(id), normalizeIndexerOverride(entry)] as const];
      }),
    );
  }
  if (!value || typeof value !== "object") return {};
  const out: Record<string, ProwlarrIndexerOverride> = {};
  for (const [key, entry] of Object.entries(value)) {
    const id = normalizeInteger(key, null);
    if (id == null) continue;
    out[String(id)] = normalizeIndexerOverride(entry);
  }
  return out;
}

function getSettings() {
  const prowlarr = dbOps.getSettings().integrations.prowlarr || {};
  return {
    enabled: prowlarr.enabled === true,
    url: normalizeBaseUrl(prowlarr.url),
    apiKey: String(prowlarr.apiKey || "").trim(),
    indexers: normalizeIndexerOverrides(prowlarr.indexers),
  };
}

function buildClientFromCredentials(url: string, apiKey: string) {
  const trimmedUrl = normalizeBaseUrl(url);
  const trimmedKey = String(apiKey || "").trim();
  if (!trimmedUrl || !trimmedKey) {
    throw new Error("Prowlarr not configured");
  }
  return createHttpClient({
    baseUrl: trimmedUrl,
    timeoutMs: 45000,
    headers: {
      "X-Api-Key": trimmedKey,
      Accept: "application/json",
    },
    okStatus: () => true,
  });
}

function buildClient() {
  const { url, apiKey } = getSettings();
  return buildClientFromCredentials(url, apiKey);
}

const hasMusicCategory = (supported: number[]) =>
  supported.length === 0 ||
  supported.some((id) => id >= MUSIC_CATEGORY && id < MUSIC_CATEGORY + 1000);

// The Tidarr plugin searches Tidarr itself, so a Tidarr indexer in Prowlarr is left out.
const isTidarrIndexer = (indexer: ProwlarrIndexer) =>
  indexer.fields?.some(
    (field) => field.name === "apiPath" && /\/api\/lidarr\/*$/u.test(String(field.value ?? "")),
  ) === true;

function listMusicIndexers(
  indexers: ProwlarrIndexer[],
  settings: ProwlarrSettings,
  protocol: Protocol,
) {
  return indexers
    .filter((indexer) => !isTidarrIndexer(indexer))
    .map((indexer) => normalizeIndexer(indexer, settings))
    .filter(
      (entry) =>
        entry.protocol === protocol && entry.supportsSearch && hasMusicCategory(entry.categories),
    );
}

const trimmedOrNull = (value: string | null | undefined) => value?.trim() || null;

function indexerCapabilities(indexer: ProwlarrIndexer) {
  const capabilities = indexer.capabilities;
  const musicParams = capabilities?.musicSearchParams ?? [];
  return {
    musicSearch: musicParams.includes("artist") || musicParams.includes("album"),
    categories: capabilities?.categories?.map((category) => category.id) ?? [],
  };
}

export type SeedLimits = { seedRatio?: number | undefined; seedMinutes?: number | undefined };

function indexerSeedLimits(indexer: ProwlarrIndexer): SeedLimits {
  const limit = (name: string) => {
    const field = indexer.fields?.find((entry) => entry.name === `torrentBaseSettings.${name}`);
    const value = Number(field?.value);
    return value > 0 && Number.isFinite(value) ? value : undefined;
  };
  return { seedRatio: limit("seedRatio"), seedMinutes: limit("seedTime") };
}

function normalizeIndexer(indexer: ProwlarrIndexer, settings: ProwlarrSettings = getSettings()) {
  const override = settings.indexers[String(indexer.id)];
  const enabledInProwlarr = indexer.enable === true;
  return {
    ...indexerCapabilities(indexer),
    ...indexerSeedLimits(indexer),
    id: indexer.id,
    name: trimmedOrNull(indexer.name) ?? `Indexer ${indexer.id}`,
    protocol: indexer.protocol ?? "",
    enabledInProwlarr,
    enabled: enabledInProwlarr && override?.enabled !== false,
    supportsSearch: indexer.supportsSearch !== false,
    priority: override?.priority ?? normalizePositiveInteger(indexer.priority, 25),
  };
}

function resolveProwlarrUrl(value: unknown) {
  const url = String(value || "").trim();
  if (!url) return "";
  if (/^https?:\/\//i.test(url)) return url;
  const base = getSettings().url;
  if (!base) return url;
  return `${base}${url.startsWith("/") ? "" : "/"}${url}`;
}

function normalizeRelease(release: ProwlarrRelease) {
  const magnetUrl = trimmedOrNull(release.magnetUrl);
  return {
    guid: trimmedOrNull(release.guid),
    title: trimmedOrNull(release.title) ?? "",
    size: release.size ?? 0,
    files: release.files ?? null,
    grabs: release.grabs ?? null,
    indexerId: release.indexerId ?? null,
    indexer: trimmedOrNull(release.indexer),
    publishDate: release.publishDate || null,
    downloadUrl: resolveProwlarrUrl(release.downloadUrl),
    ...(magnetUrl && { magnetUrl }),
    ...(release.seeders != null && { seeders: release.seeders }),
    protocol: release.protocol ?? "",
    categories: release.categories?.map((category) => category.id) ?? [],
  };
}

function formatHttpErrorBody(data: unknown): string {
  if (!data) return "";
  if (typeof data === "string") return data.trim().slice(0, 500);
  if (Array.isArray(data)) {
    return data
      .map((entry) => formatHttpErrorBody(entry))
      .filter(Boolean)
      .join("; ")
      .slice(0, 500);
  }
  if (typeof data === "object") {
    const message: unknown =
      Reflect.get(data, "message") ||
      Reflect.get(data, "errorMessage") ||
      Reflect.get(data, "error") ||
      Reflect.get(data, "title") ||
      Reflect.get(data, "detail") ||
      Reflect.get(data, "description");
    if (message) return String(message).trim().slice(0, 500);
    try {
      return JSON.stringify(data).slice(0, 500);
    } catch {
      return "";
    }
  }
  return String(data).trim().slice(0, 500);
}

function buildSearchParams({
  query,
  indexerIds,
  type = "search",
  limit,
  offset = 0,
}: {
  query: string;
  indexerIds?: number[];
  type?: string;
  limit?: number | null;
  offset?: number;
}) {
  const params = new URLSearchParams();
  const text = String(query || "").trim();
  params.set("query", stripSearchApostrophes(text).trim() || text);
  params.set("type", type);
  if (Array.isArray(indexerIds) && indexerIds.length > 0) {
    for (const indexerId of indexerIds) {
      params.append("indexerIds", String(indexerId));
    }
  }
  params.append("categories", String(MUSIC_CATEGORY));
  if (limit != null) params.set("limit", String(limit));
  if (offset) params.set("offset", String(offset));
  return params.toString();
}

class ProwlarrClient {
  isConfigured() {
    const { enabled, url, apiKey } = getSettings();
    return enabled && !!(url && apiKey);
  }

  getIndexerDownloadClient(indexerId: unknown) {
    return getSettings().indexers[String(indexerId ?? "")]?.downloadClient ?? null;
  }

  getStatus() {
    const settings = getSettings();
    const cached = connectionCache.result;
    return {
      enabled: settings.enabled,
      configured: this.isConfigured(),
      connected: cached?.connected === true,
      indexerCount: cached?.indexerCount || 0,
      usenetIndexerCount: cached?.usenetIndexerCount || 0,
    };
  }

  async testConnection({
    force = false,
  }: { force?: boolean } = {}): Promise<ProwlarrConnectionStatus> {
    const settings = getSettings();
    if (!settings.enabled) {
      return { ok: false, configured: false, connected: false, message: "Prowlarr is disabled" };
    }
    if (!settings.url || !settings.apiKey) {
      return {
        ok: false,
        configured: false,
        connected: false,
        message: "Prowlarr URL and API key are required",
      };
    }
    if (!force && connectionCache.result && Date.now() - connectionCache.checkedAt < 30000) {
      return connectionCache.result;
    }
    const result = await probeProwlarrConnection(settings);
    connectionCache = { checkedAt: Date.now(), result };
    return result;
  }

  // Every search reads the indexer list, so it is kept for a few minutes.
  // The settings page asks for a fresh list.
  async listIndexers(protocol: Protocol, { force = false }: { force?: boolean } = {}) {
    const settings = getSettings();
    if (!this.isConfigured()) return [];
    const key = `${settings.url}\0${settings.apiKey}`;
    if (force || indexerCache.key !== key || Date.now() - indexerCache.at > INDEXER_CACHE_MS) {
      const response = await buildClient().get("/api/v1/indexer");
      if (response.status !== 200) {
        throw new Error(`Prowlarr indexer list failed: HTTP ${response.status}`);
      }
      indexerCache = {
        key,
        at: Date.now(),
        indexers: readMany(indexerSchema, response.data, {
          service: "Prowlarr",
          endpoint: "/api/v1/indexer",
        }),
      };
    }
    return listMusicIndexers(indexerCache.indexers, settings, protocol).sort((left, right) => {
      if (left.priority !== right.priority) return left.priority - right.priority;
      return left.name.localeCompare(right.name);
    });
  }

  async getEnabledUsenetIndexers() {
    const indexers = await this.listIndexers("usenet");
    return indexers.filter((entry) => entry.enabled);
  }

  async getEnabledTorrentIndexers() {
    const indexers = await this.listIndexers("torrent");
    return indexers.filter((entry) => entry.enabled);
  }

  async search(query: string, options: ProwlarrSearchOptions = {}) {
    if (!this.isConfigured()) {
      throw new Error("Prowlarr is not configured");
    }
    const protocol = options.protocol ?? "usenet";
    const indexers = await this._resolveSearchIndexers(protocol, options.indexers);
    if (indexers.length === 0) return [];
    const queryString = buildSearchParams({
      query,
      indexerIds: indexers.map((entry) => entry.id),
      type: options.type || "search",
      limit: normalizePositiveInteger(options.limit, MAX_RESULTS),
      offset: normalizeInteger(options.offset, 0),
    });
    const endpoint = `/api/v1/search?${queryString}`;
    const response = await buildClient().get(endpoint, { timeoutMs: SEARCH_TIMEOUT_MS });
    if (response.status !== 200) {
      const detail = formatHttpErrorBody(response.data);
      throw new Error(
        `Prowlarr search failed: HTTP ${response.status}${detail ? `: ${detail}` : ""}`,
      );
    }
    const indexersById = new Map(indexers.map((indexer) => [indexer.id, indexer]));
    return readMany(releaseSchema, response.data, { service: "Prowlarr", endpoint })
      .map((release) => {
        const indexer = indexersById.get(release.indexerId ?? -1);
        return {
          ...normalizeRelease(release),
          ...(indexer && { seedRatio: indexer.seedRatio, seedMinutes: indexer.seedMinutes }),
        };
      })
      .filter(
        (release) =>
          release.protocol === protocol &&
          (release.downloadUrl || release.magnetUrl) &&
          release.title,
      );
  }

  async _resolveSearchIndexers(protocol: Protocol, provided: ProwlarrSearchOptions["indexers"]) {
    if (Array.isArray(provided) && provided.length > 0) return provided;
    return protocol === "torrent"
      ? this.getEnabledTorrentIndexers()
      : this.getEnabledUsenetIndexers();
  }

  // Like Lidarr, Aurral fetches the NZB itself and hands the download client
  // the file, so the client never needs to reach Prowlarr at Aurral's address.
  async downloadNzb(
    downloadUrl: string | null | undefined,
    options: { indexerId?: string | number | null; indexer?: string | null } = {},
  ) {
    const url = String(downloadUrl || "").trim();
    if (!url) throw new Error("No Usenet release URL available");
    const indexer = options.indexer ?? "";
    const limitKey = String(options.indexerId ?? "").trim();
    assertNzbIndexerNotLimited(limitKey, indexer);
    const response = await http.get(url, {
      responseType: "buffer",
      timeoutMs: 60000,
      okStatus: () => true,
    });
    return parseDownloadedNzbResponse(response, limitKey, indexer);
  }
}

function assertNzbIndexerNotLimited(limitKey: string, indexer: string) {
  const limitedUntil = nzbLimitedUntil.get(limitKey) || 0;
  if (limitKey && limitedUntil > Date.now()) throw nzbLimitError(indexer, limitedUntil);
}

function parseDownloadedNzbResponse(
  response: Awaited<ReturnType<typeof http.get>>,
  limitKey: string,
  indexer: string,
) {
  if (response.status === 429) {
    const until = Date.now() + readRetryAfterMs(response.headers["retry-after"]);
    if (limitKey) nzbLimitedUntil.set(limitKey, until);
    throw nzbLimitError(indexer, until);
  }
  if (response.status !== 200) {
    throw new Error(`The indexer did not return the NZB: HTTP ${response.status}`);
  }
  const content = Buffer.isBuffer(response.data) ? response.data : Buffer.alloc(0);
  const head = content.subarray(0, 65536).toString("utf8");
  if (!/<nzb[\s>]/iu.test(head)) throw new Error("The indexer did not return an NZB file");
  return content;
}

async function probeProwlarrConnection(
  settings: ProwlarrSettings,
): Promise<ProwlarrConnectionStatus> {
  const client = buildClient();
  try {
    const [statusRes, indexerRes] = await Promise.all([
      client.get("/api/v1/system/status"),
      client.get("/api/v1/indexer"),
    ]);
    if (statusRes.status !== 200) {
      return {
        ok: false,
        configured: true,
        connected: false,
        message: `Prowlarr returned HTTP ${statusRes.status}`,
      };
    }
    const status = readOne(statusSchema, statusRes.data, {
      service: "Prowlarr",
      endpoint: "/api/v1/system/status",
    });
    const indexers = readMany(indexerSchema, indexerRes.data, {
      service: "Prowlarr",
      endpoint: "/api/v1/indexer",
    });
    const usenet = listMusicIndexers(indexers, settings, "usenet");
    const torrent = listMusicIndexers(indexers, settings, "torrent");
    return {
      ok: true,
      configured: true,
      connected: true,
      version: status.version || null,
      appName: status.appName || "Prowlarr",
      indexerCount: indexers.length,
      usenetIndexerCount: usenet.length,
      enabledUsenetIndexerCount: usenet.filter((entry) => entry.enabled).length,
      indexers: [...usenet, ...torrent],
      message: `Prowlarr is connected with ${usenet.length} Usenet and ${torrent.length} torrent indexer(s)`,
    };
  } catch (error) {
    return {
      ok: false,
      configured: true,
      connected: false,
      message: asAppError(error)?.message || "Failed to reach Prowlarr",
    };
  }
}

export const prowlarrClient = new ProwlarrClient();
