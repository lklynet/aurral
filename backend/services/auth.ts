import crypto from "crypto";
import fs from "fs";
import net from "net";
import os from "os";
import { ADMIN_PERMISSIONS, hasPermission } from "../../lib/permissions.ts";
import { dbOps, userOps } from "../db/helpers/index.ts";
import { createSession, getSessionByToken } from "../config/session-helpers.ts";
import { hashPassword, verifyPassword, needsRehash } from "./passwordHash.ts";
import {
  isPluginApiKey,
  isPluginUserApiKey,
  pluginForApiKey,
  pluginUserGrantForApiKey,
} from "./plugins/pluginStore.ts";
import { isOidcOnly } from "./oidcAuth.ts";
import type { RequestSession, RequestUser } from "../middleware/requestUser.ts";
import type { UserPermissions, UserRecord } from "../db/helpers/users.ts";

type RequestHeaders = Record<string, string | string[] | undefined>;

type ClientRequest = {
  headers?: RequestHeaders;
  socket?: { remoteAddress?: string };
  connection?: { remoteAddress?: string };
  ip?: string;
  viaConnect?: boolean;
};

type ProxyRequest = ClientRequest & { headers: RequestHeaders };

export type CredentialRequest = ProxyRequest & {
  query?: { api_key?: string; token?: string; st?: string };
};

type ResolvableUser = Pick<
  UserRecord,
  "id" | "username" | "role" | "permissions" | "status" | "isProtected" | "roleSource"
>;

const safeCompare = (a: unknown, b: unknown) => {
  const bufA = Buffer.from(String(a));
  const bufB = Buffer.from(String(b));
  return bufA.length === bufB.length && crypto.timingSafeEqual(bufA, bufB);
};

function createSubsonicToken(password: string, salt: unknown) {
  // Subsonic requires MD5(password + salt) for token authentication; this digest is never stored.
  return crypto.createHash("md5").update(`${password}${salt}`).digest("hex");
}

const DEFAULT_PROXY_HEADER = "x-forwarded-user";
const STREAM_TOKEN_TTL_MS = 2 * 60 * 1000;
const streamTokenStore = new Map<string, { user: RequestUser; expiresAt: number }>();
const LOOPBACK_IPS = new Set(["127.0.0.1", "::1"]);
const privateLanAddresses = new net.BlockList();
for (const [address, prefix] of [
  ["10.0.0.0", 8],
  ["172.16.0.0", 12],
  ["192.168.0.0", 16],
] as const) {
  privateLanAddresses.addSubnet(address, prefix, "ipv4");
}

const normalizeLocalNetworkBypassSettings = (settings = dbOps.getSettings()) => ({
  enabled: settings.security.localNetworkBypass?.enabled === true,
});

const withLocalNetworkBypassDefaults = (settings = dbOps.getSettings()) => ({
  ...settings,
  security: {
    ...settings.security,
    localNetworkBypass: {
      enabled: settings.security.localNetworkBypass?.enabled === true,
    },
  },
});

const API_KEY_SETTINGS_KEY = "apiKey";
const API_KEY_MIN_LENGTH = 32;

export const getEnvApiKey = () => {
  const key = (process.env.AURRAL_API_KEY || "").trim();
  if (!key) return null;
  if (key.length < API_KEY_MIN_LENGTH) {
    throw new Error(`AURRAL_API_KEY must be at least ${API_KEY_MIN_LENGTH} characters`);
  }
  return key;
};

export const isApiKeyManagedByEnv = () => getEnvApiKey() !== null;

export const getApiKey = () => {
  const envKey = getEnvApiKey();
  if (envKey) return envKey;
  const settings = dbOps.getSettings();
  const existing = settings.integrations.general?.[API_KEY_SETTINGS_KEY];
  if (existing && typeof existing === "string" && existing.length >= API_KEY_MIN_LENGTH)
    return existing;
  const key = crypto.randomBytes(32).toString("hex");
  dbOps.updateSettings({
    integrations: {
      ...settings.integrations,
      general: {
        ...(settings.integrations.general || {}),
        [API_KEY_SETTINGS_KEY]: key,
      },
    },
  });
  return key;
};

export const getUserApiKey = (userId: number) =>
  userOps.getApiKeyById(userId) ?? rotateUserApiKey(userId);

