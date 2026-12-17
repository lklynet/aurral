import type { AurralDesktop } from "../../../lib/desktop.ts";
import { isRecord } from "../../../lib/isRecord.ts";
import { getCryptoSubtle } from "../utils/browserCapabilities.ts";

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

const HUB_ORIGIN = (import.meta.env.VITE_HUB_ORIGIN || "https://aurral.org").replace(/\/+$/, "");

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
    hasCustomerPortal: boolean;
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
    instanceId: string;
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

export function randomBase64Url(byteLength: number): string {
  const bytes = new Uint8Array(byteLength);
  crypto.getRandomValues(bytes);
  return toBase64Url(bytes);
}

const SHA256_K = [
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
];

function sha256BytesFallback(data: Uint8Array): Uint8Array {
  const bitLen = data.length * 8;
  const paddedLen = Math.ceil((data.length + 9) / 64) * 64;
  const padded = new Uint8Array(paddedLen);
  padded.set(data);
  padded[data.length] = 0x80;
  const view = new DataView(padded.buffer);
  view.setUint32(paddedLen - 8, Math.floor(bitLen / 0x100000000), false);
  view.setUint32(paddedLen - 4, bitLen >>> 0, false);

  let h0 = 0x6a09e667;
  let h1 = 0xbb67ae85;
  let h2 = 0x3c6ef372;
  let h3 = 0xa54ff53a;
  let h4 = 0x510e527f;
  let h5 = 0x9b05688c;
  let h6 = 0x1f83d9ab;
  let h7 = 0x5be0cd19;
  const w = new Uint32Array(64);

  for (let offset = 0; offset < paddedLen; offset += 64) {
    for (let i = 0; i < 16; i += 1) w[i] = view.getUint32(offset + i * 4, false);
    for (let i = 16; i < 64; i += 1) {
      const w15 = w[i - 15] ?? 0;
      const w2 = w[i - 2] ?? 0;
      const s0 = (((w15 >>> 7) | (w15 << 25)) ^ ((w15 >>> 18) | (w15 << 14)) ^ (w15 >>> 3)) >>> 0;
      const s1 = (((w2 >>> 17) | (w2 << 15)) ^ ((w2 >>> 19) | (w2 << 13)) ^ (w2 >>> 10)) >>> 0;
      w[i] = ((w[i - 16] ?? 0) + s0 + (w[i - 7] ?? 0) + s1) >>> 0;
    }
    let a = h0;
    let b = h1;
    let c = h2;
    let d = h3;
    let e = h4;
    let f = h5;
    let g = h6;
    let h = h7;
    for (let i = 0; i < 64; i += 1) {
      const S1 =
        (((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7))) >>> 0;
      const ch = ((e & f) ^ (~e & g)) >>> 0;
      const t1 = (h + S1 + ch + (SHA256_K[i] ?? 0) + (w[i] ?? 0)) >>> 0;
      const S0 =
        (((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10))) >>> 0;
      const maj = ((a & b) ^ (a & c) ^ (b & c)) >>> 0;
      const t2 = (S0 + maj) >>> 0;
      h = g;
      g = f;
      f = e;
      e = (d + t1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (t1 + t2) >>> 0;
    }
    h0 = (h0 + a) >>> 0;
    h1 = (h1 + b) >>> 0;
    h2 = (h2 + c) >>> 0;
    h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0;
    h5 = (h5 + f) >>> 0;
    h6 = (h6 + g) >>> 0;
    h7 = (h7 + h) >>> 0;
  }

  const out = new Uint8Array(32);
  const outView = new DataView(out.buffer);
  outView.setUint32(0, h0, false);
  outView.setUint32(4, h1, false);
  outView.setUint32(8, h2, false);
  outView.setUint32(12, h3, false);
  outView.setUint32(16, h4, false);
  outView.setUint32(20, h5, false);
  outView.setUint32(24, h6, false);
  outView.setUint32(28, h7, false);
  return out;
}

export async function sha256Base64Url(value: string): Promise<string> {
  const bytes = new TextEncoder().encode(value);
  const subtle = getCryptoSubtle();
  if (subtle) {
    const digest = await subtle.digest("SHA-256", bytes);
    return toBase64Url(new Uint8Array(digest));
  }
  return toBase64Url(sha256BytesFallback(bytes));
}

const stringOrNull = (value: unknown) => (typeof value === "string" ? value : null);
const trimmedOrNull = (value: unknown) =>
  typeof value === "string" && value.trim() ? value.trim() : null;
const integerOrNull = (value: unknown) =>
  typeof value === "number" && Number.isInteger(value) ? value : null;

export function readConnectSession(expectedOrigin?: string | null): ConnectSession | null {
  try {
    const parsed: unknown = JSON.parse(localStorage.getItem(SESSION_KEY) || "null");
    if (
      !isRecord(parsed) ||
      typeof parsed.token !== "string" ||
      typeof parsed.expiresAt !== "number" ||
      parsed.expiresAt <= Date.now()
    ) {
      return null;
    }
    const origin =
      typeof parsed.origin === "string" ? normalizeHubOrigin(parsed.origin) : HUB_ORIGIN;
    if (expectedOrigin && origin !== normalizeHubOrigin(expectedOrigin)) return null;
    return {
      token: parsed.token,
      expiresAt: parsed.expiresAt,
      handle: stringOrNull(parsed.handle),
      accountId: stringOrNull(parsed.accountId),
      origin,
      method: stringOrNull(parsed.method),
    };
  } catch {
    return null;
  }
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

function writeLastAuthMethod(method: string | null) {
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

function normalizeReauthTargetFields(options?: Partial<ConnectReauthTarget>) {
  return {
    returnTo: normalizeConnectReturnTo(options?.returnTo),
    instanceId: trimmedOrNull(options?.instanceId),
    serverAddress: trimmedOrNull(options?.serverAddress),
    expectedUserId: integerOrNull(options?.expectedUserId),
    expectedUsername: trimmedOrNull(options?.expectedUsername)?.toLowerCase() ?? null,
  };
}

async function authorizeUrl(
  clientId: "hosted" | "desktop",
  redirectUri: string,
  options?: Partial<ConnectReauthTarget> & { hubOrigin?: string | null; provider?: string | null },
) {
  const origin = normalizeHubOrigin(options?.hubOrigin);
  const codeVerifier = randomBase64Url(32);
  const state = randomBase64Url(16);
  sessionStorage.setItem(
    PKCE_KEY,
    JSON.stringify({
      origin,
      codeVerifier,
      state,
      redirectUri,
      ...normalizeReauthTargetFields(options),
    }),
  );
  const codeChallenge = await sha256Base64Url(codeVerifier);
  if (clientId === "desktop" && options?.provider) {
    const url = new URL(`${origin}/account/sign-in/${encodeURIComponent(options.provider)}`);
    url.searchParams.set("desktop", "1");
    url.searchParams.set("redirect_uri", redirectUri);
    url.searchParams.set("code_challenge", codeChallenge);
    url.searchParams.set("state", state);
    return url.toString();
  }
  const url = new URL(`${origin}/connect/authorize`);
  url.searchParams.set("client_id", clientId);
  url.searchParams.set("redirect_uri", redirectUri);
  url.searchParams.set("code_challenge", codeChallenge);
  url.searchParams.set("state", state);
  if (options?.provider) url.searchParams.set("provider", options.provider);
  return url.toString();
}

export async function signInWithDesktop(
  bridge: AurralDesktop,
  options?: { hubOrigin?: string | null; provider?: string | null },
): Promise<{ ok: true; session: ConnectSession } | { ok: false; cancelled: boolean }> {
  const redirectUri = await bridge.invoke("signIn:begin");
  const outcome = await bridge.invoke(
    "signIn:finish",
    await authorizeUrl("desktop", redirectUri, options),
  );
  if ("error" in outcome) return { ok: false, cancelled: outcome.error === "cancelled" };
  const result = await completeConnectCallback(outcome.code, outcome.state);
  return result.ok ? { ok: true, session: result.session } : { ok: false, cancelled: false };
}

function parseConnectTokenSession(
  body: unknown,
  origin: string,
  methodOverride?: string | null,
): ConnectSession | null {
  if (!isRecord(body) || typeof body.token !== "string" || typeof body.expiresAt !== "number") {
    return null;
  }
  const account = isRecord(body.account) ? body.account : null;
  const method = methodOverride !== undefined ? methodOverride : stringOrNull(account?.provider);
  return {
    token: body.token,
    expiresAt: body.expiresAt,
    handle: stringOrNull(account?.handle),
    accountId: stringOrNull(account?.id),
    origin,
    method,
  };
}

function consumePkceState(expectedState: string) {
  let stored: unknown = null;
  try {
    stored = JSON.parse(sessionStorage.getItem(PKCE_KEY) || "null");
    sessionStorage.removeItem(PKCE_KEY);
  } catch {
    return null;
  }
  if (
    !isRecord(stored) ||
    typeof stored.codeVerifier !== "string" ||
    typeof stored.state !== "string" ||
    typeof stored.redirectUri !== "string" ||
    stored.state !== expectedState
  ) {
    return null;
  }
  return {
    origin: typeof stored.origin === "string" ? normalizeHubOrigin(stored.origin) : HUB_ORIGIN,
    codeVerifier: stored.codeVerifier,
    redirectUri: stored.redirectUri,
    stored,
  };
}

function extractStoredReauthTarget(stored: Record<string, unknown>): ConnectReauthTarget | null {
  const reauth: ConnectReauthTarget = {
    returnTo:
      typeof stored.returnTo === "string" ? normalizeConnectReturnTo(stored.returnTo) : null,
    instanceId: stringOrNull(stored.instanceId),
    serverAddress: stringOrNull(stored.serverAddress),
    expectedUserId: integerOrNull(stored.expectedUserId),
    expectedUsername: trimmedOrNull(stored.expectedUsername)?.toLowerCase() ?? null,
  };
  const hasAny =
    reauth.returnTo ||
    reauth.instanceId ||
    reauth.serverAddress ||
    reauth.expectedUserId !== null ||
    reauth.expectedUsername;
  return hasAny ? reauth : null;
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
  const pkce = consumePkceState(state);
  if (!pkce) return { ok: false };

  const response = await fetch(`${pkce.origin}/v1/connect/token`, {
    method: "POST",
    credentials: "omit",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      code,
      codeVerifier: pkce.codeVerifier,
      redirectUri: pkce.redirectUri,
    }),
    signal: AbortSignal.timeout(15_000),
  }).catch(() => null);
  const body: unknown = response?.ok ? await response.json().catch(() => null) : null;
  const session = parseConnectTokenSession(body, pkce.origin);
  if (!session) return { ok: false };
  writeConnectSession(session);
  if (session.method) writeLastAuthMethod(session.method);
  return { ok: true, session, reauth: extractStoredReauthTarget(pkce.stored) };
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

function syncStoredSessionAccount(
  origin: string,
  token: string,
  id: string,
  handle: string | null,
) {
  const existing = readConnectSession(origin);
  if (
    existing &&
    existing.token === token &&
    (existing.handle !== handle || existing.accountId !== id)
  ) {
    writeConnectSession({ ...existing, handle, accountId: id || existing.accountId });
  }
}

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
  const handle = stringOrNull(body.account.handle);
  const id = stringOrNull(body.account.id) ?? "";
  syncStoredSessionAccount(origin, token, id, handle);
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

const EXCHANGE_ERROR_REASONS: Record<
  string,
  Extract<ConnectExchangeResult, { ok: false }>["reason"]
> = {
  connect_sign_in_disabled: "sign_in_off",
  account_not_linked: "account_not_linked",
  ambiguous_account_link: "ambiguous_link",
};

function parseExchangeErrorReason(
  body: unknown,
): Extract<ConnectExchangeResult, { ok: false }>["reason"] {
  const code = isRecord(body) && typeof body.error === "string" ? body.error : "";
  return EXCHANGE_ERROR_REASONS[code] ?? "failed";
}

async function tryPreferredLanExchange(
  preferred: string,
  assertionToken: string,
): Promise<Extract<ConnectExchangeResult, { ok: true }> | null> {
  const lanRes = await postAssertionExchange(preferred, assertionToken, 5_000);
  if (!lanRes?.ok) return null;
  const parsed = parseSessionResponse(await lanRes.json().catch(() => null));
  return parsed ? { ok: true, address: preferred, ...parsed } : null;
}

async function resolveExchangeResponse(
  exchangeRes: Response | null,
  address: string,
): Promise<ConnectExchangeResult> {
  if (!exchangeRes || exchangeRes.status === 503) return { ok: false, reason: "offline" };
  if (exchangeRes.status === 429) return { ok: false, reason: "rate_limited" };
  const exchangeBody: unknown = await exchangeRes.json().catch(() => null);
  if (!exchangeRes.ok) return { ok: false, reason: parseExchangeErrorReason(exchangeBody) };
  const parsed = parseSessionResponse(exchangeBody);
  return parsed ? { ok: true, address, ...parsed } : { ok: false, reason: "failed" };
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
    const lanSession = await tryPreferredLanExchange(preferred, assertion.token);
    if (lanSession) return lanSession;
    assertion = await requestConnectAssertion(clientToken, server.instanceId);
    if (!assertion.ok) return assertion;
  }

  const exchangeRes = await postAssertionExchange(server.connectUrl, assertion.token, 15_000);
  return resolveExchangeResponse(exchangeRes, server.connectUrl);
}

export type ApproveConnectLinkFailureReason = "unauthorized" | "handle_required" | "failed";

export function approveConnectLinkErrorMessage(reason: ApproveConnectLinkFailureReason) {
  if (reason === "unauthorized") return "Your Aurral sign-in expired. Try linking again.";
  if (reason === "handle_required") {
    return "Pick a handle for your Aurral account before linking this server.";
  }
  return "Couldn't finish linking your Aurral account. Try again.";
}

export async function approveConnectLink(
  clientToken: string,
  code: string,
  hubOrigin?: string | null,
): Promise<{ ok: true } | { ok: false; reason: ApproveConnectLinkFailureReason }> {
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

function parseEmailOtpVerifyError(
  status: number,
  body: unknown,
): "invalid_code" | "code_expired" | "rate_limited" | "failed" {
  const err = isRecord(body) && typeof body.error === "string" ? body.error : "";
  if (err === "code_expired" || err === "invalid_code") return err;
  if (err === "rate_limited" || status === 429) return "rate_limited";
  return "failed";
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
  if (!response.ok) return { ok: false, error: parseEmailOtpVerifyError(response.status, body) };
  const session = parseConnectTokenSession(body, origin, "email");
  if (!session) return { ok: false, error: "failed" };
  writeConnectSession(session);
  writeLastAuthMethod("email");
  return { ok: true, session };
}

function waitForOAuthPopupResult(
  popup: Window,
  origin: string,
  state: string,
  signal: AbortSignal | undefined,
) {
  return new Promise<{ ok: true; code: string } | { ok: false; reason: "cancelled" | "failed" }>(
    (resolve) => {
      let settled = false;
      let closedPoll: number | null = null;
      const finish = (
        result: { ok: true; code: string } | { ok: false; reason: "cancelled" | "failed" },
      ) => {
        if (settled) return;
        settled = true;
        window.removeEventListener("message", onMessage);
        if (closedPoll !== null) window.clearInterval(closedPoll);
        signal?.removeEventListener("abort", onAbort);
        try {
          if (!popup.closed) popup.close();
        } catch {}
        resolve(result);
      };
      const onMessage = (event: MessageEvent) => {
        if (event.origin !== origin) return;
        const data: unknown = event.data;
        if (!isRecord(data) || data.type !== "aurral-connect-auth" || data.state !== state) return;
        if (data.ok === true && typeof data.code === "string") {
          finish({ ok: true, code: data.code });
        } else {
          finish({ ok: false, reason: data.error === "cancelled" ? "cancelled" : "failed" });
        }
      };
      const onAbort = () => finish({ ok: false, reason: "cancelled" });

      if (signal?.aborted) {
        finish({ ok: false, reason: "cancelled" });
        return;
      }
      signal?.addEventListener("abort", onAbort);
      window.addEventListener("message", onMessage);
      closedPoll = window.setInterval(() => {
        if (popup.closed) finish({ ok: false, reason: "cancelled" });
      }, 400);
    },
  );
}

function openCenteredAuthPopup(url: string) {
  const width = 480;
  const height = 640;
  const left = Math.max(0, Math.round(window.screenX + (window.outerWidth - width) / 2));
  const top = Math.max(0, Math.round(window.screenY + (window.outerHeight - height) / 2));
  return window.open(
    url,
    "aurral-auth",
    `popup=yes,width=${width},height=${height},left=${left},top=${top}`,
  );
}

async function exchangePopupAuthCode(
  origin: string,
  code: string,
  codeVerifier: string,
  redirectUri: string,
  provider: string,
  signal: AbortSignal | undefined,
): Promise<{ ok: true; session: ConnectSession } | { ok: false; reason: "cancelled" | "failed" }> {
  const exchangeSignal = signal
    ? AbortSignal.any([signal, AbortSignal.timeout(15_000)])
    : AbortSignal.timeout(15_000);
  const response = await fetch(`${origin}/v1/connect/token`, {
    method: "POST",
    credentials: "omit",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ code, codeVerifier, redirectUri }),
    signal: exchangeSignal,
  }).catch(() => null);
  if (signal?.aborted) return { ok: false, reason: "cancelled" };
  const body: unknown = response?.ok ? await response.json().catch(() => null) : null;
  const session = parseConnectTokenSession(body, origin, provider);
  if (!session) return { ok: false, reason: "failed" };
  writeConnectSession(session);
  writeLastAuthMethod(provider);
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

  if (options.signal?.aborted) return { ok: false, reason: "cancelled" };

  const popup = openCenteredAuthPopup(url.toString());
  if (!popup) return { ok: false, reason: "blocked" };

  const outcome = await waitForOAuthPopupResult(popup, origin, state, options.signal);
  if (!outcome.ok) return outcome;
  if (options.signal?.aborted) return { ok: false, reason: "cancelled" };

  return exchangePopupAuthCode(
    origin,
    outcome.code,
    codeVerifier,
    redirectUri,
    provider,
    options.signal,
  );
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

const CLAIM_HANDLE_ERRORS = ["invalid", "reserved", "not_allowed", "taken"] as const;

function parseClaimHandleError(body: unknown): Exclude<HandleAvailability, "available"> | "failed" {
  const err = isRecord(body) && typeof body.error === "string" ? body.error : "";
  return CLAIM_HANDLE_ERRORS.find((candidate) => candidate === err) ?? "failed";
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
  if (!response.ok) return { ok: false, error: parseClaimHandleError(body) };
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

const ENTITLEMENT_STATUSES = ["trial", "active", "past_due", "canceled"] as const;

function parseOwnedServers(raw: unknown): HubAccountProfile["ownedServers"] {
  if (!Array.isArray(raw)) return [];
  return raw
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
    }));
}

