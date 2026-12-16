import * as v from "valibot";
import { createHttpClient, type HttpOptions } from "../../lib/http.ts";
import { randomUUID } from "crypto";
import { dbOps } from "../db/helpers/index.ts";
import { mapWithConcurrency } from "./discovery/helpers.ts";
import { withLock } from "./jobs/queue.ts";
import { logger } from "./logger.ts";
import { readMany, readOne } from "./integrationData.ts";
import { asAppError } from "../../lib/errors.ts";
import type { StoredIntegrations } from "../db/helpers/settings.ts";
import { getSlskdCleanupTargets, transferKey } from "./slskdTransferHistory.ts";

const NORMALIZED_SEARCH_RESULTS = Symbol("normalizedSearchResults");
const DEFAULT_SEARCH_TIMEOUT_MS = 60000;
const DEFAULT_EMPTY_SEARCH_TIMEOUT_MS = 10000;
const DEFAULT_SEARCH_GRACE_PERIOD_MS = 20000;
const DEFAULT_SEARCH_IDLE_TIMEOUT_MS = 15000;
const CANCEL_SETTLE_MS = 10_000;
const DEFAULT_FILE_LIMIT = 1000;
const DEFAULT_RESPONSE_LIMIT = 150;
const DEFAULT_MAX_PEER_QUEUE = 150;
const DEFAULT_MIN_PEER_SPEED = 51200;
const SEARCH_START_GAP_MS = 7000;
const SEARCH_STARTED_AT_SETTING = "slskdSearchStartedAt";
const CONNECTION_CACHE_TTL_MS = 30_000;
const DOWNLOAD_DIR_CACHE_TTL_MS = 5 * 60 * 1000;
const CLEANUP_CONCURRENCY = 4;
const SOULSEEK_LOGGED_OUT_CODE = "SLSKD_SOULSEEK_LOGGED_OUT";
export const SOULSEEK_LOGGED_OUT_MESSAGE = "slskd is not logged in to Soulseek";

type SlskdConfig = NonNullable<StoredIntegrations["slskd"]>;
type SlskdRequestOptions = Pick<HttpOptions, "timeoutMs" | "signal">;
type SlskdDeleteSearchOptions = SlskdRequestOptions & { alreadyEnded?: boolean };
type SlskdTransferRef = { username?: string | null; transferId?: string; id?: string };
type CodedError = Error & { code?: string };

const applicationSchema = v.looseObject({
  server: v.optional(
    v.looseObject({
      state: v.optional(v.string()),
      isConnected: v.optional(v.boolean()),
      isLoggedIn: v.optional(v.boolean()),
    }),
  ),
});

const optionsSchema = v.looseObject({
  directories: v.optional(v.looseObject({ downloads: v.nullish(v.string()) })),
});

const searchFileSchema = v.looseObject({
  filename: v.string(),
  size: v.optional(v.number()),
  bitRate: v.nullish(v.number()),
  bitDepth: v.nullish(v.number()),
  sampleRate: v.nullish(v.number()),
  length: v.nullish(v.number()),
  extension: v.nullish(v.string()),
  isLocked: v.optional(v.boolean()),
});

const searchResponseSchema = v.looseObject({
  username: v.string(),
  hasFreeUploadSlot: v.optional(v.boolean()),
  uploadSpeed: v.optional(v.number()),
  queueLength: v.optional(v.number()),
  files: v.optional(v.array(searchFileSchema)),
  lockedFiles: v.optional(v.array(searchFileSchema)),
});

const searchSchema = v.looseObject({
  id: v.optional(v.string()),
  state: v.optional(v.string()),
  isComplete: v.optional(v.boolean()),
  endedAt: v.nullish(v.string()),
  fileCount: v.optional(v.number()),
  responseCount: v.optional(v.number()),
  responses: v.optional(v.array(searchResponseSchema)),
});

const transferStateFlags = [
  "Requested",
  "Queued",
  "Initializing",
  "InProgress",
  "Completed",
  "Succeeded",
  "Cancelled",
  "TimedOut",
  "Errored",
  "Rejected",
  "Aborted",
  "Locally",
  "Remotely",
];

const transferStateSchema = v.union([
  v.string(),
  v.pipe(
    v.number(),
    v.transform(
      (state) => transferStateFlags.filter((_, bit) => state & (1 << bit)).join(", ") || "None",
    ),
  ),
]);

const transferSchema = v.looseObject({
  id: v.string(),
  username: v.optional(v.string()),
  filename: v.optional(v.string()),
  state: v.optional(transferStateSchema),
  exception: v.nullish(v.string()),
  size: v.nullish(v.number()),
  bytesTransferred: v.nullish(v.number()),
  placeInQueue: v.nullish(v.number()),
});

const downloadsSchema = v.looseObject({
  directories: v.array(v.looseObject({ files: v.array(transferSchema) })),
});

const enqueueSchema = v.looseObject({
  enqueued: v.optional(v.array(transferSchema)),
  failed: v.optional(
    v.array(v.looseObject({ filename: v.nullish(v.string()), message: v.nullish(v.string()) })),
  ),
});

const eventSchema = v.looseObject({ type: v.string() });

const downloadEventTypes = new Set(["DownloadFileComplete", "DownloadDirectoryComplete"]);

const downloadEventSchema = v.variant("type", [
  v.looseObject({
    type: v.literal("DownloadFileComplete"),
    timestamp: v.optional(v.string()),
    data: v.pipe(
      v.string(),
      v.parseJson(),
      v.looseObject({ transfer: transferSchema, localFilename: v.optional(v.string()) }),
    ),
  }),
  v.looseObject({
    type: v.literal("DownloadDirectoryComplete"),
    data: v.pipe(
      v.string(),
      v.parseJson(),
      v.looseObject({ username: v.string(), remoteDirectoryName: v.string() }),
    ),
  }),
]);

type SlskdSearchFileRecord = v.InferOutput<typeof searchFileSchema>;
type SlskdSearchResponse = v.InferOutput<typeof searchResponseSchema>;
export type SlskdTransfer = v.InferOutput<typeof transferSchema>;
export type SlskdDownloadEvent = v.InferOutput<typeof downloadEventSchema>;
type SlskdSearch = v.InferOutput<typeof searchSchema> & {
  [NORMALIZED_SEARCH_RESULTS]?: SlskdSearchFile[];
};
type SlskdSearchStatus = Pick<SlskdSearch, "state" | "isComplete">;

interface SlskdConnectionStatus {
  ok: boolean;
  configured: boolean;
  connected: boolean;
  message: string;
  soulseekConnected?: boolean;
  warning?: boolean;
  serverState?: string;
  downloadPath?: string | null;
  downloadPathDenied?: boolean;
}