export const rotateUserApiKey = (userId: number) => {
  const key = crypto.randomBytes(32).toString("hex");
  return userOps.setApiKey(userId, key) ? key : null;
};

export const rotateApiKey = () => {
  const settings = dbOps.getSettings();
  const key = crypto.randomBytes(32).toString("hex");
  dbOps.updateSettings({
    integrations: {
      ...settings.integrations,
      general: {
        ...(settings.integrations.general || {}),
        [API_KEY_SETTINGS_KEY]: key,
      },
    },
  });
  return key;
};

export const isProxyAuthEnabled = () => {
  if (process.env.AUTH_PROXY_ENABLED !== undefined) {
    return process.env.AUTH_PROXY_ENABLED === "true";
  }
  return !!process.env.AUTH_PROXY_HEADER;
};

export function buildAuthCallbackUrl(
  redirectUri: string,
  query: Record<string, string | undefined>,
) {
  const url = new URL(redirectUri);
  for (const [key, value] of Object.entries(query)) {
    if (value !== undefined) url.searchParams.set(key, value);
  }
  return url;
}

export function pruneExpired(entries: Map<string, { expiresAt: number }>, now = Date.now()) {
  for (const [key, entry] of entries) {
    if (entry.expiresAt <= now) entries.delete(key);
  }
}

export function parseCsv(value: string | undefined) {
  if (!value) return [];
  return String(value)
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);
}

function getProxyHeaderName() {
  const header = process.env.AUTH_PROXY_HEADER || DEFAULT_PROXY_HEADER;
  return String(header).trim().toLowerCase();
}

function getHeaderValue(req: ClientRequest, headerName: string) {
  const value = req.headers?.[headerName];
  if (Array.isArray(value)) return value[0];
  return value;
}

function normalizeIp(value: string | null | undefined) {
  const raw = String(value || "")
    .trim()
    .toLowerCase();
  if (!raw) return "";
  const withoutBrackets = raw.startsWith("[") && raw.endsWith("]") ? raw.slice(1, -1) : raw;
  return withoutBrackets.startsWith("::ffff:") ? withoutBrackets.slice(7) : withoutBrackets;
}

function isLoopbackIp(ip: string) {
  return LOOPBACK_IPS.has(normalizeIp(ip));
}

function isPrivateIpv4(ip: string) {
  return net.isIPv4(ip) && privateLanAddresses.check(ip, "ipv4");
}

function getPrivateIpv4Subnets() {
  let interfaces;
  try {
    interfaces = os.networkInterfaces();
  } catch {
    return [];
  }
  const subnets = [];
  for (const details of Object.values(interfaces)) {
    for (const detail of details || []) {
      if (detail.internal || detail.family !== "IPv4") continue;
      const address = normalizeIp(detail.address);
      const prefix = Number(String(detail.cidr || "").split("/")[1]);
      if (!isPrivateIpv4(address) || !Number.isInteger(prefix)) continue;
      const subnet = new net.BlockList();
      subnet.addSubnet(address, prefix, "ipv4");
      subnets.push({ address, prefix, subnet });
    }
  }
  return subnets;
}

export function inferTrustedLocalSubnet() {
  const [first, ...others] = getPrivateIpv4Subnets();
  if (!first) return null;
  const sameSubnet = others.every(
    (other) => other.prefix === first.prefix && first.subnet.check(other.address, "ipv4"),
  );
  return sameSubnet ? first.subnet : null;
}

const FORWARDING_HEADERS = [
  "forwarded",
  "x-forwarded-for",
  "x-forwarded-host",
  "x-forwarded-proto",
  "x-real-ip",
  "cf-connecting-ip",
];

const peerAddress = (req: ClientRequest) =>
  normalizeIp(req.socket?.remoteAddress ?? req.connection?.remoteAddress);

const wasForwarded = (req: ClientRequest) =>
  FORWARDING_HEADERS.some((name) => req.headers?.[name] !== undefined);

export function isCrossSite(req: ClientRequest) {
  const site = getHeaderValue(req, "sec-fetch-site");
  if (site) return site === "cross-site" || site === "same-site";
  const origin = getHeaderValue(req, "origin");
  if (!origin) return false;
  if (!URL.canParse(origin)) return true;
  const { host } = new URL(origin);
  const forwardedHost = getHeaderValue(req, "x-forwarded-host")?.split(",")[0]?.trim();
  return host !== getHeaderValue(req, "host") && host !== forwardedHost;
}

