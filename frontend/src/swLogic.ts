export type PrecacheManifestEntry = string | { url: string; revision?: string | null };

export const PRECACHE_PREFIX = "aurral-precache-";
export const NAV_CACHE_PREFIX = "aurral-nav-";
export const ASSET_CACHE_NAME = "aurral-assets";
export const ARTWORK_CACHE_NAME = "aurral-artwork";
export const SHELL_CACHE_HEADER = "x-aurral-shell-cache";
export const PROXY_AUTH_HEADER = "x-aurral-proxy-auth";
const MAX_ASSET_ENTRIES = 200;
const MAX_ARTWORK_ENTRIES = 120;

// Other apps can share this origin, so the worker only answers for Aurral's own
// pages. Everything else, including sign-in callbacks, goes to the server.
const SPA_ROOTS = new Set([
  "",
  "activity",
  "album",
  "artist",
  "blocklist",
  "discover",
  "favorites",
  "flows",
  "friends",
  "go",
  "label",
  "library",
  "people",
  "playlists",
  "plugins",
  "search",
  "shows",
  "wrapped",
]);

const ASSET_PATH_PATTERN = /\/assets\/[^/]+\.(?:js|css|woff2)$/;
const ARTWORK_PATH_PATTERN =
  /^\/api\/(?:library\/(?:albums|artists)\/[^/]+\/cover|discover\/playlists\/[^/]+\/[^/]+\/cover|playlists\/artwork\/[^/]+)$/;

const ROUTE_SHELL_PATTERNS: readonly [RegExp, string][] = [
  [/^\/$/, "/"],
  [/^\/library\/playlists\/[^/]+$/, "/library/playlists/_"],
  [/^\/library\/playlists\/?$/, "/library/playlists"],
  [/^\/library(?:\/.*)?$/, "/library"],
  [/^\/flows\/[^/]+$/, "/flows/_"],
  [/^\/flows\/?$/, "/flows"],
  [/^\/album\/[^/]+$/, "/album/_"],
  [/^\/artist\/[^/]+$/, "/artist/_"],
  [/^\/search\/?$/, "/search"],
];

const ENTRY_SCRIPT_PATTERN = /<script\b[^>]*type="module"[^>]*src="([^"]+)"/i;

export type SwNormalizedEntry = {
  url: string;
  revision: string | null;
};

export function normalizeManifest(
  entries: readonly PrecacheManifestEntry[],
  scopeUrl: string,
): SwNormalizedEntry[] {
  const seen = new Set<string>();
  const result: SwNormalizedEntry[] = [];
  for (const entry of entries) {
    const rawUrl = typeof entry === "string" ? entry : entry.url;
    const revision = typeof entry === "string" ? null : (entry.revision ?? null);
    const resolved = new URL(rawUrl, scopeUrl).href;
    if (seen.has(resolved)) continue;
    seen.add(resolved);
    result.push({ url: resolved, revision });
  }
  return result;
}

export function computeShellVersion(entries: readonly SwNormalizedEntry[]): string {
  let hash = 2166136261;
  for (const entry of entries) {
    const token = `${entry.url}|${entry.revision ?? ""}\n`;
    for (let i = 0; i < token.length; i += 1) {
      hash ^= token.charCodeAt(i);
      hash = Math.imul(hash, 16777619);
    }
  }
  return (hash >>> 0).toString(36);
}

export function relativeScopePath(url: URL, scope: URL): string | null {
  if (url.origin !== scope.origin) return null;
  const scopePrefix = scope.pathname.endsWith("/") ? scope.pathname : `${scope.pathname}/`;
  if (url.pathname === scopePrefix.slice(0, -1)) return "/";
  if (!url.pathname.startsWith(scopePrefix)) return null;
  const suffix = url.pathname.slice(scopePrefix.length);
  return `/${suffix}`;
}

export function isCacheableSpaNavigation(url: URL, scope: URL): boolean {
  const relPath = relativeScopePath(url, scope);
  return relPath !== null && SPA_ROOTS.has(relPath.split("/", 2)[1] ?? "");
}

export function navigationShellCacheKey(url: URL, scope: URL): string {
  const relPath = relativeScopePath(url, scope) ?? "/";
  const matched = ROUTE_SHELL_PATTERNS.find(([pattern]) => pattern.test(relPath));
  const keyPath = matched ? matched[1] : "/__default__";
  return new URL(`.__aurral_shell__${keyPath}`, scope).href;
}

export function isAssetPath(url: URL, scope: URL): boolean {
  if (url.origin !== scope.origin) return false;
  return ASSET_PATH_PATTERN.test(url.pathname);
}

export function isVersionedArtworkPath(url: URL, scope: URL): boolean {
  if (!url.searchParams.get("v")) return false;
  const relPath = relativeScopePath(url, scope);
  return relPath !== null && ARTWORK_PATH_PATTERN.test(relPath);
}

export function extractEntryScriptSrc(html: string): string | null {
  return ENTRY_SCRIPT_PATTERN.exec(html)?.[1] ?? null;
}

