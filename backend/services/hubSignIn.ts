import { randomBytes, timingSafeEqual } from "node:crypto";
import * as v from "valibot";
import { createSession } from "../config/session-helpers.ts";
import { userOps } from "../db/helpers/index.ts";
import { buildPermissions, isProxyAuthEnabled, pruneExpired } from "./auth.ts";
import {
  hasAnyDirectHubSignInUser,
  hubLinksEnabled,
  hubRequest,
  selectLink,
  verifyLiveHubLinkForSignIn,
} from "./hubLink.ts";
import { isOidcOnly } from "./oidcAuth.ts";
import { getShareInstance, SHARE_ORIGIN } from "./shareLinks/store.ts";

const STATE_TTL_MS = 10 * 60 * 1000;
const EXCHANGE_TTL_MS = 60 * 1000;
const MAX_PENDING_LOGINS = 500;
const MAX_PENDING_EXCHANGES = 500;
const TRANSACTION_COOKIE = "aurral_hub_transaction";

const startResponseSchema = v.object({
  requestId: v.string(),
  expiresAt: v.number(),
});

const exchangeResponseSchema = v.object({
  accountId: v.string(),
  handle: v.string(),
});

type PendingLogin = {
  requestId: string;
  origin: string;
  transactionId: string;
  basePath: string;
  expiresAt: number;
};

type PendingDesktopLogin = {
  requestId: string;
  origin: string;
  verifier: string;
  expiresAt: number;
};

type PendingExchange = {
  transactionId: string;
  userId: number;
  origin: string;
  accountId: string;
  expiresAt: number;
};

const pendingLogins = new Map<string, PendingLogin>();
const pendingDesktopLogins = new Map<string, PendingDesktopLogin>();
const pendingExchanges = new Map<string, PendingExchange>();

export class HubSignInError extends Error {
  status: 400 | 401 | 403 | 409 | 429 | 502 | 503;
  basePath: string;

  constructor(status: 400 | 401 | 403 | 409 | 429 | 502 | 503, message: string, basePath = "") {
    super(message);
    this.status = status;
    this.basePath = basePath;
  }
}

export function resetHubSignInStateForTests() {
  pendingLogins.clear();
  pendingDesktopLogins.clear();
  pendingExchanges.clear();
}

export function isDirectHubSignInEnabled(): boolean {
  return !isOidcOnly() && !isProxyAuthEnabled() && hubLinksEnabled() && hasAnyDirectHubSignInUser();
}

function getTransactionCookie(cookieHeader: string | undefined): string {
  const cookies = String(cookieHeader || "").split(";");
  for (const cookie of cookies) {
    const [name, ...parts] = cookie.trim().split("=");
    if (name !== TRANSACTION_COOKIE) continue;
    try {
      return decodeURIComponent(parts.join("="));
    } catch {
      return "";
    }
  }
  return "";
}

function sameValue(a: string, b: string): boolean {
  const bufA = Buffer.from(a);
  const bufB = Buffer.from(b);
  return bufA.length === bufB.length && timingSafeEqual(bufA, bufB);
}

function transactionCookie(value: string, secure: boolean, maxAge?: number): string {
  const attributes = [
    `${TRANSACTION_COOKIE}=${encodeURIComponent(value)}`,
    "Path=/",
    "HttpOnly",
    "SameSite=Lax",
  ];
  if (secure) attributes.push("Secure");
  if (maxAge != null) attributes.push(`Max-Age=${maxAge}`);
  return attributes.join("; ");
}

export function clearedHubTransactionCookie(secure: boolean): string {
  return transactionCookie("", secure, 0);
}

// Browsers read a backslash as "/" and skip tabs and line breaks, so either can name another site.
export function normalizeBasePath(basePath: string | undefined): string {
  if (!basePath || basePath === "/") return "";
  if (!/^\/(?!\/)[^\\\p{Cc}]*$/u.test(basePath)) return "";
  return basePath.replace(/\/+$/, "");
}

function isValidLoopbackPort(portValue: string) {
  const port = Number(portValue);
  return Number.isInteger(port) && port >= 1 && port <= 65535;
}

