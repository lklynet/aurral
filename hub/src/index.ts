import type { D1Database, R2Bucket, RateLimit } from "@cloudflare/workers-types/index.ts";
import { DESKTOP_ORIGIN } from "../../lib/desktop.ts";
import { Hono, type Context } from "hono";
import { deleteCookie, getCookie, setCookie } from "hono/cookie";
import { csrf } from "hono/csrf";
import { validator } from "hono/validator";
import * as v from "valibot";
import { authFor, normalizeNext, socialProviders } from "./auth.ts";
import {
  approveRestore,
  backedUpServers,
  backupStorage,
  deleteAccountBackups,
  deleteServerBackups,
  finishBackup,
  MAX_PARTS,
  openBackup,
  PART_BYTES,
  pendingRestore,
  requestRestore,
  restoreStatus,
  startBackup,
  storePart,
} from "./backups.ts";
import {
  CONNECT_CLIENTS,
  applyPolarSubscriptionEvent,
  connectJwks,
  createConnectAuthCode,
  createConnectClientToken,
  disableConnectServer,
  discoverConnectServers,
  exchangeConnectAuthCode,
  getConnectAccountSummary,
  getConnectBillingSummary,
  getOwnedConnectServer,
  getOwnedConnectServers,
  hasManagedPolarSubscription,
  isAllowedPopupOrigin,
  isAllowedRedirectUri,
  issueConnectAssertion,
  issueTunnelTicket,
  registerConnectServer,
  resolveConnectClientAccount,
  resolveConnectClientSession,
  revokeConnectClientToken,
  updateConnectServer,
  updateRelayStatus,
  type ConnectClientId,
} from "./connect.ts";
import {
  acceptFriendLibrary,
  listFriendLibraries,
  mintFriendLibraryToken,
  offerFriendLibrary,
  removeFriendLibrary,
} from "./friendLibraries.ts";
import { friendLists, removeFriend, requestFriend } from "./friends.ts";
import {
  checkHandleAvailability,
  claimHandle,
  deleteAccount,
  handleOf,
  normalizeHandle,
} from "./handles.ts";
import { createEmailOtp, verifyEmailOtp } from "./emailOtp.ts";
import {
  clearListening,
  friendsBlendTracks,
  nowPlayingSchema,
  setNowPlaying,
  setTopPlays,
  sharedTopPlaysSchema,
} from "./listening.ts";
import { authorizeInstance, sha256Hex } from "./instances.ts";
import {
  accountLink,
  accountLinks,
  approveLink,
  linkStatus,
  linkedAccountId,
  linkedLinkDetails,
  normalizeCode,
  pendingLink,
  revokeLink,
  startLink,
  unlinkForAccount,
} from "./links.ts";
import {
  linkedLinkId,
  profile,
  publicPlaylist,
  publish,
  readPublication,
  shelf,
  unpublish,
  updatePublication,
} from "./publications.ts";
import {
  approveServerSignIn,
  createServerSignInRequest,
  exchangeServerSignInCode,
  getPendingServerSignIn,
  isAllowedServerReturnTo,
} from "./signIn.ts";
import {
  accountPage,
  connectAuthorizePage,
  connectErrorPage,
  deleteBackupsPage,
  deletePage,
  disableConnectServerPage,
  emailSentPage,
  emailSignedInPage,
  emailVerifyPage,
  handlePage,
  linkCodePage,
  linkConfirmPage,
  popupApprovePage,
  popupCompletePage,
  restoreApprovedPage,
  restoreConfirmPage,
  serverSignInPage,
  signInPage,
  STYLE,
  unlinkPage,
  type AccountBillingError,
  type SignInError,
} from "./pages.ts";
import {
  emailConfig,
  isEmailSignInConfigured,
  isSyntheticIdentityEmail,
  normalizeSignInEmail,
  sendEmailOtpEmail,
  type EmailBinding,
} from "./email.ts";
import {
  createPolarCheckout,
  createPolarCustomerPortal,
  isPolarBillingConfigured,
  isPolarPortalConfigured,
  parsePolarWebhookEvent,
  polarConfig,
  polarWebhookConfig,
  verifyPolarWebhookSignature,
  type PolarBillingPlan,
  type PolarEnv,
} from "./polar.ts";
import { deliverSupporterKey } from "./supporter.ts";

export type Bindings = PolarEnv & {
  DB: D1Database;
  BACKUPS?: R2Bucket;
  BACKUP_KEY?: string;
  LINK_LIMITER: RateLimit;
  EMAIL_LIMITER?: RateLimit;
  HUB_ORIGIN: string;
  APP_ORIGIN?: string;
  CONNECT_DOMAIN?: string;
  CONNECT_RELAY_URL?: string;
  CONNECT_SIGNING_KEY?: string;
  CONNECT_RELAY_SECRET?: string;
  EMAIL?: EmailBinding;
  EMAIL_FROM?: string;
  AUTH_SECRET: string;
  GOOGLE_CLIENT_ID?: string;
  GOOGLE_CLIENT_SECRET?: string;
  GITHUB_CLIENT_ID?: string;
  GITHUB_CLIENT_SECRET?: string;
  DISCORD_CLIENT_ID?: string;
  DISCORD_CLIENT_SECRET?: string;
  EDEN_OIDC_ISSUER?: string;
};

type Env = { Bindings: Bindings };

const PROVIDER_LABELS: Record<string, string> = {
  google: "Google",
  github: "GitHub",
  discord: "Discord",
  eden: "Eden",
};

const CLIENT_LABELS: Record<ConnectClientId, string> = {
  hosted: "music.aurral.org",
  desktop: "Aurral Desktop",
  mobile: "Aurral",
  web: "Aurral",
};

export const signInProviders = (env: Bindings) => [
  ...Object.keys(socialProviders(env)),
  ...(env.EDEN_OIDC_ISSUER ? ["eden"] : []),
];

const TOKEN = v.pipe(v.string(), v.regex(/^[A-Za-z0-9_-]{43}$/));
const PKCE_CHALLENGE = /^[A-Za-z0-9_-]{43}$/;
const PKCE_VERIFIER = v.pipe(v.string(), v.regex(/^[A-Za-z0-9._~-]{43,128}$/));
const STATE_PATTERN = /^[A-Za-z0-9._~-]{1,128}$/;
const instance = { instanceId: v.string(), secret: v.string() };
const cleanLabel = v.pipe(
  v.string(),
  v.transform((name) =>
    name
      .replace(/\p{Cc}/gu, " ")
      .trim()
      .slice(0, 64),
  ),
  v.minLength(1),
);
const lanHintsField = v.optional(v.pipe(v.array(v.string()), v.maxLength(16)));
const startSchema = v.object({
  ...instance,
  token: TOKEN,
  userName: cleanLabel,
});
const signInStartSchema = v.object({
  ...instance,
  returnTo: v.pipe(v.string(), v.minLength(1), v.maxLength(512)),
});
const signInExchangeSchema = v.object({
  ...instance,
  requestId: TOKEN,
  code: TOKEN,
});
const backupStartSchema = v.object(instance);
const backupFinishSchema = v.object({
  etags: v.pipe(
    v.array(v.pipe(v.string(), v.maxLength(256))),
    v.minLength(1),
    v.maxLength(MAX_PARTS),
  ),
});
const restoreStartSchema = v.object({ ...instance, token: TOKEN, serverName: cleanLabel });
const revokeSchema = v.object({ ...instance, tokenHash: v.pipe(v.string(), v.hexadecimal()) });
const connectRegisterSchema = v.object({
  ...instance,
  slug: v.string(),
  name: cleanLabel,
  lanHints: lanHintsField,
  startTrial: v.optional(v.boolean()),
});
const connectUpdateSchema = v.object({
  slug: v.optional(v.string()),
  name: v.optional(cleanLabel),
  lanHints: lanHintsField,
});
const connectTicketSchema = v.object({
  ...instance,
  lanHints: lanHintsField,
});
const connectTokenSchema = v.object({
  code: TOKEN,
  codeVerifier: PKCE_VERIFIER,
  redirectUri: v.pipe(v.string(), v.minLength(1), v.maxLength(512)),
});
const connectAssertionSchema = v.object({
  instanceId: v.pipe(v.string(), v.minLength(1), v.maxLength(64)),
});
const connectLinkApproveSchema = v.object({
  code: v.pipe(v.string(), v.minLength(4), v.maxLength(32)),
});
const connectEmailStartSchema = v.object({
  email: v.pipe(v.string(), v.trim(), v.minLength(3), v.maxLength(254)),
});
const connectEmailVerifySchema = v.object({
  email: v.pipe(v.string(), v.trim(), v.minLength(3), v.maxLength(254)),
  code: v.pipe(v.string(), v.trim(), v.minLength(6), v.maxLength(16)),
  clientId: v.optional(v.picklist(["hosted", "desktop", "mobile", "web"])),
});
const connectHandleClaimSchema = v.object({
  handle: v.pipe(v.string(), v.trim(), v.minLength(1), v.maxLength(32)),
});
const connectSignInApproveSchema = v.object({
  requestId: TOKEN,
});
const connectBillingCheckoutSchema = v.object({
  plan: v.picklist(["monthly", "yearly"]),
  returnUrl: v.optional(v.pipe(v.string(), v.minLength(1), v.maxLength(512))),
});
const connectBillingPortalSchema = v.object({
  returnUrl: v.optional(v.pipe(v.string(), v.minLength(1), v.maxLength(512))),
});
const connectDeleteAccountSchema = v.object({
  confirm: v.pipe(v.string(), v.trim(), v.minLength(1), v.maxLength(32)),
});
const connectRelayStatusSchema = v.object({
  updates: v.pipe(
    v.array(v.object({ instanceId: v.string(), online: v.boolean() })),
    v.maxLength(500),
  ),
});

const connectConfig = (env: Bindings) => ({
  appOrigin: (env.APP_ORIGIN ?? "https://music.aurral.org").replace(/\/+$/, ""),
  connectDomain: (env.CONNECT_DOMAIN ?? "aurral.dev").replace(/^\.+|\.+$/g, "").toLowerCase(),
  relayUrl: env.CONNECT_RELAY_URL ?? "wss://relay.aurral.dev/tunnel",
});

async function sameSecret(left: string, right: string) {
  const [a, b] = await Promise.all([sha256Hex(left), sha256Hex(right)]);
  let difference = a.length ^ b.length;
  for (let index = 0; index < b.length; index += 1) {
    difference |= a.charCodeAt(index) ^ b.charCodeAt(index);
  }
  return difference === 0;
}

const toBase64UrlBytes = (bytes: Uint8Array) => {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
};

const safeBillingReturnUrl = (raw: string | undefined, fallback: string) => {
  if (!raw) return fallback;
  try {
    const parsed = new URL(raw);
    if (parsed.protocol === "http:" || parsed.protocol === "https:") return parsed.toString();
  } catch {}
  return fallback;
};

