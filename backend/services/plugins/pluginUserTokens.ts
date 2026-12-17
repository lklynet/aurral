import { randomBytes } from "node:crypto";

export const PLUGIN_USER_API_KEY_PREFIX = "aurral_listener_";

export type PluginUserApiScope = "read" | "act";

type PluginUserTokenGrant = {
  pluginId: string;
  userId: number;
  scope: PluginUserApiScope;
  expiresAt: number;
};

const grants = new Map<string, PluginUserTokenGrant>();

export const isPluginUserApiKey = (key: string) => key.startsWith(PLUGIN_USER_API_KEY_PREFIX);

function pruneExpired(now = Date.now()) {
  for (const [token, grant] of grants) {
    if (grant.expiresAt <= now) grants.delete(token);
  }
}

export function issuePluginUserToken(params: {
  pluginId: string;
  userId: number;
  scope: PluginUserApiScope;
  ttlMs: number;
}): { token: string; revoke: () => void } | null {
  if (!Number.isSafeInteger(params.userId) || params.userId <= 0) return null;
  pruneExpired();
  const token = `${PLUGIN_USER_API_KEY_PREFIX}${randomBytes(32).toString("base64url")}`;
  grants.set(token, {
    pluginId: params.pluginId,
    userId: params.userId,
    scope: params.scope,
    expiresAt: Date.now() + Math.max(1_000, params.ttlMs),
  });
  return {
    token,
    revoke: () => {
      grants.delete(token);
    },
  };
}

export function lookupPluginUserToken(token: string): PluginUserTokenGrant | null {
  const grant = grants.get(token);
  if (!grant) return null;
  if (grant.expiresAt <= Date.now()) {
    grants.delete(token);
    return null;
  }
  return grant;
}

export function revokePluginUserTokensForPlugin(pluginId: string) {
  for (const [token, grant] of grants) {
    if (grant.pluginId === pluginId) grants.delete(token);
  }
}

export function revokePluginUserTokensForUser(userId: number) {
  for (const [token, grant] of grants) {
    if (grant.userId === userId) grants.delete(token);
  }
}

export function clearAllPluginUserTokens() {
  grants.clear();
}

const BLOCKED_PLUGIN_USER_PATHS = [
  /^\/api\/users\/me\/api-key(?:\/|$)/i,
  /^\/api\/users\/me\/password(?:\/|$)/i,
  /^\/api\/users\/me\/identities(?:\/|$)/i,
  /^\/api\/auth\/sessions(?:\/|$)/i,
  /^\/api\/auth\/password(?:\/|$)/i,
  /^\/api\/auth\/pair(?:\/|$)/i,
  /^\/api\/auth\/api-key(?:\/|$)/i,
  /^\/api\/auth\/reauth(?:\/|$)/i,
  /^\/api\/plugins\/[^/]+\/personal-settings(?:\/|$)/i,
  /^\/api\/plugins\/[^/]+\/preferences(?:\/|$)/i,
  /^\/api\/plugins\/personal(?:\/|$)/i,
];

export function isBlockedForPluginUserAccess(path: string) {
  return BLOCKED_PLUGIN_USER_PATHS.some((pattern) => pattern.test(path));
}
