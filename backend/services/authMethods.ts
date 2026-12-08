import { db } from "../config/db-sqlite.ts";
import { dbOps, userIdentityOps, userOps } from "../db/helpers/index.ts";
import type { HubLinksRow } from "../db/rows.ts";
import { isProxyAuthEnabled } from "./auth.ts";
import { isGoogleLoginEnabled } from "./googleAuth.ts";
import { currentOidcIssuer, isOidcOnly } from "./oidcAuth.ts";

export type ReauthMethod = "password" | "hub" | "oidc" | "google";

const selectHubLink = db.prepare<
  [number],
  Pick<HubLinksRow, "linked_at" | "broken" | "allow_sign_in">
>("SELECT linked_at, broken, allow_sign_in FROM hub_links WHERE user_id = ?");

const selectActiveHubSignInUsers = db.prepare<[], { user_id: number }>(
  `SELECT l.user_id
   FROM hub_links l
   JOIN users u ON u.id = l.user_id
   WHERE l.linked_at IS NOT NULL AND l.broken = 0 AND l.allow_sign_in = 1 AND u.status = 'active'`,
);

function hasUsableExternalIdentity(userId: number, oidcOnly: boolean, excludeIdentityId?: number) {
  const oidcIssuer = currentOidcIssuer();
  const googleEnabled = !oidcOnly && isGoogleLoginEnabled();
  return userIdentityOps.getForUser(userId).some((identity) => {
    if (excludeIdentityId !== undefined && identity.id === excludeIdentityId) return false;
    if (identity.providerType === "oidc") {
      return Boolean(oidcIssuer && identity.providerKey === oidcIssuer);
    }
    return identity.providerType === "google" && googleEnabled;
  });
}

function hasUsableHubSignIn(userId: number, oidcOnly: boolean, excludeHubSignIn?: boolean) {
  if (excludeHubSignIn || oidcOnly || dbOps.getSettings().security.aurralAccounts === false) {
    return false;
  }
  const link = selectHubLink.get(userId);
  return Boolean(link?.linked_at && !link.broken && link.allow_sign_in === 1);
}

export function getReauthMethods(userId: number): ReauthMethod[] {
  const user = userOps.getUserById(userId);
  if (!user || user.status !== "active") return [];

  const methods: ReauthMethod[] = [];
  const oidcOnly = isOidcOnly();
  if (user.hasLocalPassword && !oidcOnly) methods.push("password");
  if (!isProxyAuthEnabled() && hasUsableHubSignIn(userId, oidcOnly)) methods.push("hub");

  const oidcIssuer = currentOidcIssuer();
  const googleEnabled = !oidcOnly && isGoogleLoginEnabled();
  const identities = userIdentityOps.getForUser(userId);
  if (
    oidcIssuer &&
    identities.some(
      (identity) => identity.providerType === "oidc" && identity.providerKey === oidcIssuer,
    )
  ) {
    methods.push("oidc");
  }
  if (googleEnabled && identities.some((identity) => identity.providerType === "google")) {
    methods.push("google");
  }
  return methods;
}

export function reauthRequiredPayload(userId: number) {
  return {
    error: "reauth_required" as const,
    message: "Please confirm your credentials to continue",
    methods: getReauthMethods(userId),
  };
}

export function hasUsableSignInMethod(
  userId: number,
  options: { excludeIdentityId?: number; excludeHubSignIn?: boolean } = {},
): boolean {
  const user = userOps.getUserById(userId);
  if (!user || user.status !== "active") return false;

  const oidcOnly = isOidcOnly();
  if (user.hasLocalPassword && !oidcOnly) return true;
  if (hasUsableExternalIdentity(userId, oidcOnly, options.excludeIdentityId)) return true;
  return hasUsableHubSignIn(userId, oidcOnly, options.excludeHubSignIn);
}

export function countUsersRequiringHubSignIn(excludeUserId?: number): number {
  let count = 0;
  for (const { user_id } of selectActiveHubSignInUsers.all()) {
    if (excludeUserId !== undefined && user_id === excludeUserId) continue;
    if (!hasUsableSignInMethod(user_id, { excludeHubSignIn: true })) {
      count += 1;
    }
  }
  return count;
}
