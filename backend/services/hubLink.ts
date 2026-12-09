import { createHash, randomBytes } from "node:crypto";
import * as v from "valibot";
import { db } from "../config/db-sqlite.ts";
import type { HubLinksRow } from "../db/rows.ts";
import { dbOps } from "../db/helpers/index.ts";
import { hasUsableSignInMethod } from "./authMethods.ts";
import {
  deleteAllLocalFriendGrants,
  markAllConnectedFriendLibrariesOffline,
  serverFriendHubOwnerUserId,
} from "./friendLibraries/friendLibraryStore.ts";
import { enqueueSystemTask } from "./jobs/systemTasks.ts";
import { hideAllFriendLibraryMedia } from "./libraryMediaStore.ts";
import { rebuildLibrarySearchIndex } from "./librarySearchIndex.ts";
import { getShareInstance, SHARE_ORIGIN } from "./shareLinks/store.ts";
import { websocketService } from "./websocketService.ts";
import { logger } from "./logger.ts";

const HUB_TIMEOUT_MS = 5000;
const REVOKE_ATTEMPTS = 30;

const startedSchema = v.object({ userCode: v.string(), expiresAt: v.number() });
const statusSchema = v.variant("status", [
  v.object({ status: v.literal("pending"), expiresAt: v.number() }),
  v.object({
    status: v.literal("linked"),
    handle: v.string(),
    accountId: v.optional(v.string()),
  }),
]);
const revokedSchema = v.object({ error: v.literal("link_revoked") });
const revokeTaskSchema = v.object({ origin: v.string(), tokenHash: v.string() });
const refusalSchema = v.object({ error: v.string() });

export class HubLinkError extends Error {
  status: 400 | 409 | 502;
  code: string | null;