export function isHtmlResponse(response: Response): boolean {
  return (response.headers.get("content-type") ?? "").toLowerCase().includes("text/html");
}

export function isShellCacheAllowed(response: Response): boolean {
  return (
    response.ok &&
    response.type !== "opaque" &&
    response.type !== "opaqueredirect" &&
    isHtmlResponse(response) &&
    response.headers.get(SHELL_CACHE_HEADER) === "1" &&
    response.headers.get(PROXY_AUTH_HEADER) !== "1"
  );
}

export function isProxyInterceptedResponse(response: Response): boolean {
  return (
    response.type === "opaqueredirect" ||
    response.status === 401 ||
    response.status === 403 ||
    response.headers.get(PROXY_AUTH_HEADER) === "1"
  );
}

export type WaitUntil = (task: Promise<unknown>) => void;

// Storage can be full, evicted or blocked. The cache only saves time, so a
// failure here must never fail the request it was meant to speed up.
async function matchCache(
  cachesApi: CacheStorage,
  cacheName: string,
  key: RequestInfo | URL,
): Promise<Response | undefined> {
  try {
    return await cachesApi.match(key, { cacheName });
  } catch {
    return undefined;
  }
}

async function storeInCache(
  cachesApi: CacheStorage,
  cacheName: string,
  key: RequestInfo | URL,
  response: Response,
  maxEntries?: number,
): Promise<void> {
  try {
    const cache = await cachesApi.open(cacheName);
    await cache.put(key, response);
    if (maxEntries !== undefined) await trimCacheEntries(cache, maxEntries);
  } catch {}
}

export async function clearNavigationCaches(cachesApi: CacheStorage): Promise<void> {
  const keys = await cachesApi.keys();
  await Promise.all(
    keys
      .filter((key) => key.startsWith(NAV_CACHE_PREFIX) || key === ARTWORK_CACHE_NAME)
      .map((key) => cachesApi.delete(key)),
  );
}

export async function cleanupOldCaches(
  cachesApi: CacheStorage,
  keepPrecache: string,
  keepNavCache: string,
  scope: URL,
): Promise<void> {
  const keys = await cachesApi.keys();
  await Promise.all(
    keys
      .filter(
        (key) =>
          key === `workbox-precache-v2-${scope.href}` ||
          (key.startsWith(PRECACHE_PREFIX) && key !== keepPrecache) ||
          (key.startsWith(NAV_CACHE_PREFIX) && key !== keepNavCache),
      )
      .map((key) => cachesApi.delete(key)),
  );
}

async function reuseCachedImmutable(
  cachesApi: CacheStorage,
  url: string,
): Promise<Response | undefined> {
  const keys = await cachesApi.keys();
  for (const key of keys) {
    if (!key.startsWith(PRECACHE_PREFIX) && key !== ASSET_CACHE_NAME) continue;
    const cache = await cachesApi.open(key);
    const hit = await cache.match(url);
    if (hit) return hit;
  }
  return undefined;
}

export async function seedRootNavigationShell(
  cachesApi: CacheStorage,
  navCacheName: string,
  scope: URL,
  fetchFn: typeof fetch,
): Promise<void> {
  try {
    const response = await fetchFn(scope.href, {
      cache: "reload",
      credentials: "same-origin",
      redirect: "manual",
    });
    if (isProxyInterceptedResponse(response)) {
      await clearNavigationCaches(cachesApi);
      return;
    }
    if (!isShellCacheAllowed(response)) return;
    const navCache = await cachesApi.open(navCacheName);
    await navCache.put(navigationShellCacheKey(scope, scope), response);
  } catch {}
}

export async function precacheEntries(
  cachesApi: CacheStorage,
  cacheName: string,
  entries: readonly SwNormalizedEntry[],
  fetchFn: typeof fetch,
): Promise<void> {
  const cache = await cachesApi.open(cacheName);
  await Promise.all(
    entries.map(async (entry) => {
      if (entry.revision === null) {
        const reused = await reuseCachedImmutable(cachesApi, entry.url);
        if (reused) {
          await cache.put(entry.url, reused);
          return;
        }
      }
      const response = await fetchFn(entry.url, { cache: "reload", credentials: "same-origin" });
      if (!response.ok) throw new Error(`Precache failed (${response.status}) for ${entry.url}`);
      await cache.put(entry.url, response);
    }),
  );
}

async function trimCacheEntries(cache: Cache, maxEntries: number): Promise<void> {
  const keys = await cache.keys();
  if (keys.length <= maxEntries) return;
  const excess = keys.slice(0, keys.length - maxEntries);
  await Promise.all(excess.map((key) => cache.delete(key)));
}

export async function handleAssetRequest(
  cachesApi: CacheStorage,
  request: Request,
  fetchFn: typeof fetch,
  waitUntil: WaitUntil,
): Promise<Response> {
  const cached = await matchCache(cachesApi, ASSET_CACHE_NAME, request);
  if (cached) return cached;
  const response = await fetchFn(request);
  // The server answers a chunk it no longer has with the app page.
  if (response.ok && response.type !== "opaque" && !isHtmlResponse(response)) {
    waitUntil(
      storeInCache(cachesApi, ASSET_CACHE_NAME, request, response.clone(), MAX_ASSET_ENTRIES),
    );
  }
  return response;
}

