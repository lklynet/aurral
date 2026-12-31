import type { Context } from "hono";
import { createMiddleware } from "hono/factory";
import { dbOps } from "../db/helpers/index.ts";
import type { Permission } from "../db/helpers/users.ts";
import { requestCredentials } from "../routes/shared/requestCredentials.ts";
import {
  getUnauthorizedDetails,
  hasPermission,
  isAuthRequiredByConfig,
  isCrossSite,
  isRecentlyAuthenticated,
  resolveRequestAuth,
  resolveTokenAuth,
} from "../services/auth.ts";
import { reauthRequiredPayload } from "../services/authMethods.ts";
import { isBlockedForPluginUserAccess } from "../services/plugins/pluginUserTokens.ts";
import { extractScopedBearerKey } from "../services/scopedKeys.ts";
import { isSetupLocked } from "../services/setupLink.ts";
import type { AppEnv, RequestUser } from "./requestUser.ts";

type SignedIn = AppEnv & { Variables: { user: RequestUser } };

const unauthorized = <E extends AppEnv>(c: Context<E>) =>
  c.json({ error: "Unauthorized", ...getUnauthorizedDetails(c.req.header("authorization")) }, 401);

const readContextUser = (c: {
  get: (key: "user") => RequestUser | undefined;
}): RequestUser | undefined => c.get("user");

export const requireAuth = createMiddleware<SignedIn>(async (c, next) => {
  if (!readContextUser(c)) return unauthorized(c);
  await next();
});

export const requireAdmin = createMiddleware<SignedIn>(async (c, next) => {
  if (c.get("user").role !== "admin") {
    return c.json({ error: "Forbidden", message: "Admin access required" }, 403);
  }
  await next();
});

export const requireUserAccount = createMiddleware<SignedIn>(async (c, next) => {
  const userId = Number(c.get("user").id);
  if (!Number.isSafeInteger(userId) || userId <= 0) {
    return c.json(
      {
        error: "User account required",
        message: "Authenticate as a user account before using this endpoint.",
      },
      403,
    );
  }
  await next();
});

export const requirePermission = (permission: Permission, alternative?: Permission) =>
  createMiddleware<SignedIn>(async (c, next) => {
    const user = readContextUser(c);
    if (!user) return unauthorized(c);
    if (!hasPermission(user, permission) && !(alternative && hasPermission(user, alternative))) {
      return c.json({ error: "Forbidden", message: `Permission required: ${permission}` }, 403);
    }
    await next();
  });

export const requireRecentAuth = (maxAgeMinutes?: number) =>
  createMiddleware<SignedIn>(async (c, next) => {
    const user = readContextUser(c);
    if (!user) return unauthorized(c);
    if (!isRecentlyAuthenticated(c.req.header("authorization"), maxAgeMinutes, c.get("session"))) {
      return c.json(reauthRequiredPayload(user.id), 401);
    }
    await next();
  });

export const requireStreamAuth = createMiddleware<AppEnv>(async (c, next) => {
  if (!c.get("user") && (c.var.viaConnect || isAuthRequiredByConfig())) {
    return c.json({ error: "Unauthorized", message: "Authentication required" }, 401);
  }
  await next();
});

const openPaths = new Set([
  "/api/health",
  "/api/health/live",
  "/api/health/bootstrap",
  "/api/filesystem/browse",
  "/api/filesystem/ensure",
  "/api/auth/login",
  "/api/auth/pair",
  "/api/auth/connect-exchange",
  "/api/auth/oidc/login",
  "/api/auth/oidc/exchange",
  "/api/auth/google/login",
  "/api/auth/google/exchange",
  "/api/auth/hub/login",
  "/api/auth/hub/callback",
  "/api/auth/hub/exchange",
  "/api/auth/hub/desktop/start",
  "/api/auth/hub/desktop/complete",
  "/api/auth/hub/direct/start",
  "/api/auth/hub/direct/complete",
  "/api/mcp",
]);

const connectOpenPaths = new Set([
  "/api/health",
  "/api/health/live",
  "/api/health/bootstrap",
  "/api/auth/login",
  "/api/auth/pair",
  "/api/auth/connect-exchange",
]);

const isOpen = (method: string, path: string) =>
  openPaths.has(path) ||
  ((method === "GET" || method === "HEAD") &&
    (path.startsWith("/api/image-proxy/") || path.startsWith("/api/deezer/preview/"))) ||
  (method === "GET" && /^\/api\/feeds\/lidarr\/flows\/[^/]+\.json$/i.test(path));

const isConnectOpen = (method: string, path: string) =>
  connectOpenPaths.has(path) ||
  ((method === "GET" || method === "HEAD") &&
    (path.startsWith("/api/image-proxy/") || path.startsWith("/api/deezer/preview/")));

const tokenPaths = [
  /^\/api\/library\/file-downloads\/track\/[^/]+\/[^/]+$/i,
  /^\/api\/library\/file-downloads\/album\/[^/]+$/i,
  /^\/api\/library\/stream\/[^/]+\/[^/]+$/i,
  /^\/api\/library\/file-stream\/[^/]+\/[^/]+$/i,
  /^\/api\/lounge\/[^/]+\/stream\/[^/]+$/i,
  /^\/api\/playlists\/stream\/[^/]+$/i,
  /^\/api\/playlists\/staging-stream\/[^/]+$/i,
  /^\/api\/playlists\/jobs\/[^/]+\/manual-search\/preview$/i,
  /^\/api\/playlists\/jobs\/[^/]+\/library-files\/[1-9]\d*\/stream$/i,
  /^\/api\/deezer\/preview$/i,
  /^\/api\/previews$/i,
];