function parseAccountLinks(raw: unknown): HubAccountProfile["links"] {
  if (!Array.isArray(raw)) return [];
  return raw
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
      instanceId: typeof entry.instanceId === "string" ? entry.instanceId : "",
      userName: entry.userName,
      linkedAt: entry.linkedAt,
      publicCount: entry.publicCount,
    }));
}

function parseAccountEntitlement(
  entitlement: Record<string, unknown>,
): HubAccountProfile["entitlement"] {
  const status =
    ENTITLEMENT_STATUSES.find((candidate) => candidate === entitlement.status) ?? "none";
  const billingInterval =
    entitlement.billingInterval === "month" || entitlement.billingInterval === "year"
      ? entitlement.billingInterval
      : null;
  return {
    status,
    active: entitlement.active === true,
    maxServers: typeof entitlement.maxServers === "number" ? entitlement.maxServers : 3,
    currentPeriodEnd:
      typeof entitlement.currentPeriodEnd === "number" ? entitlement.currentPeriodEnd : null,
    trialAvailable: entitlement.trialAvailable === true,
    polarCustomerId: stringOrNull(entitlement.polarCustomerId),
    polarSubscriptionId: stringOrNull(entitlement.polarSubscriptionId),
    cancelAtPeriodEnd: entitlement.cancelAtPeriodEnd === true,
    billingInterval,
  };
}

