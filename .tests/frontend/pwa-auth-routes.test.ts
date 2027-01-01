import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "vite-plus/test";
import { build } from "vite-plus";
import {
  ARTWORK_CACHE_NAME,
  ASSET_CACHE_NAME,
  NAV_CACHE_PREFIX,
  PRECACHE_PREFIX,
  PROXY_AUTH_HEADER,
  SHELL_CACHE_HEADER,
  cleanupOldCaches,
  clearNavigationCaches,
  computeShellVersion,
  handleArtworkRequest,
  handleAssetRequest,
  handleSpaNavigation,
  isCacheableSpaNavigation,
  isVersionedArtworkPath,
  navigationShellCacheKey,
  normalizeManifest,
  seedRootNavigationShell,
  type NavigationDeps,
} from "../../frontend/src/swLogic.ts";

class MemoryCache {
  private readonly entries = new Map<string, Response>();

  private keyOf(request: RequestInfo | URL): string {
    if (typeof request === "string") return request;
    if (request instanceof URL) return request.href;
    return request.url;
  }

  async match(request: RequestInfo | URL): Promise<Response | undefined> {
    const found = this.entries.get(this.keyOf(request));
    return found ? found.clone() : undefined;
  }

  async put(request: RequestInfo | URL, response: Response): Promise<void> {
    this.entries.set(this.keyOf(request), response.clone());
  }

  async delete(request: RequestInfo | URL): Promise<boolean> {
    return this.entries.delete(this.keyOf(request));
  }

  async keys(): Promise<readonly Request[]> {
    return Array.from(this.entries.keys(), (url) => new Request(url));
  }
}

class MemoryCacheStorage {
  readonly stores = new Map<string, MemoryCache>();

  async open(name: string): Promise<Cache> {
    let store = this.stores.get(name);
    if (!store) {
      store = new MemoryCache();
      this.stores.set(name, store);
    }
    return store as unknown as Cache;
  }

  async match(
    request: RequestInfo | URL,
    { cacheName }: { cacheName: string },
  ): Promise<Response | undefined> {
    return this.stores.get(cacheName)?.match(request);
  }

  async keys(): Promise<string[]> {
    return Array.from(this.stores.keys());
  }

  async delete(name: string): Promise<boolean> {
    return this.stores.delete(name);
  }
}

function asCacheStorage(storage: MemoryCacheStorage): CacheStorage {
  return storage as unknown as CacheStorage;
}

function htmlResponse(html: string, headers: Record<string, string> = {}, status = 200): Response {
  return new Response(html, {
    status,
    headers: { "content-type": "text/html; charset=utf-8", ...headers },
  });
}

const quotaExceeded = async () => {
  throw new DOMException("Storage is full", "QuotaExceededError");
};

function collectTasks() {
  const tasks: Promise<unknown>[] = [];
  return {
    waitUntil: (task: Promise<unknown>) => {
      tasks.push(task);
    },
    settled: () => Promise.all(tasks),
  };
}

function createDeps(
  storage: MemoryCacheStorage,
  fetchFn: typeof fetch,
  overrides: Partial<NavigationDeps> = {},
): NavigationDeps {
  const scope = new URL("https://music.example/");
  return {
    cachesApi: asCacheStorage(storage),
    precacheName: `${PRECACHE_PREFIX}v1`,
    navCacheName: `${NAV_CACHE_PREFIX}v1`,
    scope,
    indexUrl: "https://music.example/index.html",
    fetchFn,
    onUpdateDetected: () => {},
    onProxyRedirect: () => {},
    ...overrides,
  };
}

test("the built service worker avoids unconditional Workbox NavigationRoute and enforces opt-in shell caching", async (t: import("vite-plus/test").TestContext) => {
  const workDir = await mkdtemp(join(tmpdir(), "aurral-sw-"));
  t.onTestFinished(() => rm(workDir, { recursive: true, force: true }));
  const entry = join(workDir, "entry.js");
  const outDir = join(workDir, "dist");
  await writeFile(entry, "export {};\n");

  await build({
    root: "frontend",
    logLevel: "silent",
    build: { outDir, emptyOutDir: true, rollupOptions: { input: entry } },
  });
  const serviceWorker = await readFile(join(outDir, "sw.js"), "utf8");

  assert.doesNotMatch(serviceWorker, /NavigationRoute/);
  assert.doesNotMatch(serviceWorker, /createHandlerBoundToURL/);
  assert.match(serviceWorker, /theme\.js/);
  assert.match(serviceWorker, /x-aurral-shell-cache/);
  assert.match(serviceWorker, /x-aurral-proxy-auth/);
});