interface SlskdSearchOptions {
  id?: string;
  deadline?: number;
  signal?: AbortSignal;
  shouldCancel?: () => boolean;
  startedAt?: number;
  queued?: boolean;
  timeoutMs?: number;
  searchTimeoutMs?: number;
  emptyTimeoutMs?: number;
  gracePeriodMs?: number;
  cleanupTimeoutMs?: number;
  fileLimit?: number;
  filterResponses?: boolean;
  maximumPeerQueueLength?: number;
  minimumPeerUploadSpeed?: number;
  minimumResponseFileCount?: number;
  responseLimit?: number;
  earlyExitWhen?: (data: SlskdSearch) => boolean | Promise<boolean>;
  onSearchCreated?: (id: string) => void;
  onSearchSettled?: (id: string) => void;
}

type SlskdSearchPoll =
  | { done: true; data: SlskdSearch | null }
  | { done: false; data: SlskdSearch; waitMs: number };

let cachedHttpClient: {
  settingsKey: string;
  client: ReturnType<typeof createHttpClient>;
} | null = null;

function getSettingsKey({ url, apiKey }: { url: string; apiKey: string }) {
  return `${url}\u0000${apiKey}`;
}

function cachedProbe<T>(
  ttl: number,
  load: (client: ReturnType<typeof createHttpClient>) => Promise<T>,
) {
  let key = "";
  let value: T | undefined;
  let checkedAt = 0;
  let pending: Promise<T> | undefined;
  return {
    peek(settings: ReturnType<typeof getSettings>) {
      return key === getSettingsKey(settings) ? value : undefined;
    },
    async read(settings: ReturnType<typeof getSettings>, force: boolean) {
      const nextKey = getSettingsKey(settings);
      if (nextKey !== key) {
        key = nextKey;
        value = pending = undefined;
      }
      if (!force) {
        if (pending) return pending;
        const age = Date.now() - checkedAt;
        if (value !== undefined && age >= 0 && age < ttl) return value;
      }
      const request = load(buildClientFromCredentials(settings.url, settings.apiKey));
      pending = request;
      try {
        const result = await request;
        if (pending === request) {
          value = result;
          checkedAt = Date.now();
        }
        return result;
      } catch (error) {
        if (pending === request) value = undefined;
        throw error;
      } finally {
        if (pending === request) pending = undefined;
      }
    },
  };
}

function getSettings(config: SlskdConfig | null = null) {
  const integrations: StoredIntegrations = config
    ? { slskd: config }
    : dbOps.getSettings().integrations;
  const slskd: SlskdConfig = integrations.slskd || {};
  const url = String(slskd.url || "")
    .trim()
    .replace(/\/+$/, "");
  const apiKey = String(slskd.apiKey || "").trim();
  return { url, apiKey, slskd };
}

function buildClientFromCredentials(url: string, apiKey: string) {
  const trimmedUrl = String(url || "")
    .trim()
    .replace(/\/+$/, "");
  const trimmedKey = String(apiKey || "").trim();
  if (!trimmedUrl) {
    throw new Error("slskd not configured");
  }
  const settingsKey = getSettingsKey({ url: trimmedUrl, apiKey: trimmedKey });
  if (cachedHttpClient?.settingsKey === settingsKey) {
    return cachedHttpClient.client;
  }
  const headers: Record<string, string> = { Accept: "application/json" };
  if (trimmedKey) {
    headers["X-API-KEY"] = trimmedKey;
  }
  const client = createHttpClient({
    baseUrl: trimmedUrl,
    timeoutMs: 60000,
    headers,
    okStatus: () => true,
  });
  cachedHttpClient = { settingsKey, client };
  return client;
}

function buildClient(config: SlskdConfig | null = null) {
  const { url, apiKey } = getSettings(config);
  return buildClientFromCredentials(url, apiKey);
}

function calculateSearchPollDelay(elapsedMs: number, totalFiles: number) {
  if (totalFiles <= 0) {
    if (elapsedMs < 3000) return 1.5;
    if (elapsedMs < 6000) return 2;
    return 3;
  }
  if (totalFiles >= DEFAULT_FILE_LIMIT * 0.8) return 1;
  if (elapsedMs < 5000) return 1.5;
  return 2.5;
}

export function isSearchComplete(data: SlskdSearchStatus | null | undefined) {
  if (data?.isComplete === true) return true;
  return String(data?.state || "").includes("Completed");
}

function isSearchQueued(data: SlskdSearchStatus | null | undefined) {
  const state = String(data?.state || "").trim();
  return state === "Requested" || state === "Queued";
}

export function isSearchInProgress(data: SlskdSearchStatus | null | undefined) {
  if (isSearchComplete(data)) return false;
  const state = String(data?.state || "").trim();
  if (!state || state === "None") return true;
  if (state.includes("InProgress")) return true;
  return state === "Requested" || state === "Queued";
}

function normalizeSearchFile(
  file: SlskdSearchFileRecord,
  user: string,
  slots: number,
  speed: number,
  queueLength: number,
  fromLockedList: boolean,
) {
  const locked = fromLockedList || file.isLocked === true;
  const bitRate = file.bitRate ?? null;
  return {
    user,
    file: file.filename.trim(),
    size: file.size ?? 0,
    slots,
    speed,
    queueLength,
    bitRate,
    bitrate: bitRate,
    bitDepth: file.bitDepth ?? null,
    sampleRate: file.sampleRate ?? null,
    length: file.length && file.length > 0 ? file.length : null,
    extension: file.extension || null,
    locked,
    isLocked: locked,
  };
}

type SlskdSearchFile = ReturnType<typeof normalizeSearchFile>;

function searchFilesEqual(left: SlskdSearchFile, right: SlskdSearchFile) {
  return (
    left.size === right.size &&
    left.slots === right.slots &&
    left.speed === right.speed &&
    left.queueLength === right.queueLength &&
    left.bitRate === right.bitRate &&
    left.bitDepth === right.bitDepth &&
    left.sampleRate === right.sampleRate &&
    left.length === right.length &&
    left.extension === right.extension &&
    left.locked === right.locked
  );
}

function summarizeBatchFailures(failures: v.InferOutput<typeof enqueueSchema>["failed"]) {
  const messages = (failures ?? [])
    .map((failure) =>
      [failure.filename?.trim(), failure.message?.trim()].filter(Boolean).join(": "),
    )
    .filter(Boolean);
  return messages.length > 0 ? messages.join("; ") : "all files failed";
}

