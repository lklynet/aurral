import { createHash, timingSafeEqual } from "node:crypto";
import type * as OpenIdClient from "openid-client";
import type { IDToken, UserInfoResponse } from "openid-client";

let openidClientReady: Promise<typeof OpenIdClient> | undefined;
const loadOpenIdClient = () => (openidClientReady ??= import("openid-client"));
import { db } from "../config/db-sqlite.ts";
import { createSession } from "../config/session-helpers.ts";
import { createSystemProvisionedUser, toResolvedUser, parseCsv, pruneExpired } from "./auth.ts";
import { userOps, userIdentityOps } from "../db/helpers/index.ts";

const STATE_TTL_MS = 10 * 60 * 1000;
const EXCHANGE_TTL_MS = 60 * 1000;
const OIDC_TRANSACTION_COOKIE = "aurral_oidc_transaction";
export const OIDC_APP_REDIRECTS = ["aurralpocket://sso"] as const;
const DESKTOP_OIDC_CALLBACK_PATH = "/api/auth/oidc/callback";

const isValidLoopbackPort = (portValue: string): boolean => {
  const port = Number(portValue);
  return Number.isInteger(port) && port >= 1 && port <= 65535;
};

export function isLoopbackOidcRedirect(raw: string): boolean {
  if (!raw || raw.length > 512) return false;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return false;
  }
  const hasCleanParts = !url.search && !url.hash && !url.username && !url.password;
  return (
    url.protocol === "http:" &&
    url.hostname === "127.0.0.1" &&
    isValidLoopbackPort(url.port) &&
    url.pathname === DESKTOP_OIDC_CALLBACK_PATH &&
    hasCleanParts
  );
}

export const isAllowedOidcAppRedirect = (raw: string): boolean =>
  OIDC_APP_REDIRECTS.some((allowed) => allowed === raw) || isLoopbackOidcRedirect(raw);
type DiscoveryConfig = Awaited<ReturnType<typeof OpenIdClient.discovery>>;
type OidcTokens = Awaited<ReturnType<typeof OpenIdClient.authorizationCodeGrant>>;
type OidcClaims = Partial<IDToken & UserInfoResponse>;

const pendingLogins = new Map<
  string,
  {
    codeVerifier: string;
    nonce: string;
    transactionId: string;
    expiresAt: number;
    mode: "login" | "link";
    linkUserId: number | null;
    app: OidcApp | null;
  }
>();
const pendingExchanges = new Map<
  string,
  {
    expiresAt: number;
    transactionId: string;
    codeChallenge: string | null;
    linked: boolean;
    user: ReturnType<typeof toResolvedUser>;
  }
>();
let discoveryConfig: DiscoveryConfig | null = null;
let discoveryKey = "";

export type OidcApp = { redirect: string; codeChallenge: string };

export type ExchangeRequest = {
  cookie: string | undefined;
  ip: string | null;
  userAgent: string | null;
};

function getTransactionCookie(cookieHeader: string | undefined) {
  const cookies = String(cookieHeader || "").split(";");
  for (const cookie of cookies) {
    const [name, ...parts] = cookie.trim().split("=");
    if (name !== OIDC_TRANSACTION_COOKIE) continue;
    try {
      return decodeURIComponent(parts.join("="));
    } catch {
      return "";
    }
  }
  return "";
}

function transactionCookie(value: string, secure: boolean, maxAge?: number) {
  const attributes = [
    `${OIDC_TRANSACTION_COOKIE}=${encodeURIComponent(value)}`,
    "Path=/",
    "HttpOnly",
    "SameSite=Lax",
  ];
  if (secure) attributes.push("Secure");
  if (maxAge != null) attributes.push(`Max-Age=${maxAge}`);
  return attributes.join("; ");
}