test("isCacheableSpaNavigation allows SPA routes including dotted usernames and excludes auth/API/static routes", () => {
  const scope = new URL("https://music.example/");
  for (const path of ["/", "/library", "/library/albums", "/album/42", "/people/john.doe"]) {
    assert.equal(isCacheableSpaNavigation(new URL(path, scope), scope), true, path);
  }
  for (const path of [
    "/api/health/bootstrap",
    "/sso/callback",
    "/rest/ping",
    "/ws",
    "/oauth.html",
    "/share/abc",
    "/outpost.goauthentik.io/start",
    "/theme.js",
    "/assets/index-abc.js",
  ]) {
    assert.equal(isCacheableSpaNavigation(new URL(path, scope), scope), false, path);
  }
});

test("isCacheableSpaNavigation leaves other apps on the same origin alone", () => {
  const scope = new URL("https://home.example/");
  for (const path of [
    "/sonarr/",
    "/oauth2/sign_out",
    "/oauth2/callback",
    "/authelia/",
    "/cdn-cgi/access/logout",
    "/logout",
    "/library-manager/",
  ]) {
    assert.equal(isCacheableSpaNavigation(new URL(path, scope), scope), false, path);
  }

  const subpath = new URL("https://home.example/aurral/");
  assert.equal(isCacheableSpaNavigation(new URL("/aurral/library", subpath), subpath), true);
  assert.equal(isCacheableSpaNavigation(new URL("/library", subpath), subpath), false);
});

test("every app route opens from the cached shell unless it must reach the server", async () => {
  const app = await readFile(new URL("../../frontend/src/App.tsx", import.meta.url), "utf8");
  const networkOnly = new Set(["/sso", "/share", "/welcome", "/pair"]);
  const roots = new Set(
    Array.from(app.matchAll(/\bpath="(\/[^/":]*)/g), (match) => match[1] ?? "").filter(
      (root) => !networkOnly.has(root),
    ),
  );
  assert.ok(roots.size > 10);
  const scope = new URL("https://music.example/");
  for (const root of roots) {
    assert.equal(isCacheableSpaNavigation(new URL(root, scope), scope), true, root);
  }
});

test("full or broken cache storage falls back to the network", async () => {
  const scope = new URL("https://music.example/");
  const shell = () => htmlResponse("shell", { [SHELL_CACHE_HEADER]: "1" });
  const full = new MemoryCacheStorage();
  const fullCache = new MemoryCache();
  fullCache.put = quotaExceeded;
  full.open = async () => fullCache as unknown as Cache;
  const broken = new MemoryCacheStorage();
  broken.open = quotaExceeded;
  broken.match = quotaExceeded;

  for (const storage of [full, broken]) {
    const api = asCacheStorage(storage);
    const { waitUntil, settled } = collectTasks();
    const page = await handleSpaNavigation(
      createDeps(storage, async () => shell()),
      new Request(scope),
      waitUntil,
    );
    assert.equal(await page.text(), "shell");

    const chunk = await handleAssetRequest(
      api,
      new Request("https://music.example/assets/a.js"),
      async () => new Response("chunk"),
      waitUntil,
    );
    assert.equal(await chunk.text(), "chunk");

    const cover = await handleArtworkRequest(
      api,
      `${NAV_CACHE_PREFIX}v1`,
      scope,
      new Request("https://music.example/api/library/albums/1/cover?v=1"),
      async () =>
        new Response("cover", {
          headers: { "content-type": "image/webp", "cache-control": "immutable" },
        }),
      waitUntil,
    );
    assert.equal(await cover.text(), "cover");
    await settled();
  }
});

test("a missing chunk answered with the app page is never cached as an asset", async () => {
  const storage = new MemoryCacheStorage();
  const request = new Request("https://music.example/assets/Gone-abc123.js");
  const { waitUntil, settled } = collectTasks();
  await handleAssetRequest(
    asCacheStorage(storage),
    request,
    async () => htmlResponse("shell"),
    waitUntil,
  );
  await settled();
  assert.equal(await storage.match(request, { cacheName: ASSET_CACHE_NAME }), undefined);

  await handleAssetRequest(
    asCacheStorage(storage),
    request,
    async () => new Response("chunk"),
    waitUntil,
  );
  await settled();
  const cached = await storage.match(request, { cacheName: ASSET_CACHE_NAME });
  assert.equal(await cached?.text(), "chunk");
});