function defaultGateway() {
  let routes;
  try {
    routes = fs.readFileSync("/proc/net/route", "utf8");
  } catch {
    return null;
  }
  for (const line of routes.split("\n").slice(1)) {
    const [, destination, gateway] = line.trim().split(/\s+/);
    if (destination !== "00000000" || !gateway || gateway.length !== 8) continue;
    const octets = gateway.match(/../g)?.map((byte) => parseInt(byte, 16));
    return octets?.reverse().join(".") ?? null;
  }
  return null;
}

function isTrustedProxy(req: ClientRequest) {
  const allowed = parseCsv(process.env.AUTH_PROXY_TRUSTED_IPS).map((ip) => normalizeIp(ip));
  if (allowed.length === 0) return true;
  return allowed.includes(peerAddress(req));
}

export function buildPermissions(role: string, permissions?: UserPermissions) {
  if (role === "admin") return { ...ADMIN_PERMISSIONS };
  const resolved = {
    ...userOps.getDefaultPermissions(),
    accessPlaylists: permissions?.accessPlaylists === true,
    accessFlows: hasPermission({ permissions }, "accessFlows"),
    ...permissions,
  };
  return { ...resolved, accessSettings: false };
}

export function toResolvedUser(user: ResolvableUser | null) {
  if (!user) return null;
  return {
    id: user.id,
    username: user.username,
    role: user.role,
    permissions: buildPermissions(user.role, user.permissions),
    status: user.status || "active",
    isProtected: !!user.isProtected,
    roleSource: user.roleSource || "local",
  };
}

function authenticatedUser({ id, username, role, permissions }: RequestUser) {
  return { id, username, role, permissions: buildPermissions(role, permissions) };
}

const getBearerToken = (authorization: string | undefined) => {
  const authHeader = String(authorization || "");
  if (!authHeader.startsWith("Bearer ")) return null;
  const token = authHeader.slice(7).trim();
  return token || null;
};

export function isRecentlyAuthenticated(
  authorization: string | undefined,
  maxAgeMinutes = 15,
  session: RequestSession | null = getSessionByToken(getBearerToken(authorization)),
) {
  if (!session) return false;
  return Date.now() - session.reauthenticatedAt <= maxAgeMinutes * 60 * 1000;
}

export function getUnauthorizedDetails(authorization: string | undefined) {
  if (getBearerToken(authorization)) {
    return {
      code: "SESSION_INVALID",
      message: "Session expired or invalid",
    };
  }
  return {
    code: "AUTH_REQUIRED",
    message: "Authentication required",
  };
}

export const resolveSessionUserFromToken = (token: unknown) => {
  if (!token) return null;
  const session = getSessionByToken(token);
  return session ? authenticatedUser(session.user) : null;
};

function extractIncomingApiKey(req: CredentialRequest) {
  return (getHeaderValue(req, "x-api-key") || "").trim() || req.query?.api_key?.trim() || "";
}

function buildSystemAdminUser(username: string) {
  return {
    id: -1,
    username,
    role: "admin",
    permissions: buildPermissions("admin"),
  };
}

export function resolveUserFromApiKey(apiKey: string) {
  if (!apiKey) return null;
  const user = userOps.getUserAuthByApiKey(apiKey);
  return user?.status === "active" ? toResolvedUser(user) : null;
}

function buildPluginScopedUser(
  user: NonNullable<ReturnType<typeof userOps.getUserById>>,
): RequestUser {
  const basePermissions = buildPermissions(user.role, user.permissions);
  return {
    id: user.id,
    username: user.username,
    role: "user",
    permissions: {
      ...basePermissions,
      accessSettings: false,
    },
    status: user.status || "active",
    isProtected: !!user.isProtected,
    roleSource: user.roleSource || "local",
  };
}

