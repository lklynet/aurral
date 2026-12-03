import { getAppBasePath } from "../basePath.ts";
import { activeServer, HOSTED, updateActiveServer } from "../server.ts";
import {
  clearBootBootstrap,
  clearBootDiscoverHome,
  clearBootLibraryHome,
  clearBootResponses,
  consumeBootResponse,
} from "../bootPrefetch.ts";

const getDefaultApiBaseUrl = () => {
  if (HOSTED) return `${activeServer?.address ?? ""}/api`;
  if (import.meta.env.DEV) return "/api";
  const basePath = getAppBasePath();
  if (basePath === "/") return "/api";
  return `${basePath}/api`;
};

export const API_BASE_URL = import.meta.env.VITE_API_URL || getDefaultApiBaseUrl();
const REQUEST_TIMEOUT_MS = 30000;

export interface ApiErrorBody {
  message?: string;
  error?: string | Record<string, unknown>;
  code?: string;
}

export interface ApiErrorResponse {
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
  const registrations = (await globalThis?.navigator?.serviceWorker?.getRegistrations?.()) || [];
  const cacheKeys = (await globalThis?.caches?.keys?.()) || [];
  await Promise.allSettled(registrations.map((registration) => registration.unregister()));
  await Promise.allSettled(cacheKeys.map((cacheKey) => globalThis.caches.delete(cacheKey)));
};

const reauthenticateThroughProxy = () => {
  if (HOSTED || reauthStarted || typeof window === "undefined") return;
  const lastAt = Number(globalThis?.sessionStorage?.getItem(REAUTH_AT_KEY) || 0);
  if (Date.now() - lastAt < REAUTH_COOLDOWN_MS) return;
  reauthStarted = true;
  globalThis?.sessionStorage?.setItem(REAUTH_AT_KEY, String(Date.now()));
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
  if (res.status === 401 && !isAuthEndpoint) {
    const body = typeof errorData === "object" && errorData ? errorData : undefined;
    const isAurralAuthError =
      body?.error === "Unauthorized" ||
      body?.code === "AUTH_REQUIRED" ||
      body?.code === "SESSION_INVALID";
    if (isAurralAuthError) {
      clearAuthStorage();
    } else if (body?.error && typeof body.error === "object") {
      reauthenticateThroughProxy();
    } else if (!body?.error) {
      reauthenticateThroughProxy();
    }
  }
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

export const apiFetchWithin =
  (timeoutMs: number) =>
  async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const url = input instanceof Request ? input.url : String(input);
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
  const localAuth = readAuthFromStorage(globalThis?.localStorage);
  if (localAuth.token) return localAuth;
  const sessionAuth = readAuthFromStorage(globalThis?.sessionStorage);
  if (sessionAuth.token && globalThis?.localStorage) {
    globalThis.localStorage.setItem(AUTH_TOKEN_KEY, sessionAuth.token);
    return sessionAuth;
  }
  return sessionAuth;
};

export const getRequestToken = () => getStoredAuth().token;

export const setStoredAuth = ({ token = "" }: { token?: string } = {}) => {
  if (HOSTED) return updateActiveServer({ token });
  if (!token) {
    globalThis?.sessionStorage?.removeItem(AUTH_TOKEN_KEY);
    globalThis?.localStorage?.removeItem(AUTH_TOKEN_KEY);
    return;
  }
  globalThis?.sessionStorage?.setItem(AUTH_TOKEN_KEY, token);
  globalThis?.localStorage?.setItem(AUTH_TOKEN_KEY, token);
};

export const clearAuthStorage = () => {
  clearBootBootstrap();
  clearBootLibraryHome();
  clearBootDiscoverHome();
  clearBootResponses();
  if (HOSTED) return updateActiveServer({ token: "" });
  globalThis?.sessionStorage?.removeItem(AUTH_TOKEN_KEY);
  globalThis?.localStorage?.removeItem(AUTH_TOKEN_KEY);
};

export interface CoverCacheValue {
  images?: unknown[];
  image?: unknown;
  imageUrl?: unknown;
  coverUrl?: unknown;
}

export const coverResponseCache = new Map<string, { value: CoverCacheValue; expiresAt: number }>();
export const coverInflightRequests = new Map<string, Promise<unknown>>();
const MAX_COVER_CACHE_SIZE = 1000;
const COVER_CACHE_TTL_MS = 30 * 60 * 1000;
const EMPTY_COVER_CACHE_TTL_MS = 60 * 1000;
export const setCoverCacheEntry = (key: string, value: CoverCacheValue) => {
  if (!key) return;
  const images = Array.isArray(value?.images) ? value.images : [];
  const hasArtwork =
    images.length > 0 || Boolean(value?.image || value?.imageUrl || value?.coverUrl);
  const ttlMs = hasArtwork ? COVER_CACHE_TTL_MS : EMPTY_COVER_CACHE_TTL_MS;
  if (coverResponseCache.has(key)) coverResponseCache.delete(key);
  coverResponseCache.set(key, { value, expiresAt: Date.now() + ttlMs });
  if (coverResponseCache.size > MAX_COVER_CACHE_SIZE) {
    const oldestKey = coverResponseCache.keys().next().value;
    if (oldestKey !== undefined) coverResponseCache.delete(oldestKey);
  }
};

export const getCoverCacheEntry = <T extends CoverCacheValue>(key: string): T | null => {
  const entry = coverResponseCache.get(key);
  if (!entry) return null;
  if (Date.now() >= Number(entry.expiresAt || 0)) {
    coverResponseCache.delete(key);
    return null;
  }
  return entry.value as T;
};

export const fetchInflightOnce = async <T>(
  store: Map<string, Promise<unknown>>,
  key: string,
  requestFactory: () => Promise<T>,
): Promise<T> => {
  if (store.has(key)) return store.get(key) as Promise<T>;
  const request = requestFactory().finally(() => store.delete(key));
  store.set(key, request);
  return request;
};

export const fetchCoverWithMemo = async <T extends CoverCacheValue>(
  key: string,
  requestFactory: () => Promise<T>,
  { bypassCache = false }: { bypassCache?: boolean } = {},
): Promise<T> => {
  const refreshKey = `${key}:refresh`;
  if (!bypassCache) {
    const refresh = coverInflightRequests.get(refreshKey);
    if (refresh) return refresh as Promise<T>;
    const cached = getCoverCacheEntry<T>(key);
    if (cached) return cached;
  } else {
    const normal = coverInflightRequests.get(key);
    if (normal) await normal.catch(() => undefined);
  }

  return fetchInflightOnce(coverInflightRequests, bypassCache ? refreshKey : key, () =>
    requestFactory().then((response) => {
      setCoverCacheEntry(key, response);
      return response;
    }),
  );
};

const getApiBaseUrl = () => import.meta.env.VITE_API_URL || getDefaultApiBaseUrl();

export const resolveApiPath = (path: string) =>
  joinUrl(getApiBaseUrl(), String(path || "").replace(/^\/api(?=\/)/, ""));

export const apiPathOf = (url: string) => {
  const [path = ""] = url.split("?");
  const base = getApiBaseUrl();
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
  return `${getApiBaseUrl()}${normalizedPath}${
    queryString ? `${normalizedPath.includes("?") ? "&" : "?"}${queryString}` : ""
  }`;
};

export const resolveAuthenticatedApiAssetUrl = (value: string | null | undefined) => {
  const url = String(value || "");
  return url.startsWith("/api/") ? buildAuthenticatedApiUrl(url.replace(/^\/api/, "")) : url;
};
