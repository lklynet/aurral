import { API_VERSION } from "../../../lib/apiContract.ts";
import { DESKTOP_API_FEATURE } from "../../../lib/desktop.ts";
import { clearAllBootPrefetch } from "../utils/bootPrefetch.ts";
import {
  desktop,
  nativeApp,
  onThisComputer,
  tv,
  whenLocalServerSettles,
} from "../utils/desktop.ts";
import {
  activeServer,
  forgetActiveServer,
  hostOf,
  normalizeAddress,
  reloadWhenServerChanges,
  setActiveServerAddress,
} from "../utils/server.ts";
import { switchHostedChannelIfNeeded } from "./channel.ts";
import { checkServer } from "./checkServer.ts";
import { startTv } from "../tv/start.ts";
import { connectAddressFromHash } from "./connectAuth.ts";
import { resolveServerConnection } from "./lanPreference.ts";
import type { HostedScreen } from "./screens.tsx";

const show = (screen: HostedScreen) =>
  import("./screens.tsx").then(({ mountScreen }) => mountScreen(screen));

const pairScreen = (): HostedScreen => {
  const fragment = window.location.hash.slice(1);
  const dot = fragment.indexOf(".");
  const address = dot > 0 ? normalizeAddress(fragment.slice(dot + 1)) : null;
  window.history.replaceState(null, "", "/pair");
  return address ? { kind: "pair", code: fragment.slice(0, dot), address } : { kind: "connect" };
};

const connectAddressFromLink = () => {
  if (window.location.pathname !== "/") return null;
  const address = connectAddressFromHash(window.location.hash);
  if (address) window.history.replaceState(null, "", "/");
  return address;
};

const connectCallbackScreen = (): HostedScreen => {
  const params = new URLSearchParams(window.location.search);
  const code = params.get("code") ?? "";
  const state = params.get("state") ?? "";
  const error = params.get("error");
  window.history.replaceState(null, "", "/connect");
  if (error || !code || !state) {
    return { kind: "connect", initialError: "Couldn't sign in. Try again." };
  }
  return { kind: "connectCallback", code, state };
};

const initialHostedScreen = (): HostedScreen | null => {
  if (window.location.pathname === "/pair") {
    window.addEventListener("hashchange", () => window.location.reload(), { once: true });
    return pairScreen();
  }
  if (window.location.pathname === "/connect/callback") return connectCallbackScreen();
  const linkedAddress = connectAddressFromLink();
  if (linkedAddress && linkedAddress !== activeServer?.address) {
    return { kind: "connect", address: linkedAddress };
  }
  if (window.location.pathname === "/connect" || (!activeServer && nativeApp)) {
    return { kind: desktop ? "choose" : "connect" };
  }
  return null;
};

const checkDesktopLocalServer = async (): Promise<boolean> => {
  if (!desktop || !onThisComputer) return false;
  const state = await desktop.invoke("server:state");
  if (state.status === "off") {
    forgetActiveServer();
    return true;
  }
  if (state.status === "failed") {
    await show({ kind: "localFailed", failure: state });
    return true;
  }
  if (state.status === "starting") {
    void show({ kind: "localStarting" });
    await whenLocalServerSettles(desktop, "server:state");
    window.location.reload();
    return true;
  }
  return false;
};

const unsupportedScreenFor = (
  address: string,
  server: { features: string[]; apiVersion: number; version: string },
): HostedScreen | null => {
  if (desktop && !server.features.includes(DESKTOP_API_FEATURE)) {
    return { kind: "unsupported", address, version: server.version, reason: "server_too_old" };
  }
  if (server.apiVersion !== API_VERSION) {
    return {
      kind: "unsupported",
      address,
      version: server.version,
      reason: server.apiVersion < API_VERSION ? "server_too_old" : "client_too_old",
    };
  }
  return null;
};

const unreachableScreenFor = (server: NonNullable<typeof activeServer>): HostedScreen => {
  const displayAddress = server.connectUrl ?? server.address;
  return {
    kind: "unreachable",
    address: displayAddress,
    name: server.name,
    isConnect:
      Boolean(server.connectUrl || server.name) || hostOf(displayAddress).endsWith(".aurral.dev"),
  };
};

const screenForResolvedServer = (
  address: string,
  server: {
    features: string[];
    apiVersion: number;
    version: string;
    onboardingRequired: boolean;
    authRequired: boolean;
  },
): HostedScreen | null => {
  const unsupported = unsupportedScreenFor(address, server);
  if (unsupported) return unsupported;
  const setUpHere = onThisComputer && server.onboardingRequired;
  if (!setUpHere && (server.onboardingRequired || !server.authRequired)) {
    return { kind: "ownAddress", address, setup: server.onboardingRequired };
  }
  return null;
};

const mountMain = (loader = () => import("../main.tsx")) =>
  tv
    ? import("../tv/TvApp.tsx").then(({ mountTv }) => mountTv())
    : loader().then(({ mountApp }) => mountApp());

const start = async () => {
  if (desktop) document.documentElement.dataset.desktop = desktop.platform;
  const initialScreen = initialHostedScreen();
  if (initialScreen) {
    clearAllBootPrefetch();
    return show(initialScreen);
  }
  const server = activeServer;
  if (!server) {
    reloadWhenServerChanges();
    return mountMain();
  }
  if (await checkDesktopLocalServer()) return undefined;

  // On web hosted (allowLan: false), activeServer.address never mutates during probe,
  // so preload the main app bundle in parallel with server verification.
  const preloadedMain = !nativeApp ? import("../main.tsx") : null;
  if (preloadedMain) void preloadedMain.catch(() => {});

  const resolved = await resolveServerConnection(
    server,
    (target, timeoutMs) =>
      checkServer(target, timeoutMs, {
        token: target === server.address ? server.token : undefined,
      }).catch(() => null),
    { allowLan: Boolean(nativeApp) },
  );
  if (!resolved) {
    clearAllBootPrefetch();
    return show(unreachableScreenFor(server));
  }
  if (resolved.address !== server.address) {
    setActiveServerAddress(resolved.address);
  }
  if (switchHostedChannelIfNeeded(resolved.server.version)) {
    clearAllBootPrefetch();
    return undefined;
  }
  const blockingScreen = screenForResolvedServer(resolved.address, resolved.server);
  if (blockingScreen) {
    clearAllBootPrefetch();
    return show(blockingScreen);
  }
  reloadWhenServerChanges();
  return mountMain(preloadedMain ? () => preloadedMain : undefined);
};

if (tv) startTv();
void start();