function resolveApiKeyAuth(req: CredentialRequest): ResolvedRequestAuth | null {
  const incoming = extractIncomingApiKey(req);
  if (!incoming) return null;
  if (isPluginUserApiKey(incoming)) {
    const grant = pluginUserGrantForApiKey(incoming);
    if (!grant) return null;
    const user = userOps.getUserById(grant.userId);
    if (!user || user.status !== "active") return null;
    return {
      user: buildPluginScopedUser(user),
      pluginAuth: {
        pluginId: grant.pluginId,
        mode: "user",
        scope: grant.scope,
      },
    };
  }
  if (isPluginApiKey(incoming)) {
    const pluginId = pluginForApiKey(incoming);
    return pluginId
      ? {
          user: buildSystemAdminUser(`plugin:${pluginId}`),
          pluginAuth: { pluginId, mode: "admin", scope: "act" },
        }
      : null;
  }
  try {
    if (safeCompare(incoming, getApiKey())) {
      return { user: buildSystemAdminUser("api") };
    }
  } catch {
    return null;
  }
  const user = resolveUserFromApiKey(incoming);
  return user ? { user } : null;
}

export const isOidcAuthEnabled = () => process.env.OIDC_ENABLED === "true";

export const isAuthRequiredByConfig = () => {
  const settings = dbOps.getSettings();
  const onboardingDone = settings.onboardingComplete;
  if (!onboardingDone) return false;
  return isProxyAuthEnabled() || isOidcAuthEnabled() || userOps.countUsers() > 0;
};

export const getLocalNetworkBypassConfig = (settings = dbOps.getSettings()) =>
  normalizeLocalNetworkBypassSettings(settings);

export type ResolvedRequestAuth = {
  user: RequestUser;
  session?: RequestSession;
  pluginAuth?: import("../middleware/requestUser.ts").PluginRequestAuth;
  localBypass?: true;
};

export function getSoleAdminUser() {
  const { user } = userOps.getSingleUser();
  if (user?.role !== "admin") return null;
  return user;
}

export function isRequestFromTrustedLocalSubnet(
  req: ClientRequest,
  knownSubnet?: net.BlockList | null,
) {
  if (req.viaConnect || wasForwarded(req) || isCrossSite(req)) return false;
  const peer = peerAddress(req);
  if (isLoopbackIp(peer)) return true;
  if (!isPrivateIpv4(peer)) return false;
  const subnet = knownSubnet === undefined ? inferTrustedLocalSubnet() : knownSubnet;
  return !!subnet && subnet.check(peer, "ipv4") && peer !== defaultGateway();
}

function getLocalNetworkBypassIneligibilityReason(
  onboardingDone: boolean,
  userCount: number,
  soleUser: ReturnType<typeof userOps.getSingleUser>["user"],
  hasSubnet: boolean,
) {
  if (!onboardingDone) return "not_onboarded";
  if (userCount !== 1) return "not_single_user";
  if (!soleUser || soleUser.role !== "admin") return "sole_user_not_admin";
  if (!hasSubnet) return "not_trusted_network";
  return null;
}

export function getLocalNetworkBypassStatus(req: ClientRequest, settings = dbOps.getSettings()) {
  const config = getLocalNetworkBypassConfig(settings);
  const onboardingDone = settings.onboardingComplete === true;
  const { count: userCount, user: soleUser } = userOps.getSingleUser();
  const soleAdminUser = soleUser?.role === "admin" ? soleUser : null;
  const subnet = onboardingDone && soleAdminUser ? inferTrustedLocalSubnet() : null;
  const ineligibilityReason = getLocalNetworkBypassIneligibilityReason(
    onboardingDone,
    userCount,
    soleUser,
    Boolean(subnet),
  );
  const eligible = ineligibilityReason === null;
  const active =
    config.enabled && eligible && isRequestFromTrustedLocalSubnet(req, subnet) && !!soleAdminUser;

  return {
    enabled: config.enabled,
    eligible,
    active,
    reason: ineligibilityReason || (config.enabled ? null : "disabled"),
  };
}

export function reconcileLocalNetworkBypassSetting() {
  const currentSettings = dbOps.getSettings();
  const current = getLocalNetworkBypassConfig(currentSettings);
  if (!current.enabled) {
    return {
      changed: false,
      settings: withLocalNetworkBypassDefaults(currentSettings),
    };
  }
  const status = getLocalNetworkBypassStatus({
    headers: {},
    socket: {},
    connection: {},
    ip: "",
  });
  if (status.eligible) {
    return {
      changed: false,
      settings: withLocalNetworkBypassDefaults(currentSettings),
    };
  }
  const nextSettings = withLocalNetworkBypassDefaults(currentSettings);
  nextSettings.security.localNetworkBypass.enabled = false;
  dbOps.updateSettings({ security: nextSettings.security });
  return {
    changed: true,
    settings: nextSettings,
  };
}