function formatSignedInLabel(provider: string | null, email: string | null) {
  if (provider) return `Signed in with ${PROVIDER_LABELS[provider] ?? "an unknown provider"}`;
  if (email && !isSyntheticIdentityEmail(email)) return `Signed in as ${email}`;
  return "Signed in with an unknown provider";
}

async function accountIdentityDetails(db: D1Database, accountId: string) {
  const [provider, email] = await Promise.all([
    db
      .prepare("SELECT provider FROM identities WHERE account_id = ?")
      .bind(accountId)
      .first<string>("provider"),
    db.prepare("SELECT email FROM accounts WHERE id = ?").bind(accountId).first<string>("email"),
  ]);
  const publicEmail = email && !isSyntheticIdentityEmail(email) ? email : null;
  return {
    provider: provider ?? (publicEmail ? "email" : null),
    email: publicEmail,
    signedInLabel: formatSignedInLabel(provider, email),
  };
}

const rawBearer = (c: Context<Env>) => {
  const header = c.req.header("authorization") ?? "";
  return header.startsWith("Bearer ") ? header.slice(7).trim() : null;
};

const CONNECT_ERRORS = {
  subscription_required: 403,
  server_already_owned: 409,
  server_limit_reached: 403,
  slug_invalid: 400,
  slug_reserved: 422,
  slug_not_allowed: 422,
  slug_taken: 409,
  not_found: 404,
  forbidden: 403,
  connect_unconfigured: 503,
  connect_not_enabled: 404,
  handle_required: 403,
  server_not_linked: 404,
  server_user_limit_reached: 403,
} as const;

const json = <Schema extends v.GenericSchema>(schema: Schema) =>
  validator("json", (value, c) => {
    const parsed = v.safeParse(schema, value);
    return parsed.success ? parsed.output : c.json({ error: "invalid_request" }, 400);
  });

const bearer = (c: Context<Env>) =>
  /^Bearer ([A-Za-z0-9_-]{43})$/.exec(c.req.header("authorization") ?? "")?.[1] ?? null;

const REFUSALS = {
  too_large: [413, "share_too_large"],
  invalid: [400, "invalid_manifest"],
  title_not_allowed: [422, "title_not_allowed"],
} as const;

const linkOf = async (c: Context<Env>) => {
  const token = bearer(c);
  return token ? linkedLinkId(c.env.DB, await sha256Hex(token)) : null;
};

const linkRevoked = (c: Context<Env>) => c.json({ error: "link_revoked" }, 401);

const accountOfLink = async (c: Context<Env>) => {
  const token = bearer(c);
  return token ? linkedAccountId(c.env.DB, await sha256Hex(token)) : null;
};

const LAST_AUTH_COOKIE = "aurral_last_auth";
const LAST_AUTH_MAX_AGE = 60 * 60 * 24 * 365;

const lastAuthMethods = (env: Bindings) => {
  const methods = new Set<string>(signInProviders(env));
  if (isEmailSignInConfigured(env)) methods.add("email");
  return methods;
};

const lastAuthCookieOptions = (env: Bindings) => ({
  path: "/",
  httpOnly: true,
  sameSite: "Lax" as const,
  secure: env.HUB_ORIGIN.startsWith("https://"),
  maxAge: LAST_AUTH_MAX_AGE,
});

const methodOfSession = (email: string) => {
  if (!isSyntheticIdentityEmail(email)) return "email";
  const match = /^([a-z0-9_]+)-.+@users\.aurral\.org$/i.exec(email.trim());
  return match?.[1]?.toLowerCase() ?? null;
};

const setsSessionCookie = (headers: Headers) =>
  headers.getSetCookie().some((cookie) => {
    const [pair = ""] = cookie.split(";");
    const eq = pair.indexOf("=");
    if (eq < 0) return false;
    const name = pair.slice(0, eq).trim();
    const value = pair.slice(eq + 1).trim();
    return (
      (name === "better-auth.session_token" || name === "__Secure-better-auth.session_token") &&
      value.length > 0
    );
  });

const linkDetailsOf = async (c: Context<Env>) => {
  const token = bearer(c);
  return token ? linkedLinkDetails(c.env.DB, await sha256Hex(token)) : null;
};

const backupOwner = (link: { account_id: string; instance_id: string }) => ({
  accountId: link.account_id,
  instanceId: link.instance_id,
});

const FRIEND_LIBRARY_ERRORS = {
  no_account: 404,
  self: 422,
  not_friends: 403,
  connect_limit_reached: 403,
  not_found: 404,
  not_accepted: 403,
  signing_unconfigured: 503,
} as const;