function isLoopbackDesktopReturnTo(raw: string): boolean {
  if (!raw || raw.length > 512) return false;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return false;
  }
  const hasCleanUrlParts = !url.search && !url.hash && !url.username && !url.password;
  return (
    url.protocol === "http:" &&
    url.hostname === "127.0.0.1" &&
    isValidLoopbackPort(url.port) &&
    url.pathname === "/api/auth/hub/callback" &&
    hasCleanUrlParts
  );
}

async function requestHubSignIn(returnTo: string) {
  const { id: instanceId, secret } = getShareInstance();
  const response = await hubRequest(SHARE_ORIGIN, "/v1/sign-in", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ instanceId, secret, returnTo }),
  }).catch(() => null);

  if (response?.status === 429) {
    throw new HubSignInError(429, "Too many sign-in attempts. Wait a minute and try again.");
  }
  const parsed = response?.ok
    ? v.safeParse(startResponseSchema, await response.json().catch(() => null))
    : null;
  if (!parsed?.success) {
    throw new HubSignInError(502, "Couldn't reach aurral.org to start sign-in.");
  }

  return {
    requestId: parsed.output.requestId,
    expiresAt: Math.min(parsed.output.expiresAt, Date.now() + STATE_TTL_MS),
  };
}

function buildHubSignInUrl(origin: string, requestId: string, state: string): string {
  const authUrl = new URL(`${origin}/sign-in`);
  authUrl.searchParams.set("request", requestId);
  authUrl.searchParams.set("state", state);
  return authUrl.toString();
}

function throwForFailedHubLinkVerification(
  verified: Exclude<Awaited<ReturnType<typeof verifyLiveHubLinkForSignIn>>, { kind: "matched" }>,
  handle: string,
  basePath: string,
): never {
  const errors: Record<
    typeof verified.kind,
    { status: HubSignInError["status"]; message: string }
  > = {
    none: { status: 403, message: `@${handle} isn't linked to an account on this server.` },
    sign_in_disabled: {
      status: 403,
      message: `Sign in with Aurral is turned off for @${handle} on this server. Turn it on in Settings > Profile.`,
    },
    ambiguous: {
      status: 409,
      message: "More than one local user on this server is linked to that Aurral account.",
    },
    revoked: { status: 403, message: `@${handle} was unlinked from this server.` },
    unreachable: {
      status: 502,
      message: "Couldn't reach aurral.org to verify your link. Try again.",
    },
  };
  const detail = errors[verified.kind];
  throw new HubSignInError(detail.status, detail.message, basePath);
}

async function verifyHubSignInCode(origin: string, requestId: string, code: string, basePath = "") {
  const { id: instanceId, secret } = getShareInstance();
  const response = await hubRequest(origin, "/v1/sign-in/exchange", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ instanceId, secret, requestId, code }),
  }).catch(() => null);

  if (!response) {
    throw new HubSignInError(502, "Couldn't reach aurral.org to finish sign-in.", basePath);
  }
  const parsed = response.ok
    ? v.safeParse(exchangeResponseSchema, await response.json().catch(() => null))
    : null;
  if (!parsed?.success) {
    throw new HubSignInError(401, "That sign-in expired or was already used.", basePath);
  }

  const { accountId, handle } = parsed.output;
  const verified = await verifyLiveHubLinkForSignIn(origin, accountId);
  if (verified.kind !== "matched") {
    throwForFailedHubLinkVerification(verified, handle, basePath);
  }

  const user = userOps.getUserById(verified.userId);
  if (!user || user.status !== "active") {
    throw new HubSignInError(403, "This account has been suspended or disabled.", basePath);
  }

  return { accountId, handle, user };
}

function issueHubSignInSession(
  user: NonNullable<ReturnType<typeof userOps.getUserById>>,
  request: { ip: string | null; userAgent: string | null },
) {
  const session = createSession(user.id, request.ip, request.userAgent, { reauthenticated: true });
  return {
    token: session.token,
    expiresAt: session.expiresAt,
    user: {
      id: user.id,
      username: user.username,
      role: user.role,
      permissions: buildPermissions(user.role, user.permissions),
    },
  };
}