function parseHubAccountProfile(
  body: Record<string, unknown>,
  account: Record<string, unknown>,
  entitlement: Record<string, unknown>,
  billing: Record<string, unknown>,
): { id: string; handle: string | null; profile: HubAccountProfile } {
  const handle = stringOrNull(account.handle);
  const id = stringOrNull(account.id) ?? "";
  return {
    id,
    handle,
    profile: {
      account: {
        id,
        handle,
        provider: stringOrNull(account.provider),
        email: stringOrNull(account.email),
        signedInLabel: stringOrNull(account.signedInLabel) ?? "Signed in",
      },
      entitlement: parseAccountEntitlement(entitlement),
      billing: {
        hasMonthlyPlan: billing.hasMonthlyPlan === true,
        hasYearlyPlan: billing.hasYearlyPlan === true,
        portalConfigured: billing.portalConfigured === true,
        hasCustomerPortal: billing.hasCustomerPortal === true,
        hasManagedSubscription: billing.hasManagedSubscription === true,
      },
      ownedServers: parseOwnedServers(body.ownedServers),
      links: parseAccountLinks(body.links),
    },
  };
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
  const parsed = parseHubAccountProfile(body, body.account, body.entitlement, body.billing);
  syncStoredSessionAccount(origin, token, parsed.id, parsed.handle);
  return { ok: true, profile: parsed.profile };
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