test("navigationShellCacheKey collapses parameterized routes to matching server preload buckets", () => {
  const scope = new URL("https://music.example/");
  assert.equal(
    navigationShellCacheKey(new URL("/album/1", scope), scope),
    navigationShellCacheKey(new URL("/album/999", scope), scope),
  );
  assert.equal(
    navigationShellCacheKey(new URL("/library/albums", scope), scope),
    navigationShellCacheKey(new URL("/library/tracks", scope), scope),
  );
  assert.notEqual(
    navigationShellCacheKey(new URL("/", scope), scope),
    navigationShellCacheKey(new URL("/library/albums", scope), scope),
  );
});

test("handleSpaNavigation caches opt-in SPA shells and serves cached shell immediately while revalidating", async () => {
  const storage = new MemoryCacheStorage();
  const shellV1 = '<!doctype html><script type="module" src="/assets/index-aaa.js"></script>';
  let networkCalls = 0;
  const fetchFn: typeof fetch = async () => {
    networkCalls += 1;
    return htmlResponse(shellV1, { [SHELL_CACHE_HEADER]: "1" });
  };
  const deps = createDeps(storage, fetchFn);
  const bgTasks: Promise<unknown>[] = [];

  await seedRootNavigationShell(deps.cachesApi, deps.navCacheName, deps.scope, fetchFn);
  assert.equal(networkCalls, 1);

  const response = await handleSpaNavigation(deps, new Request("https://music.example/"), (p) => {
    bgTasks.push(p);
  });
  assert.equal(await response.text(), shellV1);
  assert.equal(bgTasks.length, 1);
  await Promise.all(bgTasks);
  assert.equal(networkCalls, 2);
});

test("proxy-auth servers never cache SPA navigations and purge any existing nav shell cache", async () => {
  const storage = new MemoryCacheStorage();
  const proxyHtml = '<!doctype html><script type="module" src="/assets/index-aaa.js"></script>';
  let calls = 0;
  const fetchFn: typeof fetch = async () => {
    calls += 1;
    return htmlResponse(proxyHtml, { [PROXY_AUTH_HEADER]: "1", "cache-control": "no-store" });
  };
  const deps = createDeps(storage, fetchFn);

  await seedRootNavigationShell(deps.cachesApi, deps.navCacheName, deps.scope, fetchFn);
  assert.equal(storage.stores.has(deps.navCacheName), false);

  const res = await handleSpaNavigation(deps, new Request("https://music.example/"), () => {});
  assert.equal(res.status, 200);
  assert.equal(calls, 2);
  assert.equal(storage.stores.has(deps.navCacheName), false);
});

test("external proxy redirect or 401 during background revalidation purges nav cache and notifies clients", async () => {
  const storage = new MemoryCacheStorage();
  const shell = '<!doctype html><script type="module" src="/assets/index-aaa.js"></script>';
  let redirectNotified = 0;
  let phase: "normal" | "redirect" = "normal";
  const fetchFn: typeof fetch = async () => {
    if (phase === "normal") return htmlResponse(shell, { [SHELL_CACHE_HEADER]: "1" });
    return new Response(null, { status: 401 });
  };
  const deps = createDeps(storage, fetchFn, {
    onProxyRedirect: () => {
      redirectNotified += 1;
    },
  });

  await seedRootNavigationShell(deps.cachesApi, deps.navCacheName, deps.scope, fetchFn);
  assert.equal(storage.stores.has(deps.navCacheName), true);

  phase = "redirect";
  const bgTasks: Promise<unknown>[] = [];
  await handleSpaNavigation(deps, new Request("https://music.example/"), (p) => {
    bgTasks.push(p);
  });
  await Promise.all(bgTasks);

  assert.equal(redirectNotified, 1);
  assert.equal(storage.stores.has(deps.navCacheName), false);
});

test("server upgrade during background revalidation triggers update without polluting current nav cache", async () => {
  const storage = new MemoryCacheStorage();
  const oldHtml = '<!doctype html><script type="module" src="/assets/index-old.js"></script>';
  const newHtml = '<!doctype html><script type="module" src="/assets/index-new.js"></script>';
  let updates = 0;
  let upgraded = false;
  const fetchFn: typeof fetch = async () =>
    htmlResponse(upgraded ? newHtml : oldHtml, { [SHELL_CACHE_HEADER]: "1" });
  const deps = createDeps(storage, fetchFn, {
    onUpdateDetected: () => {
      updates += 1;
    },
  });

  await seedRootNavigationShell(deps.cachesApi, deps.navCacheName, deps.scope, fetchFn);
  upgraded = true;
  const bgTasks: Promise<unknown>[] = [];
  await handleSpaNavigation(deps, new Request("https://music.example/"), (p) => {
    bgTasks.push(p);
  });
  await Promise.all(bgTasks);

  assert.equal(updates, 1);
  const cachedAfter = await (
    await storage.open(deps.navCacheName)
  ).match(navigationShellCacheKey(deps.scope, deps.scope));
  assert.equal(await cachedAfter?.text(), oldHtml);
});