const v1 = new Hono<Env>()
  .get("/health", (c) => c.json({ ok: true }))
  .on(["GET", "POST"], "/auth/*", async (c) => {
    const res = await authFor(c.env).handler(c.req.raw);
    const match = /^\/v1\/auth\/(?:oauth2\/)?callback\/([a-z0-9_-]+)$/.exec(
      new URL(c.req.url).pathname,
    );
    const provider = match?.[1];
    if (provider && setsSessionCookie(res.headers) && signInProviders(c.env).includes(provider)) {
      const headers = new Headers(res.headers);
      const secure = c.env.HUB_ORIGIN.startsWith("https://") ? "; Secure" : "";
      headers.append(
        "set-cookie",
        `${LAST_AUTH_COOKIE}=${provider}; Max-Age=${LAST_AUTH_MAX_AGE}; Path=/; HttpOnly; SameSite=Lax${secure}`,
      );
      return new Response(res.body, {
        status: res.status,
        statusText: res.statusText,
        headers,
      });
    }
    return res;
  })
  .post("/links", json(startSchema), async (c) => {
    const body = c.req.valid("json");
    if (!(await authorizeInstance(c.env.DB, body.instanceId, body.secret))) {
      return c.json({ error: "wrong_secret" }, 403);
    }
    const started = await startLink(c.env.DB, {
      instanceId: body.instanceId,
      userName: body.userName,
      tokenHash: await sha256Hex(body.token),
    });
    return started ? c.json(started, 201) : c.json({ error: "try_again" }, 503);
  })
  .get("/link", async (c) => {
    const token = bearer(c);
    const status = token && (await linkStatus(c.env.DB, await sha256Hex(token)));
    return status ? c.json(status) : c.json({ error: "link_revoked" }, 401);
  })
  .post("/links/revoke", json(revokeSchema), async (c) => {
    const body = c.req.valid("json");
    if (!(await authorizeInstance(c.env.DB, body.instanceId, body.secret))) {
      return c.json({ error: "wrong_secret" }, 403);
    }
    await revokeLink(c.env.DB, body.instanceId, body.tokenHash.toLowerCase());
    return c.body(null, 204);
  })
  .post("/sign-in", json(signInStartSchema), async (c) => {
    const body = c.req.valid("json");
    if (!(await authorizeInstance(c.env.DB, body.instanceId, body.secret))) {
      return c.json({ error: "wrong_secret" }, 403);
    }
    if (!isAllowedServerReturnTo(body.returnTo)) {
      return c.json({ error: "invalid_return_to" }, 400);
    }
    if (!(await c.env.LINK_LIMITER.limit({ key: `sign-in-start:${body.instanceId}` })).success) {
      return c.json({ error: "rate_limited" }, 429);
    }
    const created = await createServerSignInRequest(c.env.DB, {
      instanceId: body.instanceId,
      returnTo: body.returnTo,
    });
    return c.json(created, 201);
  })
  .post("/sign-in/exchange", json(signInExchangeSchema), async (c) => {
    const body = c.req.valid("json");
    if (!(await authorizeInstance(c.env.DB, body.instanceId, body.secret))) {
      return c.json({ error: "wrong_secret" }, 403);
    }
    const exchanged = await exchangeServerSignInCode(c.env.DB, {
      instanceId: body.instanceId,
      requestId: body.requestId,
      code: body.code,
    });
    return exchanged ? c.json(exchanged, 200) : c.json({ error: "invalid_grant" }, 400);
  })
  .post("/backups", json(backupStartSchema), async (c) => {
    const storage = backupStorage(c.env);
    if (!storage) return c.json({ error: "backups_unconfigured" }, 503);
    const link = await linkDetailsOf(c);
    if (!link) return linkRevoked(c);
    const body = c.req.valid("json");
    if (link.instance_id !== body.instanceId) return c.json({ error: "wrong_instance" }, 403);
    if (!(await authorizeInstance(c.env.DB, body.instanceId, body.secret))) {
      return c.json({ error: "wrong_secret" }, 403);
    }
    const started = await startBackup(storage, backupOwner(link));
    return started.ok
      ? c.json({ id: started.id, partBytes: started.partBytes }, 201)
      : c.json({ error: started.error }, 403);
  })
  .put("/backups/:id/parts/:number", async (c) => {
    const storage = backupStorage(c.env);
    if (!storage) return c.json({ error: "backups_unconfigured" }, 503);
    const link = await linkDetailsOf(c);
    if (!link) return linkRevoked(c);
    const number = Number(c.req.param("number"));
    if (!Number.isInteger(number) || number < 1 || number > MAX_PARTS) {
      return c.json({ error: "backup_too_large" }, 413);
    }
    const length = Number(c.req.header("content-length"));
    if (!(length > 0 && length <= PART_BYTES)) return c.json({ error: "invalid_part" }, 413);
    const body = await c.req.arrayBuffer();
    const part = await storePart(storage, backupOwner(link), c.req.param("id"), { number, body });
    return part ? c.json(part) : c.json({ error: "not_found" }, 404);
  })
  .post("/backups/:id/finish", json(backupFinishSchema), async (c) => {
    const storage = backupStorage(c.env);
    if (!storage) return c.json({ error: "backups_unconfigured" }, 503);
    const link = await linkDetailsOf(c);
    if (!link) return linkRevoked(c);
    const { etags } = c.req.valid("json");
    const saved = await finishBackup(storage, backupOwner(link), c.req.param("id"), etags);
    return saved ? c.json(saved) : c.json({ error: "not_found" }, 404);
  })
  .delete("/backups", async (c) => {
    const storage = backupStorage(c.env);
    if (!storage) return c.json({ error: "backups_unconfigured" }, 503);
    const link = await linkDetailsOf(c);
    if (!link) return linkRevoked(c);
    await deleteServerBackups(storage, backupOwner(link));
    return c.body(null, 204);
  })
  .post("/restores", json(restoreStartSchema), async (c) => {
    if (!backupStorage(c.env)) return c.json({ error: "backups_unconfigured" }, 503);
    const body = c.req.valid("json");
    if (!(await authorizeInstance(c.env.DB, body.instanceId, body.secret))) {
      return c.json({ error: "wrong_secret" }, 403);
    }
    if (!(await c.env.LINK_LIMITER.limit({ key: `restore-start:${body.instanceId}` })).success) {
      return c.json({ error: "rate_limited" }, 429);
    }
    const started = await requestRestore(c.env.DB, {
      tokenHash: await sha256Hex(body.token),
      serverName: body.serverName,
    });
    return started ? c.json(started, 201) : c.json({ error: "try_again" }, 503);
  })
  .get("/restores", async (c) => {
    const token = bearer(c);
    const status = token && (await restoreStatus(c.env.DB, await sha256Hex(token)));
    return status ? c.json(status) : c.json({ error: "restore_expired" }, 401);
  })
  .get("/restores/backups/:id", async (c) => {
    const storage = backupStorage(c.env);
    if (!storage) return c.json({ error: "backups_unconfigured" }, 503);
    const token = bearer(c);
    const file = token && (await openBackup(storage, await sha256Hex(token), c.req.param("id")));
    if (!file || !(file.body instanceof ReadableStream)) {
      return c.json({ error: "not_found" }, 404);
    }
    return new Response(file.body, {
      headers: { "content-type": "application/octet-stream", "content-length": String(file.size) },
    });
  })
  .post("/publications", async (c) => {
    const linkId = await linkOf(c);
    if (!linkId) return linkRevoked(c);
    const body = readPublication(await c.req.text());
    if (typeof body === "string") {
      const [status, error] = REFUSALS[body];
      return c.json({ error }, status);
    }
    const published = await publish(c.env.DB, linkId, body);
    if (!published) return c.json({ error: "invalid_manifest" }, 400);
    if (published.delisted) return c.json({ error: "delisted" }, 403);
    return c.json({ id: published.id }, 201);
  })
  .put("/publications/:id", async (c) => {
    const linkId = await linkOf(c);
    if (!linkId) return linkRevoked(c);
    const body = readPublication(await c.req.text());
    if (typeof body === "string") {
      const [status, error] = REFUSALS[body];
      return c.json({ error }, status);
    }
    return (await updatePublication(c.env.DB, linkId, c.req.param("id"), body))
      ? c.body(null, 204)
      : c.json({ error: "not_found" }, 404);
  })
  .delete("/publications/:id", async (c) => {
    const linkId = await linkOf(c);
    if (!linkId) return linkRevoked(c);
    await unpublish(c.env.DB, linkId, c.req.param("id"));
    return c.body(null, 204);
  })
  .get("/friends", async (c) => {
    const accountId = await accountOfLink(c);
    if (!accountId) return linkRevoked(c);
    return c.json(await friendLists(c.env.DB, accountId));
  })
  .get("/friends/blend-tracks", async (c) => {
    const accountId = await accountOfLink(c);
    if (!accountId) return linkRevoked(c);
    return c.json({ friends: await friendsBlendTracks(c.env.DB, accountId) });
  })
  .put("/friends/:handle", async (c) => {
    const accountId = await accountOfLink(c);
    if (!accountId) return linkRevoked(c);
    const status = await requestFriend(c.env.DB, accountId, c.req.param("handle"));
    if (status === "missing") return c.json({ error: "no_account" }, 404);
    if (status === "self") return c.json({ error: "self" }, 422);
    return c.json({ status });
  })
  .delete("/friends/:handle", async (c) => {
    const accountId = await accountOfLink(c);
    if (!accountId) return linkRevoked(c);
    await removeFriend(c.env.DB, accountId, c.req.param("handle"));
    return c.body(null, 204);
  })
  .get("/friend-libraries", async (c) => {
    const link = await linkDetailsOf(c);
    if (!link) return linkRevoked(c);
    return c.json(await listFriendLibraries(c.env.DB, link, connectConfig(c.env).connectDomain));
  })
  .put("/friend-libraries/:handle", async (c) => {
    const link = await linkDetailsOf(c);
    if (!link) return linkRevoked(c);
    const result = await offerFriendLibrary(c.env.DB, link, c.req.param("handle"));
    if (!result.ok) {
      return c.json({ error: result.error }, FRIEND_LIBRARY_ERRORS[result.error]);
    }
    return c.json(result.share);
  })
  .post("/friend-libraries/:grantId/accept", async (c) => {
    const accountId = await accountOfLink(c);
    if (!accountId) return linkRevoked(c);
    const result = await acceptFriendLibrary(
      c.env.DB,
      accountId,
      c.req.param("grantId"),
      connectConfig(c.env).connectDomain,
    );
    if (!result.ok) {
      return c.json({ error: result.error }, FRIEND_LIBRARY_ERRORS[result.error]);
    }
    return c.json(result.share);
  })
  .delete("/friend-libraries/:grantId", async (c) => {
    const link = await linkDetailsOf(c);
    if (!link) return linkRevoked(c);
    await removeFriendLibrary(c.env.DB, link, c.req.param("grantId"));
    return c.body(null, 204);
  })
  .post("/friend-libraries/:grantId/token", async (c) => {
    const accountId = await accountOfLink(c);
    if (!accountId) return linkRevoked(c);
    const hubOrigin = (c.env.HUB_ORIGIN || new URL(c.req.url).origin).replace(/\/+$/, "");
    const result = await mintFriendLibraryToken(
      c.env.DB,
      accountId,
      c.req.param("grantId"),
      c.env.CONNECT_SIGNING_KEY,
      hubOrigin,
      connectConfig(c.env).connectDomain,
    );
    if (!result.ok) {
      return c.json({ error: result.error }, FRIEND_LIBRARY_ERRORS[result.error]);
    }
    const { ok: _, ...payload } = result;
    return c.json(payload);
  })
  .put("/listening/now-playing", json(nowPlayingSchema), async (c) => {
    const linkId = await linkOf(c);
    if (!linkId) return linkRevoked(c);
    await setNowPlaying(c.env.DB, linkId, c.req.valid("json"));
    return c.body(null, 204);
  })
  .put("/listening/top-plays", json(sharedTopPlaysSchema), async (c) => {
    const linkId = await linkOf(c);
    if (!linkId) return linkRevoked(c);
    await setTopPlays(c.env.DB, linkId, c.req.valid("json"));
    return c.body(null, 204);
  })
  .delete("/listening", async (c) => {
    const linkId = await linkOf(c);
    if (!linkId) return linkRevoked(c);
    await clearListening(c.env.DB, linkId);
    return c.body(null, 204);
  })
  .get("/playlists", async (c) =>
    c.json({ playlists: await shelf(c.env.DB) }, 200, { "cache-control": "public, max-age=300" }),
  )
  .get("/profiles/:handle", async (c) => {
    const found = await profile(c.env.DB, c.req.param("handle"));
    return found
      ? c.json(found, 200, { "cache-control": "public, max-age=300" })
      : c.json({ error: "no_account" }, 404);
  })
  .get("/playlists/:id", async (c) => {
    const playlist = await publicPlaylist(c.env.DB, c.req.param("id"));
    return playlist ? c.json(playlist) : c.json({ error: "not_public" }, 404);
  })
  .use("/connect/*", async (c, next) => {
    const { appOrigin } = connectConfig(c.env);
    const origin = c.req.header("origin") ?? "";
    c.header("vary", "Origin");
    if (
      origin === appOrigin ||
      origin === DESKTOP_ORIGIN ||
      isAllowedPopupOrigin(origin) !== null
    ) {
      c.header("access-control-allow-origin", origin);
      if (c.req.method === "OPTIONS") {
        c.header("access-control-allow-methods", "GET, POST, PUT, PATCH, DELETE, OPTIONS");
        c.header("access-control-allow-headers", "Content-Type, Authorization");
        c.header("access-control-max-age", "600");
        return c.body(null, 204);
      }
    }
    await next();
  })
  .get("/connect/auth/config", (c) =>
    c.json(
      {
        emailEnabled: isEmailSignInConfigured(c.env),
        providers: signInProviders(c.env).map((id) => ({
          id,
          label: PROVIDER_LABELS[id] ?? id,
        })),
      },
      200,
      { "cache-control": "public, max-age=60" },
    ),
  )
  .post("/connect/auth/email/start", json(connectEmailStartSchema), async (c) => {
    if (!isEmailSignInConfigured(c.env)) return c.json({ error: "email_unconfigured" }, 503);
    const email = normalizeSignInEmail(c.req.valid("json").email);
    if (!email) return c.json({ error: "email_invalid" }, 400);
    const limiter = c.env.EMAIL_LIMITER ?? c.env.LINK_LIMITER;
    const ip = c.req.header("cf-connecting-ip")?.trim();
    const [emailLimit, ipLimit] = await Promise.all([
      limiter.limit({ key: `otp-email:${email}` }),
      ip ? limiter.limit({ key: `otp-ip:${ip}` }) : Promise.resolve({ success: true }),
    ]);
    if (!emailLimit.success || !ipLimit.success) {
      return c.json({ error: "rate_limited" }, 429);
    }
    const { code, expiresAt } = await createEmailOtp(c.env.DB, email);
    try {
      await sendEmailOtpEmail(emailConfig(c.env), { to: email, code });
    } catch {
      return c.json({ error: "email_failed" }, 502);
    }
    return c.json({ ok: true, expiresAt });
  })
  .post("/connect/auth/email/verify", json(connectEmailVerifySchema), async (c) => {
    if (!isEmailSignInConfigured(c.env)) return c.json({ error: "email_unconfigured" }, 503);
    const body = c.req.valid("json");
    const email = normalizeSignInEmail(body.email);
    if (!email) return c.json({ error: "email_invalid" }, 400);
    const ip = c.req.header("cf-connecting-ip")?.trim();
    const [emailLimit, ipLimit] = await Promise.all([
      c.env.LINK_LIMITER.limit({ key: `otp-verify:${email}` }),
      ip
        ? c.env.LINK_LIMITER.limit({ key: `otp-verify-ip:${ip}` })
        : Promise.resolve({ success: true }),
    ]);
    if (!emailLimit.success || !ipLimit.success) {
      return c.json({ error: "rate_limited" }, 429);
    }
    const verified = await verifyEmailOtp(c.env.DB, email, body.code);
    if (!verified.ok) {
      return c.json(
        { error: verified.reason === "expired" ? "code_expired" : "invalid_code" },
        400,
      );
    }
    const issued = await createConnectClientToken(c.env.DB, {
      accountId: verified.accountId,
      clientId: body.clientId ?? "web",
    });
    const handle = await handleOf(c.env.DB, issued.accountId);
    return c.json({
      token: issued.token,
      expiresAt: issued.expiresAt,
      account: { id: issued.accountId, handle },
    });
  })
  .get("/connect/keys", async (c) =>
    c.json({ keys: await connectJwks(c.env.CONNECT_SIGNING_KEY) }, 200, {
      "cache-control": "public, max-age=3600",
    }),
  )
  .post("/connect/token", json(connectTokenSchema), async (c) => {
    const body = c.req.valid("json");
    const exchanged = await exchangeConnectAuthCode(c.env.DB, body);
    if (!exchanged) return c.json({ error: "invalid_grant" }, 400);
    const [handle, identity] = await Promise.all([
      handleOf(c.env.DB, exchanged.accountId),
      accountIdentityDetails(c.env.DB, exchanged.accountId),
    ]);
    return c.json({
      token: exchanged.token,
      expiresAt: exchanged.expiresAt,
      account: {
        id: exchanged.accountId,
        handle,
        provider: identity.provider ?? (identity.email ? "email" : null),
      },
    });
  })
  .get("/connect/handle/check", async (c) => {
    const token = bearer(c);
    const accountId = token && (await resolveConnectClientAccount(c.env.DB, token));
    if (!accountId) return c.json({ error: "unauthorized" }, 401);
    const raw = c.req.query("handle") ?? "";
    const status = await checkHandleAvailability(c.env.DB, raw);
    return c.json({ handle: normalizeHandle(raw), status });
  })
  .post("/connect/handle", json(connectHandleClaimSchema), async (c) => {
    const token = bearer(c);
    const accountId = token && (await resolveConnectClientAccount(c.env.DB, token));
    if (!accountId) return c.json({ error: "unauthorized" }, 401);
    const existing = await handleOf(c.env.DB, accountId);
    if (existing) return c.json({ ok: true, handle: existing });
    const raw = c.req.valid("json").handle;
    const claim = await claimHandle(c.env.DB, accountId, raw);
    if (claim === "claimed") {
      return c.json({ ok: true, handle: normalizeHandle(raw) });
    }
    return c.json({ error: claim }, 422);
  })
  .get("/connect/me", async (c) => {
    const token = bearer(c);
    const accountId = token && (await resolveConnectClientAccount(c.env.DB, token));
    if (!accountId) return c.json({ error: "unauthorized" }, 401);
    const polar = polarConfig(c.env);
    const { connectDomain } = connectConfig(c.env);
    const [handle, identity, links, entitlement, ownedServers] = await Promise.all([
      handleOf(c.env.DB, accountId),
      accountIdentityDetails(c.env.DB, accountId),
      accountLinks(c.env.DB, accountId),
      getConnectBillingSummary(c.env.DB, accountId),
      getOwnedConnectServers(c.env.DB, accountId, connectDomain),
    ]);
    const billingReady = isPolarBillingConfigured(polar);
    return c.json({
      account: {
        id: accountId,
        handle,
        provider: identity.provider,
        email: identity.email,
        signedInLabel: identity.signedInLabel,
      },
      entitlement,
      billing: {
        hasMonthlyPlan: Boolean(billingReady && polar.monthlyProductId),
        hasYearlyPlan: Boolean(billingReady && polar.yearlyProductId),
        portalConfigured: isPolarPortalConfigured(polar),
        hasCustomerPortal: Boolean(entitlement.polarCustomerId && isPolarPortalConfigured(polar)),
        hasManagedSubscription: hasManagedPolarSubscription(entitlement),
      },
      ownedServers,
      links: links.map((link) => ({
        id: link.id,
        instanceId: link.instance_id,
        userName: link.user_name,
        linkedAt: link.linked_at,
        publicCount: link.public_count,
      })),
    });
  })
  .delete("/connect/links/:id", async (c) => {
    const token = bearer(c);
    const accountId = token && (await resolveConnectClientAccount(c.env.DB, token));
    if (!accountId) return c.json({ error: "unauthorized" }, 401);
    await unlinkForAccount(c.env.DB, accountId, c.req.param("id"));
    return c.body(null, 204);
  })
  .post("/connect/billing/portal", async (c) => {
    const token = bearer(c);
    const accountId = token && (await resolveConnectClientAccount(c.env.DB, token));
    if (!accountId) return c.json({ error: "unauthorized" }, 401);
    const rawBody: unknown = await c.req.json().catch(() => ({}));
    const parsed = v.safeParse(connectBillingPortalSchema, rawBody);
    const hubOrigin = c.env.HUB_ORIGIN.replace(/\/+$/, "");
    const returnUrl = safeBillingReturnUrl(
      parsed.success ? parsed.output.returnUrl : undefined,
      `${hubOrigin}/account`,
    );
    const entitlement = await getConnectBillingSummary(c.env.DB, accountId);
    const polar = polarConfig(c.env);
    if (!entitlement.polarCustomerId) {
      if (polar.portalUrl) return c.json({ url: polar.portalUrl });
      return c.json({ error: "portal_unconfigured" }, 503);
    }
    const portal = await createPolarCustomerPortal(polar, {
      polarCustomerId: entitlement.polarCustomerId,
      returnUrl,
    });
    if (!portal.ok) {
      return c.json(
        { error: portal.error === "unconfigured" ? "portal_unconfigured" : "portal_failed" },
        portal.error === "unconfigured" ? 503 : 502,
      );
    }
    return c.json({ url: portal.url });
  })
  .post("/connect/billing/checkout", json(connectBillingCheckoutSchema), async (c) => {
    const token = bearer(c);
    const accountId = token && (await resolveConnectClientAccount(c.env.DB, token));
    if (!accountId) return c.json({ error: "unauthorized" }, 401);
    const body = c.req.valid("json");
    const entitlement = await getConnectBillingSummary(c.env.DB, accountId);
    if (hasManagedPolarSubscription(entitlement)) {
      return c.json({ error: "already_subscribed" }, 409);
    }
    const polar = polarConfig(c.env);
    const hubOrigin = c.env.HUB_ORIGIN.replace(/\/+$/, "");
    const returnUrl = safeBillingReturnUrl(body.returnUrl, `${hubOrigin}/account`);
    const checkout = await createPolarCheckout(polar, {
      accountId,
      plan: body.plan,
      successUrl: returnUrl,
      returnUrl,
    });
    if (!checkout.ok) {
      return c.json(
        { error: checkout.error === "unconfigured" ? "billing_unconfigured" : "checkout_failed" },
        checkout.error === "unconfigured" ? 503 : 502,
      );
    }
    return c.json({ url: checkout.url });
  })
  .delete("/connect/account", json(connectDeleteAccountSchema), async (c) => {
    const token = bearer(c);
    const accountId = token && (await resolveConnectClientAccount(c.env.DB, token));
    if (!accountId) return c.json({ error: "unauthorized" }, 401);
    const handle = await handleOf(c.env.DB, accountId);
    const expected = handle ? handle.toLowerCase() : "delete";
    const provided = c.req.valid("json").confirm.replace(/^@/, "").toLowerCase();
    if (provided !== expected) return c.json({ error: "confirmation_mismatch" }, 400);
    await deleteAccountBackups(c.env, accountId);
    await deleteAccount(c.env.DB, accountId);
    return c.body(null, 204);
  })
  .post("/connect/sign-in/approve", json(connectSignInApproveSchema), async (c) => {
    const token = bearer(c);
    const accountId = token && (await resolveConnectClientAccount(c.env.DB, token));
    if (!accountId) return c.json({ error: "unauthorized" }, 401);
    const handle = await handleOf(c.env.DB, accountId);
    if (!handle) return c.json({ error: "handle_required" }, 403);
    if (!(await c.env.LINK_LIMITER.limit({ key: `connect-signin:${accountId}` })).success) {
      return c.json({ error: "rate_limited" }, 429);
    }
    const approved = await approveServerSignIn(c.env.DB, {
      requestId: c.req.valid("json").requestId,
      accountId,
    });
    if (!approved) return c.json({ error: "invalid_request" }, 404);
    return c.json({ code: approved.code, expiresAt: approved.expiresAt });
  })
  .post("/connect/sign-out", async (c) => {
    const token = bearer(c);
    if (token) await revokeConnectClientToken(c.env.DB, token);
    return c.body(null, 204);
  })
  .get("/connect/servers", async (c) => {
    const token = bearer(c);
    const accountId = token && (await resolveConnectClientAccount(c.env.DB, token));
    if (!accountId) return c.json({ error: "unauthorized" }, 401);
    const { connectDomain } = connectConfig(c.env);
    return c.json(await discoverConnectServers(c.env.DB, { accountId, connectDomain }));
  })
  .post("/connect/assertions", json(connectAssertionSchema), async (c) => {
    const token = bearer(c);
    const client = token && (await resolveConnectClientSession(c.env.DB, token));
    if (!client) return c.json({ error: "unauthorized" }, 401);
    const { connectDomain } = connectConfig(c.env);
    const issued = await issueConnectAssertion(c.env.DB, {
      accountId: client.accountId,
      instanceId: c.req.valid("json").instanceId,
      signingKey: c.env.CONNECT_SIGNING_KEY,
      hubOrigin: c.env.HUB_ORIGIN,
      connectDomain,
      authTimeMs: client.createdAt,
    });
    if (!issued.ok) return c.json({ error: issued.error }, CONNECT_ERRORS[issued.error]);
    return c.json({
      token: issued.token,
      expiresAt: issued.expiresAt,
      connectUrl: issued.connectUrl,
    });
  })
  .post("/connect/links/approve", json(connectLinkApproveSchema), async (c) => {
    const token = bearer(c);
    const accountId = token && (await resolveConnectClientAccount(c.env.DB, token));
    if (!accountId) return c.json({ error: "unauthorized" }, 401);
    const handle = await handleOf(c.env.DB, accountId);
    if (!handle) return c.json({ error: "handle_required" }, 403);
    const code = normalizeCode(c.req.valid("json").code);
    if (!code) return c.json({ error: "invalid_code" }, 400);
    if (!(await c.env.LINK_LIMITER.limit({ key: `connect-link:${accountId}` })).success) {
      return c.json({ error: "rate_limited" }, 429);
    }
    const approved = await approveLink(c.env.DB, code, accountId);
    if (!approved) return c.json({ error: "link_not_found" }, 404);
    return c.json({ ok: true });
  })
  .get("/connect/account", async (c) => {
    const token = bearer(c);
    const link = token && (await linkedLinkDetails(c.env.DB, await sha256Hex(token)));
    if (!link) return linkRevoked(c);
    return c.json(await getConnectAccountSummary(c.env.DB, link.account_id, link.instance_id));
  })
  .post("/connect/servers", json(connectRegisterSchema), async (c) => {
    const token = bearer(c);
    const link = token && (await linkedLinkDetails(c.env.DB, await sha256Hex(token)));
    if (!link) return linkRevoked(c);
    const body = c.req.valid("json");
    if (link.instance_id !== body.instanceId) return c.json({ error: "wrong_instance" }, 403);
    if (!(await authorizeInstance(c.env.DB, body.instanceId, body.secret))) {
      return c.json({ error: "wrong_secret" }, 403);
    }
    const { connectDomain } = connectConfig(c.env);
    const registered = await registerConnectServer(c.env.DB, {
      instanceId: body.instanceId,
      ownerAccountId: link.account_id,
      slug: body.slug,
      name: body.name,
      lanHints: body.lanHints,
      startTrial: body.startTrial,
      connectDomain,
    });
    if (!registered.ok) {
      return c.json({ error: registered.error }, CONNECT_ERRORS[registered.error]);
    }
    return c.json({ server: registered.server, entitlement: registered.entitlement }, 201);
  })
  .patch("/connect/servers/:instanceId", json(connectUpdateSchema), async (c) => {
    const token = bearer(c);
    const link = token && (await linkedLinkDetails(c.env.DB, await sha256Hex(token)));
    if (!link) return linkRevoked(c);
    const instanceId = c.req.param("instanceId");
    if (link.instance_id !== instanceId) return c.json({ error: "wrong_instance" }, 403);
    const body = c.req.valid("json");
    const { connectDomain } = connectConfig(c.env);
    const updated = await updateConnectServer(c.env.DB, {
      instanceId,
      ownerAccountId: link.account_id,
      slug: body.slug,
      name: body.name,
      lanHints: body.lanHints,
      connectDomain,
    });
    if (!updated.ok) return c.json({ error: updated.error }, CONNECT_ERRORS[updated.error]);
    return c.json({ server: updated.server });
  })
  .delete("/connect/servers/:instanceId", async (c) => {
    const token = bearer(c);
    if (!token) return linkRevoked(c);
    const instanceId = c.req.param("instanceId");
    let ownerAccountId: string | null = null;
    const link = await linkedLinkDetails(c.env.DB, await sha256Hex(token));
    if (link) {
      if (link.instance_id !== instanceId) return c.json({ error: "wrong_instance" }, 403);
      ownerAccountId = link.account_id;
    } else {
      ownerAccountId = await resolveConnectClientAccount(c.env.DB, token);
      if (!ownerAccountId) return c.json({ error: "unauthorized" }, 401);
    }
    const disabled = await disableConnectServer(c.env.DB, {
      instanceId,
      ownerAccountId,
    });
    if (!disabled.ok) return c.json({ error: disabled.error }, CONNECT_ERRORS[disabled.error]);
    return c.body(null, 204);
  })
  .post("/connect/ticket", json(connectTicketSchema), async (c) => {
    const body = c.req.valid("json");
    if (!(await authorizeInstance(c.env.DB, body.instanceId, body.secret))) {
      return c.json({ error: "wrong_secret" }, 403);
    }
    const { connectDomain, relayUrl } = connectConfig(c.env);
    const issued = await issueTunnelTicket(c.env.DB, {
      instanceId: body.instanceId,
      signingKey: c.env.CONNECT_SIGNING_KEY,
      hubOrigin: c.env.HUB_ORIGIN,
      connectDomain,
      relayUrl,
      lanHints: body.lanHints,
    });
    if (!issued.ok) return c.json({ error: issued.error }, CONNECT_ERRORS[issued.error]);
    return c.json({
      ticket: issued.ticket,
      expiresAt: issued.expiresAt,
      slug: issued.slug,
      connectUrl: issued.connectUrl,
      relayUrl: issued.relayUrl,
    });
  })
  .post("/connect/relay/status", json(connectRelayStatusSchema), async (c) => {
    const secret = c.env.CONNECT_RELAY_SECRET;
    const provided = rawBearer(c);
    if (!secret || !provided || !(await sameSecret(provided, secret))) {
      return c.json({ error: "unauthorized" }, 401);
    }
    await updateRelayStatus(c.env.DB, c.req.valid("json").updates);
    return c.body(null, 204);
  })
  .post("/billing/polar/webhook", async (c) => {
    const config = polarWebhookConfig(c.env);
    if (!config) return c.json({ error: "billing_unconfigured" }, 503);
    const { webhookKey, allowedProductIds, supporterProductId } = config;
    const rawBody = await c.req.text();
    if (rawBody.length > 128 * 1024) return c.json({ error: "payload_too_large" }, 413);

    const verified = await verifyPolarWebhookSignature(
      rawBody,
      {
        webhookId: c.req.header("webhook-id") ?? null,
        webhookTimestamp: c.req.header("webhook-timestamp") ?? null,
        webhookSignature: c.req.header("webhook-signature") ?? null,
      },
      webhookKey,
    );
    if (!verified.valid) return c.json({ error: "invalid_signature" }, 401);

    const parsed = parsePolarWebhookEvent(rawBody, supporterProductId);
    if (parsed.kind === "invalid") return c.json({ error: "invalid_payload" }, 400);
    if (parsed.kind === "ignored") return c.json({ ok: true, ignored: true });

    if (parsed.kind === "supporter") {
      const delivered = await deliverSupporterKey(c.env, parsed);
      if (!delivered) return c.json({ error: "supporter_delivery_failed" }, 503);
      return c.json({ ok: true });
    }

    const applied = await applyPolarSubscriptionEvent(c.env.DB, parsed.event, {
      allowedProductIds,
      webhookTimestampMs: verified.timestampMs,
    });
    return c.json({ ok: true, applied: applied.applied });
  });

