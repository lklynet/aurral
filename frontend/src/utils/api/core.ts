import { mediaAddress } from "../../../../lib/tv.ts";
import { getAppBasePath } from "../basePath.ts";
import { getBrowserCaches, getBrowserStorage, getServiceWorker } from "../browserCapabilities.ts";
import { activeServer, GUEST, HOSTED, updateActiveServer } from "../server.ts";
import {
  clearBootBootstrap,
  clearBootLibraryHome,
  clearBootResponses,
  consumeBootResponse,
} from "../bootPrefetch.ts";
import { clearCachedBootstrap } from "../authBootstrapCache.ts";
import { clearStaleViews } from "../staleViewCache.ts";

const getDefaultApiBaseUrl = () => {
  if (HOSTED) return `${activeServer?.address ?? ""}/api`;
  if (import.meta.env.DEV) return "/api";
  const basePath = getAppBasePath();
  if (basePath === "/") return "/api";
  return `${basePath}/api`;
};

export const API_BASE_URL = import.meta.env.VITE_API_URL || getDefaultApiBaseUrl();
const REQUEST_TIMEOUT_MS = 30000;

interface ApiErrorBody {
  message?: string;
  error?: string | Record<string, unknown>;
  code?: string;
  methods?: unknown;
}

interface ApiErrorResponse {
  status: number;
  statusText: string;
  headers: Headers;
  data: ApiErrorBody | string | null;
}

export type ApiError = Error & { response?: ApiErrorResponse };

export function asApiError(error: unknown): ApiError | undefined {
  return error instanceof Error ? error : undefined;
}

function joinUrl(baseURL: string, url: string) {
  if (!url) return baseURL;
  if (String(url).startsWith("http://") || String(url).startsWith("https://")) return url;
  return `${String(baseURL).replace(/\/+$/, "")}/${String(url).replace(/^\/+/, "")}`;
}

const REAUTH_COOLDOWN_MS = 30000;
const REAUTH_AT_KEY = "aurral:reauth-at";
let reauthStarted = false;

const dropServiceWorker = async () => {
  const sw = getServiceWorker();
  const registrations = sw ? await sw.getRegistrations() : [];
  const cachesApi = getBrowserCaches();
  const cacheKeys = cachesApi ? await cachesApi.keys() : [];
  await Promise.allSettled(registrations.map((registration) => registration.unregister()));
  if (cachesApi) {
    await Promise.allSettled(cacheKeys.map((cacheKey) => cachesApi.delete(cacheKey)));
  }
};

const reauthenticateThroughProxy = () => {
  if (HOSTED || reauthStarted || typeof window === "undefined") return;
  const sessionStorage = getBrowserStorage("session");
  const lastAt = Number(sessionStorage?.getItem(REAUTH_AT_KEY) || 0);
  if (Date.now() - lastAt < REAUTH_COOLDOWN_MS) return;
  reauthStarted = true;
  sessionStorage?.setItem(REAUTH_AT_KEY, String(Date.now()));
  clearAuthStorage();
  void dropServiceWorker().then(() => window.location.reload());
};

async function readBody(res: Response): Promise<unknown> {
  if (!(res.headers.get("content-type") || "").includes("json")) return res.text();
  try {
    return await res.json();
  } catch {
    return null;
  }
}

function handleUnauthorizedResponse(errorData: ApiErrorResponse["data"]) {
  const body = typeof errorData === "object" && errorData ? errorData : undefined;
  const isAurralAuthError =
    body?.error === "Unauthorized" ||
    body?.code === "AUTH_REQUIRED" ||
    body?.code === "SESSION_INVALID";
  if (isAurralAuthError) {
    clearAuthStorage();
    return;
  }
  if (!body?.error || typeof body.error === "object") {
    reauthenticateThroughProxy();
  }
}

async function ensureOk(res: Response, url: string) {
  const isAuthEndpoint = url.includes("/auth/login") || url.includes("/auth/logout");
  if (res.type === "opaqueredirect") {
    if (!isAuthEndpoint) reauthenticateThroughProxy();
    throw new Error("Request was redirected to an authentication provider");
  }
  if (res.ok) return res;

  const data = await readBody(res);
  const error: ApiError = new Error(`Request failed with status code ${res.status}`);
  const errorData: ApiErrorResponse["data"] =
    typeof data === "string" || typeof data === "object" ? data : null;
  error.response = {
    status: res.status,
    statusText: res.statusText,
    headers: res.headers,
    data: errorData,
  };
  if (res.status === 401 && !isAuthEndpoint) handleUnauthorizedResponse(errorData);
  throw error;
}

