import type { AurralDesktop } from "../../../lib/desktop.ts";
import { isRecord } from "../../../lib/isRecord.ts";

export function connectAddressFromHash(hash: string): string | null {
  try {
    const url = new URL(hash.replace(/^#/, ""));
    const valid =
      url.protocol === "https:" &&
      url.hostname.endsWith(".aurral.dev") &&
      !url.username &&
      !url.password &&
      url.href === `${url.origin}/`;
    return valid ? url.origin : null;
  } catch {
    return null;
  }
}

export const HUB_ORIGIN = (import.meta.env.VITE_HUB_ORIGIN || "https://aurral.org").replace(
  /\/+$/,
  "",
);

const SESSION_KEY = "aurral.connect.session";
const LAST_METHOD_KEY = "aurral.connect.last-method";
const ONBOARDING_OPTOUT_KEY = "aurral.connect.onboarding-opt-out";
const PKCE_KEY = "aurral.connect.pkce";
const LOGIN_NOTICE_KEY = "aurral.connect.login-notice";

export interface ConnectSession {
  token: string;
  expiresAt: number;
  handle: string | null;
  accountId?: string | null;
  origin?: string;
  method?: string | null;
}

export interface HubAuthConfig {
  emailEnabled: boolean;
  providers: { id: string; label: string }[];
}

export interface HubAccountProfile {
  account: {
    id: string;
    handle: string | null;
    provider: string | null;
    email: string | null;
    signedInLabel: string;
  };
  entitlement: {
    status: "none" | "trial" | "active" | "past_due" | "canceled";
    active: boolean;
    maxServers: number;
    currentPeriodEnd: number | null;
    trialAvailable: boolean;
    polarCustomerId: string | null;
    polarSubscriptionId: string | null;
    cancelAtPeriodEnd: boolean;
    billingInterval: "month" | "year" | null;
  };
  billing: {
    hasMonthlyPlan: boolean;
    hasYearlyPlan: boolean;
    portalConfigured: boolean;
    hasManagedSubscription: boolean;
  };
  ownedServers: {
    instanceId: string;
    name: string;
    slug: string;
    connectUrl: string;
    online: boolean;
    lastSeenAt: number | null;
  }[];
  links: {
    id: string;
    userName: string;
    linkedAt: number;
    publicCount: number;
  }[];
}

export type HandleAvailability = "available" | "invalid" | "reserved" | "not_allowed" | "taken";

export const normalizeHubOrigin = (origin?: string | null) =>
  (origin?.trim() || HUB_ORIGIN).replace(/\/+$/, "");

export interface ConnectDiscoveredServer {
  instanceId: string;
  name: string;
  slug: string;
  connectUrl: string;
  lanHints: string[];
  localUserName: string;
  online: boolean;
  lastSeenAt: number | null;
  isOwner: boolean;
}

export interface ConnectDiscoveryResult {
  account: { id: string; handle: string | null };
  hasLinkedServers: boolean | null;
  servers: ConnectDiscoveredServer[];
}

export interface ConnectReauthTarget {
  returnTo: string | null;
  instanceId: string | null;
  serverAddress: string | null;
  expectedUserId: number | null;
  expectedUsername: string | null;
}

export type ConnectExchangeResult =
  | { ok: true; address: string; sessionToken: string; username: string; userId?: number }
  | {
      ok: false;
      reason:
        | "sign_in_off"
        | "account_not_linked"
        | "ambiguous_link"
        | "offline"
        | "rate_limited"
        | "subscription_required"
        | "unauthorized"
        | "failed";
    };

function toBase64Url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function randomBase64Url(byteLength: number): string {
  const bytes = new Uint8Array(byteLength);
  crypto.getRandomValues(bytes);
  return toBase64Url(bytes);
}

async function sha256Base64Url(value: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return toBase64Url(new Uint8Array(digest));
}

export const connectRedirectUri = () => `${window.location.origin}/connect/callback`;

export function readConnectSession(expectedOrigin?: string | null): ConnectSession | null {
  try {
    const parsed: unknown = JSON.parse(localStorage.getItem(SESSION_KEY) || "null");
    if (
      isRecord(parsed) &&
      typeof parsed.token === "string" &&
      typeof parsed.expiresAt === "number" &&
      parsed.expiresAt > Date.now()
    ) {
      const origin =
        typeof parsed.origin === "string" ? normalizeHubOrigin(parsed.origin) : HUB_ORIGIN;
      if (expectedOrigin && origin !== normalizeHubOrigin(expectedOrigin)) return null;
      return {
        token: parsed.token,
        expiresAt: parsed.expiresAt,
        handle: typeof parsed.handle === "string" ? parsed.handle : null,
        accountId: typeof parsed.accountId === "string" ? parsed.accountId : null,
        origin,
        method: typeof parsed.method === "string" ? parsed.method : null,
      };
    }
  } catch {}
  return null;
}

export function writeConnectSession(session: ConnectSession | null) {
  if (!session) {
    localStorage.removeItem(SESSION_KEY);
    return;
  }
  localStorage.setItem(
    SESSION_KEY,
    JSON.stringify({
      ...session,
      origin: normalizeHubOrigin(session.origin),
    }),
  );
}

export function readLastAuthMethod(): string | null {
  try {
    const value = localStorage.getItem(LAST_METHOD_KEY);
    return value && value.trim() ? value.trim() : null;
  } catch {
    return null;
  }
}

export function writeLastAuthMethod(method: string | null) {
  try {
    if (!method) {
      localStorage.removeItem(LAST_METHOD_KEY);
    } else {
      localStorage.setItem(LAST_METHOD_KEY, method);
    }
  } catch {}
}

export function hasConnectOnboardingOptOut(accountId: string): boolean {
  try {
    const parsed: unknown = JSON.parse(localStorage.getItem(ONBOARDING_OPTOUT_KEY) || "[]");
    return Array.isArray(parsed) && parsed.includes(accountId);
  } catch {
    return false;
  }
}

export function setConnectOnboardingOptOut(accountId: string) {
  try {
    const parsed: unknown = JSON.parse(localStorage.getItem(ONBOARDING_OPTOUT_KEY) || "[]");
    const list = Array.isArray(parsed)
      ? parsed.filter((entry): entry is string => typeof entry === "string")
      : [];
    if (!list.includes(accountId)) {
      localStorage.setItem(ONBOARDING_OPTOUT_KEY, JSON.stringify([...list, accountId]));
    }
  } catch {}
}

export function setHostedLoginNotice(address: string, message: string) {
  try {
    sessionStorage.setItem(LOGIN_NOTICE_KEY, JSON.stringify({ address, message }));
  } catch {}
}

export function consumeHostedLoginNotice(address: string): string | null {
  try {
    const raw = sessionStorage.getItem(LOGIN_NOTICE_KEY);
    if (!raw) return null;
    sessionStorage.removeItem(LOGIN_NOTICE_KEY);
    const parsed: unknown = JSON.parse(raw);
    if (
      isRecord(parsed) &&
      parsed.address === address &&
      typeof parsed.message === "string" &&
      parsed.message.trim()
    ) {
      return parsed.message;
    }
  } catch {}
  return null;
}

export function normalizeConnectReturnTo(path: string | null | undefined): string | null {
  if (!path || !path.startsWith("/") || path.startsWith("//") || /[\r\n\\]/.test(path)) {
    return null;
  }
  const pathname = path.split(/[?#]/, 1)[0] ?? "";
  if (pathname === "/connect" || pathname === "/connect/callback" || pathname === "/pair") {
    return null;
  }
  return path;
}

async function authorizeUrl(
  clientId: "hosted" | "desktop",
  redirectUri: string,
  options?: Partial<ConnectReauthTarget>,
) {
  const codeVerifier = randomBase64Url(32);
  const state = randomBase64Url(16);
  const returnTo = normalizeConnectReturnTo(options?.returnTo);
  const instanceId =
    typeof options?.instanceId === "string" && options.instanceId.trim()
      ? options.instanceId.trim()
      : null;
  const serverAddress =
    typeof options?.serverAddress === "string" && options.serverAddress.trim()
      ? options.serverAddress.trim()
      : null;
  const expectedUserId =
    typeof options?.expectedUserId === "number" && Number.isInteger(options.expectedUserId)
      ? options.expectedUserId
      : null;
  const expectedUsername =
    typeof options?.expectedUsername === "string" && options.expectedUsername.trim()
      ? options.expectedUsername.trim().toLowerCase()
      : null;
  sessionStorage.setItem(
    PKCE_KEY,
    JSON.stringify({
      codeVerifier,
      state,
      redirectUri,
      returnTo,
      instanceId,
      serverAddress,
      expectedUserId,
      expectedUsername,
    }),
  );
  const url = new URL(`${HUB_ORIGIN}/connect/authorize`);
  url.searchParams.set("client_id", clientId);
  url.searchParams.set("redirect_uri", redirectUri);
  url.searchParams.set("code_challenge", await sha256Base64Url(codeVerifier));
  url.searchParams.set("state", state);
  return url.toString();
}

export async function startConnectSignIn(options?: Partial<ConnectReauthTarget>) {
  window.location.assign(await authorizeUrl("hosted", connectRedirectUri(), options));
}

export async function signInWithDesktop(
  bridge: AurralDesktop,
): Promise<{ ok: true; session: ConnectSession } | { ok: false; cancelled: boolean }> {
  const redirectUri = await bridge.invoke("signIn:begin");
  const outcome = await bridge.invoke("signIn:finish", await authorizeUrl("desktop", redirectUri));
  if ("error" in outcome) return { ok: false, cancelled: outcome.error === "cancelled" };
  const result = await completeConnectCallback(outcome.code, outcome.state);
  return result.ok ? { ok: true, session: result.session } : { ok: false, cancelled: false };
}

export async function completeConnectCallback(
  code: string,
  state: string,
): Promise<
  | {
      ok: true;
      session: ConnectSession;
      reauth: ConnectReauthTarget | null;
    }
  | { ok: false }
> {
  let stored: unknown = null;
  try {
    stored = JSON.parse(sessionStorage.getItem(PKCE_KEY) || "null");
    sessionStorage.removeItem(PKCE_KEY);
  } catch {
    return { ok: false };
  }
  if (
    !isRecord(stored) ||
    typeof stored.codeVerifier !== "string" ||
    typeof stored.state !== "string" ||
    typeof stored.redirectUri !== "string" ||
    stored.state !== state
  ) {
    return { ok: false };
  }

  const response = await fetch(`${HUB_ORIGIN}/v1/connect/token`, {
    method: "POST",
    credentials: "omit",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      code,
      codeVerifier: stored.codeVerifier,
      redirectUri: stored.redirectUri,
    }),
    signal: AbortSignal.timeout(15_000),
  }).catch(() => null);
  const body: unknown = response?.ok ? await response.json().catch(() => null) : null;
  if (!isRecord(body) || typeof body.token !== "string" || typeof body.expiresAt !== "number") {
    return { ok: false };
  }
  const session: ConnectSession = { token: body.token, expiresAt: body.expiresAt, handle: null };
  writeConnectSession(session);
  const returnTo =
    typeof stored.returnTo === "string" ? normalizeConnectReturnTo(stored.returnTo) : null;
  const instanceId = typeof stored.instanceId === "string" ? stored.instanceId : null;
  const serverAddress = typeof stored.serverAddress === "string" ? stored.serverAddress : null;
  const expectedUserId =
    typeof stored.expectedUserId === "number" && Number.isInteger(stored.expectedUserId)
      ? stored.expectedUserId
      : null;
  const expectedUsername =
    typeof stored.expectedUsername === "string" && stored.expectedUsername.trim()
      ? stored.expectedUsername.trim().toLowerCase()
      : null;
  const reauth =
    returnTo || instanceId || serverAddress || expectedUserId !== null || expectedUsername
      ? { returnTo, instanceId, serverAddress, expectedUserId, expectedUsername }
      : null;
  return { ok: true, session, reauth };
}

const parseDiscoveredServer = (value: unknown): ConnectDiscoveredServer | null => {
  if (
    !isRecord(value) ||
    typeof value.instanceId !== "string" ||
    typeof value.name !== "string" ||
    typeof value.slug !== "string" ||
    typeof value.connectUrl !== "string" ||
    typeof value.localUserName !== "string" ||
    typeof value.online !== "boolean"
  ) {
    return null;
  }
  const lanHints = Array.isArray(value.lanHints)
    ? value.lanHints.filter((entry): entry is string => typeof entry === "string")
    : [];
  return {
    instanceId: value.instanceId,
    name: value.name,
    slug: value.slug,
    connectUrl: value.connectUrl,
    lanHints,
    localUserName: value.localUserName,
    online: value.online,
    lastSeenAt: typeof value.lastSeenAt === "number" ? value.lastSeenAt : null,
    isOwner: value.isOwner === true,
  };
};

export async function fetchConnectServers(
  token: string,
  hubOrigin?: string | null,
): Promise<
  { ok: true; data: ConnectDiscoveryResult } | { ok: false; reason: "unauthorized" | "failed" }
> {
  const origin = normalizeHubOrigin(hubOrigin);
  const response = await fetch(`${origin}/v1/connect/servers`, {
    method: "GET",
    credentials: "omit",
    headers: { Authorization: `Bearer ${token}` },
    signal: AbortSignal.timeout(15_000),
  }).catch(() => null);
  if (!response) return { ok: false, reason: "failed" };
  if (response.status === 401) {
    writeConnectSession(null);
    return { ok: false, reason: "unauthorized" };
  }
  const body: unknown = response.ok ? await response.json().catch(() => null) : null;
  if (!isRecord(body) || !isRecord(body.account) || !Array.isArray(body.servers)) {
    return { ok: false, reason: "failed" };
  }
  const handle = typeof body.account.handle === "string" ? body.account.handle : null;
  const id = typeof body.account.id === "string" ? body.account.id : "";
  const existing = readConnectSession(origin);
  if (
    existing &&
    existing.token === token &&
    (existing.handle !== handle || existing.accountId !== id)
  ) {
    writeConnectSession({ ...existing, handle, accountId: id || existing.accountId });
  }
  const servers = body.servers
    .map(parseDiscoveredServer)
    .filter((entry): entry is ConnectDiscoveredServer => entry !== null);
  const hasLinkedServers =
    typeof body.hasLinkedServers === "boolean" ? body.hasLinkedServers : null;
  return { ok: true, data: { account: { id, handle }, hasLinkedServers, servers } };
}

export async function signOutConnect(hubOrigin?: string | null) {
  const session = readConnectSession(hubOrigin);
  writeConnectSession(null);
  if (!session) return;
  const origin = normalizeHubOrigin(hubOrigin ?? session.origin);
  await fetch(`${origin}/v1/connect/sign-out`, {
    method: "POST",
    credentials: "omit",
    headers: { Authorization: `Bearer ${session.token}` },
    signal: AbortSignal.timeout(5_000),
  }).catch(() => undefined);
}

async function postAssertionExchange(
  baseUrl: string,
  assertion: string,
  timeoutMs: number,
): Promise<Response | null> {
  return fetch(`${baseUrl}/api/auth/connect-exchange`, {
    method: "POST",
    credentials: "omit",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ assertion }),
    signal: AbortSignal.timeout(timeoutMs),
  }).catch(() => null);
}