  constructor(message: string, status: 400 | 409 | 502 = 502, code: string | null = null) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

export const hashHubToken = (token: string) => createHash("sha256").update(token).digest("hex");

export const hubLinksEnabled = () => dbOps.getSettings().security.aurralAccounts !== false;

export const selectLink = db.prepare<[number], HubLinksRow>(
  "SELECT * FROM hub_links WHERE user_id = ?",
);
const deleteLink = db.prepare<[number]>("DELETE FROM hub_links WHERE user_id = ?");
const deleteLinkByToken = db.prepare<[number, string, string]>(
  "DELETE FROM hub_links WHERE user_id = ? AND origin = ? AND token = ?",
);

const countPublications = db.prepare<[number], { count: number }>(
  "SELECT COUNT(*) AS count FROM hub_publications WHERE user_id = ?",
);

const selectOtherUserByAccount = db.prepare<[string, string, number], { user_id: number }>(
  "SELECT user_id FROM hub_links WHERE origin = ? AND account_id = ? AND user_id != ? AND linked_at IS NOT NULL AND broken = 0 LIMIT 1",
);

const selectDirectSignInAvailable = db.prepare<[], { found: number }>(
  `SELECT 1 AS found
   FROM hub_links l
   JOIN users u ON u.id = l.user_id
   WHERE l.linked_at IS NOT NULL AND l.broken = 0 AND l.allow_sign_in = 1 AND u.status = 'active'
   LIMIT 1`,
);

export const hubRequest = (origin: string, path: string, init: RequestInit = {}) =>
  fetch(`${origin}${path}`, { ...init, signal: AbortSignal.timeout(HUB_TIMEOUT_MS) });

export const linkedLink = (userId: number) => {
  const link = selectLink.get(userId);
  return link?.linked_at && !link.broken ? link : null;
};

export const authorized = (link: HubLinksRow, method: string, body?: unknown) => ({
  method,
  headers: { Authorization: `Bearer ${link.token}`, "Content-Type": "application/json" },
  ...(body !== undefined && { body: JSON.stringify(body) }),
});

export async function refusalOf(response: Response) {
  const body = v.safeParse(refusalSchema, await response.json().catch(() => null));
  return body.success ? body.output.error : null;
}

export function queueHubTokenRevoke(origin: string, token: string) {
  enqueueSystemTask(
    { kind: "hub-link-revoke", origin, tokenHash: hashHubToken(token) },
    { maxAttempts: REVOKE_ATTEMPTS },
  );
}

const forgetFriendNotices = db.prepare<[number]>(
  "DELETE FROM inbox_items WHERE user_id = ? AND kind = 'friend'",
);

function finishFriendLibraryLinkCleanup(cleanup: {
  grantsRemoved: number;
  mediaHidden: number;
  librariesMarkedOffline: number;
}) {
  if (cleanup.mediaHidden > 0) rebuildLibrarySearchIndex();
  if (cleanup.grantsRemoved > 0) {
    void import("./shareLinks/shareListener.ts").then(({ syncShareListener }) =>
      syncShareListener(),
    );
  }
  if (cleanup.grantsRemoved > 0 || cleanup.mediaHidden > 0 || cleanup.librariesMarkedOffline > 0) {
    void import("./friendLibraries/peerClient.ts").then(({ clearPeerTokenCache }) =>
      clearPeerTokenCache(),
    );
    websocketService.broadcast("library", { type: "friend_libraries_updated" });
  }
}

const markLinkBrokenTx = db.transaction((userId: number) => {
  const wasOwner = serverFriendHubOwnerUserId() === userId;
  db.prepare<[number]>("UPDATE hub_links SET broken = 1 WHERE user_id = ?").run(userId);
  db.prepare<[number]>("DELETE FROM hub_publications WHERE user_id = ?").run(userId);
  db.prepare<[number]>("DELETE FROM hub_friend_tracks WHERE user_id = ?").run(userId);
  forgetFriendNotices.run(userId);
  if (!wasOwner && serverFriendHubOwnerUserId() !== null) {
    return { grantsRemoved: 0, mediaHidden: 0, librariesMarkedOffline: 0 };
  }
  return {
    grantsRemoved: deleteAllLocalFriendGrants(),
    mediaHidden: hideAllFriendLibraryMedia(),
    librariesMarkedOffline: markAllConnectedFriendLibrariesOffline(
      "aurral.org account needs relinking.",
    ),
  };
});

const assertCanDropHubSignIn = (userId: number, link: HubLinksRow | undefined) => {
  if (
    link?.linked_at &&
    !link.broken &&
    link.allow_sign_in === 1 &&
    !hasUsableSignInMethod(userId, { excludeHubSignIn: true })
  ) {
    throw new HubLinkError(
      "Set a local password in Profile before unlinking your Aurral account.",
      400,
      "last_auth_method",
    );
  }
};

export function markLinkBroken(userId: number) {
  finishFriendLibraryLinkCleanup(markLinkBrokenTx(userId));
}

const forgetHubLinkTx = db.transaction((userId: number, options?: { force?: boolean }) => {
  const link = selectLink.get(userId);
  if (!link) return { grantsRemoved: 0, mediaHidden: 0, librariesMarkedOffline: 0 };
  if (!options?.force) assertCanDropHubSignIn(userId, link);
  const wasOwner = serverFriendHubOwnerUserId() === userId;
  queueHubTokenRevoke(link.origin, link.token);
  deleteLink.run(userId);
  forgetFriendNotices.run(userId);
  if (!wasOwner && serverFriendHubOwnerUserId() !== null) {
    return { grantsRemoved: 0, mediaHidden: 0, librariesMarkedOffline: 0 };
  }
  return {
    grantsRemoved: deleteAllLocalFriendGrants(),
    mediaHidden: hideAllFriendLibraryMedia(),
    librariesMarkedOffline: markAllConnectedFriendLibrariesOffline("aurral.org account unlinked."),
  };
});

export function forgetHubLink(userId: number, options?: { force?: boolean }) {
  finishFriendLibraryLinkCleanup(forgetHubLinkTx(userId, options));
}

export async function startHubLink(user: { id: number; username: string }) {
  if (!hubLinksEnabled()) throw new HubLinkError("aurral.org accounts are turned off.");
  assertCanDropHubSignIn(user.id, selectLink.get(user.id));
  const token = randomBytes(32).toString("base64url");
  const { id: instanceId, secret } = getShareInstance();
  let fetchError: unknown = null;
  const response = await hubRequest(SHARE_ORIGIN, "/v1/links", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ instanceId, secret, token, userName: user.username }),
  }).catch((error: unknown) => {
    fetchError = error;
    return null;
  });
  const started = response?.ok
    ? v.safeParse(startedSchema, await response.json().catch(() => null))
    : null;
  if (!started?.success) {
    logger.warn("hubLink", "Failed to start hub link", {
      origin: SHARE_ORIGIN,
      status: response?.status ?? null,
      error: fetchError instanceof Error ? fetchError.message : undefined,
    });
    throw new HubLinkError("Couldn't reach aurral.org. Try again.");
  }
  const cleanup = db.transaction(() => {
    const existing = selectLink.get(user.id);
    assertCanDropHubSignIn(user.id, existing);
    const sharing = existing?.share_listening ?? 1;
    const result = forgetHubLinkTx(user.id, { force: true });
    db.prepare<[number, string, string, string, number, number]>(
      "INSERT INTO hub_links (user_id, origin, token, user_code, expires_at, share_listening, allow_sign_in) VALUES (?, ?, ?, ?, ?, ?, 1)",
    ).run(user.id, SHARE_ORIGIN, token, started.output.userCode, started.output.expiresAt, sharing);
    return result;
  })();
  finishFriendLibraryLinkCleanup(cleanup);
  return hubLinkStatus(user.id);
}