const awaitWithSignal = <T>(promise: Promise<T>, signal?: AbortSignal | null): Promise<T> => {
  if (!signal) return promise;
  if (signal.aborted) {
    return Promise.reject(
      signal.reason ?? new DOMException("The operation was aborted.", "AbortError"),
    );
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () =>
      reject(signal.reason ?? new DOMException("The operation was aborted.", "AbortError"));
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (err) => {
        signal.removeEventListener("abort", onAbort);
        reject(err);
      },
    );
  });
};

const loadGuestApi =
  import.meta.env.VITE_HOSTED && GUEST ? () => import("../../hosted/guest/api.ts") : null;

export const apiFetchWithin =
  (timeoutMs: number) =>
  async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const url = input instanceof Request ? input.url : String(input);
    if (loadGuestApi) {
      const { guestRequest } = await loadGuestApi();
      init.signal?.throwIfAborted();
      return ensureOk(await awaitWithSignal(guestRequest(url, init), init.signal), url);
    }
    const method = (init.method || (input instanceof Request ? input.method : "GET")).toUpperCase();
    if (method === "GET") {
      const preloaded = consumeBootResponse(url);
      if (preloaded) {
        const res = await awaitWithSignal(preloaded, init.signal);
        if (res) return ensureOk(res, url);
      }
    }
    const headers = new Headers(init.headers);
    const token = getRequestToken();
    if (token) headers.set("Authorization", `Bearer ${token}`);
    const timeout = AbortSignal.timeout(timeoutMs);
    const res = await fetch(input, {
      ...init,
      headers,
      signal: init.signal ? AbortSignal.any([init.signal, timeout]) : timeout,
      redirect: "manual",
    });
    return ensureOk(res, url);
  };

export const apiFetch = apiFetchWithin(REQUEST_TIMEOUT_MS);

const AUTH_TOKEN_KEY = "auth_token";

function readAuthFromStorage(storage: Storage | null | undefined) {
  if (!storage) return { token: "" };
  return { token: storage.getItem(AUTH_TOKEN_KEY) || "" };
}

export const getStoredAuth = () => {
  if (HOSTED) return { token: activeServer?.token ?? "" };
  const localStorage = getBrowserStorage("local");
  const localAuth = readAuthFromStorage(localStorage);
  if (localAuth.token) return localAuth;
  const sessionAuth = readAuthFromStorage(getBrowserStorage("session"));
  if (sessionAuth.token && localStorage) {
    localStorage.setItem(AUTH_TOKEN_KEY, sessionAuth.token);
    return sessionAuth;
  }
  return sessionAuth;
};

export const getRequestToken = () => getStoredAuth().token;

export const setStoredAuth = ({ token = "" }: { token?: string } = {}) => {
  const previous = getStoredAuth().token;
  if (previous !== token) clearCachedBootstrap();
  if (HOSTED) return updateActiveServer({ token });
  const sessionStorage = getBrowserStorage("session");
  const localStorage = getBrowserStorage("local");
  if (!token) {
    sessionStorage?.removeItem(AUTH_TOKEN_KEY);
    localStorage?.removeItem(AUTH_TOKEN_KEY);
    return;
  }
  sessionStorage?.setItem(AUTH_TOKEN_KEY, token);
  localStorage?.setItem(AUTH_TOKEN_KEY, token);
};

export const clearNavShellCaches = () => {
  const cachesApi = getBrowserCaches();
  if (cachesApi) {
    void cachesApi
      .keys()
      .then((keys) =>
        Promise.allSettled(
          keys
            .filter((key) => key.startsWith("aurral-nav-") || key === "aurral-artwork")
            .map((key) => cachesApi.delete(key)),
        ),
      )
      .catch(() => {});
  }
  getServiceWorker()?.controller?.postMessage({ type: "CLEAR_NAV_CACHE" });
};

export const clearAuthStorage = () => {
  clearBootBootstrap();
  clearBootLibraryHome();
  clearBootResponses();
  clearCachedBootstrap();
  clearStaleViews();
  clearNavShellCaches();
  if (HOSTED) return updateActiveServer({ token: "" });
  getBrowserStorage("session")?.removeItem(AUTH_TOKEN_KEY);
  getBrowserStorage("local")?.removeItem(AUTH_TOKEN_KEY);
};

