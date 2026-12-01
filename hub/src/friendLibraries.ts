import type { D1Database } from "@cloudflare/workers-types/index.ts";
import {
  CONNECT_MAX_FRIEND_SHARES,
  FRIEND_LIBRARY_TOKEN_TTL_MS,
  signConnectToken,
  type FriendLibraryTokenPayload,
} from "../../lib/connectTokens.ts";
import { normalizeHandle } from "./handles.ts";

export type LinkedContext = {
  id: string;
  instance_id: string;
  account_id: string;
};

export type OutgoingLibraryShare = {
  id: string;
  handle: string;
  accountId: string;
  createdAt: number;
  acceptedAt: number | null;
};

export type IncomingLibraryShare = {
  id: string;
  handle: string;
  instanceId: string;
  serverName: string | null;
  tunnelUrl: string | null;
  connectOnline: boolean | null;
  createdAt: number;
  acceptedAt: number | null;
};

type OfferResult =
  | { ok: true; share: OutgoingLibraryShare }
  | { ok: false; error: "no_account" | "self" | "not_friends" | "connect_limit_reached" };

type AcceptResult =
  | { ok: true; share: IncomingLibraryShare }
  | { ok: false; error: "not_found" | "not_friends" };

type TokenResult =
  | {
      ok: true;
      grantId: string;
      instanceId: string;
      handle: string;
      tunnelUrl: string | null;
      token: string;
      expiresAt: number;
    }
  | { ok: false; error: "not_found" | "not_accepted" | "not_friends" | "signing_unconfigured" };

const accountByHandle = (db: D1Database, handle: string) =>
  db
    .prepare("SELECT account_id FROM handles WHERE handle = ? AND account_id IS NOT NULL")
    .bind(normalizeHandle(handle))
    .first<string>("account_id");

const areMutualFriends = async (db: D1Database, a: string, b: string) => {
  const row = await db
    .prepare(
      `SELECT 1 AS ok FROM friends f1
       JOIN friends f2 ON f2.account_id = f1.friend_id AND f2.friend_id = f1.account_id
       WHERE f1.account_id = ?1 AND f1.friend_id = ?2`,
    )
    .bind(a, b)
    .first<{ ok: number }>();
  return Boolean(row?.ok);
};

const hasConnectServer = async (db: D1Database, instanceId: string) => {
  const row = await db
    .prepare("SELECT 1 AS ok FROM connect_servers WHERE instance_id = ?")
    .bind(instanceId)
    .first<{ ok: number }>();
  return Boolean(row?.ok);
};

const countInstanceShares = async (db: D1Database, instanceId: string) => {
  const row = await db
    .prepare(
      `SELECT COUNT(*) AS total FROM library_shares
       JOIN links ON links.id = library_shares.grantor_link_id
       WHERE links.instance_id = ?`,
    )
    .bind(instanceId)
    .first<{ total: number }>();
  return Number(row?.total ?? 0);
};

export async function removeFriendLibrariesBetween(
  db: D1Database,
  accountId: string,
  friendId: string,
) {
  await db
    .prepare(
      `DELETE FROM library_shares
       WHERE (grantee_account_id = ?2 AND grantor_link_id IN (SELECT id FROM links WHERE account_id = ?1))
          OR (grantee_account_id = ?1 AND grantor_link_id IN (SELECT id FROM links WHERE account_id = ?2))`,
    )
    .bind(accountId, friendId)
    .run();
}

const resolveTunnelUrl = (
  tunnelUrl: string | null,
  connectSlug: string | null,
  connectDomain: string,
) => tunnelUrl ?? (connectSlug ? `https://${connectSlug}.${connectDomain}` : null);