function parseSessionResponse(
  body: unknown,
): { sessionToken: string; username: string; userId?: number } | null {
  const user = isRecord(body) && isRecord(body.user) ? body.user : null;
  if (!isRecord(body) || typeof body.token !== "string" || typeof user?.username !== "string") {
    return null;
  }
  const userId = typeof user.id === "number" && Number.isInteger(user.id) ? user.id : undefined;
  return {
    sessionToken: body.token,
    username: user.username,
    ...(userId !== undefined && { userId }),
  };
}

async function requestConnectAssertion(
  clientToken: string,
  instanceId: string,
): Promise<
  | { ok: true; token: string }
  | {
      ok: false;
      reason: "unauthorized" | "subscription_required" | "account_not_linked" | "failed";
    }
> {
  const assertionRes = await fetch(`${HUB_ORIGIN}/v1/connect/assertions`, {
    method: "POST",
    credentials: "omit",
    headers: {
      Authorization: `Bearer ${clientToken}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ instanceId }),
    signal: AbortSignal.timeout(15_000),
  }).catch(() => null);

  if (!assertionRes) return { ok: false, reason: "failed" };
  if (assertionRes.status === 401) {
    writeConnectSession(null);
    return { ok: false, reason: "unauthorized" };
  }
  const assertionBody: unknown = await assertionRes.json().catch(() => null);
  if (!assertionRes.ok) {
    const code =
      isRecord(assertionBody) && typeof assertionBody.error === "string" ? assertionBody.error : "";
    if (code === "subscription_required") return { ok: false, reason: "subscription_required" };
    if (code === "server_not_linked") return { ok: false, reason: "account_not_linked" };
    return { ok: false, reason: "failed" };
  }
  if (!isRecord(assertionBody) || typeof assertionBody.token !== "string") {
    return { ok: false, reason: "failed" };
  }
  return { ok: true, token: assertionBody.token };
}

export async function exchangeServerSession(
  clientToken: string,
  server: Pick<ConnectDiscoveredServer, "instanceId" | "connectUrl">,
  options: { preferredAddress?: string | null } = {},
): Promise<ConnectExchangeResult> {
  let assertion = await requestConnectAssertion(clientToken, server.instanceId);
  if (!assertion.ok) return assertion;

  const preferred = options.preferredAddress?.trim() || null;
  if (preferred && preferred !== server.connectUrl) {
    const lanRes = await postAssertionExchange(preferred, assertion.token, 5_000);
    if (lanRes?.ok) {
      const parsed = parseSessionResponse(await lanRes.json().catch(() => null));
      if (parsed) return { ok: true, address: preferred, ...parsed };
    }
    assertion = await requestConnectAssertion(clientToken, server.instanceId);
    if (!assertion.ok) return assertion;
  }

  const exchangeRes = await postAssertionExchange(server.connectUrl, assertion.token, 15_000);

  if (!exchangeRes) return { ok: false, reason: "offline" };
  if (exchangeRes.status === 503) return { ok: false, reason: "offline" };
  if (exchangeRes.status === 429) return { ok: false, reason: "rate_limited" };

  const exchangeBody: unknown = await exchangeRes.json().catch(() => null);
  if (!exchangeRes.ok) {
    const code =
      isRecord(exchangeBody) && typeof exchangeBody.error === "string" ? exchangeBody.error : "";
    if (code === "connect_sign_in_disabled") return { ok: false, reason: "sign_in_off" };
    if (code === "account_not_linked") return { ok: false, reason: "account_not_linked" };
    if (code === "ambiguous_account_link") return { ok: false, reason: "ambiguous_link" };
    return { ok: false, reason: "failed" };
  }

  const parsed = parseSessionResponse(exchangeBody);
  if (!parsed) return { ok: false, reason: "failed" };
  return { ok: true, address: server.connectUrl, ...parsed };
}

export async function approveConnectLink(
  clientToken: string,
  code: string,
  hubOrigin?: string | null,
): Promise<{ ok: true } | { ok: false; reason: "unauthorized" | "handle_required" | "failed" }> {
  const origin = normalizeHubOrigin(hubOrigin);
  const response = await fetch(`${origin}/v1/connect/links/approve`, {
    method: "POST",
    credentials: "omit",
    headers: {
      Authorization: `Bearer ${clientToken}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ code }),
    signal: AbortSignal.timeout(15_000),
  }).catch(() => null);
  if (!response) return { ok: false, reason: "failed" };
  if (response.status === 401) {
    writeConnectSession(null);
    return { ok: false, reason: "unauthorized" };
  }
  const body: unknown = await response.json().catch(() => null);
  if (response.status === 403 && isRecord(body) && body.error === "handle_required") {
    return { ok: false, reason: "handle_required" };
  }
  if (!response.ok || !isRecord(body) || body.ok !== true) return { ok: false, reason: "failed" };
  return { ok: true };
}