export async function startHubSignIn(params: {
  origin: string;
  basePath?: string;
  secure: boolean;
}) {
  if (!isDirectHubSignInEnabled()) return null;

  pruneExpired(pendingLogins);
  if (pendingLogins.size >= MAX_PENDING_LOGINS) {
    throw new HubSignInError(503, "Too many sign-in attempts in progress. Try again in a minute.");
  }

  let originUrl: URL;
  try {
    originUrl = new URL(params.origin);
  } catch {
    throw new HubSignInError(400, "Invalid server origin.");
  }
  if (originUrl.protocol !== "http:" && originUrl.protocol !== "https:") {
    throw new HubSignInError(400, "Invalid server origin.");
  }

  const basePath = normalizeBasePath(params.basePath);
  const returnTo = `${originUrl.origin}${basePath}/api/auth/hub/callback`;
  const { requestId, expiresAt } = await requestHubSignIn(returnTo);

  const state = randomBytes(24).toString("base64url");
  const transactionId = randomBytes(24).toString("base64url");

  pendingLogins.set(state, {
    requestId,
    origin: SHARE_ORIGIN,
    transactionId,
    basePath,
    expiresAt,
  });

  return {
    authUrl: buildHubSignInUrl(SHARE_ORIGIN, requestId, state),
    cookie: transactionCookie(transactionId, params.secure, Math.ceil(STATE_TTL_MS / 1000)),
  };
}

export async function startDirectHubSignIn(params: { origin: string }) {
  if (!isDirectHubSignInEnabled()) return null;

  pruneExpired(pendingDesktopLogins);
  if (pendingDesktopLogins.size >= MAX_PENDING_LOGINS) {
    throw new HubSignInError(503, "Too many sign-in attempts in progress. Try again in a minute.");
  }

  let originUrl: URL;
  try {
    originUrl = new URL(params.origin);
  } catch {
    throw new HubSignInError(400, "Invalid server origin.");
  }
  if (originUrl.protocol !== "http:" && originUrl.protocol !== "https:") {
    throw new HubSignInError(400, "Invalid server origin.");
  }

  const returnTo = `${originUrl.origin}/api/auth/hub/callback`;
  const { requestId, expiresAt } = await requestHubSignIn(returnTo);
  const state = randomBytes(24).toString("base64url");
  const verifier = randomBytes(24).toString("base64url");

  pendingDesktopLogins.set(state, {
    requestId,
    origin: SHARE_ORIGIN,
    verifier,
    expiresAt,
  });

  return {
    requestId,
    state,
    verifier,
    origin: SHARE_ORIGIN,
    expiresAt,
  };
}

export async function startDesktopHubSignIn(params: { returnTo: string }) {
  if (!isDirectHubSignInEnabled()) return null;

  pruneExpired(pendingDesktopLogins);
  if (pendingDesktopLogins.size >= MAX_PENDING_LOGINS) {
    throw new HubSignInError(503, "Too many sign-in attempts in progress. Try again in a minute.");
  }

  const returnTo = params.returnTo.trim();
  if (!isLoopbackDesktopReturnTo(returnTo)) {
    throw new HubSignInError(400, "Invalid desktop sign-in callback address.");
  }

  const { requestId, expiresAt } = await requestHubSignIn(returnTo);
  const state = randomBytes(24).toString("base64url");
  const verifier = randomBytes(24).toString("base64url");

  pendingDesktopLogins.set(state, {
    requestId,
    origin: SHARE_ORIGIN,
    verifier,
    expiresAt,
  });

  return {
    authUrl: buildHubSignInUrl(SHARE_ORIGIN, requestId, state),
    state,
    verifier,
  };
}

export async function verifyDirectHubSignIn(params: {
  code: string;
  state: string;
  verifier: string;
}) {
  pruneExpired(pendingDesktopLogins);

  const state = params.state.trim();
  const code = params.code.trim();
  const verifier = params.verifier.trim();
  const pending = state ? pendingDesktopLogins.get(state) : undefined;
  if (state) pendingDesktopLogins.delete(state);

  if (!pending || pending.expiresAt <= Date.now()) {
    throw new HubSignInError(400, "That sign-in session expired. Try signing in again.");
  }
  if (!code) {
    throw new HubSignInError(400, "Missing sign-in code from aurral.org.");
  }
  if (!verifier || !sameValue(verifier, pending.verifier)) {
    throw new HubSignInError(400, "Sign-in must finish in the app that started it.");
  }
  if (!hubLinksEnabled() || isOidcOnly() || isProxyAuthEnabled()) {
    throw new HubSignInError(403, "Sign in with Aurral is turned off on this server.");
  }

  return verifyHubSignInCode(pending.origin, pending.requestId, code);
}