const forwardCookies = (c: Context<Env>, headers: Headers) => {
  for (const cookie of headers.getSetCookie()) c.header("set-cookie", cookie, { append: true });
};

async function sessionOf(c: Context<Env>) {
  const { headers, response } = await authFor(c.env).api.getSession({
    headers: c.req.raw.headers,
    returnHeaders: true,
  });
  forwardCookies(c, headers);
  return response;
}

const returnTo = (code: string | null, error?: string, next: string | null = null) => {
  if (next) {
    if (!error) return next;
    const url = new URL(next, "https://aurral.local");
    url.searchParams.set("error", error);
    return `${url.pathname}${url.search}`;
  }
  const params = new URLSearchParams(code ? { code } : {});
  if (error) params.set("error", error);
  return `${code ? "/link" : "/account"}${params.size ? `?${params}` : ""}`;
};

const formCode = async (c: Context<Env>) => {
  const form = await c.req.formData();
  return {
    form,
    code: normalizeCode(String(form.get("code") ?? "")),
    next: normalizeNext(String(form.get("next") ?? "")),
  };
};

const RESTORE_EXPIRED = "That restore request expired. Start again in Aurral.";
// A backup holds passwords, so an old session left open in a browser isn't enough to open one.
const RESTORE_SIGN_IN_MS = 10 * 60 * 1000;