function searchStillQueuedError() {
  return new Error("slskd is busy: the search is still waiting in its queue");
}

function soulseekLoggedOutError(detail: string) {
  const error: CodedError = new Error(`${SOULSEEK_LOGGED_OUT_MESSAGE}: ${detail}`);
  error.code = SOULSEEK_LOGGED_OUT_CODE;
  return error;
}

export function isSoulseekLoggedOutError(error: unknown) {
  return asAppError(error)?.code === SOULSEEK_LOGGED_OUT_CODE;
}

function isSoulseekLoggedIn(server: v.InferOutput<typeof applicationSchema>["server"]) {
  if (typeof server?.isLoggedIn === "boolean") return server.isLoggedIn;
  return String(server?.state || "")
    .split(",")
    .map((flag) => flag.trim())
    .includes("LoggedIn");
}

function createSearchCancellation(shouldCancel?: () => boolean, externalSignal?: AbortSignal) {
  const controller = new AbortController();
  const abort = () => controller.abort();
  if (externalSignal?.aborted || shouldCancel?.()) abort();
  externalSignal?.addEventListener("abort", abort, { once: true });
  const timer =
    typeof shouldCancel === "function"
      ? setInterval(() => {
          if (shouldCancel()) abort();
        }, 100)
      : null;
  timer?.unref();
  return {
    signal: controller.signal,
    dispose: () => {
      if (timer) clearInterval(timer);
      externalSignal?.removeEventListener("abort", abort);
    },
  };
}

function untilDeadline(deadline: number, signal?: AbortSignal) {
  if (!Number.isFinite(deadline)) return signal;
  const timeout = AbortSignal.timeout(Math.max(1, deadline - Date.now()));
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

function waitSearchDelay(ms: number, signal?: AbortSignal) {
  return new Promise<void>((resolve) => {
    let timer: NodeJS.Timeout | undefined;
    const finish = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", finish);
      resolve();
    };
    if (signal?.aborted) return resolve();
    timer = setTimeout(() => {
      signal?.removeEventListener("abort", finish);
      resolve();
    }, ms);
    signal?.addEventListener("abort", finish, { once: true });
  });
}

async function waitForSearchStartSlot(signal: AbortSignal) {
  const lastStartedAt = dbOps.getJSONSetting(SEARCH_STARTED_AT_SETTING, v.number()) ?? 0;
  const waitMs =
    lastStartedAt > 0
      ? Math.min(SEARCH_START_GAP_MS, lastStartedAt + SEARCH_START_GAP_MS - Date.now())
      : 0;
  if (waitMs > 0) await waitSearchDelay(waitMs, signal);
  if (signal.aborted) throw new Error("slskd search cancelled");
}

async function withSearchLock<T>(
  name: string,
  operation: () => Promise<T>,
  { deadline, signal }: { deadline?: number; signal: AbortSignal },
): Promise<T> {
  const lockDeadline = Number(deadline) || Date.now() + 300000;
  while (!signal.aborted) {
    const remaining = lockDeadline - Date.now();
    if (remaining <= 0) throw new Error("slskd search deadline expired");
    try {
      return await withLock(
        name,
        () => {
          if (signal.aborted) throw new Error("slskd search cancelled");
          if (Date.now() >= lockDeadline) throw new Error("slskd search deadline expired");
          return operation();
        },
        { waitTimeoutMs: Math.min(250, remaining) },
      );
    } catch (error) {
      if (asAppError(error)?.message !== `Timed out waiting for lock: ${name}`) throw error;
    }
  }
  throw new Error("slskd search cancelled");
}

// Follows one slskd search a poll at a time. waitForSearch loops over it;
// the download pipeline polls it once per step so a search never holds the
// pipeline while Soulseek peers answer.
class SearchMonitor {
  declare client: SlskdClient;
  declare searchId: string;
  declare onSearchSettled: ((id: string) => void) | undefined;
  declare cleanupTimeoutMs: number | undefined;
  declare emptyTimeoutMs: number;
  declare activeTimeoutMs: number;
  declare gracePeriodMs: number;
  declare hardDeadline: number;
  declare startedAt: number;
  declare graceStartsAt: number;
  declare deadline: number;
  declare queued: boolean;
  declare deleted: boolean;
  declare totalFiles: number;
  declare hasSeenFiles: boolean;
  declare latest: SlskdSearch | null;
  declare collected: Map<string, SlskdSearchFile>;
  declare collectedValues: SlskdSearchFile[] | null;
  declare eligibilityAssessed: boolean;
  declare lastEligibility: boolean;

  constructor(client: SlskdClient, searchId: string, options: SlskdSearchOptions = {}) {
    this.client = client;
    this.searchId = searchId;
    this.onSearchSettled = options.onSearchSettled;
    this.cleanupTimeoutMs = options.cleanupTimeoutMs;
    this.emptyTimeoutMs = Math.max(
      0,
      Number(options.emptyTimeoutMs ?? DEFAULT_EMPTY_SEARCH_TIMEOUT_MS),
    );
    this.activeTimeoutMs =
      Number(options.timeoutMs) > 0 ? Number(options.timeoutMs) : DEFAULT_SEARCH_TIMEOUT_MS;
    this.gracePeriodMs = Math.max(
      0,
      Number(options.gracePeriodMs ?? DEFAULT_SEARCH_GRACE_PERIOD_MS),
    );
    this.hardDeadline = Number(options.deadline) || Infinity;
    this.startWindows(Number(options.startedAt) || Date.now());
    this.queued = options.queued !== false;
    this.deleted = false;
    this.totalFiles = 0;
    this.hasSeenFiles = false;
    this.latest = null;
    this.collected = new Map();
    this.collectedValues = null;
    this.eligibilityAssessed = false;
    this.lastEligibility = false;
  }

  startWindows(startedAt: number) {
    this.startedAt = startedAt;
    this.graceStartsAt = startedAt + this.activeTimeoutMs;
    this.deadline = Math.min(this.hardDeadline, this.graceStartsAt + this.gracePeriodMs);
  }

  cutoff() {
    return this.hasSeenFiles
      ? this.deadline
      : Math.min(this.deadline, this.startedAt + this.emptyTimeoutMs);
  }

  snapshotCollected() {
    return (this.collectedValues ??= [...this.collected.values()]);
  }

  async stop(alreadyEnded = false) {
    try {
      const deleted = await this.client.deleteSearch(this.searchId, {
        timeoutMs: Math.max(1, Number(this.cleanupTimeoutMs) || 20000),
        ...(alreadyEnded && { alreadyEnded: true }),
      });
      if (deleted) {
        this.deleted = true;
        this.onSearchSettled?.(this.searchId);
      } else {
        logger.warn("slskd", "Could not stop owned search", { searchId: this.searchId });
      }
    } catch (error) {
      logger.warn("slskd", "Could not stop owned search", {
        searchId: this.searchId,
        reason: asAppError(error)?.message,
      });
    }
  }

