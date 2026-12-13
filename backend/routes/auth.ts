import { Hono, type Context } from "hono";
import * as v from "valibot";
import { userOps } from "../db/helpers/index.ts";
import {
  createSession,
  deleteSession,
  deleteUserSession,
  getSessionByToken,
  isSessionLive,
  listUserSessions,
  touchReauth,
} from "../config/session-helpers.ts";
import {
  requireAdmin,
  requireAuth,
  requireRecentAuth,
  requireUserAccount,
} from "../middleware/guards.ts";
import {
  getApiKey,
  isApiKeyManagedByEnv,
  isCrossSite,
  rotateApiKey,
  buildPermissions,
} from "../services/auth.ts";
import { hashPassword, verifyPassword, needsRehash } from "../services/passwordHash.ts";
import { validate } from "../middleware/validate.ts";
import type { AppEnv } from "../middleware/requestUser.ts";
import {
  clearedOidcTransactionCookie,
  exchangeOidcCallback,
  isAllowedOidcAppRedirect,
  isOidcOnly,
  startOidcLogin,
} from "../services/oidcAuth.ts";
import {
  clearedGoogleTransactionCookie,
  exchangeGoogleCallback,
  startGoogleAuth,
} from "../services/googleAuth.ts";
import {
  clearedHubTransactionCookie,
  completeDesktopHubSignIn,
  exchangeHubSignInCallback,
  handleHubSignInCallback,
  HubSignInError,
  startDesktopHubSignIn,
  startDirectHubSignIn,
  startHubSignIn,
  verifyDirectHubSignIn,
} from "../services/hubSignIn.ts";
import { requestCredentials } from "./shared/requestCredentials.ts";
import { logger } from "../services/logger.ts";
import { ConnectAuthError, exchangeConnectAssertion } from "../services/connect/connectAuth.ts";
import { getConnectConfig } from "../services/connect/connectStore.ts";
import { consumePairingCode, createPairingCode } from "../services/pairingCodes.ts";
import { websocketService } from "../services/websocketService.ts";
import { appOrigin } from "../middleware/security.ts";
import { isErrorStatus } from "./shared/errorStatus.ts";
import { asAppError, type AppError } from "../../lib/errors.ts";

const bearerToken = <E extends AppEnv>(c: Context<E>) => {
  const header = c.req.header("authorization") || "";
  return header.startsWith("Bearer ") ? header.slice(7).trim() : null;
};

const isSecure = <E extends AppEnv>(c: Context<E>) => c.var.protocol === "https";

const exchangeRequest = <E extends AppEnv>(c: Context<E>) => ({
  cookie: c.req.header("cookie"),
  ip: c.var.clientIp || null,
  userAgent: c.req.header("user-agent") || null,
});

const exchangeStatus = (failure: AppError | undefined) =>
  isErrorStatus(failure?.status) ? failure.status : 500;

const loginBody = v.object({
  username: v.optional(v.string()),
  password: v.optional(v.string()),
});
const reauthBody = v.object({
  currentPassword: v.optional(v.string()),
  hub: v.optional(
    v.object({
      code: v.pipe(v.string(), v.trim(), v.minLength(1), v.maxLength(512)),
      state: v.pipe(v.string(), v.trim(), v.minLength(1), v.maxLength(256)),
      verifier: v.pipe(v.string(), v.trim(), v.minLength(1), v.maxLength(256)),
    }),
  ),
});
const exchangeBody = v.object({ code: v.optional(v.string()) });
const oidcExchangeBody = v.object({
  code: v.optional(v.string()),
  code_verifier: v.optional(v.string()),
});
const oidcLoginQuery = v.pipe(
  v.object({
    app_redirect: v.optional(v.pipe(v.string(), v.check(isAllowedOidcAppRedirect))),
    code_challenge: v.optional(v.pipe(v.string(), v.regex(/^[\w-]{43}$/))),
  }),
  v.check(
    (query) => !query.app_redirect === !query.code_challenge,
    "app_redirect and code_challenge go together",
  ),
);
const pairBody = v.object({ code: v.string() });
const connectExchangeBody = v.object({
  assertion: v.pipe(v.string(), v.minLength(16), v.maxLength(4096)),
});
const desktopHubStartBody = v.object({ returnTo: v.string() });
const desktopHubCompleteBody = v.object({
  code: v.string(),
  state: v.string(),
  verifier: v.string(),
});
const sessionParam = v.object({ id: v.pipe(v.string(), v.toNumber(), v.integer()) });