export function createSystemProvisionedUser(username: string, role: string) {
  const passwordHash = hashPassword(crypto.randomBytes(32).toString("hex"));
  const created = userOps.createUser(username, passwordHash, role, null, false);
  return created
    ? toResolvedUser(userOps.getUserByUsername(created.username) || created)
    : toResolvedUser(userOps.getUserByUsername(username));
}

export function ensureExternalUser(username: string, role: string) {
  const existing = userOps.getUserByUsername(username);
  if (existing) {
    if (existing.isProtected) {
      return toResolvedUser(existing);
    }
    if (existing.role !== role) {
      const updated = userOps.updateUser(existing.id, { role, roleSource: "local" });
      return toResolvedUser(updated || existing);
    }
    return toResolvedUser(existing);
  }
  return createSystemProvisionedUser(username, role);
}

function isProxyAdmin(req: ProxyRequest, username: string) {
  const adminUsers = parseCsv(process.env.AUTH_PROXY_ADMIN_USERS).map((u) => u.toLowerCase());
  if (adminUsers.includes(username.toLowerCase())) return true;

  const headerRoleName = process.env.AUTH_PROXY_ROLE_HEADER
    ? String(process.env.AUTH_PROXY_ROLE_HEADER).trim().toLowerCase()
    : "";
  if (!headerRoleName) return false;

  const groups = String(getHeaderValue(req, headerRoleName) || "")
    .split(",")
    .map((g) => g.trim().toLowerCase())
    .filter(Boolean);

  const adminGroups = parseCsv(process.env.AUTH_PROXY_ADMIN_GROUPS).map((g) => g.toLowerCase());
  return groups.some((g) => adminGroups.includes(g));
}

function resolveProxyRole(req: ProxyRequest, username: string) {
  const defaultRole =
    (process.env.AUTH_PROXY_DEFAULT_ROLE || "user").trim().toLowerCase() === "admin"
      ? "admin"
      : "user";
  return isProxyAdmin(req, username) ? "admin" : defaultRole;
}

export function resolveProxyUser(req: ProxyRequest) {
  if (req.viaConnect || !isProxyAuthEnabled()) return null;
  if (!isTrustedProxy(req) || isCrossSite(req)) return null;
  const headerName = getProxyHeaderName();
  const rawUsername = getHeaderValue(req, headerName);
  const username = String(rawUsername || "").trim();
  if (!username) return null;

  const role = resolveProxyRole(req, username);
  const user = ensureExternalUser(username, role);
  return user?.status === "active" ? user : null;
}

export function issueProxySession(req: CredentialRequest) {
  if (req.viaConnect || !isProxyAuthEnabled()) return null;
  if (!isAuthRequiredByConfig()) return null;
  if (resolveSessionUserFromToken(getBearerToken(getHeaderValue(req, "authorization")))) {
    return null;
  }
  const proxyUser = resolveProxyUser(req);
  if (!proxyUser?.id || proxyUser.id < 0) return null;
  return createSession(proxyUser.id, req.ip || null, getHeaderValue(req, "user-agent") || null);
}

export function resolveUser(username: string, password: string) {
  if (!password) return null;
  const u = userOps.getUserCredentialsByUsername(username);
  if (!u) return null;
  if (!u.subsonicPassword || !safeCompare(password, u.subsonicPassword)) {
    if (!verifyPassword(password, u.passwordHash)) return null;
    if (needsRehash(u.passwordHash)) {
      userOps.updateUser(u.id, {
        passwordHash: hashPassword(password),
        subsonicPassword: password,
      });
    } else {
      userOps.syncSubsonicPassword(u.id, password);
    }
  }
  return authenticatedUser(u);
}

export function resolveSubsonicTokenUser(username: string, token: unknown, salt: unknown) {
  if (!/^[a-f\d]{32}$/i.test(String(token || "")) || !String(salt || "")) return null;
  const user = userOps.getUserByUsername(username);
  if (!user || user.status !== "active") return null;

  const password = userOps.getSubsonicPasswordById(user.id);
  if (!password) return null;

  const expectedToken = createSubsonicToken(password, salt);
  return safeCompare(expectedToken, token) ? authenticatedUser(user) : null;
}