export async function completeDesktopHubSignIn(params: {
  code: string;
  state: string;
  verifier: string;
  ip: string | null;
  userAgent: string | null;
}) {
  const { user } = await verifyDirectHubSignIn(params);
  return issueHubSignInSession(user, { ip: params.ip, userAgent: params.userAgent });
}

function assertHubBrowserSignInAllowed(
  cookieHeader: string | undefined,
  expectedTransactionId: string,
  basePath = "",
) {
  const cookie = getTransactionCookie(cookieHeader);
  if (!cookie || !sameValue(cookie, expectedTransactionId)) {
    throw new HubSignInError(400, "Sign-in must finish in the browser that started it.", basePath);
  }
  if (!hubLinksEnabled() || isOidcOnly() || isProxyAuthEnabled()) {
    throw new HubSignInError(403, "Sign in with Aurral is turned off on this server.", basePath);
  }
}

export async function handleHubSignInCallback(params: {
  code: string | undefined;
  state: string | undefined;
  cookieHeader: string | undefined;
}): Promise<{ code: string; basePath: string }> {
  pruneExpired(pendingLogins);
  pruneExpired(pendingExchanges);

  const state = (params.state || "").trim();
  const code = (params.code || "").trim();
  const pending = state ? pendingLogins.get(state) : undefined;
  if (state) pendingLogins.delete(state);
  const basePath = pending?.basePath ?? "";

  if (!pending || pending.expiresAt <= Date.now()) {
    throw new HubSignInError(400, "That sign-in session expired. Try signing in again.", basePath);
  }
  if (!code) {
    throw new HubSignInError(400, "Missing sign-in code from aurral.org.", basePath);
  }
  assertHubBrowserSignInAllowed(params.cookieHeader, pending.transactionId, basePath);

  const { accountId, user } = await verifyHubSignInCode(
    pending.origin,
    pending.requestId,
    code,
    basePath,
  );

  if (pendingExchanges.size >= MAX_PENDING_EXCHANGES) {
    throw new HubSignInError(
      503,
      "Too many sign-in attempts in progress. Try again in a minute.",
      basePath,
    );
  }

  const localCode = randomBytes(32).toString("base64url");
  pendingExchanges.set(localCode, {
    transactionId: pending.transactionId,
    userId: user.id,
    origin: pending.origin,
    accountId,
    expiresAt: Date.now() + EXCHANGE_TTL_MS,
  });

  return { code: localCode, basePath: pending.basePath };
}

function isLinkActiveForExchange(link: ReturnType<typeof selectLink.get>, entry: PendingExchange) {
  return Boolean(
    link &&
    link.linked_at &&
    !link.broken &&
    link.allow_sign_in === 1 &&
    link.origin === entry.origin &&
    link.account_id === entry.accountId,
  );
}

export function exchangeHubSignInCallback(
  rawCode: string | undefined,
  request: { cookie: string | undefined; ip: string | null; userAgent: string | null },
) {
  pruneExpired(pendingExchanges);
  const code = (rawCode || "").trim();
  const entry = code ? pendingExchanges.get(code) : undefined;
  if (code) pendingExchanges.delete(code);

  if (!entry || entry.expiresAt <= Date.now()) {
    throw new HubSignInError(400, "That sign-in session expired. Try signing in again.");
  }
  assertHubBrowserSignInAllowed(request.cookie, entry.transactionId);

  if (!isLinkActiveForExchange(selectLink.get(entry.userId), entry)) {
    throw new HubSignInError(403, "This aurral.org link is no longer active for sign-in.");
  }

  const user = userOps.getUserById(entry.userId);
  if (!user || user.status !== "active") {
    throw new HubSignInError(403, "This account has been suspended or disabled.");
  }

  return issueHubSignInSession(user, request);
}