  // slskd returns a running search's responses only once it ends, so a search
  // cut off by its deadline is stopped and read instead of discarded.
  async collect(cancelled: () => boolean | undefined, signal?: AbortSignal) {
    const latest = this.latest;
    if (!latest || !this.hasSeenFiles || isSearchComplete(latest)) return this.finish(latest);
    const stopped = await this.client.stopSearch(this.searchId, { signal }).catch(() => false);
    const hydrated = stopped
      ? await this.client
          .hydrateCompletedSearch(this.searchId, latest, { signal })
          .catch(() => latest)
      : latest;
    if (cancelled()) {
      await this.stop();
      return { done: true, data: null } as const;
    }
    for (const file of this.client.flattenSearchResults(hydrated)) {
      this.collected.set(`${file.user}\0${file.file}`, file);
    }
    this.collectedValues = null;
    const data = { ...hydrated };
    Object.defineProperty(data, NORMALIZED_SEARCH_RESULTS, { value: this.snapshotCollected() });
    return this.finish(data);
  }

  async finish(data: SlskdSearch | null): Promise<{ done: true; data: SlskdSearch | null }> {
    await this.stop(Boolean(data && isSearchComplete(data)));
    return { done: true, data };
  }

  mergeSearchFiles(data: SlskdSearch) {
    const files = this.client.flattenSearchResults(data);
    let eligibilityChanged = false;
    for (const file of files) {
      const key = `${file.user}\0${file.file}`;
      const previous = this.collected.get(key);
      if (!previous || !searchFilesEqual(file, previous)) {
        this.collected.set(key, file);
        eligibilityChanged = true;
      }
    }
    if (eligibilityChanged) this.collectedValues = null;
    const annotated = { ...data };
    Object.defineProperty(annotated, NORMALIZED_SEARCH_RESULTS, {
      value: this.snapshotCollected(),
    });
    return { data: annotated, fileCount: files.length, eligibilityChanged };
  }

  async finalizeSettledSearch(
    data: SlskdSearch,
    cancelled: () => boolean | undefined,
    shouldCancel: SlskdSearchOptions["shouldCancel"],
    signal: AbortSignal | undefined,
  ): Promise<SlskdSearchPoll> {
    let hydrated = isSearchComplete(data)
      ? await this.client.hydrateCompletedSearch(this.searchId, data, {
          deadline: this.deadline,
          shouldCancel,
          signal,
        })
      : data;
    if (cancelled()) {
      await this.stop();
      return { done: true, data: null };
    }
    if (hydrated !== data) {
      for (const file of this.client.flattenSearchResults(hydrated)) {
        this.collected.set(`${file.user}\0${file.file}`, file);
      }
      this.collectedValues = null;
      hydrated = { ...hydrated };
      Object.defineProperty(hydrated, NORMALIZED_SEARCH_RESULTS, {
        value: this.snapshotCollected(),
      });
    }
    return this.finish(hydrated);
  }

  async fetchPollSearchData(
    cutoff: number,
    cancelled: () => boolean | undefined,
    signal: AbortSignal | undefined,
  ): Promise<{ ok: true; data: SlskdSearch } | { ok: false; result: SlskdSearchPoll }> {
    try {
      const data = await this.client.getSearch(this.searchId, {
        signal: untilDeadline(cutoff, signal),
      });
      if (cancelled()) {
        await this.stop();
        return { ok: false, result: { done: true, data: null } };
      }
      return { ok: true, data };
    } catch (error) {
      if (cancelled()) {
        await this.stop();
        return { ok: false, result: { done: true, data: null } };
      }
      if (Date.now() >= cutoff) {
        if (this.queued) throw searchStillQueuedError();
        return { ok: false, result: await this.collect(cancelled, signal) };
      }
      throw error;
    }
  }

  async evaluateRunningSearch(
    data: SlskdSearch,
    earlyExitWhen: SlskdSearchOptions["earlyExitWhen"],
    cancelled: () => boolean | undefined,
    shouldCancel: SlskdSearchOptions["shouldCancel"],
    signal: AbortSignal | undefined,
  ): Promise<SlskdSearchPoll> {
    const merged = this.mergeSearchFiles(data);
    this.latest = merged.data;
    this.totalFiles = Math.max(this.totalFiles, merged.data.fileCount ?? 0, merged.fileCount);
    this.hasSeenFiles ||= this.totalFiles > 0;
    if (earlyExitWhen && (!this.eligibilityAssessed || merged.eligibilityChanged)) {
      this.lastEligibility = Boolean(await earlyExitWhen(merged.data));
      this.eligibilityAssessed = true;
    }
    if (this.lastEligibility || !isSearchInProgress(merged.data)) {
      return this.finalizeSettledSearch(merged.data, cancelled, shouldCancel, signal);
    }
    const nextCutoff = this.cutoff();
    const now = Date.now();
    if (now >= nextCutoff) return this.collect(cancelled, signal);
    const grace = now >= this.graceStartsAt;
    const delaySeconds = grace
      ? 1
      : calculateSearchPollDelay(now - this.startedAt, this.totalFiles);
    return {
      done: false,
      data: merged.data,
      waitMs: Math.min(delaySeconds * 1000, nextCutoff - now),
    };
  }

  async poll({
    earlyExitWhen,
    shouldCancel,
    signal,
  }: Pick<
    SlskdSearchOptions,
    "earlyExitWhen" | "shouldCancel" | "signal"
  > = {}): Promise<SlskdSearchPoll> {
    const cancelled = () => signal?.aborted || shouldCancel?.();
    try {
      if (cancelled()) {
        await this.stop();
        return { done: true, data: null };
      }
      const cutoff = this.queued || !this.latest ? this.hardDeadline : this.cutoff();
      if (Date.now() >= cutoff) {
        if (this.queued) throw searchStillQueuedError();
        return this.collect(cancelled, signal);
      }
      const fetched = await this.fetchPollSearchData(cutoff, cancelled, signal);
      if (!fetched.ok) return fetched.result;
      // slskd runs a few searches at once and queues the rest. A queued search
      // has not asked anyone yet, so its windows start once it runs.
      const wasQueued = this.queued;
      this.queued = isSearchQueued(fetched.data);
      if (this.queued) {
        if (Date.now() >= this.hardDeadline) throw searchStillQueuedError();
        return {
          done: false,
          data: fetched.data,
          waitMs: Math.min(2000, Math.max(1, this.hardDeadline - Date.now())),
        };
      }
      if (wasQueued) this.startWindows(Date.now());
      return this.evaluateRunningSearch(
        fetched.data,
        earlyExitWhen,
        cancelled,
        shouldCancel,
        signal,
      );
    } catch (error) {
      await this.stop();
      throw error;
    }
  }
}