function isCacheableArtworkResponse(response: Response): boolean {
  if (!response.ok || response.type === "opaque" || response.type === "opaqueredirect") {
    return false;
  }
  const cacheControl = (response.headers.get("cache-control") ?? "").toLowerCase();
  const contentType = (response.headers.get("content-type") ?? "").toLowerCase();
  return cacheControl.includes("immutable") && contentType.startsWith("image/");
}

export async function handleArtworkRequest(
  cachesApi: CacheStorage,
  navCacheName: string,
  scope: URL,
  request: Request,
  fetchFn: typeof fetch,
  waitUntil: WaitUntil,
): Promise<Response> {
  const cached = await matchCache(cachesApi, ARTWORK_CACHE_NAME, request);
  if (cached) return cached;
  const response = await fetchFn(request);
  if (!isCacheableArtworkResponse(response)) return response;
  if (await matchCache(cachesApi, navCacheName, navigationShellCacheKey(scope, scope))) {
    waitUntil(
      storeInCache(cachesApi, ARTWORK_CACHE_NAME, request, response.clone(), MAX_ARTWORK_ENTRIES),
    );
  }
  return response;
}

export async function handlePrecacheRequest(
  cachesApi: CacheStorage,
  precacheName: string,
  normalizedUrl: string,
  request: Request,
  fetchFn: typeof fetch,
): Promise<Response> {
  return (await matchCache(cachesApi, precacheName, normalizedUrl)) ?? fetchFn(request);
}

export type NavigationDeps = {
  cachesApi: CacheStorage;
  precacheName: string;
  navCacheName: string;
  scope: URL;
  indexUrl: string;
  fetchFn: typeof fetch;
  onUpdateDetected: () => void;
  onProxyRedirect: () => void;
};

async function matchCachedNavigationShell(
  deps: NavigationDeps,
  shellKey: string,
): Promise<Response | undefined> {
  const exact = await matchCache(deps.cachesApi, deps.navCacheName, shellKey);
  if (exact) return exact;
  const rootKey = navigationShellCacheKey(deps.scope, deps.scope);
  if (!(await matchCache(deps.cachesApi, deps.navCacheName, rootKey))) return undefined;
  return matchCache(deps.cachesApi, deps.precacheName, deps.indexUrl);
}

async function fetchAndStoreNavigation(
  deps: NavigationDeps,
  request: Request,
  shellKey: string,
  waitUntil: WaitUntil,
): Promise<Response> {
  const response = await deps.fetchFn(request);
  if (isProxyInterceptedResponse(response)) {
    waitUntil(clearNavigationCaches(deps.cachesApi).catch(() => {}));
  } else if (isShellCacheAllowed(response)) {
    waitUntil(storeInCache(deps.cachesApi, deps.navCacheName, shellKey, response.clone()));
  }
  return response;
}

async function revalidateNavigationInBackground(
  deps: NavigationDeps,
  requestUrl: string,
  shellKey: string,
  cachedHtmlPromise: Promise<string>,
): Promise<void> {
  try {
    const response = await deps.fetchFn(requestUrl, {
      credentials: "same-origin",
      redirect: "manual",
    });
    if (isProxyInterceptedResponse(response)) {
      await clearNavigationCaches(deps.cachesApi);
      if (
        response.type === "opaqueredirect" ||
        response.status === 401 ||
        response.status === 403
      ) {
        deps.onProxyRedirect();
      }
      return;
    }
    if (!isShellCacheAllowed(response)) {
      if (isHtmlResponse(response)) await clearNavigationCaches(deps.cachesApi);
      return;
    }
    const [cachedHtml, freshHtml] = await Promise.all([cachedHtmlPromise, response.clone().text()]);
    const cachedEntry = extractEntryScriptSrc(cachedHtml);
    const freshEntry = extractEntryScriptSrc(freshHtml);
    if (cachedEntry && freshEntry && cachedEntry !== freshEntry) {
      deps.onUpdateDetected();
      return;
    }
    await storeInCache(deps.cachesApi, deps.navCacheName, shellKey, response);
  } catch {}
}

export async function handleSpaNavigation(
  deps: NavigationDeps,
  request: Request,
  waitUntil: WaitUntil,
): Promise<Response> {
  const url = new URL(request.url);
  const shellKey = navigationShellCacheKey(url, deps.scope);
  const cached = await matchCachedNavigationShell(deps, shellKey);
  if (!cached) {
    return fetchAndStoreNavigation(deps, request, shellKey, waitUntil);
  }
  const cachedHtmlPromise = cached.clone().text();
  waitUntil(revalidateNavigationInBackground(deps, request.url, shellKey, cachedHtmlPromise));
  return cached;
}