export function resolveLocalNetworkBypassUser(req: ClientRequest) {
  const settings = dbOps.getSettings();
  if (!getLocalNetworkBypassConfig(settings).enabled || !settings.onboardingComplete) return null;
  const subnet = inferTrustedLocalSubnet();
  if (!subnet || !isRequestFromTrustedLocalSubnet(req, subnet)) return null;
  const user = getSoleAdminUser();
  return user?.status === "active" ? toResolvedUser(user) : null;
}

const resolveSessionAuthFromToken = (token: unknown): ResolvedRequestAuth | null => {
  if (!token) return null;
  const session = getSessionByToken(token);
  if (!session) return null;
  return {
    user: authenticatedUser(session.user),
    session: {
      user: session.user,
      expiresAt: session.expiresAt,
      reauthenticatedAt: session.reauthenticatedAt,
    },
  };
};

export function resolveRequestAuth(req: CredentialRequest): ResolvedRequestAuth | null {
  const authHeader = getHeaderValue(req, "authorization");
  const sessionAuth = resolveSessionAuthFromToken(getBearerToken(authHeader));
  if (sessionAuth) return sessionAuth;
  const proxyUser = resolveProxyUser(req);
  if (proxyUser) return { user: proxyUser };
  const apiKeyAuth = resolveApiKeyAuth(req);
  if (apiKeyAuth) return apiKeyAuth;
  if (authHeader && authHeader.startsWith("Basic ") && !isOidcOnly()) {
    try {
      const user = resolveBasicUser(authHeader);
      if (user) return { user };
    } catch {
      return null;
    }
  }
  const bypassUser = resolveLocalNetworkBypassUser(req);
  return bypassUser ? { user: bypassUser, localBypass: true } : null;
}

export function resolveRequestUser(req: CredentialRequest) {
  return resolveRequestAuth(req)?.user ?? null;
}

function pruneExpiredStreamTokens() {
  const now = Date.now();
  for (const [token, payload] of streamTokenStore.entries()) {
    if (payload.expiresAt <= now) {
      streamTokenStore.delete(token);
    }
  }
}

export function issueStreamToken(user: RequestUser | null, ttlMs = STREAM_TOKEN_TTL_MS) {
  if (!user) return null;
  pruneExpiredStreamTokens();
  const token = crypto.randomBytes(24).toString("base64url");
  streamTokenStore.set(token, {
    user: {
      id: user.id,
      username: user.username,
      role: user.role,
      permissions: user.permissions,
    },
    expiresAt: Date.now() + Math.max(1000, Number(ttlMs) || STREAM_TOKEN_TTL_MS),
  });
  return token;
}

function consumeStreamToken(rawToken: unknown) {
  if (!rawToken) return null;
  pruneExpiredStreamTokens();
  const token = String(rawToken).trim();
  if (!token) return null;
  const payload = streamTokenStore.get(token);
  if (!payload || payload.expiresAt <= Date.now()) {
    streamTokenStore.delete(token);
    return null;
  }
  return payload.user;
}

function resolveBasicUser(authorization: string | undefined) {
  if (!authorization?.startsWith("Basic ") || isOidcOnly()) return null;
  const decoded = Buffer.from(authorization.slice(6), "base64").toString("utf8");
  const colon = decoded.indexOf(":");
  const username = colon >= 0 ? decoded.slice(0, colon) : decoded;
  const password = colon >= 0 ? decoded.slice(colon + 1) : "";
  return resolveUser(username, password);
}

export const resolveTokenAuth = (req: CredentialRequest): ResolvedRequestAuth | null => {
  const direct = resolveRequestAuth(req);
  if (direct) return direct;
  const querySession = resolveSessionAuthFromToken(req.query?.token);
  if (querySession) return querySession;
  const streamUser = consumeStreamToken(req.query?.st);
  return streamUser ? { user: streamUser } : null;
};

export const resolveTokenUser = (req: CredentialRequest) => resolveTokenAuth(req)?.user ?? null;

export { hasPermission };

export const requirePasswordStrength = (password: unknown) => {
  const raw = String(password || "");
  if (raw.length < 8) {
    return {
      valid: false,
      error: "Password must be at least 8 characters long",
    };
  }
  return { valid: true };
};