function formatConnectionMessage(
  soulseekConnected: boolean,
  downloadPathDenied: boolean,
  serverConnected: boolean,
) {
  if (soulseekConnected) {
    return downloadPathDenied
      ? "slskd won't share its download folder with this API key. Give the key the administrator role in slskd."
      : "slskd is connected";
  }
  return serverConnected
    ? "slskd is connected to Soulseek but not logged in. Soulseek downloads wait until it logs in."
    : "slskd is reachable, but it is not connected to Soulseek. Open slskd and connect to the Soulseek server.";
}

function createLoginProbe() {
  return cachedProbe(CONNECTION_CACHE_TTL_MS, async (client) => {
    const endpoint = "/api/v0/application";
    const response = await client.get(endpoint);
    if (response.status !== 200) throw new Error(`slskd returned HTTP ${response.status}`);
    const { server } = readOne(applicationSchema, response.data, { service: "slskd", endpoint });
    return {
      connected: isSoulseekLoggedIn(server),
      serverConnected: server?.isConnected === true,
      serverState: server?.state || "",
    };
  });
}

function createDirectoryProbe() {
  return cachedProbe(DOWNLOAD_DIR_CACHE_TTL_MS, async (client) => {
    const endpoint = "/api/v0/options";
    const response = await client.get(endpoint);
    if (response.status === 401 || response.status === 403)
      return { downloadPath: null, downloadPathDenied: true };
    if (response.status !== 200) throw new Error(`slskd returned HTTP ${response.status}`);
    const options = readOne(optionsSchema, response.data, { service: "slskd", endpoint });
    return {
      downloadPath: options.directories?.downloads?.trim() || null,
      downloadPathDenied: false,
    };
  });
}

function buildSearchRequestBody(id: string, searchText: string, options: SlskdSearchOptions) {
  return {
    id,
    searchText: String(searchText || "").trim(),
    fileLimit: Number(options.fileLimit || DEFAULT_FILE_LIMIT),
    filterResponses: options.filterResponses !== false,
    maximumPeerQueueLength: Number(options.maximumPeerQueueLength || DEFAULT_MAX_PEER_QUEUE),
    minimumPeerUploadSpeed: Number(options.minimumPeerUploadSpeed || DEFAULT_MIN_PEER_SPEED),
    minimumResponseFileCount: Number(options.minimumResponseFileCount || 1),
    responseLimit: Number(options.responseLimit || DEFAULT_RESPONSE_LIMIT),
  };
}

function remainingBeforeDeadline(deadline: number | undefined) {
  return typeof deadline === "number" && Number.isFinite(deadline) && deadline > 0
    ? deadline - Date.now()
    : Infinity;
}

export class SlskdClient {
  declare key: string;
  declare name: string;
  declare _config: SlskdConfig | null;

  constructor(config: SlskdConfig | null = null) {
    this.key = "slskd";
    this.name = "slskd";
    this._config = config;
  }

  updateConfig(config: SlskdConfig | null = null) {
    this._config = config;
  }

  isConfigured() {
    const { url, slskd } = getSettings(this._config);
    return slskd.enabled !== false && !!url;
  }

  private readonly login = createLoginProbe();
  private readonly directory = createDirectoryProbe();

  async testConnection({ force = false } = {}): Promise<SlskdConnectionStatus> {
    const settings = getSettings(this._config);
    if (!settings.url)
      return { ok: false, configured: false, connected: false, message: "slskd URL is required" };
    try {
      const [{ connected, serverConnected, serverState }, { downloadPath, downloadPathDenied }] =
        await Promise.all([this.login.read(settings, force), this.directory.read(settings, force)]);
      return {
        ok: true,
        configured: true,
        connected,
        soulseekConnected: connected,
        serverState,
        downloadPath,
        downloadPathDenied,
        warning: !connected || downloadPathDenied,
        message: formatConnectionMessage(connected, downloadPathDenied, serverConnected),
      };
    } catch (error) {
      return {
        ok: false,
        configured: true,
        connected: false,
        message: asAppError(error)?.message || "Failed to reach slskd",
      };
    }
  }

  async checkSoulseekLogin({ force = false } = {}) {
    try {
      const { connected, serverState } = await this.login.read(getSettings(this._config), force);
      return { ok: true, connected, serverState };
    } catch {
      return { ok: false, connected: false, serverState: "" };
    }
  }

  getStatus() {
    const settings = getSettings(this._config);
    const login = this.login.peek(settings);
    return {
      configured: !!settings.url,
      connected: login?.connected === true,
      downloadPath: this.directory.peek(settings)?.downloadPath ?? null,
      serverState: login?.serverState || null,
    };
  }

  async getDownloadDirectory({ force = false } = {}) {
    try {
      const { downloadPath } = await this.directory.read(getSettings(this._config), force);
      return downloadPath;
    } catch {
      return null;
    }
  }

  async postSearchRequest(
    client: ReturnType<typeof buildClient>,
    id: string,
    body: ReturnType<typeof buildSearchRequestBody>,
    searchTimeoutMs: number,
    options: SlskdSearchOptions,
    signal: AbortSignal,
    creationState: { uncertain: boolean },
  ) {
    const remaining = remainingBeforeDeadline(options.deadline);
    if (remaining < 5000) throw new Error("slskd search deadline expired");
    dbOps.setJSONSetting(SEARCH_STARTED_AT_SETTING, Date.now());
    options.onSearchCreated?.(id);
    creationState.uncertain = true;
    let result;
    try {
      result = await client.post(
        "/api/v0/searches",
        { ...body, searchTimeout: Math.min(searchTimeoutMs, remaining) },
        { timeoutMs: Math.min(60000, remaining), signal },
      );
    } catch (error) {
      options.onSearchCreated?.(id);
      throw error;
    }
    if ([200, 201].includes(result.status)) options.onSearchCreated?.(id);
    else if ([409, 429].includes(result.status)) {
      creationState.uncertain = false;
      options.onSearchSettled?.(id);
    }
    return result;
  }