export function saveApprovedOnboardingHubLink(
  userId: number,
  params: {
    origin: string;
    token: string;
    handle: string;
    accountId: string;
    allowSignIn: boolean;
  },
) {
  db.prepare<[number, string, string, string, string, number, number]>(
    "INSERT INTO hub_links (user_id, origin, token, handle, account_id, linked_at, broken, share_listening, allow_sign_in) VALUES (?, ?, ?, ?, ?, ?, 0, 1, ?)",
  ).run(
    userId,
    params.origin,
    params.token,
    params.handle,
    params.accountId,
    Date.now(),
    params.allowSignIn ? 1 : 0,
  );
}

type CheckHubResult = "unreachable" | "revoked" | "pending" | "linked" | "duplicate";

function applyRevokedHubLink(link: HubLinksRow) {
  if (link.linked_at) markLinkBroken(link.user_id);
  else deleteLinkByToken.run(link.user_id, link.origin, link.token);
}

async function checkHub(link: HubLinksRow): Promise<CheckHubResult> {
  const response = await hubRequest(link.origin, "/v1/link", {
    headers: { Authorization: `Bearer ${link.token}` },
  }).catch(() => null);
  if (!response) return "unreachable";
  const body: unknown = await response.json().catch(() => null);
  if (response.status === 401 && v.is(revokedSchema, body)) {
    applyRevokedHubLink(link);
    return "revoked";
  }
  const status = response.ok ? v.safeParse(statusSchema, body) : null;
  if (!status?.success) return "unreachable";
  if (status.output.status === "pending") return "pending";

  const accountId = status.output.accountId ?? null;
  if (
    accountId &&
    !link.linked_at &&
    selectOtherUserByAccount.get(link.origin, accountId, link.user_id)
  ) {
    queueHubTokenRevoke(link.origin, link.token);
    deleteLinkByToken.run(link.user_id, link.origin, link.token);
    return "duplicate";
  }

  db.prepare<[string, string | null, number, number, string, string]>(
    "UPDATE hub_links SET handle = ?, account_id = coalesce(?, account_id), linked_at = coalesce(linked_at, ?), user_code = NULL, expires_at = NULL WHERE user_id = ? AND origin = ? AND token = ?",
  ).run(status.output.handle, accountId, Date.now(), link.user_id, link.origin, link.token);
  return "linked";
}

export type HubAccountUserLookup =
  | { kind: "matched"; userId: number }
  | { kind: "none" }
  | { kind: "ambiguous" };

export function findUserIdByHubAccountId(origin: string, accountId: string): HubAccountUserLookup {
  const rows = db
    .prepare<[string, string], { user_id: number }>(
      "SELECT user_id FROM hub_links WHERE origin = ? AND account_id = ? AND linked_at IS NOT NULL AND broken = 0 LIMIT 2",
    )
    .all(origin, accountId);
  const [first, second] = rows;
  if (!first) return { kind: "none" };
  if (second) return { kind: "ambiguous" };
  return { kind: "matched", userId: first.user_id };
}

export type DirectHubSignInVerification =
  | { kind: "matched"; userId: number }
  | { kind: "none" }
  | { kind: "ambiguous" }
  | { kind: "sign_in_disabled" }
  | { kind: "revoked" }
  | { kind: "unreachable" };

