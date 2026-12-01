import { DESKTOP_API_FEATURE } from "../../../lib/desktop.ts";
import { hostedBuildPath } from "../../../lib/hostedBuild.ts";
import { desktop, onThisComputer, whenLocalServerSettles } from "../utils/desktop.ts";
import {
  activeServer,
  forgetActiveServer,
  hostOf,
  normalizeAddress,
  reloadWhenServerChanges,
  setActiveServerAddress,
} from "../utils/server.ts";
import { checkServer } from "./checkServer.ts";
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

const loadBuild = async (version: string) => {
  const response = await fetch(hostedBuildPath(version));
  if (!response.ok) return false;
  const page = new DOMParser().parseFromString(await response.text(), "text/html");
  document.documentElement.dataset.aurralBuild = version;
  for (const source of page.head.querySelectorAll(
    'link[rel="stylesheet"], link[rel="modulepreload"], script[type="module"]',
  )) {
    const node = document.createElement(source.tagName);
    for (const { name, value } of source.attributes) node.setAttribute(name, value);
    document.head.append(node);
  }
  return true;
};

const start = async () => {
  if (desktop) document.documentElement.dataset.desktop = desktop.platform;
  if (window.location.pathname === "/pair") {
    window.addEventListener("hashchange", () => window.location.reload(), { once: true });
    return show(pairScreen());
  }
  if (window.location.pathname === "/connect/callback") {
    return show(connectCallbackScreen());
  }
  const linkedAddress = connectAddressFromLink();
  if (linkedAddress && linkedAddress !== activeServer?.address) {
    return show({ kind: "connect", address: linkedAddress });
  }
  if (window.location.pathname === "/connect" || !activeServer) {
    return show({ kind: desktop ? "choose" : "connect" });
  }
  if (desktop && onThisComputer) {
    const state = await desktop.invoke("server:state");
    if (state.status === "off") return forgetActiveServer();
    if (state.status === "failed") return show({ kind: "localFailed", failure: state });
    if (state.status === "starting") {
      void show({ kind: "localStarting" });
      await whenLocalServerSettles(desktop, "server:state");
      return window.location.reload();
    }
  }
  const resolved = await resolveServerConnection(
    activeServer,
    (target, timeoutMs) => checkServer(target, timeoutMs).catch(() => null),
    { allowLan: Boolean(desktop) },
  );
  if (!resolved) {
    const displayAddress = activeServer.connectUrl ?? activeServer.address;
    return show({
      kind: "unreachable",
      address: displayAddress,
      name: activeServer.name,
      isConnect:
        Boolean(activeServer.connectUrl || activeServer.name) ||
        hostOf(displayAddress).endsWith(".aurral.dev"),
    });
  }
  if (resolved.address !== activeServer.address) {
    setActiveServerAddress(resolved.address);
  }
  const { address, server } = resolved;
  if (desktop && !server.features.includes(DESKTOP_API_FEATURE)) {
    return show({ kind: "unsupported", address, version: server.version });
  }
  const setUpHere = onThisComputer && server.onboardingRequired;
  if (!setUpHere && (server.onboardingRequired || !server.authRequired)) {
    return show({ kind: "ownAddress", address, setup: server.onboardingRequired });
  }
  if (server.version === import.meta.env.VITE_APP_VERSION) {
    reloadWhenServerChanges();
    return import("../main.tsx");
  }
  const loaded =
    !document.documentElement.dataset.aurralBuild &&
    (await loadBuild(server.version).catch(() => false));
  if (!loaded) {
    return show({ kind: "unsupported", address, version: server.version });
  }
};

void start();
