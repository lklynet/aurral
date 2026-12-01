import { db } from "../config/db-sqlite.ts";
import { dbOps, userIdentityOps, userOps } from "../db/helpers/index.ts";
import type { HubLinksRow } from "../db/rows.ts";
import { isGoogleLoginEnabled } from "./googleAuth.ts";
import { currentOidcIssuer, isOidcOnly } from "./oidcAuth.ts";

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

export function hasUsableSignInMethod(
  userId: number,
  options: { excludeIdentityId?: number; excludeHubSignIn?: boolean } = {},
): boolean {
  const user = userOps.getUserById(userId);
  if (!user || user.status !== "active") return false;

  const oidcOnly = isOidcOnly();
  if (user.hasLocalPassword && !oidcOnly) return true;

  const oidcIssuer = currentOidcIssuer();
  const googleEnabled = !oidcOnly && isGoogleLoginEnabled();
  const identities = userIdentityOps.getForUser(userId);
  for (const identity of identities) {
    if (options.excludeIdentityId !== undefined && identity.id === options.excludeIdentityId) {
      continue;
    }
    if (identity.providerType === "oidc" && oidcIssuer && identity.providerKey === oidcIssuer) {
      return true;
    }
    if (identity.providerType === "google" && googleEnabled) {
      return true;
    }
  }

  if (
    !options.excludeHubSignIn &&
    !oidcOnly &&
    dbOps.getSettings().security.aurralAccounts !== false
  ) {
    const link = selectHubLink.get(userId);
    if (link?.linked_at && !link.broken && link.allow_sign_in === 1) {
      return true;
    }
  }

  return false;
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