function isFreshLiveSignInLink(
  fresh: HubLinksRow | undefined,
  origin: string,
  accountId: string,
  token: string,
): fresh is HubLinksRow {
  return Boolean(
    fresh &&
    fresh.linked_at &&
    !fresh.broken &&
    fresh.allow_sign_in === 1 &&
    fresh.origin === origin &&
    fresh.account_id === accountId &&
    fresh.token === token,
  );
}

export async function verifyLiveHubLinkForSignIn(
  origin: string,
  accountId: string,
): Promise<DirectHubSignInVerification> {
  const rows = db
    .prepare<[string, string], HubLinksRow>(
      "SELECT * FROM hub_links WHERE origin = ? AND account_id = ? AND linked_at IS NOT NULL AND broken = 0 LIMIT 2",
    )
    .all(origin, accountId);
  const [row, second] = rows;
  if (!row) return { kind: "none" };
  if (second) return { kind: "ambiguous" };
  if (row.allow_sign_in !== 1) return { kind: "sign_in_disabled" };

  const checked = await checkHub(row);
  if (checked === "revoked") return { kind: "revoked" };
  if (checked !== "linked") return { kind: "unreachable" };

  const fresh = selectLink.get(row.user_id);
  if (!isFreshLiveSignInLink(fresh, origin, accountId, row.token)) return { kind: "revoked" };
  return { kind: "matched", userId: fresh.user_id };
}

export function hasAnyDirectHubSignInUser(): boolean {
  return Boolean(selectDirectSignInAvailable.get());
}

export async function setHubLinkSignIn(userId: number, allowSignIn: boolean) {
  if (!hubLinksEnabled()) {
    throw new HubLinkError("aurral.org accounts are turned off.", 400, "hub_disabled");
  }
  const link = linkedLink(userId);
  if (!link) {
    throw new HubLinkError("Link an aurral.org account first.", 400, "not_linked");
  }
  if (!allowSignIn && !hasUsableSignInMethod(userId, { excludeHubSignIn: true })) {
    throw new HubLinkError(
      "Set a local password in Profile before turning off Aurral sign-in.",
      400,
      "last_auth_method",
    );
  }
  db.prepare<[number, number]>("UPDATE hub_links SET allow_sign_in = ? WHERE user_id = ?").run(
    allowSignIn ? 1 : 0,
    userId,
  );
  return hubLinkStatus(userId);
}

async function refreshLinkForStatus(userId: number, available: boolean) {
  const before = selectLink.get(userId);
  const checkResult = before && !before.broken && available ? await checkHub(before) : null;
  const link = before && available ? selectLink.get(userId) : before;
  return { link, checkResult };
}

function formatHubLinkRecord(
  base: {
    available: boolean;
    origin: string;
    publicPlaylists: number;
    error?: "duplicate_account";
  },
  link: NonNullable<ReturnType<typeof selectLink.get>>,
  userId: number,
) {
  if (link.linked_at && link.handle) {
    return {
      ...base,
      state: link.broken ? ("broken" as const) : ("linked" as const),
      instanceId: getShareInstance().id,
      handle: link.handle,
      linkedAt: link.linked_at,
      sharing: link.share_listening === 1,
      allowSignIn: link.allow_sign_in === 1,
      canRemoveSignIn: hasUsableSignInMethod(userId, { excludeHubSignIn: true }),
    };
  }
  if (link.user_code && link.expires_at && link.expires_at > Date.now()) {
    return {
      ...base,
      state: "pending" as const,
      code: link.user_code,
      expiresAt: link.expires_at,
    };
  }
  return { ...base, state: "none" as const };
}

export async function hubLinkStatus(userId: number) {
  const available = hubLinksEnabled();
  const { link, checkResult } = await refreshLinkForStatus(userId, available);
  const base = {
    available,
    origin: link?.origin ?? SHARE_ORIGIN,
    publicPlaylists: countPublications.get(userId)?.count ?? 0,
    ...(checkResult === "duplicate" && { error: "duplicate_account" as const }),
  };
  if (!link) return { ...base, state: "none" as const };
  return formatHubLinkRecord(base, link, userId);
}

export async function revokeHubLink(payload: unknown) {
  const task = v.safeParse(revokeTaskSchema, payload);
  if (!task.success) return;
  const { id: instanceId, secret } = getShareInstance();
  const response = await hubRequest(task.output.origin, "/v1/links/revoke", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ instanceId, secret, tokenHash: task.output.tokenHash }),
  });
  if (!response.ok) throw new Error(`aurral.org answered ${response.status}`);
}