export async function removeConnectServer(
  clientToken: string,
  instanceId: string,
  hubOrigin?: string | null,
): Promise<{ ok: true } | { ok: false; reason: "unauthorized" | "failed" }> {
  const origin = normalizeHubOrigin(hubOrigin);
  const response = await fetch(`${origin}/v1/connect/servers/${encodeURIComponent(instanceId)}`, {
    method: "DELETE",
    credentials: "omit",
    headers: { Authorization: `Bearer ${clientToken}` },
    signal: AbortSignal.timeout(15_000),
  }).catch(() => null);
  if (!response) return { ok: false, reason: "failed" };
  if (response.status === 401) {
    writeConnectSession(null);
    return { ok: false, reason: "unauthorized" };
  }
  return response.ok ? { ok: true } : { ok: false, reason: "failed" };
}

export async function fetchHubAuthConfig(hubOrigin?: string | null): Promise<HubAuthConfig | null> {
  const origin = normalizeHubOrigin(hubOrigin);
  const response = await fetch(`${origin}/v1/connect/auth/config`, {
    method: "GET",
    credentials: "omit",
    signal: AbortSignal.timeout(10_000),
  }).catch(() => null);
  const body: unknown = response?.ok ? await response.json().catch(() => null) : null;
  if (!isRecord(body) || typeof body.emailEnabled !== "boolean" || !Array.isArray(body.providers)) {
    return null;
  }
  const providers = body.providers
    .filter(
      (entry): entry is { id: string; label: string } =>
        isRecord(entry) && typeof entry.id === "string" && typeof entry.label === "string",
    )
    .map((entry) => ({ id: entry.id, label: entry.label }));
  return { emailEnabled: body.emailEnabled, providers };
}