  async cleanupUncertainSearch(id: string, options: SlskdSearchOptions) {
    options.onSearchCreated?.(id);
    try {
      const deleted = await this.deleteSearch(id, {
        timeoutMs: Math.max(1, Number(options.cleanupTimeoutMs) || 20000),
      });
      if (deleted) options.onSearchSettled?.(id);
    } catch (cleanupError) {
      logger.warn("slskd", "Could not stop owned search after creation failed", {
        searchId: id,
        reason: asAppError(cleanupError)?.message,
      });
    }
  }

  async createSearch(searchText: string, options: SlskdSearchOptions = {}) {
    const control = createSearchCancellation(options.shouldCancel, options.signal);
    const id = String(options.id || randomUUID());
    const client = buildClient(this._config);
    const searchTimeoutMs = Math.max(
      5000,
      Math.floor(Number(options.searchTimeoutMs || DEFAULT_SEARCH_IDLE_TIMEOUT_MS)),
    );
    const body = buildSearchRequestBody(id, searchText, options);
    const lockOptions = { deadline: options.deadline, signal: control.signal };
    const creationState = { uncertain: false };
    try {
      return await withSearchLock(
        "slskd-search-create",
        async () => {
          for (let attempt = 0; attempt <= 3; attempt++) {
            await waitForSearchStartSlot(control.signal);
            const response = await withSearchLock(
              "slskd-api",
              () =>
                this.postSearchRequest(
                  client,
                  id,
                  body,
                  searchTimeoutMs,
                  options,
                  control.signal,
                  creationState,
                ),
              lockOptions,
            );
            if ([200, 201].includes(response.status)) return { id, searchText: body.searchText };
            if (response.status === 429 && attempt < 3) {
              const remaining = remainingBeforeDeadline(options.deadline);
              await waitSearchDelay(Math.min(30000 * 2 ** attempt, remaining), control.signal);
              continue;
            }
            if (response.status === 409) {
              throw soulseekLoggedOutError(
                `search refused (409) ${String(response.data || "")}`.trim(),
              );
            }
            throw new Error(
              `slskd search failed: HTTP ${response.status} ${String(response.data || "")}`,
            );
          }
          throw new Error("slskd search busy after retries");
        },
        lockOptions,
      );
    } catch (error) {
      if (creationState.uncertain) await this.cleanupUncertainSearch(id, options);
      throw error;
    } finally {
      control.dispose();
    }
  }

  async getSearch(searchId: string, options: SlskdRequestOptions = {}): Promise<SlskdSearch> {
    const client = buildClient(this._config);
    const response = await client.get(`/api/v0/searches/${searchId}`, {
      query: { includeResponses: true },
      ...options,
    });
    if (response.status !== 200) {
      throw new Error(`slskd search status failed: HTTP ${response.status}`);
    }
    return readOne(searchSchema, response.data, {
      service: "slskd",
      endpoint: `/api/v0/searches/${searchId}`,
    });
  }

  async getSearchResponses(searchId: string, options: SlskdRequestOptions = {}) {
    const client = buildClient(this._config);
    const endpoint = `/api/v0/searches/${searchId}/responses`;
    const response = await client.get(endpoint, options);
    if (response.status !== 200) return [];
    return readMany(searchResponseSchema, response.data, { service: "slskd", endpoint });
  }

  async hydrateSearchStep(
    searchId: string,
    data: SlskdSearch,
    collected: Map<string, SlskdSearchFile>,
    requestSignal: AbortSignal | undefined,
  ) {
    const [status, payload] = await Promise.allSettled([
      this.getSearch(searchId, { signal: requestSignal }),
      this.getSearchResponses(searchId, { signal: requestSignal }),
    ]);
    const refreshed = status.status === "fulfilled" ? status.value : data;
    for (const file of this.flattenSearchResults(refreshed)) {
      collected.set(`${file.user}\0${file.file}`, file);
    }
    const payloadResponses = payload.status === "fulfilled" ? payload.value : [];
    for (const file of this.flattenSearchResults(payloadResponses)) {
      collected.set(`${file.user}\0${file.file}`, file);
    }
    const nextData = { ...refreshed };
    Object.defineProperty(nextData, NORMALIZED_SEARCH_RESULTS, { value: [...collected.values()] });
    const failed = [status, payload].find((result) => result.status === "rejected");
    const failure: unknown = failed ? failed.reason : null;
    return {
      data: nextData,
      maxResponses: Math.max(refreshed.responses?.length ?? 0, payloadResponses.length),
      failure,
    };
  }

  isHydrationComplete(
    responseCount: number,
    fileCount: number,
    collectedCount: number,
    receivedResponses: number,
    receivedFiles: number,
  ) {
    if (responseCount > 0 && receivedResponses >= responseCount) return true;
    return fileCount > 0 ? receivedFiles >= fileCount : receivedFiles > collectedCount;
  }

  async runHydrationLoop(
    searchId: string,
    initialData: SlskdSearch,
    collected: Map<string, SlskdSearchFile>,
    counts: { responseCount: number; fileCount: number; collectedCount: number },
    options: {
      hydrationDeadline: number;
      shouldCancel: SlskdSearchOptions["shouldCancel"];
      signal: AbortSignal | undefined;
    },
  ) {
    let data = initialData;
    const isStopped = () =>
      Date.now() >= options.hydrationDeadline ||
      Boolean(options.signal?.aborted) ||
      Boolean(options.shouldCancel?.());
    while (!isStopped()) {
      const step = await this.hydrateSearchStep(
        searchId,
        data,
        collected,
        untilDeadline(options.hydrationDeadline, options.signal),
      );
      data = step.data;
      if (
        this.isHydrationComplete(
          counts.responseCount,
          counts.fileCount,
          counts.collectedCount,
          step.maxResponses,
          collected.size,
        )
      ) {
        return { data, completed: true };
      }
      if (isStopped()) break;
      if (step.failure) throw step.failure;
      await waitSearchDelay(Math.min(500, options.hydrationDeadline - Date.now()), options.signal);
    }
    return { data, completed: false };
  }

  hasInitialSearchFiles(
    data: SlskdSearch,
    responseCount: number,
    fileCount: number,
    collectedCount: number,
  ) {
    if (responseCount <= 0 && fileCount <= 0) return true;
    if (collectedCount <= 0) return false;
    const initialResponses = data.responses?.length ?? 0;
    return (
      fileCount <= 0 ||
      collectedCount >= fileCount ||
      (responseCount > 0 && initialResponses >= responseCount)
    );
  }