interface CoverCacheValue {
  images?: unknown[];
  image?: unknown;
  imageUrl?: unknown;
  coverUrl?: unknown;
}

const MAX_COVER_CACHE_SIZE = 1000;
const COVER_CACHE_TTL_MS = 30 * 60 * 1000;
const EMPTY_COVER_CACHE_TTL_MS = 60 * 1000;

export function createCoverCache<T extends CoverCacheValue>() {
  const entries = new Map<string, { value: T; expiresAt: number }>();
  const inflight = new Map<string, Promise<T>>();

  const get = (key: string): T | null => {
    const entry = entries.get(key);
    if (!entry) return null;
    if (Date.now() >= entry.expiresAt) {
      entries.delete(key);
      return null;
    }
    return entry.value;
  };

  const set = (key: string, value: T) => {
    if (!key) return;
    const images = Array.isArray(value.images) ? value.images : [];
    const hasArtwork =
      images.length > 0 || Boolean(value.image || value.imageUrl || value.coverUrl);
    const ttlMs = hasArtwork ? COVER_CACHE_TTL_MS : EMPTY_COVER_CACHE_TTL_MS;
    if (entries.has(key)) entries.delete(key);
    entries.set(key, { value, expiresAt: Date.now() + ttlMs });
    if (entries.size > MAX_COVER_CACHE_SIZE) {
      const oldestKey = entries.keys().next().value;
      if (oldestKey !== undefined) entries.delete(oldestKey);
    }
  };

  const fetch = async (
    key: string,
    requestFactory: () => Promise<T>,
    {
      bypassCache = false,
      shouldCache = () => true,
    }: { bypassCache?: boolean; shouldCache?: (value: T) => boolean } = {},
  ): Promise<T> => {
    const refreshKey = `${key}:refresh`;
    if (!bypassCache) {
      const refresh = inflight.get(refreshKey);
      if (refresh) return refresh;
      const cached = get(key);
      if (cached) return cached;
    } else {
      const normal = inflight.get(key);
      if (normal) await normal.catch(() => undefined);
    }

    const inflightKey = bypassCache ? refreshKey : key;
    const existing = inflight.get(inflightKey);
    if (existing) return existing;

    const request = requestFactory()
      .then((response) => {
        if (shouldCache(response)) set(key, response);
        return response;
      })
      .finally(() => {
        inflight.delete(inflightKey);
      });
    inflight.set(inflightKey, request);
    return request;
  };

  return { get, set, fetch };
}

/** Images and audio load from here. Requests go to API_BASE_URL. */
const getMediaBaseUrl = () => {
  const aurralTv = HOSTED ? window.aurralTv : null;
  if (aurralTv && activeServer) {
    return `${mediaAddress(activeServer.address, aurralTv.tunnelPort)}/api`;
  }
  return import.meta.env.VITE_API_URL || getDefaultApiBaseUrl();
};

export const resolveApiPath = (path: string) =>
  joinUrl(getMediaBaseUrl(), String(path || "").replace(/^\/api(?=\/)/, ""));

export const apiPathOf = (url: string) => {
  const [path = ""] = url.split("?");
  const base = getMediaBaseUrl();
  return path.startsWith(`${base}/`) ? path.slice(base.length) : null;
};

export const buildAuthenticatedApiUrl = (path: string, params: Record<string, unknown> = {}) => {
  const normalizedPath = String(path || "").startsWith("/")
    ? String(path || "")
    : `/${String(path || "")}`;
  const query = new URLSearchParams();
  const token = getRequestToken();
  if (token) query.set("token", token);
  Object.entries(params).forEach(([key, value]) => {
    if (value != null && value !== "") query.set(key, String(value));
  });
  const queryString = query.toString();
  return `${getMediaBaseUrl()}${normalizedPath}${
    queryString ? `${normalizedPath.includes("?") ? "&" : "?"}${queryString}` : ""
  }`;
};

export const resolveAuthenticatedApiAssetUrl = (value: string | null | undefined) => {
  const url = String(value || "");
  if (!url.startsWith("/api/")) return url;
  const path = url.slice(4);
  const start = path.indexOf("?");
  if (start < 0) return buildAuthenticatedApiUrl(path);
  const query = path
    .slice(start + 1)
    .split("&")
    .filter((part) => !part.startsWith("token="))
    .join("&");
  return buildAuthenticatedApiUrl(path.slice(0, start) + (query ? `?${query}` : ""));
};