function getRequiredConfig() {
  const issuer = String(process.env.OIDC_ISSUER || "").trim();
  const clientId = String(process.env.OIDC_CLIENT_ID || "").trim();
  const clientSecret = String(process.env.OIDC_CLIENT_SECRET || "").trim();
  const redirectUri = String(process.env.OIDC_REDIRECT_URI || "").trim();
  const secretRequired = getTokenEndpointAuthMethod() !== "none";
  if (!issuer || !clientId || (secretRequired && !clientSecret) || !redirectUri) return null;
  return { issuer, clientId, clientSecret, redirectUri };
}

export function isOidcEnabled() {
  if (process.env.OIDC_ENABLED !== "true") return false;
  return !!getRequiredConfig();
}

export const currentOidcIssuer = () =>
  process.env.OIDC_ENABLED === "true" ? (getRequiredConfig()?.issuer ?? null) : null;

export const isOidcOnly = () => process.env.OIDC_ONLY === "true" && isOidcEnabled();

export function getOidcBootstrapInfo() {
  if (!isOidcEnabled()) {
    return {
      oidcEnabled: false,
      oidcLogoutUrl: null,
      oidcOnly: false,
    };
  }
  return {
    oidcEnabled: true,
    oidcLogoutUrl: process.env.OIDC_LOGOUT_URL || null,
    oidcOnly: isOidcOnly(),
  };
}

function getScopes() {
  const scopes = String(process.env.OIDC_SCOPES || "openid profile email")
    .trim()
    .replace(/\s+/g, " ");
  return scopes || "openid profile email";
}

function getUsernameClaim() {
  return (
    String(process.env.OIDC_USERNAME_CLAIM || "preferred_username").trim() || "preferred_username"
  );
}

function getGroupsClaim() {
  return String(process.env.OIDC_GROUPS_CLAIM || "").trim();
}

function getTokenEndpointAuthMethod() {
  const method = String(process.env.OIDC_TOKEN_ENDPOINT_AUTH_METHOD || "client_secret_basic")
    .trim()
    .toLowerCase();
  return method || "client_secret_basic";
}

function buildClientAuthentication(
  client: typeof OpenIdClient,
  method: string,
  clientSecret: string,
) {
  switch (method) {
    case "client_secret_post":
      return client.ClientSecretPost(clientSecret);
    case "none":
      return client.None();
    case "client_secret_basic":
      return client.ClientSecretBasic(clientSecret);
    default:
      throw new Error(
        `Unsupported OIDC_TOKEN_ENDPOINT_AUTH_METHOD "${method}" (expected client_secret_basic, client_secret_post, or none)`,
      );
  }
}

function generateUniqueUsername(base: string) {
  const trimmed = String(base || "")
    .trim()
    .toLowerCase();
  if (!trimmed) return trimmed;
  if (!userOps.getUserByUsername(trimmed)) return trimmed;
  for (let suffix = 2; suffix < 1000; suffix += 1) {
    const candidate = `${trimmed}-${suffix}`;
    if (!userOps.getUserByUsername(candidate)) return candidate;
  }
  throw new Error("Could not generate a unique username for OIDC provisioning");
}

function normalizeGroups(value: unknown) {
  if (Array.isArray(value)) {
    return value
      .map((item) =>
        String(item || "")
          .trim()
          .toLowerCase(),
      )
      .filter(Boolean);
  }
  if (value == null) return [];
  return String(value)
    .split(/[,\s]+/)
    .map((item) => item.trim().toLowerCase())
    .filter(Boolean);
}

export function resolveOidcRole(username: string | null | undefined, claims: OidcClaims = {}) {
  const adminUsers = parseCsv(process.env.OIDC_ADMIN_USERS).map((u) => u.toLowerCase());
  if (adminUsers.includes(String(username || "").toLowerCase())) return "admin";

  const groupsClaim = getGroupsClaim();
  if (groupsClaim) {
    const groups = normalizeGroups(claims[groupsClaim]);
    const adminGroups = parseCsv(process.env.OIDC_ADMIN_GROUPS).map((g) => g.toLowerCase());
    if (groups.some((g) => adminGroups.includes(g))) return "admin";
  }

  return (process.env.OIDC_DEFAULT_ROLE || "user").trim().toLowerCase() === "admin"
    ? "admin"
    : "user";
}