  async hydrateCompletedSearch(
    searchId: string,
    data: SlskdSearch,
    {
      deadline = Date.now() + 15000,
      shouldCancel,
      signal,
    }: Pick<SlskdSearchOptions, "deadline" | "shouldCancel" | "signal"> = {},
  ) {
    const responseCount = data.responseCount ?? 0;
    const fileCount = data.fileCount ?? 0;
    const initialFiles = this.flattenSearchResults(data);
    const collectedCount = initialFiles.length;
    if (this.hasInitialSearchFiles(data, responseCount, fileCount, collectedCount)) return data;
    const collected = new Map(
      initialFiles.map((file) => [`${file.user}\0${file.file}`, file] as const),
    );
    const hydrationDeadline = Math.min(deadline, Date.now() + 15000);
    const result = await this.runHydrationLoop(
      searchId,
      data,
      collected,
      { responseCount, fileCount, collectedCount },
      { hydrationDeadline, shouldCancel, signal },
    );
    if (result.completed || signal?.aborted || shouldCancel?.()) return result.data;
    logger.info("slskd", "Stopped waiting for the rest of an slskd search's files", {
      searchId,
      responseCount,
      fileCount,
      receivedFileCount: collected.size,
    });
    return result.data;
  }

  monitorSearch(searchId: string, options: SlskdSearchOptions = {}) {
    return new SearchMonitor(this, searchId, options);
  }

  async waitForSearch(
    searchId: string,
    timeoutMs = DEFAULT_SEARCH_TIMEOUT_MS,
    options: SlskdSearchOptions = {},
  ) {
    const { earlyExitWhen, shouldCancel, signal: externalSignal } = options;
    const control = createSearchCancellation(shouldCancel, externalSignal);
    const monitor = this.monitorSearch(searchId, { ...options, timeoutMs });
    try {
      let result = await monitor.poll({ earlyExitWhen, shouldCancel, signal: control.signal });
      while (!result.done) {
        await waitSearchDelay(result.waitMs, control.signal);
        result = await monitor.poll({ earlyExitWhen, shouldCancel, signal: control.signal });
      }
      return result.data;
    } finally {
      control.dispose();
    }
  }

  appendResponseFiles(
    response: SlskdSearchResponse,
    seen: Set<string>,
    results: SlskdSearchFile[],
  ) {
    const user = response.username.trim();
    if (!user) return;
    const slots = response.hasFreeUploadSlot === true ? 1 : 0;
    const speed = response.uploadSpeed ?? 0;
    const queueLength = response.queueLength ?? 0;
    const appendList = (files: SlskdSearchFileRecord[] | undefined, locked: boolean) => {
      if (!files?.length) return;
      for (const file of files) {
        const normalized = normalizeSearchFile(file, user, slots, speed, queueLength, locked);
        if (!normalized.file) continue;
        const key = `${user}\0${normalized.file}`;
        if (seen.has(key)) continue;
        seen.add(key);
        results.push(normalized);
      }
    };
    appendList(response.files, false);
    appendList(response.lockedFiles, true);
  }

  flattenSearchResults(
    searchData:
      | Pick<SlskdSearch, "responses" | typeof NORMALIZED_SEARCH_RESULTS>
      | SlskdSearchResponse[]
      | null
      | undefined,
  ): SlskdSearchFile[] {
    if (!searchData) return [];
    if (!Array.isArray(searchData) && searchData[NORMALIZED_SEARCH_RESULTS]) {
      return searchData[NORMALIZED_SEARCH_RESULTS];
    }
    const results: SlskdSearchFile[] = [];
    const seen = new Set<string>();
    const responses = Array.isArray(searchData) ? searchData : (searchData.responses ?? []);
    for (const response of responses) this.appendResponseFiles(response, seen, results);
    return results;
  }

  async searchQuery(searchText: string, options: SlskdSearchOptions = {}) {
    const timeoutMs =
      Number(options.timeoutMs) > 0
        ? Number(options.timeoutMs)
        : DEFAULT_SEARCH_TIMEOUT_MS + DEFAULT_SEARCH_GRACE_PERIOD_MS;
    const deadline = Number(options.deadline) || Date.now() + timeoutMs;
    const created = await this.createSearch(searchText, { ...options, deadline });
    const completed = await this.waitForSearch(created.id, timeoutMs, { ...options, deadline });
    return this.flattenSearchResults(completed);
  }

  parseEnqueueBatchResponse(
    endpoint: string,
    normalizedUsername: string,
    requestCount: number,
    data: unknown,
  ) {
    const { enqueued: transfers = [], failed = [] } = readOne(enqueueSchema, data, {
      service: "slskd",
      endpoint,
    });
    if (requestCount > 0 && failed.length >= requestCount && transfers.length === 0) {
      throw new Error(`slskd enqueue failed: ${summarizeBatchFailures(failed)}`);
    }
    return { transferId: transfers[0]?.id || null, username: normalizedUsername, transfers };
  }

  async enqueueBatch({
    username,
    files,
  }: {
    username: string;
    files: { filename?: string | null; file?: string | null; size?: number }[];
  }) {
    return withLock("slskd-api", async () => {
      const client = buildClient(this._config);
      const normalizedUsername = String(username || "").trim();
      const requests = (Array.isArray(files) ? files : []).map((file) => ({
        filename: String(file.filename || file.file || "").trim(),
        size: Number(file.size || 0),
      }));
      const endpoint = `/api/v0/transfers/downloads/${encodeURIComponent(normalizedUsername)}`;
      let retryCount = 0;
      let delaySeconds = 30;
      while (retryCount <= 3) {
        const response = await client.post(endpoint, requests);
        if ([200, 201, 207].includes(response.status)) {
          return this.parseEnqueueBatchResponse(
            endpoint,
            normalizedUsername,
            requests.length,
            response.data,
          );
        }
        if (response.status === 429 && retryCount < 3) {
          await new Promise((resolve) => setTimeout(resolve, delaySeconds * 1000));
          retryCount += 1;
          delaySeconds *= 2;
          continue;
        }
        const detail = `HTTP ${response.status} ${String(response.data || "")}`;
        if (/must be connected and logged in/i.test(detail)) {
          throw soulseekLoggedOutError(`enqueue refused (${detail})`);
        }
        throw new Error(`slskd enqueue failed: ${detail}`);
      }
      throw new Error("slskd enqueue busy after retries");
    });
  }

  async getTransfer(username: string | null | undefined, id: string) {
    const client = buildClient(this._config);
    const endpoint = `/api/v0/transfers/downloads/${encodeURIComponent(String(username))}/${id}`;
    const response = await client.get(endpoint);
    if (response.status !== 200) return null;
    return readOne(transferSchema, response.data, { service: "slskd", endpoint });
  }