export async function listFriendLibraries(
  db: D1Database,
  link: LinkedContext,
  connectDomain = "aurral.dev",
) {
  const [outgoingRows, incomingRows, connectActive] = await Promise.all([
    db
      .prepare(
        `SELECT s.id, h.handle, s.grantee_account_id AS accountId,
                s.created_at AS createdAt, s.accepted_at AS acceptedAt
         FROM library_shares AS s
         JOIN handles AS h ON h.account_id = s.grantee_account_id
         WHERE s.grantor_link_id = ?1
           AND EXISTS (SELECT 1 FROM friends WHERE account_id = ?2 AND friend_id = s.grantee_account_id)
           AND EXISTS (SELECT 1 FROM friends WHERE account_id = s.grantee_account_id AND friend_id = ?2)
         ORDER BY h.handle`,
      )
      .bind(link.id, link.account_id)
      .all<OutgoingLibraryShare>(),
    db
      .prepare(
        `SELECT s.id, h.handle, l.instance_id AS instanceId,
                cs.name AS serverName,
                i.tunnel_url AS tunnelUrl,
                sl.slug AS connectSlug,
                cs.online AS connectOnline,
                s.created_at AS createdAt, s.accepted_at AS acceptedAt
         FROM library_shares AS s
         JOIN links AS l ON l.id = s.grantor_link_id
         JOIN handles AS h ON h.account_id = l.account_id
         LEFT JOIN instances AS i ON i.id = l.instance_id
         LEFT JOIN connect_servers AS cs ON cs.instance_id = l.instance_id
         LEFT JOIN connect_slugs AS sl ON sl.instance_id = l.instance_id
         WHERE s.grantee_account_id = ?1
           AND l.account_id IS NOT NULL
           AND EXISTS (SELECT 1 FROM friends WHERE account_id = ?1 AND friend_id = l.account_id)
           AND EXISTS (SELECT 1 FROM friends WHERE account_id = l.account_id AND friend_id = ?1)
         ORDER BY h.handle, s.created_at`,
      )
      .bind(link.account_id)
      .all<{
        id: string;
        handle: string;
        instanceId: string;
        serverName: string | null;
        tunnelUrl: string | null;
        connectSlug: string | null;
        connectOnline: number | null;
        createdAt: number;
        acceptedAt: number | null;
      }>(),
    hasConnectServer(db, link.instance_id),
  ]);

  return {
    outgoing: outgoingRows.results,
    incoming: incomingRows.results.map(({ connectSlug, ...row }) => ({
      ...row,
      tunnelUrl: resolveTunnelUrl(row.tunnelUrl, connectSlug, connectDomain),
      connectOnline: row.connectOnline == null ? null : row.connectOnline === 1,
    })),
    connectActive,
    connectShareLimit: CONNECT_MAX_FRIEND_SHARES,
  };
}

export async function offerFriendLibrary(
  db: D1Database,
  link: LinkedContext,
  handleInput: string,
  now = Date.now(),
): Promise<OfferResult> {
  const normalized = normalizeHandle(handleInput);
  const granteeAccountId = await accountByHandle(db, normalized);
  if (!granteeAccountId) return { ok: false, error: "no_account" };
  if (granteeAccountId === link.account_id) return { ok: false, error: "self" };
  if (!(await areMutualFriends(db, link.account_id, granteeAccountId))) {
    return { ok: false, error: "not_friends" };
  }

  const existing = await db
    .prepare(
      `SELECT id, created_at AS createdAt, accepted_at AS acceptedAt
       FROM library_shares
       WHERE grantor_link_id = ?1 AND grantee_account_id = ?2`,
    )
    .bind(link.id, granteeAccountId)
    .first<{ id: string; createdAt: number; acceptedAt: number | null }>();
  if (existing) {
    return {
      ok: true,
      share: {
        id: existing.id,
        handle: normalized,
        accountId: granteeAccountId,
        createdAt: existing.createdAt,
        acceptedAt: existing.acceptedAt,
      },
    };
  }

  if (await hasConnectServer(db, link.instance_id)) {
    const count = await countInstanceShares(db, link.instance_id);
    if (count >= CONNECT_MAX_FRIEND_SHARES) {
      return { ok: false, error: "connect_limit_reached" };
    }
  }

  const id = crypto.randomUUID();
  await db
    .prepare(
      `INSERT INTO library_shares (id, grantor_link_id, grantee_account_id, created_at, accepted_at)
       VALUES (?1, ?2, ?3, ?4, NULL)`,
    )
    .bind(id, link.id, granteeAccountId, now)
    .run();

  return {
    ok: true,
    share: {
      id,
      handle: normalized,
      accountId: granteeAccountId,
      createdAt: now,
      acceptedAt: null,
    },
  };
}