export async function startHubEmailOtp(
  email: string,
  hubOrigin?: string | null,
): Promise<
  | { ok: true; expiresAt: number }
  | { ok: false; error: "email_invalid" | "rate_limited" | "email_unconfigured" | "failed" }
> {
  const origin = normalizeHubOrigin(hubOrigin);
  const response = await fetch(`${origin}/v1/connect/auth/email/start`, {
    method: "POST",
    credentials: "omit",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ email }),
    signal: AbortSignal.timeout(15_000),
  }).catch(() => null);
  if (!response) return { ok: false, error: "failed" };
  const body: unknown = await response.json().catch(() => null);
  if (!response.ok) {
    const code = isRecord(body) && typeof body.error === "string" ? body.error : "";
    if (code === "email_invalid") return { ok: false, error: "email_invalid" };
    if (code === "rate_limited" || response.status === 429)
      return { ok: false, error: "rate_limited" };
    if (code === "email_unconfigured") return { ok: false, error: "email_unconfigured" };
    return { ok: false, error: "failed" };
  }
  if (!isRecord(body) || typeof body.expiresAt !== "number") return { ok: false, error: "failed" };
  return { ok: true, expiresAt: body.expiresAt };
}

export async function verifyHubEmailOtp(
  email: string,
  code: string,
  options: { hubOrigin?: string | null; clientId?: "hosted" | "desktop" | "web" } = {},
): Promise<
  | { ok: true; session: ConnectSession }
  | { ok: false; error: "invalid_code" | "code_expired" | "rate_limited" | "failed" }