const SIGN_IN_ERROR_VALUES: readonly SignInError[] = [
  "sign_in",
  "magic_link",
  "email_invalid",
  "email_busy",
  "email_failed",
];

const MAGIC_TOKEN_PATTERN = /^[A-Za-z0-9_-]{16,128}$/;

const parseSignInError = (value: string | undefined): SignInError | null => {
  if (value === undefined) return null;
  return SIGN_IN_ERROR_VALUES.find((candidate) => candidate === value) ?? "sign_in";
};

async function signedIn(
  c: Context<Env>,
  code: string | null,
  next: string | null = null,
  maxAgeMs = Infinity,
) {
  const session = await sessionOf(c);
  if (!session || Date.now() - session.session.createdAt.getTime() > maxAgeMs) {
    const providers = signInProviders(c.env).map((id) => ({
      id,
      label: PROVIDER_LABELS[id] ?? id,
    }));
    const rawLastUsed = getCookie(c, LAST_AUTH_COOKIE);
    const lastUsed = rawLastUsed && lastAuthMethods(c.env).has(rawLastUsed) ? rawLastUsed : null;
    return {
      page: c.html(
        signInPage(
          providers,
          parseSignInError(c.req.query("error")),
          code,
          next,
          isEmailSignInConfigured(c.env),
          lastUsed,
        ),
      ),
    };
  }
  const activeMethod = methodOfSession(session.user.email);
  if (
    activeMethod &&
    lastAuthMethods(c.env).has(activeMethod) &&
    getCookie(c, LAST_AUTH_COOKIE) !== activeMethod
  ) {
    setCookie(c, LAST_AUTH_COOKIE, activeMethod, lastAuthCookieOptions(c.env));
  }
  const handle = await handleOf(c.env.DB, session.user.id);
  if (!handle) return { page: c.html(handlePage("", null, code, next)) };
  return { accountId: session.user.id, sessionId: session.session.id, handle };
}

function parseAuthorizeParams(
  source: {
    clientId: string;
    redirectUri: string;
    codeChallenge: string;
    state: string;
  },
  appOrigin: string,
) {
  const clientId = CONNECT_CLIENTS.find((candidate) => candidate === source.clientId);
  if (!clientId) return null;
  if (!isAllowedRedirectUri(clientId, source.redirectUri, appOrigin)) return null;
  if (!PKCE_CHALLENGE.test(source.codeChallenge)) return null;
  if (!STATE_PATTERN.test(source.state)) return null;
  const query = new URLSearchParams({
    client_id: clientId,
    redirect_uri: source.redirectUri,
    code_challenge: source.codeChallenge,
    state: source.state,
  });
  return {
    clientId,
    redirectUri: source.redirectUri,
    codeChallenge: source.codeChallenge,
    state: source.state,
    next: `/connect/authorize?${query}`,
  };
}

function formActionForRedirect(redirectUri: string) {
  if (redirectUri.startsWith("aurral://")) return "'self' aurral:";
  try {
    return `'self' ${new URL(redirectUri).origin}`;
  } catch {
    return "'self'";
  }
}

const POLAR_FORM_ACTION = "'self' https://polar.sh https://buy.polar.sh https://sandbox.polar.sh";

const BILLING_ERROR_VALUES: readonly AccountBillingError[] = ["unconfigured", "checkout", "portal"];

const parseBillingError = (value: string | undefined): AccountBillingError | null =>
  BILLING_ERROR_VALUES.find((candidate) => candidate === value) ?? null;

const isHostedAuthorizeNext = (next: string | null) =>
  next !== null && new URL(next, "https://aurral.local").searchParams.get("client_id") === "hosted";

const pageCsp = (formAction = "'self'") =>
  `default-src 'none'; style-src 'self'; img-src 'self'; form-action ${formAction}; frame-ancestors 'none'; base-uri 'none'`;

const popupTxSchema = v.object({
  origin: v.string(),
  codeChallenge: v.string(),
  state: v.string(),
  clientId: v.picklist(["hosted", "web"]),
  provider: v.string(),
  accountId: v.optional(v.string()),
});

type PopupTxPayload = v.InferOutput<typeof popupTxSchema>;

function parsePopupTxPayload(raw: string): PopupTxPayload | null {
  try {
    const parsed = v.safeParse(popupTxSchema, JSON.parse(raw));
    return parsed.success ? parsed.output : null;
  } catch {
    return null;
  }
}

const desktopTxSchema = v.object({
  redirectUri: v.string(),
  codeChallenge: v.string(),
  state: v.string(),
  provider: v.string(),
});

function parseDesktopTxPayload(raw: string) {
  try {
    const parsed = v.safeParse(desktopTxSchema, JSON.parse(raw));
    return parsed.success ? parsed.output : null;
  } catch {
    return null;
  }
}

function renderPopupCompleteHtml(
  c: Context<Env>,
  origin: string,
  payload: Parameters<typeof popupCompletePage>[1],
) {
  const nonce = toBase64UrlBytes(crypto.getRandomValues(new Uint8Array(16)));
  c.header(
    "content-security-policy",
    `default-src 'none'; style-src 'self'; img-src 'self'; script-src 'nonce-${nonce}'; frame-ancestors 'none'; base-uri 'none'`,
  );
  return c.html(popupCompletePage(origin, payload, nonce));
}