test("cleanupOldCaches and clearNavigationCaches remove only stale versioned caches", async () => {
  const storage = new MemoryCacheStorage();
  const api = asCacheStorage(storage);
  const entries = normalizeManifest(
    [
      { url: "index.html", revision: "rev1" },
      { url: "theme.js", revision: "rev2" },
    ],
    "https://music.example/",
  );
  const version = computeShellVersion(entries);
  const activePrecache = `${PRECACHE_PREFIX}${version}`;
  const activeNav = `${NAV_CACHE_PREFIX}${version}`;

  await api.open(activePrecache);
  await api.open(activeNav);
  await api.open(`${PRECACHE_PREFIX}stale`);
  await api.open(`${NAV_CACHE_PREFIX}stale`);
  await api.open(ASSET_CACHE_NAME);
  const otherApp = "workbox-precache-v2-https://music.example/other/";
  await api.open("workbox-precache-v2-https://music.example/");
  await api.open(otherApp);

  await cleanupOldCaches(api, activePrecache, activeNav, new URL("https://music.example/"));
  assert.deepEqual(
    (await api.keys()).sort(),
    [ASSET_CACHE_NAME, activeNav, activePrecache, otherApp].sort(),
  );

  await clearNavigationCaches(api);
  assert.deepEqual((await api.keys()).sort(), [ASSET_CACHE_NAME, activePrecache, otherApp].sort());
});

test("versioned immutable artwork caches only when shell caching is active and clears with navigation caches", async () => {
  const scope = new URL("https://music.example/");
  assert.equal(
    isVersionedArtworkPath(new URL("/api/library/albums/1/cover?v=abc&w=256", scope), scope),
    true,
  );
  assert.equal(
    isVersionedArtworkPath(new URL("/api/discover/playlists/mix/daily/cover?v=xyz", scope), scope),
    true,
  );
  assert.equal(
    isVersionedArtworkPath(new URL("/api/playlists/artwork/pl-1?v=123:0", scope), scope),
    true,
  );
  assert.equal(isVersionedArtworkPath(new URL("/api/playlists/artwork/pl-1", scope), scope), false);
  assert.equal(
    isVersionedArtworkPath(new URL("/api/library/albums/1/cover?w=256", scope), scope),
    false,
  );
  assert.equal(isVersionedArtworkPath(new URL("/api/health/bootstrap?v=1", scope), scope), false);

  const storage = new MemoryCacheStorage();
  const api = asCacheStorage(storage);
  const navCacheName = `${NAV_CACHE_PREFIX}v1`;
  const { waitUntil, settled } = collectTasks();
  let fetches = 0;
  const fetchFn: typeof fetch = async (input) => {
    fetches += 1;
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (url === scope.href) {
      return htmlResponse("<!doctype html>", { [SHELL_CACHE_HEADER]: "1" });
    }
    return new Response("webp-bytes", {
      status: 200,
      headers: {
        "content-type": "image/webp",
        "cache-control": "private, max-age=31536000, immutable",
      },
    });
  };

  const req = new Request("https://music.example/api/library/albums/1/cover?v=abc&w=256&token=t1");
  // Without nav cache (proxy auth mode), artwork is NOT cached
  await handleArtworkRequest(api, navCacheName, scope, req, fetchFn, waitUntil);
  assert.equal(fetches, 1);
  assert.equal(await (await storage.open(ARTWORK_CACHE_NAME)).match(req), undefined);

  // Seed normal shell cache -> artwork caches on first miss and serves from cache on hit
  await seedRootNavigationShell(api, navCacheName, scope, fetchFn);
  const first = await handleArtworkRequest(api, navCacheName, scope, req, fetchFn, waitUntil);
  assert.equal(await first.text(), "webp-bytes");
  await settled();
  assert.equal(fetches, 3);

  const second = await handleArtworkRequest(api, navCacheName, scope, req, fetchFn, waitUntil);
  assert.equal(await second.text(), "webp-bytes");
  assert.equal(fetches, 3);

  // Logout / proxy redirect clears BOTH nav cache and artwork cache
  await clearNavigationCaches(api);
  assert.equal(storage.stores.has(ARTWORK_CACHE_NAME), false);
  assert.equal(storage.stores.has(navCacheName), false);
});