const tokenArtworkPaths = [
  /^\/api\/library\/(?:albums|artists)\/[1-9]\d*\/cover$/i,
  /^\/api\/library\/artwork\/(?:album|track)\/[^/]+$/i,
  /^\/api\/playlists\/artwork\/[^/]+(?:\/preview)?$/i,
  /^\/api\/playlists\/track-artwork\/[^/]+$/i,
  /^\/api\/playlists\/flow-templates\/[^/]+\/cover$/i,
  /^\/api\/discover\/playlists\/[^/]+\/[^/]+\/cover$/i,
  /^\/api\/artists\/release-group\/[a-f0-9-]{36}\/cover\/image$/i,
  /^\/api\/artists\/[a-f0-9-]{36}\/image$/i,
  /^\/api\/hub-link\/friends\/art$/i,
];

const acceptsLinkToken = (method: string, path: string) =>
  tokenPaths.some((pattern) => pattern.test(path)) ||
  (method === "GET" && tokenArtworkPaths.some((pattern) => pattern.test(path)));

const applyAuth = (
  c: Context<AppEnv>,
  auth: NonNullable<ReturnType<typeof resolveRequestAuth>>,
) => {
  c.set("user", auth.user);
  if (auth.session) c.set("session", auth.session);
  if (auth.pluginAuth) c.set("pluginAuth", auth.pluginAuth);
  if (auth.localBypass) c.set("localBypass", true);
  c.res.headers.set("Cross-Origin-Resource-Policy", "cross-origin");
};

const pluginUserAccessDenial = (
  auth: ReturnType<typeof resolveRequestAuth>,
  method: string,
  path: string,
): string | null => {
  if (auth?.pluginAuth?.mode !== "user") return null;
  if (isBlockedForPluginUserAccess(path)) {
    return "Plugin listener access cannot use account security endpoints";
  }
  if (auth.pluginAuth.scope === "read" && method !== "GET" && method !== "HEAD") {
    return "This plugin call only has read access";
  }
  return null;
};

const shouldApplyAuth = (
  auth: ReturnType<typeof resolveRequestAuth>,
  crossSite: boolean,
  linkToken: boolean,
): auth is NonNullable<ReturnType<typeof resolveRequestAuth>> =>
  Boolean(auth && (auth.user.id > 0 || crossSite || linkToken || isAuthRequiredByConfig()));

const resolveAuthenticatedOrForbid = (
  c: Context<AppEnv>,
  auth: ReturnType<typeof resolveRequestAuth>,
) => {
  const denied = pluginUserAccessDenial(auth, c.req.method, c.req.path);
  if (denied) return c.json({ error: "Forbidden", message: denied }, 403);
  if (auth) applyAuth(c, auth);
  return null;
};

function rejectUnauthenticated(
  c: Context<AppEnv>,
  sameSiteApi: boolean,
  crossSite: boolean,
  linkToken: boolean,
) {
  if (sameSiteApi && !isAuthRequiredByConfig()) return null;
  if (crossSite || !linkToken) return unauthorized(c);
  return null;
}

const isTriageLogRequest = (method: string, path: string) =>
  (method === "GET" &&
    (path === "/api/logs" || path === "/api/logs/problems" || path === "/api/logs/export")) ||
  (method === "POST" && path === "/api/logs/fresh");

const hasTriageBearer = (c: Context<AppEnv>) =>
  Boolean(extractScopedBearerKey("triage", c.req.header("authorization")));

const setupPaths = /^\/api\/(?:health\/(?:live|bootstrap)|setup\/[^/]+)$/;

export const requireSetupLink = createMiddleware<AppEnv>(async (c, next) => {
  const { path } = c.req;
  if (!path.startsWith("/api") || !isSetupLocked(c.req.header("cookie"))) return next();
  if (setupPaths.test(path)) return next();
  const message = "Open the setup link that Aurral printed in the terminal.";
  return c.json({ error: "setup_locked", message }, 401);
});

export const authenticate = createMiddleware<AppEnv>(async (c, next) => {
  const { method, path } = c.req;
  if (!path.startsWith("/api") || isOpen(method, path)) return next();
  if (isTriageLogRequest(method, path) && hasTriageBearer(c)) return next();
  const credentials = requestCredentials(c);
  const crossSite = isCrossSite(credentials);
  const linkToken = acceptsLinkToken(method, path);
  const sameSiteApi = !crossSite && !linkToken;
  if (sameSiteApi && !dbOps.getSettings().onboardingComplete) return next();
  const auth = linkToken ? resolveTokenAuth(credentials) : resolveRequestAuth(credentials);
  const blocked = shouldApplyAuth(auth, crossSite, linkToken)
    ? resolveAuthenticatedOrForbid(c, auth)
    : rejectUnauthenticated(c, sameSiteApi, crossSite, linkToken);
  if (blocked) return blocked;
  return next();
});

export const authenticateConnect = createMiddleware<AppEnv>(async (c, next) => {
  const { method, path } = c.req;
  if (!path.startsWith("/api") || isConnectOpen(method, path)) return next();
  if (isTriageLogRequest(method, path) && hasTriageBearer(c)) return next();
  const credentials = requestCredentials(c);
  const linkToken = acceptsLinkToken(method, path);
  const auth = linkToken ? resolveTokenAuth(credentials) : resolveRequestAuth(credentials);
  if (auth) {
    const denied = pluginUserAccessDenial(auth, method, path);
    if (denied) return c.json({ error: "Forbidden", message: denied }, 403);
    applyAuth(c, auth);
    return next();
  }
  return unauthorized(c);
});