function isExpiredTimestamp(raw: string): boolean {
  const expiresMs = Date.parse(raw);
  return !Number.isFinite(expiresMs) || expiresMs <= Date.now();
}

async function loadPopupTxRow(c: Context<Env>, tx: string, clearCookieImmediately: boolean) {
  const txCookie = getCookie(c, "aurral_popup_tx") ?? "";
  if (!tx || tx.length > 128 || tx !== txCookie) {
    return {
      error: c.html(connectErrorPage("That sign-in request isn't valid. Try starting again."), 400),
    };
  }
  const txHash = await sha256Hex(tx);
  const row = await c.env.DB.prepare(
    "SELECT id, value, expires_at FROM verifications WHERE identifier = ? LIMIT 1",
  )
    .bind(`popup-tx:${txHash}`)
    .first<{ id: string; value: string; expires_at: string }>();
  if (clearCookieImmediately)
    deleteCookie(c, "aurral_popup_tx", { path: "/account/popup-complete" });
  if (!row || isExpiredTimestamp(row.expires_at)) {
    if (row) await c.env.DB.prepare("DELETE FROM verifications WHERE id = ?").bind(row.id).run();
    if (!clearCookieImmediately) {
      deleteCookie(c, "aurral_popup_tx", { path: "/account/popup-complete" });
    }
    return {
      error: c.html(connectErrorPage("That sign-in request expired. Try starting again."), 400),
    };
  }
  return { row };
}

async function bindExternalPopupApproval(
  c: Context<Env>,
  rowId: string,
  stored: PopupTxPayload,
  accountId: string,
  tx: string,
) {
  if (stored.accountId && stored.accountId !== accountId) {
    await c.env.DB.prepare("DELETE FROM verifications WHERE id = ?").bind(rowId).run();
    deleteCookie(c, "aurral_popup_tx", { path: "/account/popup-complete" });
    return c.html(connectErrorPage("That sign-in request isn't valid. Try starting again."), 400);
  }
  if (!stored.accountId) {
    const bound = await c.env.DB.prepare(
      "UPDATE verifications SET value = ?, updated_at = ? WHERE id = ? AND json_extract(value, '$.accountId') IS NULL",
    )
      .bind(JSON.stringify({ ...stored, accountId }), new Date().toISOString(), rowId)
      .run();
    if (!bound.meta.changes) {
      return c.html(connectErrorPage("That sign-in request isn't valid. Try starting again."), 400);
    }
  }
  return c.html(popupApprovePage(stored.origin, await handleOf(c.env.DB, accountId), tx));
}

async function handlePopupCompleteGet(c: Context<Env>) {
  const tx = (c.req.query("tx") ?? "").trim();
  const loaded = await loadPopupTxRow(c, tx, false);
  if ("error" in loaded) return loaded.error;
  const { row } = loaded;
  const stored = parsePopupTxPayload(row.value);
  if (!stored) {
    await c.env.DB.prepare("DELETE FROM verifications WHERE id = ?").bind(row.id).run();
    deleteCookie(c, "aurral_popup_tx", { path: "/account/popup-complete" });
    return c.html(connectErrorPage("That sign-in request isn't valid. Try starting again."), 400);
  }

  const session = await sessionOf(c);
  if (c.req.query("error") || !session) {
    await c.env.DB.prepare("DELETE FROM verifications WHERE id = ?").bind(row.id).run();
    deleteCookie(c, "aurral_popup_tx", { path: "/account/popup-complete" });
    return renderPopupCompleteHtml(c, stored.origin, {
      ok: false,
      error: "sign_in",
      state: stored.state,
    });
  }

  const { appOrigin } = connectConfig(c.env);
  if (stored.origin !== appOrigin.replace(/\/+$/, "")) {
    return await bindExternalPopupApproval(c, row.id, stored, session.user.id, tx);
  }

  const consumed = await c.env.DB.prepare("DELETE FROM verifications WHERE id = ?")
    .bind(row.id)
    .run();
  deleteCookie(c, "aurral_popup_tx", { path: "/account/popup-complete" });
  if (!consumed.meta.changes) {
    return c.html(connectErrorPage("That sign-in request was already used. Try again."), 400);
  }
  const { code } = await createConnectAuthCode(c.env.DB, {
    accountId: session.user.id,
    clientId: stored.clientId,
    redirectUri: `popup:${stored.origin}`,
    codeChallenge: stored.codeChallenge,
  });
  return renderPopupCompleteHtml(c, stored.origin, {
    ok: true,
    code,
    state: stored.state,
    ...(stored.provider && { provider: stored.provider }),
  });
}

async function handlePopupCompletePost(c: Context<Env>) {
  const form = await c.req.formData();
  const tx = String(form.get("tx") ?? "").trim();
  const action = String(form.get("action") ?? "approve");
  const loaded = await loadPopupTxRow(c, tx, true);
  if ("error" in loaded) return loaded.error;
  const { row } = loaded;
  const consumed = await c.env.DB.prepare("DELETE FROM verifications WHERE id = ?")
    .bind(row.id)
    .run();
  if (!consumed.meta.changes) {
    return c.html(connectErrorPage("That sign-in request was already used. Try again."), 400);
  }
  const stored = parsePopupTxPayload(row.value);
  if (!stored) {
    return c.html(connectErrorPage("That sign-in request isn't valid. Try starting again."), 400);
  }
  const session = await sessionOf(c);
  if (
    action !== "approve" ||
    !session ||
    !stored.accountId ||
    session.user.id !== stored.accountId
  ) {
    return renderPopupCompleteHtml(c, stored.origin, {
      ok: false,
      error: action === "cancel" ? "cancelled" : "sign_in",
      state: stored.state,
    });
  }
  const { code } = await createConnectAuthCode(c.env.DB, {
    accountId: session.user.id,
    clientId: stored.clientId,
    redirectUri: `popup:${stored.origin}`,
    codeChallenge: stored.codeChallenge,
  });
  return renderPopupCompleteHtml(c, stored.origin, {
    ok: true,
    code,
    state: stored.state,
    ...(stored.provider && { provider: stored.provider }),
  });
}

async function consumeDesktopTx(c: Context<Env>) {
  const tx = (c.req.query("tx") ?? "").trim();
  const txCookie = getCookie(c, "aurral_desktop_tx") ?? "";
  deleteCookie(c, "aurral_desktop_tx", { path: "/account/desktop-complete" });
  if (!tx || tx.length > 128 || tx !== txCookie) {
    return {
      error: c.html(connectErrorPage("That sign-in request isn't valid. Try starting again."), 400),
    };
  }
  const txHash = await sha256Hex(tx);
  const row = await c.env.DB.prepare(
    "SELECT id, value, expires_at FROM verifications WHERE identifier = ? LIMIT 1",
  )
    .bind(`desktop-tx:${txHash}`)
    .first<{ id: string; value: string; expires_at: string }>();
  if (!row || isExpiredTimestamp(row.expires_at)) {
    if (row) await c.env.DB.prepare("DELETE FROM verifications WHERE id = ?").bind(row.id).run();
    return {
      error: c.html(connectErrorPage("That sign-in request expired. Try starting again."), 400),
    };
  }
  const consumed = await c.env.DB.prepare("DELETE FROM verifications WHERE id = ?")
    .bind(row.id)
    .run();
  if (!consumed.meta.changes) {
    return {
      error: c.html(connectErrorPage("That sign-in request was already used. Try again."), 400),
    };
  }
  const stored = parseDesktopTxPayload(row.value);
  const { appOrigin } = connectConfig(c.env);
  if (!stored || !isAllowedRedirectUri("desktop", stored.redirectUri, appOrigin)) {
    return {
      error: c.html(connectErrorPage("That sign-in request isn't valid. Try starting again."), 400),
    };
  }
  return { stored };
}

async function handleDesktopCompleteGet(c: Context<Env>) {
  const loaded = await consumeDesktopTx(c);
  if ("error" in loaded) return loaded.error;
  const { stored } = loaded;

  const destination = new URL(stored.redirectUri);
  const session = await sessionOf(c);
  if (c.req.query("error") || !session) {
    destination.searchParams.set("error", "sign_in");
    destination.searchParams.set("state", stored.state);
    return c.redirect(destination.toString(), 302);
  }

  const { code } = await createConnectAuthCode(c.env.DB, {
    accountId: session.user.id,
    clientId: "desktop",
    redirectUri: stored.redirectUri,
    codeChallenge: stored.codeChallenge,
  });
  destination.searchParams.set("code", code);
  destination.searchParams.set("state", stored.state);
  c.header("content-security-policy", pageCsp(formActionForRedirect(stored.redirectUri)));
  return c.redirect(destination.toString(), 302);
}

async function startPopupSocialSignIn(c: Context<Env>, provider: string) {
  const clientId = c.req.query("client_id") === "hosted" ? "hosted" : "web";
  const origin = isAllowedPopupOrigin(c.req.query("origin") ?? "");
  const codeChallenge = (c.req.query("code_challenge") ?? "").trim();
  const state = (c.req.query("state") ?? "").trim();
  if (!origin || !PKCE_CHALLENGE.test(codeChallenge) || !STATE_PATTERN.test(state)) {
    return c.html(connectErrorPage("That sign-in request isn't valid. Try starting again."), 400);
  }
  const tx = toBase64UrlBytes(crypto.getRandomValues(new Uint8Array(24)));
  const txHash = await sha256Hex(tx);
  const now = Date.now();
  const nowIso = new Date(now).toISOString();
  const expiresIso = new Date(now + 10 * 60 * 1000).toISOString();
  const id = toBase64UrlBytes(crypto.getRandomValues(new Uint8Array(18)));
  await c.env.DB.prepare(
    "INSERT INTO verifications (id, identifier, value, expires_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)",
  )
    .bind(
      id,
      `popup-tx:${txHash}`,
      JSON.stringify({ origin, codeChallenge, state, clientId, provider }),
      expiresIso,
      nowIso,
      nowIso,
    )
    .run();
  const query = new URLSearchParams({ tx });
  const callbackURL = `/account/popup-complete?${query}`;
  const errorCallbackURL = `/account/popup-complete?${query}&error=sign_in`;
  const { headers, response } = await authFor(c.env).api.signInSocial({
    body: { provider, callbackURL, errorCallbackURL, disableRedirect: true },
    returnHeaders: true,
  });
  if (!response.url) return c.redirect(errorCallbackURL);
  forwardCookies(c, headers);
  setCookie(c, "aurral_popup_tx", tx, {
    httpOnly: true,
    sameSite: "Lax",
    secure: c.env.HUB_ORIGIN.startsWith("https://"),
    path: "/account/popup-complete",
    maxAge: 600,
  });
  return c.redirect(response.url);
}