function assertOidcGroupAllowed(claims: OidcClaims) {
  const allowedGroups = parseCsv(process.env.OIDC_ALLOWED_GROUPS).map((g) => g.toLowerCase());
  if (!allowedGroups.length) return;

  const groupsClaim = getGroupsClaim();
  const groups = groupsClaim ? normalizeGroups(claims[groupsClaim]) : [];
  if (groups.some((g) => allowedGroups.includes(g))) return;
  throw Object.assign(new Error("Your account is not in a group that can sign in to Aurral"), {
    status: 403,
  });
}

export function resolveOidcUsername(claims: OidcClaims = {}) {
  const claimName = getUsernameClaim();
  const primary = String(claims[claimName] || "").trim();
  if (primary) return primary.toLowerCase();
  const email = String(claims.email || "").trim();
  if (email) return email.toLowerCase();
  return "";
}

async function fetchEffectiveClaims(oidc: DiscoveryConfig, tokens: OidcTokens, claims: OidcClaims) {
  if (!claims.sub || !tokens.access_token) return claims;

  try {
    const client = await loadOpenIdClient();
    const userInfo = await client.fetchUserInfo(oidc, tokens.access_token, claims.sub);
    const effectiveClaims = { ...claims, ...userInfo };
    const groupsClaim = getGroupsClaim();
    if (groupsClaim) {
      effectiveClaims[groupsClaim] = claims[groupsClaim];
    }
    return effectiveClaims;
  } catch {
    return claims;
  }
}

function discoveryFailure(error: unknown) {
  const cause = error instanceof Error ? error.cause : undefined;
  let reason: string | undefined;
  if (cause instanceof Response) reason = `HTTP ${cause.status}`;
  else if (cause instanceof Error) reason = cause.message;
  return [error instanceof Error ? error.message : String(error), reason]
    .filter(Boolean)
    .join(": ");
}

async function getDiscoveryConfig() {
  const config = getRequiredConfig();
  if (!config) {
    throw new Error("OIDC is not configured");
  }
  const authMethod = getTokenEndpointAuthMethod();
  const key = `${config.issuer}|${config.clientId}|${config.clientSecret}|${config.redirectUri}|${authMethod}`;
  if (discoveryConfig && discoveryKey === key) return { config, oidc: discoveryConfig };
  const client = await loadOpenIdClient();
  const issuerUrl = new URL(config.issuer);
  const discoveryOptions =
    issuerUrl.protocol === "http:" ? { execute: [client.allowInsecureRequests] } : undefined;
  const clientAuthentication = buildClientAuthentication(client, authMethod, config.clientSecret);
  try {
    discoveryConfig = await client.discovery(
      issuerUrl,
      config.clientId,
      config.clientSecret,
      clientAuthentication,
      discoveryOptions,
    );
  } catch (error) {
    throw new Error(`OIDC discovery for ${config.issuer} failed: ${discoveryFailure(error)}`, {
      cause: error,
    });
  }
  discoveryKey = key;
  return { config, oidc: discoveryConfig };
}

function toDisplayName(claims: OidcClaims) {
  return resolveOidcUsername(claims) || String(claims.email || "").trim() || null;
}

