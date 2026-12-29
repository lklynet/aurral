import { GUEST, HOSTED } from "./utils/server.ts";
import React from "react";
import ReactDOM from "react-dom/client";
import App from "./App.tsx";
import "@fontsource-variable/plus-jakarta-sans";
import "@fontsource-variable/archivo";
import "./index.css";
import { reportClientError, startErrorReporting } from "./utils/errorReporting.ts";
import { getBootstrapStatus } from "./utils/appHealth.ts";
import { getAppRoutePath } from "./utils/basePath.ts";
import { getBrowserStorage } from "./utils/browserCapabilities.ts";
import { prefetchRoute, prefetchRouteModule } from "./navigation/routePrefetch.ts";
import { getBootBootstrapPromise, peekBootBootstrap } from "./utils/bootPrefetch.ts";
import { readCachedBootstrap } from "./utils/authBootstrapCache.ts";
import { getStoredAuth } from "./utils/api/core.ts";

const UPDATE_RELOAD_AT_KEY = "aurral:update-reload-at";
const UPDATE_RELOAD_COOLDOWN_MS = 30000;
const CACHED_ROUTE_WAIT_MS = 80;
const COLD_BOOT_WAIT_MS = 40;

const prefetchCurrentRoute = async () => {
  const routePath = getAppRoutePath();
  prefetchRouteModule(routePath);
  if (GUEST) return;
  const bootstrap = await getBootstrapStatus();
  if (bootstrap.onboardingRequired || (bootstrap.authRequired && !bootstrap.user)) return;
  const { user } = bootstrap;
  await prefetchRoute(routePath, {
    userId: user?.id ?? null,
    canAccessPlaylists: user?.role === "admin" || Boolean(user?.permissions.accessPlaylists),
  });
};

const waitBriefly = (promises: (Promise<unknown> | null)[], maxWaitMs: number) => {
  const active = promises.filter((entry): entry is Promise<unknown> => entry !== null);
  if (!active.length) return Promise.resolve();
  return Promise.race([
    Promise.all(active),
    new Promise<void>((resolve) => {
      window.setTimeout(resolve, maxWaitMs);
    }),
  ]);
};

let mounted = false;

export function mountApp() {
  if (mounted || window.location.pathname.endsWith("/oauth.html")) return;
  mounted = true;
  window.addEventListener("vite:preloadError", () => {
    const sessionStorage = getBrowserStorage("session");
    const lastAt = Number(sessionStorage?.getItem(UPDATE_RELOAD_AT_KEY) || 0);
    if (Date.now() - lastAt < UPDATE_RELOAD_COOLDOWN_MS) return;
    sessionStorage?.setItem(UPDATE_RELOAD_AT_KEY, String(Date.now()));
    window.location.reload();
  });
  if (!GUEST) startErrorReporting();
  const routePath = getAppRoutePath();
  const routeModuleReady = prefetchRouteModule(routePath);
  const hasInstantAuth =
    GUEST ||
    Boolean(peekBootBootstrap()) ||
    Boolean(readCachedBootstrap(Boolean(getStoredAuth().token)));
  const bootstrapReady = hasInstantAuth ? null : getBootBootstrapPromise();
  const mountWait = hasInstantAuth
    ? waitBriefly([routeModuleReady], CACHED_ROUTE_WAIT_MS)
    : waitBriefly([routeModuleReady, bootstrapReady], COLD_BOOT_WAIT_MS);
  void mountWait.then(() => {
    prefetchCurrentRoute().catch(() => {});
    const rootElement = document.getElementById("root");
    if (!rootElement) throw new Error("Missing #root element");
    ReactDOM.createRoot(rootElement, {
      onCaughtError: (error, { componentStack }) => {
        console.error(error);
        reportClientError("react", error, componentStack);
      },
    }).render(
      <React.StrictMode>
        <App />
      </React.StrictMode>,
    );
  });
}

if (!HOSTED) mountApp();
