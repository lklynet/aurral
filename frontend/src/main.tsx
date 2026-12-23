import { GUEST } from "./utils/server.ts";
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
import {
  getBootBootstrapPromise,
  getBootLibraryHomePromise,
  getBootResponsePromises,
} from "./utils/bootPrefetch.ts";

const UPDATE_RELOAD_AT_KEY = "aurral:update-reload-at";
const UPDATE_RELOAD_COOLDOWN_MS = 30000;
const PRELOAD_WAIT_MS = 80;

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

const waitBriefly = (promises: (Promise<unknown> | null)[]) => {
  const active = promises.filter((entry): entry is Promise<unknown> => entry !== null);
  if (!active.length) return Promise.resolve();
  return Promise.race([
    Promise.all(active),
    new Promise<void>((resolve) => {
      window.setTimeout(resolve, PRELOAD_WAIT_MS);
    }),
  ]);
};

if (!window.location.pathname.endsWith("/oauth.html")) {
  window.addEventListener("vite:preloadError", () => {
    const sessionStorage = getBrowserStorage("session");
    const lastAt = Number(sessionStorage?.getItem(UPDATE_RELOAD_AT_KEY) || 0);
    if (Date.now() - lastAt < UPDATE_RELOAD_COOLDOWN_MS) return;
    sessionStorage?.setItem(UPDATE_RELOAD_AT_KEY, String(Date.now()));
    window.location.reload();
  });
  if (!GUEST) startErrorReporting();
  const routePath = getAppRoutePath();
  const rawSource = (new URLSearchParams(window.location.search).get("source") || "").trim();
  const bootSource = rawSource === "local" || rawSource.startsWith("friend:") ? rawSource : "";
  const routeModuleReady = prefetchRouteModule(routePath);
  const bootstrapReady = getBootBootstrapPromise();
  const libraryHomeReady = getBootLibraryHomePromise(bootSource);
  const routeResponsesReady = getBootResponsePromises();
  void waitBriefly([
    routeModuleReady,
    bootstrapReady,
    libraryHomeReady,
    ...routeResponsesReady,
  ]).then(() => {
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