function resolveOidcSessionUser(config: { issuer: string }, claims: OidcClaims) {
  const subject = String(claims.sub || "").trim();
  if (!subject) {
    throw Object.assign(new Error("OIDC identity did not include a usable subject"), {
      status: 400,
    });
  }

  const existingIdentity = userIdentityOps.findByProvider("oidc", config.issuer, subject);
  if (existingIdentity) {
    const user = userOps.getUserById(existingIdentity.userId);
    if (!user) {
      throw Object.assign(new Error("Linked OIDC identity has no matching user"), {
        status: 500,
      });
    }
    if (user.status !== "active") {
      throw Object.assign(new Error("This account has been suspended or disabled"), {
        status: 403,
      });
    }
    if (user.isProtected) {
      return toResolvedUser(user);
    }
    const role = resolveOidcRole(resolveOidcUsername(claims) || user.username, claims);
    if (role !== user.role || user.roleSource !== "oidc") {
      userOps.updateUser(user.id, { role, roleSource: "oidc" });
      return toResolvedUser(userOps.getUserById(user.id));
    }
    return toResolvedUser(user);
  }

  const baseUsername = resolveOidcUsername(claims);
  if (!baseUsername) {
    throw Object.assign(new Error("OIDC identity did not include a usable username"), {
      status: 400,
    });
  }

  const role = resolveOidcRole(baseUsername, claims);

  const uniqueUsername = generateUniqueUsername(baseUsername);
  const provisionUser = db.transaction(() => {
    const created = createSystemProvisionedUser(uniqueUsername, role);
    if (!created?.id || created.id < 0) {
      throw Object.assign(new Error("Failed to provision OIDC user"), { status: 500 });
    }
    userOps.updateUser(created.id, { roleSource: "oidc" });
    userIdentityOps.link(created.id, {
      providerType: "oidc",
      providerKey: config.issuer,
      subject,
      displayName: toDisplayName(claims),
    });
    return userOps.getUserById(created.id);
  });
  return toResolvedUser(provisionUser());
}

function buildCallbackUrl(query: Record<string, string>) {
  const redirectUri = getRequiredConfig()?.redirectUri;
  if (!redirectUri) throw new Error("OIDC_REDIRECT_URI is required");
  const url = new URL(redirectUri);
  for (const [key, value] of Object.entries(query)) url.searchParams.set(key, value);
  return url;
}

export async function startOidcLogin({
  mode = "login",
  linkUserId = null,
  secure = false,
  app = null,
}: {
  mode?: "login" | "link";
  linkUserId?: number | null;
  secure?: boolean;
  app?: OidcApp | null;
} = {}) {
  if (!isOidcEnabled()) return null;

  const client = await loadOpenIdClient();
  const { config, oidc } = await getDiscoveryConfig();
  const codeVerifier = client.randomPKCECodeVerifier();
  const codeChallenge = await client.calculatePKCECodeChallenge(codeVerifier);
  const state = client.randomState();
  const nonce = client.randomNonce();
  const transactionId = client.randomState();

  pruneExpired(pendingLogins);
  pendingLogins.set(state, {
    codeVerifier,
    nonce,
    transactionId,
    expiresAt: Date.now() + STATE_TTL_MS,
    mode,
    linkUserId,
    app,
  });

  const parameters = {
    redirect_uri: config.redirectUri,
    scope: getScopes(),
    code_challenge: codeChallenge,
    code_challenge_method: "S256",
    state,
    nonce,
  };

  const redirectTo = client.buildAuthorizationUrl(oidc, parameters);
  return { authUrl: redirectTo.href, cookie: transactionCookie(transactionId, secure) };
}

function linkOidcIdentity(
  config: { issuer: string },
  claims: OidcClaims,
  linkUserId: number | null,
) {
  const linkUser = userOps.getUserById(linkUserId);
  if (!linkUser) {
    throw Object.assign(new Error("Linking user no longer exists"), { status: 400 });
  }
  if (linkUser.status !== "active") {
    throw Object.assign(new Error("This account has been suspended or disabled"), { status: 403 });
  }
  const subject = String(claims.sub || "").trim();
  if (!subject) {
    throw Object.assign(new Error("OIDC identity did not include a usable subject"), {
      status: 400,
    });
  }
  const existing = userIdentityOps.findByProvider("oidc", config.issuer, subject);
  if (existing && existing.userId !== linkUser.id) {
    throw Object.assign(
      new Error("This single sign-on account is already linked to another user"),
      {
        status: 409,
      },
    );
  }
  if (!existing) {
    userIdentityOps.link(linkUser.id, {
      providerType: "oidc",
      providerKey: config.issuer,
      subject,
      displayName: toDisplayName(claims),
    });
  }
  return toResolvedUser(userOps.getUserById(linkUser.id));
}