export async function acceptFriendLibrary(
  db: D1Database,
  accountId: string,
  grantId: string,
  connectDomain = "aurral.dev",
  now = Date.now(),
): Promise<AcceptResult> {
  const row = await db
    .prepare(
      `SELECT s.id, l.account_id AS grantorAccountId, l.instance_id AS instanceId,
              h.handle, cs.name AS serverName, i.tunnel_url AS tunnelUrl,
              sl.slug AS connectSlug,
              cs.online AS connectOnline, s.created_at AS createdAt, s.accepted_at AS acceptedAt
       FROM library_shares AS s
       JOIN links AS l ON l.id = s.grantor_link_id
       JOIN handles AS h ON h.account_id = l.account_id
       LEFT JOIN instances AS i ON i.id = l.instance_id
       LEFT JOIN connect_servers AS cs ON cs.instance_id = l.instance_id
       LEFT JOIN connect_slugs AS sl ON sl.instance_id = l.instance_id
       WHERE s.id = ?1 AND s.grantee_account_id = ?2 AND l.account_id IS NOT NULL`,
    )
    .bind(grantId, accountId)
    .first<{
      id: string;
      grantorAccountId: string;
      instanceId: string;
      handle: string;
      serverName: string | null;
      tunnelUrl: string | null;
      connectSlug: string | null;
      connectOnline: number | null;
      createdAt: number;
      acceptedAt: number | null;
    }>();
  if (!row) return { ok: false, error: "not_found" };
  if (!(await areMutualFriends(db, accountId, row.grantorAccountId))) {
    return { ok: false, error: "not_friends" };
  }

  const acceptedAt = row.acceptedAt ?? now;
  if (row.acceptedAt === null) {
    await db
      .prepare(
        "UPDATE library_shares SET accepted_at = ?1 WHERE id = ?2 AND grantee_account_id = ?3",
      )
      .bind(acceptedAt, grantId, accountId)
      .run();
  }

  return {
    ok: true,
    share: {
      id: row.id,
      handle: row.handle,
      instanceId: row.instanceId,
      serverName: row.serverName,
      tunnelUrl: resolveTunnelUrl(row.tunnelUrl, row.connectSlug, connectDomain),
      connectOnline: row.connectOnline == null ? null : row.connectOnline === 1,
      createdAt: row.createdAt,
      acceptedAt,
    },
  };
}

export async function removeFriendLibrary(
  db: D1Database,
  link: LinkedContext,
  grantId: string,
): Promise<boolean> {
  const result = await db
    .prepare(
      `DELETE FROM library_shares
       WHERE id = ?1
         AND (
           grantor_link_id = ?2
           OR grantee_account_id = ?3
           OR grantor_link_id IN (SELECT id FROM links WHERE instance_id = ?4 AND account_id = ?3)
         )`,
    )
    .bind(grantId, link.id, link.account_id, link.instance_id)
    .run();
  return (result.meta.changes ?? 0) > 0;
}

export async function mintFriendLibraryToken(
  db: D1Database,
  accountId: string,
  grantId: string,
  signingKey: string | undefined,
  hubOrigin: string,
  connectDomain = "aurral.dev",
  now = Date.now(),
): Promise<TokenResult> {
  if (!signingKey) return { ok: false, error: "signing_unconfigured" };
  const row = await db
    .prepare(
      `SELECT s.id, s.accepted_at AS acceptedAt,
              l.account_id AS grantorAccountId, l.instance_id AS instanceId,
              h.handle, i.tunnel_url AS tunnelUrl, sl.slug AS connectSlug
       FROM library_shares AS s
       JOIN links AS l ON l.id = s.grantor_link_id
       JOIN handles AS h ON h.account_id = l.account_id
       LEFT JOIN instances AS i ON i.id = l.instance_id
       LEFT JOIN connect_slugs AS sl ON sl.instance_id = l.instance_id
       WHERE s.id = ?1 AND s.grantee_account_id = ?2 AND l.account_id IS NOT NULL`,
    )
    .bind(grantId, accountId)
    .first<{
      id: string;
      acceptedAt: number | null;
      grantorAccountId: string;
      instanceId: string;
      handle: string;
      tunnelUrl: string | null;
      connectSlug: string | null;
    }>();
  if (!row) return { ok: false, error: "not_found" };
  if (row.acceptedAt === null) return { ok: false, error: "not_accepted" };
  if (!(await areMutualFriends(db, accountId, row.grantorAccountId))) {
    return { ok: false, error: "not_friends" };
  }

  const iat = Math.floor(now / 1000);
  const exp = iat + Math.floor(FRIEND_LIBRARY_TOKEN_TTL_MS / 1000);
  const payload: FriendLibraryTokenPayload = {
    typ: "aurral-friend-library",
    iss: hubOrigin.replace(/\/+$/, ""),
    aud: row.instanceId,
    sub: accountId,
    grantId: row.id,
    iat,
    exp,
  };
  const token = await signConnectToken(signingKey, payload);
  return {
    ok: true,
    grantId: row.id,
    instanceId: row.instanceId,
    handle: row.handle,
    tunnelUrl: resolveTunnelUrl(row.tunnelUrl, row.connectSlug, connectDomain),
    token,
    expiresAt: exp * 1000,
  };
}