  async listDownloads() {
    const client = buildClient(this._config);
    const endpoint = "/api/v0/transfers/downloads";
    const response = await client.get(endpoint);
    if (response.status !== 200) throw new Error(`slskd transfers failed: HTTP ${response.status}`);
    return readMany(downloadsSchema, response.data, { service: "slskd", endpoint }).flatMap(
      ({ directories }) => directories.flatMap(({ files }) => files),
    );
  }

  async deleteTransfer(username: string | null | undefined, id: string, { remove = true } = {}) {
    const normalizedUsername = String(username || "").trim();
    const normalizedId = String(id || "").trim();
    if (!normalizedUsername || !normalizedId) return false;
    const client = buildClient(this._config);
    const response = await client.delete(
      `/api/v0/transfers/downloads/${encodeURIComponent(normalizedUsername)}/${encodeURIComponent(normalizedId)}`,
      {
        query: remove ? { remove: true } : undefined,
      },
    );
    return [200, 202, 204, 404].includes(response.status);
  }

  async getEvents(offset = 0, limit = 50, sinceCount = 0) {
    const client = buildClient(this._config);
    const response = await client.get("/api/v0/events", {
      query: { offset, limit },
    });
    if (response.status !== 200) {
      return { events: [], count: 0, totalCount: 0 };
    }
    const source = { service: "slskd", endpoint: "/api/v0/events" };
    const totalCount = Number(response.headers["x-total-count"] || 0);
    // slskd inserts events at the front. Exclude pre-enqueue rows before filtering by type.
    const data =
      Array.isArray(response.data) && sinceCount > 0
        ? response.data.slice(0, Math.max(0, totalCount - sinceCount - offset))
        : response.data;
    const records = readMany(eventSchema, data, source);
    return {
      events: readMany(
        downloadEventSchema,
        records.filter((event) => downloadEventTypes.has(event.type)),
        source,
      ),
      count: Array.isArray(data) ? data.length : 0,
      totalCount,
    };
  }

  async listSearches() {
    const client = buildClient(this._config);
    const response = await client.get("/api/v0/searches");
    if (response.status !== 200) return [];
    return readMany(searchSchema, response.data, {
      service: "slskd",
      endpoint: "/api/v0/searches",
    });
  }

  async stopSearch(searchId: string, options: SlskdRequestOptions = {}) {
    const endpoint = `/api/v0/searches/${encodeURIComponent(searchId)}`;
    const response = await buildClient(this._config).put(endpoint, undefined, {
      signal: untilDeadline(Date.now() + 10000, options.signal),
    });
    return response.status < 400;
  }

  async waitForCancelledSearchDelete(
    client: ReturnType<typeof buildClient>,
    endpoint: string,
    signal: AbortSignal | undefined,
  ) {
    const cancelledAt = Date.now();
    while (!signal?.aborted) {
      const response = await client.get(endpoint, {
        signal,
        query: { includeResponses: false },
      });
      if (response.status === 404) return true;
      if (response.status !== 200) return false;
      const search = readOne(searchSchema, response.data, { service: "slskd", endpoint });
      if (search.endedAt || Date.now() - cancelledAt >= CANCEL_SETTLE_MS) {
        const deleted = await client.delete(endpoint, { signal });
        return [200, 204, 404].includes(deleted.status);
      }
      await waitSearchDelay(250, signal);
    }
    return false;
  }

  async deleteSearch(searchId: string, options: SlskdDeleteSearchOptions = {}) {
    const id = String(searchId || "").trim();
    if (!id) return false;
    const client = buildClient(this._config);
    const endpoint = `/api/v0/searches/${encodeURIComponent(id)}`;
    const signal = untilDeadline(
      Date.now() + Math.max(1, Number(options.timeoutMs) || 20000),
      options.signal,
    );
    try {
      if (options.alreadyEnded) {
        const direct = await client.delete(endpoint, { signal });
        if ([200, 204, 404].includes(direct.status)) return true;
      }
      const cancelled = await client.put(endpoint, undefined, { signal });
      if (cancelled.status === 404) return true;
      if (cancelled.status >= 400) return false;
      return await this.waitForCancelledSearchDelete(client, endpoint, signal);
    } catch (error) {
      if (!signal?.aborted) throw error;
    }
    return false;
  }

  async removeCompletedDownloads() {
    const client = buildClient(this._config);
    const response = await client.delete("/api/v0/transfers/downloads/all/completed");
    return [200, 204, 404].includes(response.status);
  }

  async cleanupAfterRun(
    options: { ownedOnly?: boolean; searchIds?: string[]; transfers?: SlskdTransferRef[] } = {},
  ) {
    if (!this.isConfigured()) {
      return { skipped: true, reason: "not configured" };
    }
    return withLock("slskd-cleanup", async () => {
      const ownedOnly = options.ownedOnly !== false;
      const history =
        ownedOnly && !options.searchIds && !options.transfers ? getSlskdCleanupTargets() : null;
      const searches = ownedOnly
        ? ((history ?? options).searchIds ?? [])
        : (await this.listSearches()).flatMap((search) =>
            !isSearchInProgress(search) && search.id ? [search.id] : [],
          );
      const searchIds = [...new Set(searches.map((id) => id.trim()).filter(Boolean))];
      const transfers: SlskdTransferRef[] = (history ?? options).transfers ?? [];
      const removedSearches = new Set<string>();
      const removedTransfers = new Set<string>();
      await mapWithConcurrency(searchIds, CLEANUP_CONCURRENCY, async (id) => {
        if (await this.deleteSearch(id).catch(() => false)) removedSearches.add(id);
      });
      await mapWithConcurrency(transfers, CLEANUP_CONCURRENCY, async (transfer) => {
        const username = transfer.username?.trim();
        const id = (transfer.transferId || transfer.id)?.trim();
        if (
          username &&
          id &&
          (await this.deleteTransfer(username, id, { remove: true }).catch(() => false))
        ) {
          removedTransfers.add(transferKey(username, id));
        }
      });
      history?.markCleaned(removedSearches, removedTransfers);
      const cleanedSearchIds = searchIds.filter((id) => removedSearches.has(id));
      const transfersRemoved = removedTransfers.size;
      const downloadsRemoved = ownedOnly
        ? transfersRemoved > 0
        : await this.removeCompletedDownloads();
      const result = {
        searchesRemoved: cleanedSearchIds.length,
        transfersRemoved,
        downloadsRemoved,
      };
      if (searchIds.length + transfers.length > 0)
        logger.info("slskd", "Cleaned up slskd after run", { ownedOnly, ...result });
      return { ...result, cleanedSearchIds };
    });
  }
}

export const slskdClient = new SlskdClient();
