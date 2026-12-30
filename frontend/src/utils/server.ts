import {
  ANDROID_API_FEATURE,
  DESKTOP_API_FEATURE,
  DESKTOP_SERVER_ADDRESS,
} from "../../../lib/desktop.ts";
import { isRecord } from "../../../lib/isRecord.ts";
import { getAppBasePath } from "./basePath.ts";

export const HOSTED = import.meta.env.VITE_HOSTED;

export type SavedServer = {
  address: string;
  token: string;
  username: string;
  name?: string;
  instanceId?: string;
  connectUrl?: string;
  lanHints?: string[];
};
type ServerList = { active: string | null; servers: SavedServer[] };

const SERVERS_KEY = "aurral.servers";

const isOptionalString = (value: unknown) => value === undefined || typeof value === "string";

const isOptionalStringArray = (value: unknown) =>
  value === undefined ||
  (Array.isArray(value) && value.every((entry) => typeof entry === "string"));

const isSavedServer = (value: unknown): value is SavedServer =>
  isRecord(value) &&
  typeof value.address === "string" &&
  typeof value.token === "string" &&
  typeof value.username === "string" &&
  isOptionalString(value.name) &&
  isOptionalString(value.instanceId) &&
  isOptionalString(value.connectUrl) &&
  isOptionalStringArray(value.lanHints);

export const readServers = (): ServerList => {
  try {
    const parsed: unknown = JSON.parse(localStorage.getItem(SERVERS_KEY) || "null");
    if (isRecord(parsed) && Array.isArray(parsed.servers)) {
      const servers = parsed.servers.filter(isSavedServer);
      const active = servers.find((server) => server.address === parsed.active)?.address ?? null;
      return { active, servers };
    }
  } catch {}
  return { active: null, servers: [] };
};

const writeServers = (list: ServerList) => {
  localStorage.setItem(SERVERS_KEY, JSON.stringify(list));
};

const resolveActiveServer = () => {
  const { active, servers } = readServers();
  return servers.find((server) => server.address === active) ?? null;
};

export const activeServer = HOSTED ? resolveActiveServer() : null;
export const GUEST = HOSTED && !activeServer && !window.aurralDesktop;

export const normalizeAddress = (input: string) => {
  const trimmed = input.trim();
  try {
    const url = new URL(/^[a-z][a-z\d+.-]*:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`);
    const allowed =
      url.protocol === "https:" || (url.protocol === "http:" && location.protocol !== "https:");
    if (!allowed || url.username || url.password) return null;
    return `${url.origin}${url.pathname.replace(/\/+$/, "")}`;
  } catch {
    return null;
  }
};

export const hostOf = (address: string) => new URL(address).host;

export const isConnectServer = (
  server: Pick<SavedServer, "address" | "name" | "connectUrl"> | null | undefined,
) => {
  if (!server) return false;
  if (server.connectUrl || server.name) return true;
  try {
    return hostOf(server.address).endsWith(".aurral.dev");
  } catch {
    return false;
  }
};

export const onPhone = HOSTED && window.aurralDesktop?.platform === "android";

export const thisDevice = onPhone ? "phone" : "computer";

export const installedAppName = onPhone ? "the Aurral app" : "Aurral Desktop";

export const INSTALLED_APP_FEATURE = onPhone ? ANDROID_API_FEATURE : DESKTOP_API_FEATURE;

export const serverLabel = (server: SavedServer) =>
  server.address === DESKTOP_SERVER_ADDRESS
    ? `This ${thisDevice}`
    : server.name || hostOf(server.address);

const sameServer = (entry: SavedServer, candidate: SavedServer) =>
  entry.address === candidate.address ||
  (candidate.instanceId !== undefined && entry.instanceId === candidate.instanceId) ||
  (candidate.connectUrl !== undefined && entry.connectUrl === candidate.connectUrl);

export const saveServer = (server: SavedServer) => {
  const { servers } = readServers();
  const existing = servers.find((entry) => sameServer(entry, server));
  const next: SavedServer = existing
    ? {
        ...existing,
        ...server,
        token: server.token || existing.token,
        username: server.username || existing.username,
        name: server.name ?? existing.name,
        instanceId: server.instanceId ?? existing.instanceId,
        connectUrl: server.connectUrl ?? existing.connectUrl,
        lanHints: server.lanHints ?? existing.lanHints,
      }
    : server;
  writeServers({
    active: server.address,
    servers: [...servers.filter((entry) => !sameServer(entry, server)), next],
  });
};

export const updateActiveServer = (patch: Partial<Omit<SavedServer, "address">>) => {
  if (!activeServer) return;
  Object.assign(activeServer, patch);
  const { active, servers } = readServers();
  writeServers({
    active,
    servers: servers.map((server) =>
      server.address === activeServer.address ? { ...server, ...patch } : server,
    ),
  });
};

export const setActiveServerAddress = (nextAddress: string) => {
  if (!activeServer || activeServer.address === nextAddress) return;
  const previousAddress = activeServer.address;
  activeServer.address = nextAddress;
  const { servers } = readServers();
  writeServers({
    active: nextAddress,
    servers: servers
      .filter((server) => server.address !== nextAddress || server.address === previousAddress)
      .map((server) =>
        server.address === previousAddress ? { ...server, address: nextAddress } : server,
      ),
  });
};

export const switchServer = (address: string) => {
  writeServers({ ...readServers(), active: address });
  window.location.assign("/");
};

export const forgetServer = (address: string) => {
  const { active, servers } = readServers();
  const rest = servers.filter((server) => server.address !== address);
  writeServers({
    active:
      active === address
        ? ((rest.find((server) => server.token) ?? rest[0])?.address ?? null)
        : active,
    servers: rest,
  });
};

export const forgetServerByInstance = (instanceId: string, connectUrl: string) => {
  const { active, servers } = readServers();
  const matches = (server: SavedServer) =>
    server.instanceId
      ? server.instanceId === instanceId
      : server.connectUrl === connectUrl || server.address === connectUrl;
  const rest = servers.filter((server) => !matches(server));
  const activeRemoved = servers.some((server) => server.address === active && matches(server));
  writeServers({
    active: activeRemoved
      ? ((rest.find((server) => server.token) ?? rest[0])?.address ?? null)
      : active,
    servers: rest,
  });
};

export const forgetActiveServer = () => {
  forgetServer(activeServer?.address ?? "");
  window.location.assign("/");
};

export const reloadWhenServerChanges = () => {
  window.addEventListener("storage", (event) => {
    if (event.key === SERVERS_KEY && readServers().active !== activeServer?.address) {
      window.location.reload();
    }
  });
};

export const serverScoped = (key: string) =>
  HOSTED ? `${activeServer?.connectUrl ?? activeServer?.address ?? "guest"}|${key}` : key;

export const continueOnServer = () => {
  window.location.assign(serverUrl(window.location.pathname + window.location.search));
};

export const serverUrl = (path: string) => {
  if (HOSTED) return `${activeServer?.address ?? ""}${path}`;
  const basePath = getAppBasePath();
  return `${window.location.origin}${basePath === "/" ? "" : basePath}${path}`;
};