async function startDesktopSocialSignIn(c: Context<Env>, provider: string) {
  const { appOrigin } = connectConfig(c.env);
  const redirectUri = (c.req.query("redirect_uri") ?? "").trim();
  const codeChallenge = (c.req.query("code_challenge") ?? "").trim();
  const state = (c.req.query("state") ?? "").trim();
  if (
    !isAllowedRedirectUri("desktop", redirectUri, appOrigin) ||
    !PKCE_CHALLENGE.test(codeChallenge) ||
    !STATE_PATTERN.test(state)
  ) {
    return c.html(connectErrorPage("That sign-in request isn't valid. Try starting again."), 400);
  }
  const tx = toBase64UrlBytes(crypto.getRandomValues(new Uint8Array(24)));
  const txHash = await sha256Hex(tx);
  const now = Date.now();
  const nowIso = new Date(now).toISOString();
  const expiresIso = new Date(now + 10 * 60 * 1000).toISOString();
  const id = toBase64UrlBytes(crypto.getRandomValues(new Uint8Array(18)));
  await c.env.DB.prepare(
    "INSERT INTO verifications (id, identifier, value, expires_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)",
  )
    .bind(
      id,
      `desktop-tx:${txHash}`,
      JSON.stringify({ redirectUri, codeChallenge, state, provider }),
      expiresIso,
      nowIso,
      nowIso,
    )
    .run();
  const query = new URLSearchParams({ tx });
  const callbackURL = `/account/desktop-complete?${query}`;
  const errorCallbackURL = `/account/desktop-complete?${query}&error=sign_in`;
  const { headers, response } = await authFor(c.env).api.signInSocial({
    body: { provider, callbackURL, errorCallbackURL, disableRedirect: true },
    returnHeaders: true,
  });
  if (!response.url) return c.redirect(errorCallbackURL);
  forwardCookies(c, headers);
  setCookie(c, "aurral_desktop_tx", tx, {
    httpOnly: true,
    sameSite: "Lax",
    secure: c.env.HUB_ORIGIN.startsWith("https://"),
    path: "/account/desktop-complete",
    maxAge: 600,
  });
  return c.redirect(response.url);
}