> {
  const origin = normalizeHubOrigin(options.hubOrigin);
  const response = await fetch(`${origin}/v1/connect/auth/email/verify`, {
    method: "POST",
    credentials: "omit",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ email, code, clientId: options.clientId ?? "web" }),
    signal: AbortSignal.timeout(15_000),
  }).catch(() => null);
  if (!response) return { ok: false, error: "failed" };
  const body: unknown = await response.json().catch(() => null);
  if (!response.ok) {
    const err = isRecord(body) && typeof body.error === "string" ? body.error : "";
    if (err === "code_expired") return { ok: false, error: "code_expired" };
    if (err === "invalid_code") return { ok: false, error: "invalid_code" };
    if (err === "rate_limited" || response.status === 429)
      return { ok: false, error: "rate_limited" };
    return { ok: false, error: "failed" };
  }
  if (!isRecord(body) || typeof body.token !== "string" || typeof body.expiresAt !== "number") {
    return { ok: false, error: "failed" };
  }
  const account = isRecord(body.account) ? body.account : null;
  const session: ConnectSession = {
    token: body.token,
    expiresAt: body.expiresAt,
    handle: account && typeof account.handle === "string" ? account.handle : null,
    accountId: account && typeof account.id === "string" ? account.id : null,
    origin,
    method: "email",
  };
  writeConnectSession(session);
  writeLastAuthMethod("email");
  return { ok: true, session };
}