export const oidcCallbackDestination = (state: string | undefined) =>
  pendingLogins.get(state || "")?.app?.redirect ?? "/sso/complete";

export const oidcCallbackRedirect = (
  destination: string,
  result: { code: string } | { error: string },
) => {
  const separator = isLoopbackOidcRedirect(destination) ? "?" : "#";
  return "code" in result
    ? `${destination}${separator}code=${encodeURIComponent(result.code)}`
    : `${destination}${separator}error=${encodeURIComponent(result.error)}`;
};

export async function handleOidcCallback(
  query: Record<string, string>,
  cookie: string | undefined,
) {
  if (!isOidcEnabled()) {
    throw Object.assign(new Error("OIDC is not enabled"), { status: 404 });
  }

  const state = query.state || "";
  const transactionId = getTransactionCookie(cookie);
  pruneExpired(pendingLogins);
  const pending = pendingLogins.get(state);
  pendingLogins.delete(state);
  if (!pending || pending.expiresAt <= Date.now() || pending.transactionId !== transactionId) {
    throw Object.assign(new Error("OIDC login session expired"), { status: 400 });
  }

  const client = await loadOpenIdClient();
  const { config, oidc } = await getDiscoveryConfig();
  const tokens = await client.authorizationCodeGrant(oidc, buildCallbackUrl(query), {
    pkceCodeVerifier: pending.codeVerifier,
    expectedState: state,
    expectedNonce: pending.nonce,
    idTokenExpected: true,
  });

  const claims = await fetchEffectiveClaims(oidc, tokens, tokens.claims() || {});
  assertOidcGroupAllowed(claims);
  const linked = pending.mode === "link";
  const user = linked
    ? linkOidcIdentity(config, claims, pending.linkUserId)
    : resolveOidcSessionUser(config, claims);

  const code = client.randomState();
  pruneExpired(pendingExchanges);
  pendingExchanges.set(code, {
    expiresAt: Date.now() + EXCHANGE_TTL_MS,
    transactionId,
    codeChallenge: pending.app?.codeChallenge ?? null,
    linked,
    user,
  });
  return {
    code,
    linked,
    user,
  };
}

function verifierMatches(codeVerifier: string, codeChallenge: string) {
  const computed = Buffer.from(createHash("sha256").update(codeVerifier).digest("base64url"));
  const expected = Buffer.from(codeChallenge);
  return computed.length === expected.length && timingSafeEqual(computed, expected);
}

export function exchangeOidcCallback(
  code: string | null | undefined,
  request: ExchangeRequest,
  codeVerifier?: string,
) {
  if (!isOidcEnabled()) {
    throw Object.assign(new Error("OIDC is not enabled"), { status: 404 });
  }

  const exchangeCode = String(code || "");
  pruneExpired(pendingExchanges);
  const pending = pendingExchanges.get(exchangeCode);
  const proven = pending?.codeChallenge
    ? !!codeVerifier && verifierMatches(codeVerifier, pending.codeChallenge)
    : pending?.transactionId === getTransactionCookie(request.cookie);
  if (!pending || pending.expiresAt <= Date.now() || !proven) {
    throw Object.assign(new Error("OIDC login session expired"), { status: 400 });
  }

  pendingExchanges.delete(exchangeCode);
  if (pending.linked) {
    return { linked: true, user: pending.user };
  }
  if (!pending.user) {
    throw Object.assign(new Error("OIDC login session expired"), { status: 400 });
  }
  const session = createSession(pending.user.id, request.ip, request.userAgent);
  return {
    linked: false,
    token: session.token,
    expiresAt: session.expiresAt,
    user: pending.user,
  };
}

export const clearedOidcTransactionCookie = (secure: boolean) => transactionCookie("", secure, 0);
