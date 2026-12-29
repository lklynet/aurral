import {
  NAV_CACHE_PREFIX,
  PRECACHE_PREFIX,
  cleanupOldCaches,
  clearNavigationCaches,
  computeShellVersion,
  handleArtworkRequest,
  handleAssetRequest,
  handlePrecacheRequest,
  handleSpaNavigation,
  isAssetPath,
  isCacheableSpaNavigation,
  isVersionedArtworkPath,
  normalizeManifest,
  precacheEntries,
  seedRootNavigationShell,
  type PrecacheManifestEntry,
} from "./swLogic.ts";

interface SwExtendableEvent extends Event {
  waitUntil(promise: Promise<unknown>): void;
}

interface SwFetchEvent extends SwExtendableEvent {
  readonly request: Request;
  respondWith(response: Response | Promise<Response>): void;
}

interface SwMessageEvent extends SwExtendableEvent {
  readonly data: unknown;
}

interface SwClients {
  claim(): Promise<void>;
  matchAll(options?: {
    type?: "window" | "worker" | "sharedworker" | "all";
    includeUncontrolled?: boolean;
  }): Promise<readonly { postMessage(message: unknown): void }[]>;
}

interface SwRegistration {
  readonly scope: string;
  update(): Promise<void>;
}

declare global {
  interface Window {
    readonly __WB_MANIFEST?: PrecacheManifestEntry[];
    readonly clients?: SwClients;
    readonly registration?: SwRegistration;
    skipWaiting?: () => Promise<void>;
  }
}

const isExtendableEvent = (event: Event): event is SwExtendableEvent =>
  "waitUntil" in event && typeof event.waitUntil === "function";

const isFetchEvent = (event: Event): event is SwFetchEvent =>
  isExtendableEvent(event) &&
  "request" in event &&
  event.request instanceof Request &&
  "respondWith" in event &&
  typeof event.respondWith === "function";

const isMessageEvent = (event: Event): event is SwMessageEvent =>
  isExtendableEvent(event) && "data" in event;

const scopeUrl = new URL(self.registration?.scope ?? self.location.href);
const manifest = normalizeManifest(self.__WB_MANIFEST ?? [], scopeUrl.href);
const shellVersion = computeShellVersion(manifest);
const precacheName = `${PRECACHE_PREFIX}${shellVersion}`;
const navCacheName = `${NAV_CACHE_PREFIX}${shellVersion}`;
const precacheUrls = new Set(manifest.map((entry) => entry.url));
const indexUrl = new URL("index.html", scopeUrl).href;

const swFetch: typeof fetch = (input, init) => self.fetch(input, init);

const skipWaitingNow = () => self.skipWaiting?.() ?? Promise.resolve();
const claimClientsNow = () => self.clients?.claim() ?? Promise.resolve();

const notifyProxyRedirect = () => {
  void self.clients
    ?.matchAll({ type: "window", includeUncontrolled: true })
    .then((windows) => {
      for (const client of windows) client.postMessage({ type: "AURRAL_PROXY_REAUTH" });
    })
    .catch(() => {});
};

self.addEventListener("install", (event) => {
  if (!isExtendableEvent(event)) return;
  event.waitUntil(
    Promise.all([
      precacheEntries(self.caches, precacheName, manifest, swFetch),
      seedRootNavigationShell(self.caches, navCacheName, scopeUrl, swFetch),
    ]).then(() => skipWaitingNow()),
  );
});

self.addEventListener("activate", (event) => {
  if (!isExtendableEvent(event)) return;
  event.waitUntil(
    cleanupOldCaches(self.caches, precacheName, navCacheName, scopeUrl).then(() =>
      claimClientsNow(),
    ),
  );
});

self.addEventListener("message", (event) => {
  if (!isMessageEvent(event)) return;
  const data: unknown = event.data;
  if (!data || typeof data !== "object") return;
  const type: unknown = Reflect.get(data, "type");
  if (type === "SKIP_WAITING") {
    event.waitUntil(skipWaitingNow());
  } else if (type === "CLEAR_NAV_CACHE") {
    event.waitUntil(clearNavigationCaches(self.caches));
  }
});

self.addEventListener("fetch", (event) => {
  if (!isFetchEvent(event)) return;
  const { request } = event;
  const waitUntil = (task: Promise<unknown>) => event.waitUntil(task);
  if (request.method !== "GET") return;
  const url = new URL(request.url);
  if (url.origin !== scopeUrl.origin) return;

  if (request.mode === "navigate") {
    if (!isCacheableSpaNavigation(url, scopeUrl)) return;
    event.respondWith(
      handleSpaNavigation(
        {
          cachesApi: self.caches,
          precacheName,
          navCacheName,
          scope: scopeUrl,
          indexUrl,
          fetchFn: swFetch,
          onUpdateDetected: () => {
            void self.registration?.update().catch(() => {});
          },
          onProxyRedirect: notifyProxyRedirect,
        },
        request,
        waitUntil,
      ),
    );
    return;
  }

  const normalizedUrl = url.href;
  if (precacheUrls.has(normalizedUrl)) {
    event.respondWith(
      handlePrecacheRequest(self.caches, precacheName, normalizedUrl, request, swFetch),
    );
    return;
  }

  if (isAssetPath(url, scopeUrl)) {
    event.respondWith(handleAssetRequest(self.caches, request, swFetch, waitUntil));
    return;
  }

  if (isVersionedArtworkPath(url, scopeUrl)) {
    event.respondWith(
      handleArtworkRequest(self.caches, navCacheName, scopeUrl, request, swFetch, waitUntil),
    );
  }
});