export async function signInWithHubOAuthPopup(
  provider: string,
  options: {
    hubOrigin?: string | null;
    clientId?: "hosted" | "web";
    signal?: AbortSignal;
  } = {},
): Promise<
  { ok: true; session: ConnectSession } | { ok: false; reason: "blocked" | "cancelled" | "failed" }
> {
  const origin = normalizeHubOrigin(options.hubOrigin);
  const clientId = options.clientId ?? "web";
  const openerOrigin = window.location.origin;
  const codeVerifier = randomBase64Url(32);
  const state = randomBase64Url(16);
  const codeChallenge = await sha256Base64Url(codeVerifier);
  const redirectUri = `popup:${openerOrigin}`;

  const url = new URL(`${origin}/account/sign-in/${encodeURIComponent(provider)}`);
  url.searchParams.set("popup", "1");
  url.searchParams.set("client_id", clientId);
  url.searchParams.set("origin", openerOrigin);
  url.searchParams.set("code_challenge", codeChallenge);
  url.searchParams.set("state", state);

  const width = 480;
  const height = 640;
  const left = Math.max(0, Math.round(window.screenX + (window.outerWidth - width) / 2));
  const top = Math.max(0, Math.round(window.screenY + (window.outerHeight - height) / 2));
  const popup = window.open(
    url.toString(),
    "aurral-auth",
    `popup=yes,width=${width},height=${height},left=${left},top=${top}`,
  );
  if (!popup) return { ok: false, reason: "blocked" };

  const outcome = await new Promise<
    { ok: true; code: string } | { ok: false; reason: "cancelled" | "failed" }
  >((resolve) => {
    let settled = false;
    const finish = (
      result: { ok: true; code: string } | { ok: false; reason: "cancelled" | "failed" },
    ) => {
      if (settled) return;
      settled = true;
      window.removeEventListener("message", onMessage);
      window.clearInterval(closedPoll);
      options.signal?.removeEventListener("abort", onAbort);
      try {
        if (!popup.closed) popup.close();
      } catch {}
      resolve(result);
    };

    const onAbort = () => finish({ ok: false, reason: "cancelled" });
    if (options.signal?.aborted) {
      onAbort();
      return;
    }
    options.signal?.addEventListener("abort", onAbort);

    const onMessage = (event: MessageEvent) => {
      if (event.origin !== origin) return;
      const data: unknown = event.data;
      if (!isRecord(data) || data.type !== "aurral-connect-auth" || data.state !== state) return;
      if (data.ok === true && typeof data.code === "string") {
        finish({ ok: true, code: data.code });
      } else {
        finish({ ok: false, reason: "failed" });
      }
    };

    window.addEventListener("message", onMessage);
    const closedPoll = window.setInterval(() => {
      if (popup.closed) finish({ ok: false, reason: "cancelled" });
    }, 400);
  });

  if (!outcome.ok) return outcome;

  const response = await fetch(`${origin}/v1/connect/token`, {
    method: "POST",
    credentials: "omit",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ code: outcome.code, codeVerifier, redirectUri }),
    signal: AbortSignal.timeout(15_000),
  }).catch(() => null);
  const body: unknown = response?.ok ? await response.json().catch(() => null) : null;
  if (!isRecord(body) || typeof body.token !== "string" || typeof body.expiresAt !== "number") {
    return { ok: false, reason: "failed" };
  }
  const account = isRecord(body.account) ? body.account : null;
  const session: ConnectSession = {
    token: body.token,
    expiresAt: body.expiresAt,
    handle: account && typeof account.handle === "string" ? account.handle : null,
    accountId: account && typeof account.id === "string" ? account.id : null,
    origin,
    method: provider,
  };
  writeConnectSession(session);
  writeLastAuthMethod(provider);
  return { ok: true, session };
}