const pages = new Hono<Env>()
  .use(async (c, next) => {
    await next();
    if (!c.res.headers.has("content-security-policy")) {
      c.header("content-security-policy", pageCsp());
    }
    c.header("cache-control", "no-store");
    if (!c.res.headers.has("referrer-policy")) {
      c.header("referrer-policy", "same-origin");
    }
    c.header("x-content-type-options", "nosniff");
    c.header("x-robots-tag", "noindex, nofollow");
  })
  .use((c, next) => csrf({ origin: c.env.HUB_ORIGIN })(c, next))
  .get("/account/style.css", (c) =>
    c.body(STYLE, 200, { "content-type": "text/css; charset=utf-8" }),
  )
  .get("/account", async (c) => {
    const user = await signedIn(c, null);
    if ("page" in user) return user.page;
    const polar = polarConfig(c.env);
    const { connectDomain } = connectConfig(c.env);
    const [provider, email, links, entitlement, servers, backups] = await Promise.all([
      c.env.DB.prepare("SELECT provider FROM identities WHERE account_id = ?")
        .bind(user.accountId)
        .first<string>("provider"),
      c.env.DB.prepare("SELECT email FROM accounts WHERE id = ?")
        .bind(user.accountId)
        .first<string>("email"),
      accountLinks(c.env.DB, user.accountId),
      getConnectBillingSummary(c.env.DB, user.accountId),
      getOwnedConnectServers(c.env.DB, user.accountId, connectDomain),
      backedUpServers(c.env.DB, user.accountId),
    ]);
    const signedInLabel = formatSignedInLabel(provider, email);
    const billingReady = isPolarBillingConfigured(polar);
    c.header("content-security-policy", pageCsp(POLAR_FORM_ACTION));
    return c.html(
      accountPage(user.handle, signedInLabel, links, {
        entitlement,
        servers,
        backups,
        connectDomain,
        hasMonthlyPlan: Boolean(billingReady && polar.monthlyProductId),
        hasYearlyPlan: Boolean(billingReady && polar.yearlyProductId),
        portalConfigured: isPolarPortalConfigured(polar),
        emailPortalUrl: polar.portalUrl,
        checkoutSuccess: c.req.query("checkout") === "success",
        serverDisabled: c.req.query("server_disabled") === "1",
        linked: c.req.query("linked") === "1",
        billingError: parseBillingError(c.req.query("billing_error")),
      }),
    );
  })
  .post("/account/connect/checkout", async (c) => {
    const user = await signedIn(c, null);
    if ("page" in user) return c.redirect("/account");
    const form = await c.req.formData();
    const rawPlan = String(form.get("plan") ?? "monthly");
    const plan: PolarBillingPlan = rawPlan === "yearly" ? "yearly" : "monthly";
    const entitlement = await getConnectBillingSummary(c.env.DB, user.accountId);
    if (hasManagedPolarSubscription(entitlement)) {
      return c.redirect("/account", 303);
    }
    const polar = polarConfig(c.env);
    const hubOrigin = c.env.HUB_ORIGIN.replace(/\/+$/, "");
    const checkout = await createPolarCheckout(polar, {
      accountId: user.accountId,
      plan,
      successUrl: `${hubOrigin}/account?checkout=success`,
      returnUrl: `${hubOrigin}/account`,
    });
    if (!checkout.ok) {
      const code = checkout.error === "unconfigured" ? "unconfigured" : "checkout";
      return c.redirect(`/account?billing_error=${code}`, 303);
    }
    c.header("content-security-policy", pageCsp(POLAR_FORM_ACTION));
    return c.redirect(checkout.url, 303);
  })
  .post("/account/connect/portal", async (c) => {
    const user = await signedIn(c, null);
    if ("page" in user) return c.redirect("/account");
    const entitlement = await getConnectBillingSummary(c.env.DB, user.accountId);
    const polar = polarConfig(c.env);
    if (!entitlement.polarCustomerId) {
      if (polar.portalUrl) {
        c.header("content-security-policy", pageCsp(POLAR_FORM_ACTION));
        return c.redirect(polar.portalUrl, 303);
      }
      return c.redirect("/account?billing_error=portal", 303);
    }
    const hubOrigin = c.env.HUB_ORIGIN.replace(/\/+$/, "");
    const portal = await createPolarCustomerPortal(polar, {
      polarCustomerId: entitlement.polarCustomerId,
      returnUrl: `${hubOrigin}/account`,
    });
    if (!portal.ok) {
      const code = portal.error === "unconfigured" ? "unconfigured" : "portal";
      return c.redirect(`/account?billing_error=${code}`, 303);
    }
    c.header("content-security-policy", pageCsp(POLAR_FORM_ACTION));
    return c.redirect(portal.url, 303);
  })
  .get("/account/connect/servers/:instanceId/disable", async (c) => {
    const session = await sessionOf(c);
    if (!session) return c.redirect("/account");
    const { connectDomain } = connectConfig(c.env);
    const server = await getOwnedConnectServer(
      c.env.DB,
      session.user.id,
      c.req.param("instanceId"),
      connectDomain,
    );
    return server
      ? c.html(disableConnectServerPage(server, connectDomain))
      : c.redirect("/account");
  })
  .post("/account/connect/servers/:instanceId/disable", async (c) => {
    const session = await sessionOf(c);
    if (!session) return c.redirect("/account");
    const { connectDomain } = connectConfig(c.env);
    const owned = await getOwnedConnectServer(
      c.env.DB,
      session.user.id,
      c.req.param("instanceId"),
      connectDomain,
    );
    if (!owned) return c.redirect("/account");
    await disableConnectServer(c.env.DB, {
      instanceId: owned.instanceId,
      ownerAccountId: session.user.id,
    });
    return c.redirect("/account?server_disabled=1");
  })
  .get("/account/backups/:instanceId/delete", async (c) => {
    const session = await sessionOf(c);
    const servers = session ? await backedUpServers(c.env.DB, session.user.id) : [];
    const server = servers.find((row) => row.instance_id === c.req.param("instanceId"));
    return server ? c.html(deleteBackupsPage(server)) : c.redirect("/account");
  })
  .post("/account/backups/:instanceId/delete", async (c) => {
    const session = await sessionOf(c);
    const storage = backupStorage(c.env);
    if (session && storage) {
      await deleteServerBackups(storage, {
        accountId: session.user.id,
        instanceId: c.req.param("instanceId"),
      });
    }
    return c.redirect("/account");
  })
  .post("/account/sign-in/email", async (c) => {
    if (!isEmailSignInConfigured(c.env)) return c.notFound();
    const { form, code, next } = await formCode(c);
    const email = normalizeSignInEmail(String(form.get("email") ?? ""));
    if (!email) return c.redirect(returnTo(code, "email_invalid", next), 303);

    const limiter = c.env.EMAIL_LIMITER ?? c.env.LINK_LIMITER;
    const ip = c.req.header("cf-connecting-ip")?.trim();
    const [emailLimit, ipLimit] = await Promise.all([
      limiter.limit({ key: `magic-email:${email}` }),
      ip ? limiter.limit({ key: `magic-ip:${ip}` }) : Promise.resolve({ success: true }),
    ]);
    if (!emailLimit.success || !ipLimit.success) {
      return c.redirect(returnTo(code, "email_busy", next), 303);
    }

    try {
      await authFor(c.env).api.signInMagicLink({
        body: { email, metadata: { code, next } },
        headers: c.req.raw.headers,
      });
    } catch {
      return c.redirect(returnTo(code, "email_failed", next), 303);
    }
    return c.html(emailSentPage(email, code, next, isHostedAuthorizeNext(next)));
  })
  .get("/account/sign-in/email/verify", (c) => {
    const token = (c.req.query("token") ?? "").trim();
    const code = normalizeCode(c.req.query("code"));
    const next = normalizeNext(c.req.query("next"));
    const hosted = c.req.query("hosted") === "1";
    c.header("referrer-policy", "no-referrer");
    if (!MAGIC_TOKEN_PATTERN.test(token)) {
      return c.redirect(returnTo(code, "magic_link", next), 303);
    }
    return c.html(emailVerifyPage(token, code, next, hosted));
  })
  .post("/account/sign-in/email/verify", async (c) => {
    const { form, code, next } = await formCode(c);
    const token = String(form.get("token") ?? "").trim();
    const hosted = String(form.get("hosted") ?? "") === "1";
    if (!MAGIC_TOKEN_PATTERN.test(token)) {
      return c.redirect(returnTo(code, "magic_link", next), 303);
    }
    try {
      const { headers } = await authFor(c.env).api.magicLinkVerify({
        query: { token },
        headers: c.req.raw.headers,
        returnHeaders: true,
      });
      forwardCookies(c, headers);
      setCookie(c, LAST_AUTH_COOKIE, "email", lastAuthCookieOptions(c.env));
      if (hosted) return c.html(emailSignedInPage());
      return c.redirect(returnTo(code, undefined, next), 303);
    } catch {
      return c.redirect(returnTo(code, "magic_link", next), 303);
    }
  })
  .get("/account/popup-complete", async (c) => handlePopupCompleteGet(c))
  .post("/account/popup-complete", async (c) => handlePopupCompletePost(c))
  .get("/account/desktop-complete", async (c) => handleDesktopCompleteGet(c))
  .get("/account/sign-in/:provider", async (c) => {
    const provider = c.req.param("provider");
    if (!signInProviders(c.env).includes(provider)) return c.notFound();
    if (c.req.query("desktop") === "1") return startDesktopSocialSignIn(c, provider);
    if (c.req.query("popup") === "1") return startPopupSocialSignIn(c, provider);
    const code = normalizeCode(c.req.query("code"));
    const next = normalizeNext(c.req.query("next"));
    const { headers, response } = await authFor(c.env).api.signInSocial({
      body: {
        provider,
        callbackURL: returnTo(code, undefined, next),
        errorCallbackURL: returnTo(code, "sign_in", next),
        disableRedirect: true,
      },
      returnHeaders: true,
    });
    if (!response.url) return c.redirect(returnTo(code, "sign_in", next));
    forwardCookies(c, headers);
    return c.redirect(response.url);
  })
  .post("/account/handle", async (c) => {
    const session = await sessionOf(c);
    const { form, code, next } = await formCode(c);
    if (!session) return c.redirect(returnTo(code, undefined, next));
    const value = String(form.get("handle") ?? "");
    const claim = await claimHandle(c.env.DB, session.user.id, value);
    if (claim === "claimed" || (await handleOf(c.env.DB, session.user.id))) {
      return c.redirect(returnTo(code, undefined, next));
    }
    return c.html(handlePage(value, claim, code, next), 422);
  })
  .post("/account/sign-out", async (c) => {
    const { code, next } = await formCode(c);
    const { headers } = await authFor(c.env).api.signOut({
      headers: c.req.raw.headers,
      returnHeaders: true,
    });
    forwardCookies(c, headers);
    return c.redirect(returnTo(code, undefined, next));
  })
  .get("/account/delete", async (c) => {
    const session = await sessionOf(c);
    if (!session) return c.redirect("/account");
    const [handle, billing] = await Promise.all([
      handleOf(c.env.DB, session.user.id),
      getConnectBillingSummary(c.env.DB, session.user.id),
    ]);
    const hasActiveSubscription =
      hasManagedPolarSubscription(billing) && !billing.cancelAtPeriodEnd;
    return c.html(deletePage(handle, hasActiveSubscription));
  })
  .post("/account/delete", async (c) => {
    const session = await sessionOf(c);
    if (!session) return c.redirect("/account");
    const { headers } = await authFor(c.env).api.signOut({
      headers: c.req.raw.headers,
      returnHeaders: true,
    });
    await deleteAccountBackups(c.env, session.user.id);
    await deleteAccount(c.env.DB, session.user.id);
    forwardCookies(c, headers);
    deleteCookie(c, LAST_AUTH_COOKIE, {
      path: "/",
      secure: c.env.HUB_ORIGIN.startsWith("https://"),
    });
    return c.redirect("/account");
  })
  .get("/account/unlink/:id", async (c) => {
    const session = await sessionOf(c);
    const link = session && (await accountLink(c.env.DB, session.user.id, c.req.param("id")));
    return link ? c.html(unlinkPage(link)) : c.redirect("/account");
  })
  .post("/account/unlink/:id", async (c) => {
    const session = await sessionOf(c);
    if (session) await unlinkForAccount(c.env.DB, session.user.id, c.req.param("id"));
    return c.redirect("/account");
  })
  .get("/link", async (c) => {
    const code = normalizeCode(c.req.query("code"));
    const user = await signedIn(c, code);
    if ("page" in user) return user.page;
    if (!code) return c.html(linkCodePage(c.req.query("code") ? "missing" : null));
    if (!(await c.env.LINK_LIMITER.limit({ key: user.sessionId })).success) {
      return c.html(linkCodePage("busy"), 429);
    }
    const userName = await pendingLink(c.env.DB, code);
    return userName
      ? c.html(linkConfirmPage(user.handle, userName, code))
      : c.html(linkCodePage("missing"), 404);
  })
  .post("/link", async (c) => {
    const { code } = await formCode(c);
    const user = await signedIn(c, code);
    if ("page" in user) return user.page;
    if (!code) return c.html(linkCodePage("missing"), 404);
    if (!(await c.env.LINK_LIMITER.limit({ key: user.sessionId })).success) {
      return c.html(linkCodePage("busy"), 429);
    }
    return (await approveLink(c.env.DB, code, user.accountId))
      ? c.redirect("/account?linked=1")
      : c.html(linkCodePage("missing"), 404);
  })
  .get("/link/restore", async (c) => {
    const code = normalizeCode(c.req.query("code"));
    if (!code) return c.html(connectErrorPage(RESTORE_EXPIRED), 404);
    const user = await signedIn(c, null, `/link/restore?code=${code}`, RESTORE_SIGN_IN_MS);
    if ("page" in user) return user.page;
    if (!(await c.env.LINK_LIMITER.limit({ key: user.sessionId })).success) {
      return c.html(connectErrorPage("Too many tries. Wait a minute and try again."), 429);
    }
    const serverName = await pendingRestore(c.env.DB, code);
    return serverName
      ? c.html(restoreConfirmPage(user.handle, serverName, code))
      : c.html(connectErrorPage(RESTORE_EXPIRED), 404);
  })
  .post("/link/restore", async (c) => {
    const { code } = await formCode(c);
    if (!code) return c.html(connectErrorPage(RESTORE_EXPIRED), 404);
    const user = await signedIn(c, null, `/link/restore?code=${code}`, RESTORE_SIGN_IN_MS);
    if ("page" in user) return user.page;
    if (!(await c.env.LINK_LIMITER.limit({ key: user.sessionId })).success) {
      return c.html(connectErrorPage("Too many tries. Wait a minute and try again."), 429);
    }
    return (await approveRestore(c.env.DB, code, user.accountId))
      ? c.html(restoreApprovedPage())
      : c.html(connectErrorPage(RESTORE_EXPIRED), 404);
  })
  .get("/sign-in", async (c) => {
    const requestId = (c.req.query("request") ?? "").trim();
    const state = (c.req.query("state") ?? "").trim();
    if (!v.is(TOKEN, requestId) || !STATE_PATTERN.test(state)) {
      return c.html(connectErrorPage("That sign-in request isn't valid. Try starting again."), 400);
    }
    const pending = await getPendingServerSignIn(c.env.DB, requestId);
    if (!pending) {
      return c.html(
        connectErrorPage("That sign-in request expired or was already used. Try starting again."),
        400,
      );
    }
    const next = `/sign-in?${new URLSearchParams({ request: requestId, state })}`;
    const user = await signedIn(c, null, next);
    if ("page" in user) return user.page;
    const targetHost = new URL(pending.return_to).host;
    c.header("content-security-policy", pageCsp(formActionForRedirect(pending.return_to)));
    return c.html(serverSignInPage(user.handle, targetHost, { requestId, state, next }));
  })
  .post("/sign-in", async (c) => {
    const form = await c.req.formData();
    const requestId = String(form.get("request") ?? "").trim();
    const state = String(form.get("state") ?? "").trim();
    if (!v.is(TOKEN, requestId) || !STATE_PATTERN.test(state)) {
      return c.html(connectErrorPage("That sign-in request isn't valid. Try starting again."), 400);
    }
    const pending = await getPendingServerSignIn(c.env.DB, requestId);
    if (!pending) {
      return c.html(
        connectErrorPage("That sign-in request expired or was already used. Try starting again."),
        400,
      );
    }
    const next = `/sign-in?${new URLSearchParams({ request: requestId, state })}`;
    const user = await signedIn(c, null, next);
    if ("page" in user) return user.page;
    if (!(await c.env.LINK_LIMITER.limit({ key: user.sessionId })).success) {
      return c.html(connectErrorPage("Too many tries. Wait a minute and try again."), 429);
    }
    const approved = await approveServerSignIn(c.env.DB, {
      requestId,
      accountId: user.accountId,
    });
    if (!approved) {
      return c.html(
        connectErrorPage("That sign-in request expired or was already used. Try starting again."),
        400,
      );
    }
    const destination = new URL(pending.return_to);
    destination.searchParams.set("code", approved.code);
    destination.searchParams.set("state", state);
    c.header("content-security-policy", pageCsp(formActionForRedirect(pending.return_to)));
    return c.redirect(destination.toString(), 302);
  })
  .get("/connect/authorize", async (c) => {
    const { appOrigin } = connectConfig(c.env);
    const params = parseAuthorizeParams(
      {
        clientId: c.req.query("client_id") ?? "",
        redirectUri: c.req.query("redirect_uri") ?? "",
        codeChallenge: c.req.query("code_challenge") ?? "",
        state: c.req.query("state") ?? "",
      },
      appOrigin,
    );
    if (!params) {
      return c.html(connectErrorPage("That sign-in request isn't valid. Try starting again."), 400);
    }
    const requestedProvider = (c.req.query("provider") ?? "").trim();
    if (requestedProvider && signInProviders(c.env).includes(requestedProvider)) {
      const existingSession = await sessionOf(c);
      if (!existingSession) {
        return c.redirect(
          `/account/sign-in/${encodeURIComponent(requestedProvider)}?next=${encodeURIComponent(params.next)}`,
          302,
        );
      }
    }
    const user = await signedIn(c, null, params.next);
    if ("page" in user) return user.page;
    c.header("content-security-policy", pageCsp(formActionForRedirect(params.redirectUri)));
    return c.html(connectAuthorizePage(user.handle, CLIENT_LABELS[params.clientId], params));
  })
  .post("/connect/authorize", async (c) => {
    const { appOrigin } = connectConfig(c.env);
    const form = await c.req.formData();
    const params = parseAuthorizeParams(
      {
        clientId: String(form.get("client_id") ?? ""),
        redirectUri: String(form.get("redirect_uri") ?? ""),
        codeChallenge: String(form.get("code_challenge") ?? ""),
        state: String(form.get("state") ?? ""),
      },
      appOrigin,
    );
    if (!params) {
      return c.html(connectErrorPage("That sign-in request isn't valid. Try starting again."), 400);
    }
    const user = await signedIn(c, null, params.next);
    if ("page" in user) return user.page;
    const { code } = await createConnectAuthCode(c.env.DB, {
      accountId: user.accountId,
      clientId: params.clientId,
      redirectUri: params.redirectUri,
      codeChallenge: params.codeChallenge,
    });
    const destination = new URL(params.redirectUri);
    destination.searchParams.set("code", code);
    destination.searchParams.set("state", params.state);
    c.header("content-security-policy", pageCsp(formActionForRedirect(params.redirectUri)));
    return c.redirect(destination.toString(), 302);
  });

const hub = new Hono<Env>().route("/v1", v1).route("/", pages);

export default hub;