type SignedInUser = NonNullable<ReturnType<typeof userOps.getUserById>>;

const signedIn = <E extends AppEnv>(
  c: Context<E>,
  user: SignedInUser,
  reauthenticated: boolean,
) => {
  const session = createSession(
    user.id,
    c.var.clientIp || null,
    c.req.header("user-agent") || null,
    { reauthenticated },
  );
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
};

export default new Hono<AppEnv>()
  .basePath("/auth")
  .post("/login", validate("json", loginBody), (c) => {
    try {
      if (isOidcOnly()) {
        return c.json(
          {
            error: "password_sign_in_disabled",
            message: "Password sign-in is turned off. Sign in with SSO.",
          },
          403,
        );
      }
      const body = c.req.valid("json");
      const username = (body.username || "").trim().toLowerCase();
      const password = body.password || "";
      if (!username || !password) {
        return c.json({ error: "Username and password are required" }, 400);
      }
      const user = userOps.getUserByUsername(username);
      if (!user || !verifyPassword(password, user.passwordHash)) {
        return c.json({ error: "Invalid username or password" }, 401);
      }
      if (user.status !== "active") {
        return c.json({ error: "This account has been suspended or disabled" }, 403);
      }
      const updates: Parameters<typeof userOps.updateUser>[1] = { subsonicPassword: password };
      if (needsRehash(user.passwordHash)) {
        updates.passwordHash = hashPassword(password);
      }
      if (!user.hasLocalPassword) {
        updates.hasLocalPassword = true;
      }
      userOps.updateUser(user.id, updates);
      return c.json(signedIn(c, user, true), 200);
    } catch {
      return c.json({ error: "Login failed" }, 500);
    }
  })
  .post("/pair", validate("json", pairBody), (c) => {
    const issued = consumePairingCode(c.req.valid("json").code);
    const user =
      issued && isSessionLive(issued.sessionId) ? userOps.getUserById(issued.userId) : null;
    if (!user || user.status !== "active") {
      return c.json({ error: "That code is wrong or has expired" }, 401);
    }
    return c.json(signedIn(c, user, false), 200);
  })
  .post("/connect-exchange", validate("json", connectExchangeBody), async (c) => {
    try {
      const result = await exchangeConnectAssertion(c.req.valid("json").assertion, {
        ip: c.var.clientIp || null,
        userAgent: c.req.header("user-agent") || null,
      });
      return c.json(result, 200);
    } catch (error) {
      if (error instanceof ConnectAuthError) {
        return c.json({ error: error.code, message: error.message }, error.status);
      }
      throw error;
    }
  })
  .post("/pairing-codes", requireAuth, (c) => {
    const session = getSessionByToken(bearerToken(c));
    if (!session) {
      return c.json(
        { error: "session_required", message: "Sign in with your password to pair a device" },
        403,
      );
    }
    return c.json(createPairingCode(session.userId, session.id), 201);
  })
  .get("/sessions", requireAuth, requireUserAccount, async (c) => {
    const current = getSessionByToken(bearerToken(c))?.id ?? null;
    const sessions = listUserSessions(c.var.user.id).map((row) => ({
      id: row.id,
      userAgent: row.user_agent,
      lastUsedAt: row.last_used_at ?? row.created_at,
      current: row.id === current,
    }));
    const { activeConnectOrigin } = await import("../services/connect/connectClient.ts");
    const connectUrl = activeConnectOrigin();
    return c.json(
      {
        sessions,
        appOrigin,
        connectUrl,
        hubSignIn: connectUrl !== null && getConnectConfig().allowHubSignIn,
      },
      200,
    );
  })
  .delete(
    "/sessions/:id",
    requireAuth,
    requireUserAccount,
    validate("param", sessionParam),
    (c) => {
      const token = deleteUserSession(c.var.user.id, c.req.valid("param").id);
      if (!token) return c.json({ error: "Not found" }, 404);
      websocketService.disconnectSession(token);
      return c.json({ success: true }, 200);
    },
  )
  .post("/logout", requireAuth, (c) => {
    const token = bearerToken(c);
    if (token && deleteSession(token)) websocketService.disconnectSession(token);
    return c.json({ success: true }, 200);
  })
  .get("/me", requireAuth, (c) => {
    const existingSession = c.get("session");
    if (existingSession) {
      return c.json({ user: c.var.user, expiresAt: existingSession.expiresAt }, 200);
    }
    const token = bearerToken(c);
    const session = token ? getSessionByToken(token) : null;
    if (!session?.user) {
      return c.json({ user: c.var.user, expiresAt: null }, 200);
    }
    return c.json({ user: session.user, expiresAt: session.expiresAt }, 200);
  })
  .post("/reauth", requireAuth, validate("json", reauthBody), async (c) => {
    const token = bearerToken(c);
    const body = c.req.valid("json");
    const finish = (userId: number) => {
      if (token && getSessionByToken(token)) {
        touchReauth(token);
        return c.json({ success: true }, 200);
      }
      if (isOidcOnly()) {
        return c.json(
          {
            error: "password_sign_in_disabled",
            message: "Password sign-in is turned off. Sign in with SSO.",
          },
          403,
        );
      }
      const session = createSession(
        userId,
        c.var.clientIp || null,
        c.req.header("user-agent") || null,
        { reauthenticated: true },
      );
      return c.json({ success: true, token: session.token }, 200);
    };

    if (body.hub) {
      try {
        const verified = await verifyDirectHubSignIn(body.hub);
        if (verified.user.id !== c.var.user.id) {
          return c.json(
            {
              error: "account_mismatch",
              message: "That Aurral account belongs to a different user on this server.",
            },
            403,
          );
        }
        return finish(verified.user.id);
      } catch (error) {
        if (error instanceof HubSignInError) {
          return c.json({ error: error.message, message: error.message }, error.status);
        }
        const failure = asAppError(error);
        return c.json(
          { error: failure?.message || "Couldn't confirm with aurral.org." },
          exchangeStatus(failure),
        );
      }
    }

    const user = userOps.getUserById(c.var.user.id);
    if (!user || user.status !== "active") {
      return c.json({ error: "Current password is incorrect" }, 400);
    }
    if (!user.hasLocalPassword) {
      return c.json(
        {
          error: "no_local_password",
          message:
            "This account has no local password. Sign out and back in to refresh your session.",
        },
        400,
      );
    }
    if (!verifyPassword(body.currentPassword || "", user.passwordHash)) {
      return c.json({ error: "Current password is incorrect" }, 400);
    }
    return finish(user.id);
  })
  .get("/api-key", requireAuth, requireAdmin, (c) =>
    c.json({ apiKey: getApiKey(), managedByEnv: isApiKeyManagedByEnv() }, 200),
  )
  .post("/api-key/rotate", requireAuth, requireAdmin, (c) => {
    if (isApiKeyManagedByEnv()) {
      return c.json({ error: "API key is set by AURRAL_API_KEY and cannot be rotated" }, 409);
    }
    return c.json({ apiKey: rotateApiKey() }, 200);
  })
  .get("/oidc/login", validate("query", oidcLoginQuery), async (c) => {
    try {
      const { app_redirect: redirect, code_challenge: codeChallenge } = c.req.valid("query");
      const login = await startOidcLogin({
        secure: isSecure(c),
        app: redirect && codeChallenge ? { redirect, codeChallenge } : null,
      });
      if (!login) return c.json({ error: "OIDC is not enabled" }, 404);
      c.header("Set-Cookie", login.cookie);
      return c.redirect(login.authUrl, 302);
    } catch (error) {
      logger.error("auth", "OIDC login start failed:", { message: asAppError(error)?.message });
      return c.json({ error: "OIDC login failed" }, 500);
    }
  })
  .post("/oidc/link/start", requireAuth, requireRecentAuth(), async (c) => {
    try {
      const login = await startOidcLogin({
        mode: "link",
        linkUserId: c.var.user.id,
        secure: isSecure(c),
      });
      if (!login) return c.json({ error: "OIDC is not enabled" }, 404);
      c.header("Set-Cookie", login.cookie);
      return c.json({ authUrl: login.authUrl }, 200);
    } catch (error) {
      logger.error("auth", "OIDC link start failed:", { message: asAppError(error)?.message });
      return c.json({ error: "Single sign-on link failed" }, 500);
    }
  })
  .post("/oidc/exchange", validate("json", oidcExchangeBody), (c) => {
    try {
      const { code, code_verifier: codeVerifier } = c.req.valid("json");
      const result = exchangeOidcCallback(code, exchangeRequest(c), codeVerifier);
      c.header("Set-Cookie", clearedOidcTransactionCookie(isSecure(c)));
      return c.json(result, 200);
    } catch (error) {
      const failure = asAppError(error);
      return c.json({ error: failure?.message || "OIDC exchange failed" }, exchangeStatus(failure));
    }
  })
  .get("/google/login", async (c) => {
    try {
      const login = await startGoogleAuth({ mode: "login", secure: isSecure(c) });
      if (!login) return c.json({ error: "Google login is not enabled" }, 404);
      c.header("Set-Cookie", login.cookie);
      return c.redirect(login.authUrl, 302);
    } catch (error) {
      logger.error("auth", "Google login start failed:", { message: asAppError(error)?.message });
      return c.json({ error: "Google login failed" }, 500);
    }
  })
  .get("/google/link", requireAuth, requireRecentAuth(), async (c) => {
    try {
      const login = await startGoogleAuth({
        mode: "link",
        linkUserId: c.var.user.id,
        secure: isSecure(c),
      });
      if (!login) return c.json({ error: "Google login is not enabled" }, 404);
      c.header("Set-Cookie", login.cookie);
      return c.redirect(login.authUrl, 302);
    } catch (error) {
      logger.error("auth", "Google link start failed:", { message: asAppError(error)?.message });
      return c.json({ error: "Google link failed" }, 500);
    }
  })
  .post("/google/link/start", requireAuth, requireRecentAuth(), async (c) => {
    try {
      const login = await startGoogleAuth({
        mode: "link",
        linkUserId: c.var.user.id,
        secure: isSecure(c),
      });
      if (!login) return c.json({ error: "Google login is not enabled" }, 404);
      c.header("Set-Cookie", login.cookie);
      return c.json({ authUrl: login.authUrl }, 200);
    } catch (error) {
      logger.error("auth", "Google link start failed:", { message: asAppError(error)?.message });
      return c.json({ error: "Google link failed" }, 500);
    }
  })
  .post("/google/exchange", validate("json", exchangeBody), (c) => {
    try {
      const result = exchangeGoogleCallback(c.req.valid("json").code, exchangeRequest(c));
      c.header("Set-Cookie", clearedGoogleTransactionCookie(isSecure(c)));
      return c.json(result, 200);
    } catch (error) {
      const failure = asAppError(error);
      return c.json(
        { error: failure?.message || "Google exchange failed" },
        exchangeStatus(failure),
      );
    }
  })
  .get("/hub/login", async (c) => {
    const trustedProxy = c.var.clientIp !== c.var.peerIp;
    const forwardedHost = trustedProxy
      ? (c.req.header("x-forwarded-host")?.split(",")[0] ?? "").trim()
      : "";
    const host = forwardedHost || (c.req.header("host") ?? "").trim();
    const protocol = c.var.protocol === "https" ? "https" : "http";
    const basePath = c.req.query("base_path") ?? "";
    const safePrefix = /^\/(?!\/).+/.test(basePath) ? basePath.replace(/\/+$/, "") : "";
    try {
      const login = await startHubSignIn({
        origin: `${protocol}://${host}`,
        basePath: safePrefix,
        secure: isSecure(c),
      });
      if (!login) {
        return c.redirect(
          `${safePrefix}/sso/complete#error=${encodeURIComponent("Sign in with Aurral is turned off on this server.")}&provider=hub`,
          302,
        );
      }
      c.header("Set-Cookie", login.cookie);
      return c.redirect(login.authUrl, 302);
    } catch (error) {
      const message =
        error instanceof HubSignInError ? error.message : "Couldn't start Aurral sign-in.";
      logger.warn("auth", "Hub sign-in start failed:", { message });
      return c.redirect(
        `${safePrefix}/sso/complete#error=${encodeURIComponent(message)}&provider=hub`,
        302,
      );
    }
  })
  .get("/hub/callback", async (c) => {
    try {
      const { code, basePath } = await handleHubSignInCallback({
        code: c.req.query("code"),
        state: c.req.query("state"),
        cookieHeader: c.req.header("cookie"),
      });
      return c.redirect(
        `${basePath}/sso/complete#code=${encodeURIComponent(code)}&provider=hub`,
        302,
      );
    } catch (error) {
      const message =
        error instanceof HubSignInError ? error.message : "Sign in with Aurral failed.";
      const basePath = error instanceof HubSignInError ? error.basePath : "";
      logger.warn("auth", "Hub sign-in callback failed:", { message });
      c.header("Set-Cookie", clearedHubTransactionCookie(isSecure(c)));
      return c.redirect(
        `${basePath}/sso/complete#error=${encodeURIComponent(message)}&provider=hub`,
        302,
      );
    }
  })
  .post("/hub/exchange", validate("json", exchangeBody), (c) => {
    if (isCrossSite(requestCredentials(c))) {
      return c.json({ error: "Cross-site sign-in exchange is not allowed" }, 403);
    }
    try {
      const result = exchangeHubSignInCallback(c.req.valid("json").code, exchangeRequest(c));
      c.header("Set-Cookie", clearedHubTransactionCookie(isSecure(c)));
      return c.json(result, 200);
    } catch (error) {
      c.header("Set-Cookie", clearedHubTransactionCookie(isSecure(c)));
      if (error instanceof HubSignInError) {
        return c.json({ error: error.message }, error.status);
      }
      const failure = asAppError(error);
      return c.json({ error: failure?.message || "Hub exchange failed" }, exchangeStatus(failure));
    }
  })
  .post("/hub/desktop/start", validate("json", desktopHubStartBody), async (c) => {
    try {
      const started = await startDesktopHubSignIn({ returnTo: c.req.valid("json").returnTo });
      if (!started) {
        return c.json({ error: "Sign in with Aurral is turned off on this server." }, 403);
      }
      return c.json(started, 200);
    } catch (error) {
      if (error instanceof HubSignInError) {
        return c.json({ error: error.message }, error.status);
      }
      logger.warn("auth", "Desktop hub sign-in start failed:", {
        message: asAppError(error)?.message,
      });
      return c.json({ error: "Couldn't start Aurral sign-in." }, 500);
    }
  })
  .post("/hub/desktop/complete", validate("json", desktopHubCompleteBody), async (c) => {
    try {
      const { code, state, verifier } = c.req.valid("json");
      const result = await completeDesktopHubSignIn({
        code,
        state,
        verifier,
        ip: c.var.clientIp || null,
        userAgent: c.req.header("user-agent") || null,
      });
      return c.json(result, 200);
    } catch (error) {
      if (error instanceof HubSignInError) {
        return c.json({ error: error.message }, error.status);
      }
      const failure = asAppError(error);
      return c.json(
        { error: failure?.message || "Sign in with Aurral failed." },
        exchangeStatus(failure),
      );
    }
  })
  .post("/hub/direct/start", async (c) => {
    const trustedProxy = c.var.clientIp !== c.var.peerIp;
    const forwardedHost = trustedProxy
      ? (c.req.header("x-forwarded-host")?.split(",")[0] ?? "").trim()
      : "";
    const host = forwardedHost || (c.req.header("host") ?? "").trim();
    const protocol = c.var.protocol === "https" ? "https" : "http";
    try {
      const started = await startDirectHubSignIn({ origin: `${protocol}://${host}` });
      if (!started) {
        return c.json({ error: "Sign in with Aurral is turned off on this server." }, 403);
      }
      return c.json(started, 200);
    } catch (error) {
      if (error instanceof HubSignInError) {
        return c.json({ error: error.message }, error.status);
      }
      logger.warn("auth", "Direct hub sign-in start failed:", {
        message: asAppError(error)?.message,
      });
      return c.json({ error: "Couldn't start Aurral sign-in." }, 500);
    }
  })
  .post("/hub/direct/complete", validate("json", desktopHubCompleteBody), async (c) => {
    try {
      const { code, state, verifier } = c.req.valid("json");
      const result = await completeDesktopHubSignIn({
        code,
        state,
        verifier,
        ip: c.var.clientIp || null,
        userAgent: c.req.header("user-agent") || null,
      });
      return c.json(result, 200);
    } catch (error) {
      if (error instanceof HubSignInError) {
        return c.json({ error: error.message }, error.status);
      }
      const failure = asAppError(error);
      return c.json(
        { error: failure?.message || "Sign in with Aurral failed." },
        exchangeStatus(failure),
      );
    }
  });