export async function checkHubHandle(
  token: string,
  handle: string,
  hubOrigin?: string | null,
): Promise<{ ok: true; status: HandleAvailability } | { ok: false }> {
  const origin = normalizeHubOrigin(hubOrigin);
  const response = await fetch(
    `${origin}/v1/connect/handle/check?handle=${encodeURIComponent(handle)}`,
    {
      method: "GET",
      credentials: "omit",
      headers: { Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(10_000),
    },
  ).catch(() => null);
  const body: unknown = response?.ok ? await response.json().catch(() => null) : null;
  if (
    !isRecord(body) ||
    (body.status !== "available" &&
      body.status !== "invalid" &&
      body.status !== "reserved" &&
      body.status !== "not_allowed" &&
      body.status !== "taken")
  ) {
    return { ok: false };
  }
  return { ok: true, status: body.status };
}

export async function claimHubHandle(
  token: string,
  handle: string,
  hubOrigin?: string | null,
): Promise<
  | { ok: true; handle: string }
  | { ok: false; error: Exclude<HandleAvailability, "available"> | "unauthorized" | "failed" }
> {
  const origin = normalizeHubOrigin(hubOrigin);
  const response = await fetch(`${origin}/v1/connect/handle`, {
    method: "POST",
    credentials: "omit",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify({ handle }),
    signal: AbortSignal.timeout(15_000),
  }).catch(() => null);
  if (!response) return { ok: false, error: "failed" };
  if (response.status === 401) {
    writeConnectSession(null);
    return { ok: false, error: "unauthorized" };
  }
  const body: unknown = await response.json().catch(() => null);
  if (!response.ok) {
    const err = isRecord(body) && typeof body.error === "string" ? body.error : "";
    if (err === "invalid" || err === "reserved" || err === "not_allowed" || err === "taken") {
      return { ok: false, error: err };
    }
    return { ok: false, error: "failed" };
  }
  if (!isRecord(body) || typeof body.handle !== "string") return { ok: false, error: "failed" };
  const existing = readConnectSession(origin);
  if (existing && existing.token === token) {
    writeConnectSession({ ...existing, handle: body.handle });
  }
  return { ok: true, handle: body.handle };
}

export async function approveHubServerSignIn(
  token: string,
  requestId: string,
  hubOrigin?: string | null,
): Promise<
  | { ok: true; code: string; expiresAt: number }
  | { ok: false; reason: "unauthorized" | "handle_required" | "rate_limited" | "failed" }
> {
  const origin = normalizeHubOrigin(hubOrigin);
  const response = await fetch(`${origin}/v1/connect/sign-in/approve`, {
    method: "POST",
    credentials: "omit",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify({ requestId }),
    signal: AbortSignal.timeout(15_000),
  }).catch(() => null);
  if (!response) return { ok: false, reason: "failed" };
  if (response.status === 401) {
    writeConnectSession(null);
    return { ok: false, reason: "unauthorized" };
  }
  if (response.status === 429) return { ok: false, reason: "rate_limited" };
  const body: unknown = await response.json().catch(() => null);
  if (response.status === 403 && isRecord(body) && body.error === "handle_required") {
    return { ok: false, reason: "handle_required" };
  }
  if (
    !response.ok ||
    !isRecord(body) ||
    typeof body.code !== "string" ||
    typeof body.expiresAt !== "number"
  ) {
    return { ok: false, reason: "failed" };
  }
  return { ok: true, code: body.code, expiresAt: body.expiresAt };
}

export async function fetchHubAccountProfile(
  token: string,
  hubOrigin?: string | null,
): Promise<
  { ok: true; profile: HubAccountProfile } | { ok: false; reason: "unauthorized" | "failed" }
> {
  const origin = normalizeHubOrigin(hubOrigin);
  const response = await fetch(`${origin}/v1/connect/me`, {
    method: "GET",
    credentials: "omit",
    headers: { Authorization: `Bearer ${token}` },
    signal: AbortSignal.timeout(15_000),
  }).catch(() => null);
  if (!response) return { ok: false, reason: "failed" };
  if (response.status === 401) {
    writeConnectSession(null);
    return { ok: false, reason: "unauthorized" };
  }
  const body: unknown = response.ok ? await response.json().catch(() => null) : null;
  if (
    !isRecord(body) ||
    !isRecord(body.account) ||
    !isRecord(body.entitlement) ||
    !isRecord(body.billing)
  ) {
    return { ok: false, reason: "failed" };
  }
  const account = body.account;
  const entitlement = body.entitlement;
  const billing = body.billing;
  const status =
    entitlement.status === "trial" ||
    entitlement.status === "active" ||
    entitlement.status === "past_due" ||
    entitlement.status === "canceled"
      ? entitlement.status
      : "none";
  const ownedServers = Array.isArray(body.ownedServers)
    ? body.ownedServers
        .filter(
          (entry): entry is HubAccountProfile["ownedServers"][number] =>
            isRecord(entry) &&
            typeof entry.instanceId === "string" &&
            typeof entry.name === "string" &&
            typeof entry.slug === "string" &&
            typeof entry.connectUrl === "string" &&
            typeof entry.online === "boolean",
        )
        .map((entry) => ({
          instanceId: entry.instanceId,
          name: entry.name,
          slug: entry.slug,
          connectUrl: entry.connectUrl,
          online: entry.online,
          lastSeenAt: typeof entry.lastSeenAt === "number" ? entry.lastSeenAt : null,
        }))
    : [];
  const links = Array.isArray(body.links)
    ? body.links
        .filter(
          (entry): entry is HubAccountProfile["links"][number] =>
            isRecord(entry) &&
            typeof entry.id === "string" &&
            typeof entry.userName === "string" &&
            typeof entry.linkedAt === "number" &&
            typeof entry.publicCount === "number",
        )
        .map((entry) => ({
          id: entry.id,
          userName: entry.userName,
          linkedAt: entry.linkedAt,
          publicCount: entry.publicCount,
        }))
    : [];
  const handle = typeof account.handle === "string" ? account.handle : null;
  const id = typeof account.id === "string" ? account.id : "";
  const existing = readConnectSession(origin);
  if (
    existing &&
    existing.token === token &&
    (existing.handle !== handle || existing.accountId !== id)
  ) {
    writeConnectSession({ ...existing, handle, accountId: id || existing.accountId });
  }
  return {
    ok: true,
    profile: {
      account: {
        id,
        handle,
        provider: typeof account.provider === "string" ? account.provider : null,
        email: typeof account.email === "string" ? account.email : null,
        signedInLabel:
          typeof account.signedInLabel === "string" ? account.signedInLabel : "Signed in",
      },
      entitlement: {
        status,
        active: entitlement.active === true,
        maxServers: typeof entitlement.maxServers === "number" ? entitlement.maxServers : 3,
        currentPeriodEnd:
          typeof entitlement.currentPeriodEnd === "number" ? entitlement.currentPeriodEnd : null,
        trialAvailable: entitlement.trialAvailable === true,
        polarCustomerId:
          typeof entitlement.polarCustomerId === "string" ? entitlement.polarCustomerId : null,
        polarSubscriptionId:
          typeof entitlement.polarSubscriptionId === "string"
            ? entitlement.polarSubscriptionId
            : null,
        cancelAtPeriodEnd: entitlement.cancelAtPeriodEnd === true,
        billingInterval:
          entitlement.billingInterval === "month" || entitlement.billingInterval === "year"
            ? entitlement.billingInterval
            : null,
      },
      billing: {
        hasMonthlyPlan: billing.hasMonthlyPlan === true,
        hasYearlyPlan: billing.hasYearlyPlan === true,
        portalConfigured: billing.portalConfigured === true,
        hasManagedSubscription: billing.hasManagedSubscription === true,
      },
      ownedServers,
      links,
    },
  };
}

export async function unlinkHubAccountLink(
  token: string,
  linkId: string,
  hubOrigin?: string | null,
): Promise<{ ok: true } | { ok: false; reason: "unauthorized" | "failed" }> {
  const origin = normalizeHubOrigin(hubOrigin);
  const response = await fetch(`${origin}/v1/connect/links/${encodeURIComponent(linkId)}`, {
    method: "DELETE",
    credentials: "omit",
    headers: { Authorization: `Bearer ${token}` },
    signal: AbortSignal.timeout(15_000),
  }).catch(() => null);
  if (!response) return { ok: false, reason: "failed" };
  if (response.status === 401) {
    writeConnectSession(null);
    return { ok: false, reason: "unauthorized" };
  }
  return response.ok ? { ok: true } : { ok: false, reason: "failed" };
}

export async function createHubBillingPortalUrl(
  token: string,
  options: { hubOrigin?: string | null; returnUrl?: string } = {},
): Promise<{ ok: true; url: string } | { ok: false; reason: "unauthorized" | "failed" }> {
  const origin = normalizeHubOrigin(options.hubOrigin);
  const response = await fetch(`${origin}/v1/connect/billing/portal`, {
    method: "POST",
    credentials: "omit",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify(options.returnUrl ? { returnUrl: options.returnUrl } : {}),
    signal: AbortSignal.timeout(15_000),
  }).catch(() => null);
  if (!response) return { ok: false, reason: "failed" };
  if (response.status === 401) {
    writeConnectSession(null);
    return { ok: false, reason: "unauthorized" };
  }
  const body: unknown = response.ok ? await response.json().catch(() => null) : null;
  if (!isRecord(body) || typeof body.url !== "string") return { ok: false, reason: "failed" };
  return { ok: true, url: body.url };
}

export async function createHubBillingCheckoutUrl(
  token: string,
  plan: "monthly" | "yearly",
  options: { hubOrigin?: string | null; returnUrl?: string } = {},
): Promise<{ ok: true; url: string } | { ok: false; reason: "unauthorized" | "failed" }> {
  const origin = normalizeHubOrigin(options.hubOrigin);
  const response = await fetch(`${origin}/v1/connect/billing/checkout`, {
    method: "POST",
    credentials: "omit",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify({ plan, ...(options.returnUrl && { returnUrl: options.returnUrl }) }),
    signal: AbortSignal.timeout(15_000),
  }).catch(() => null);
  if (!response) return { ok: false, reason: "failed" };
  if (response.status === 401) {
    writeConnectSession(null);
    return { ok: false, reason: "unauthorized" };
  }
  const body: unknown = response.ok ? await response.json().catch(() => null) : null;
  if (!isRecord(body) || typeof body.url !== "string") return { ok: false, reason: "failed" };
  return { ok: true, url: body.url };
}

export async function deleteHubAccount(
  token: string,
  confirm: string,
  hubOrigin?: string | null,
): Promise<{ ok: true } | { ok: false; reason: "unauthorized" | "mismatch" | "failed" }> {
  const origin = normalizeHubOrigin(hubOrigin);
  const response = await fetch(`${origin}/v1/connect/account`, {
    method: "DELETE",
    credentials: "omit",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify({ confirm }),
    signal: AbortSignal.timeout(15_000),
  }).catch(() => null);
  if (!response) return { ok: false, reason: "failed" };
  if (response.status === 401) {
    writeConnectSession(null);
    return { ok: false, reason: "unauthorized" };
  }
  if (response.status === 400) return { ok: false, reason: "mismatch" };
  if (!response.ok) return { ok: false, reason: "failed" };
  writeConnectSession(null);
  return { ok: true };
}
