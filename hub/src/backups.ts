import type { D1Database, R2Bucket } from "@cloudflare/workers-types/index.ts";
import { getEntitlement } from "./connect.ts";
import type { Bindings } from "./index.ts";
import { formatCode, LINK_CODE_MS, newCode } from "./links.ts";

const DAY_MS = 24 * 60 * 60 * 1000;
const MIB = 1024 * 1024;
const GRACE_MS = 30 * DAY_MS;
const UPLOAD_MS = DAY_MS;
const RESTORE_MS = 30 * 60 * 1000;
const KEEP_DAYS = 7;
const KEEP_WEEKS = 4;
const MAX_BACKUP_BYTES = 500 * MIB;
const MAX_ACCOUNT_BYTES = 20 * 1024 * MIB;
export const PART_BYTES = 8 * MIB;
export const MAX_PARTS = Math.ceil(MAX_BACKUP_BYTES / PART_BYTES);

type BackupRow = {
  id: string;
  account_id: string;
  instance_id: string;
  server_name: string;
  upload_id: string | null;
  size: number;
  created_at: number;
};
type Owner = { accountId: string; instanceId: string };
type Storage = { db: D1Database; bucket: R2Bucket; secret: string };

export function backupStorage(env: Bindings): Storage | null {
  return env.BACKUPS && env.BACKUP_KEY
    ? { db: env.DB, bucket: env.BACKUPS, secret: env.BACKUP_KEY }
    : null;
}

type StoredBackup = Pick<BackupRow, "id" | "account_id" | "instance_id">;

const objectKey = (row: StoredBackup) => `${row.account_id}/${row.instance_id}/${row.id}`;

// R2 encrypts each file with a key it doesn't keep, so the bucket alone can't open a backup.
async function ssecKey(secret: string, row: StoredBackup) {
  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  return crypto.subtle.sign("HMAC", key, encoder.encode(objectKey(row)));
}

async function removeBackups({ db, bucket }: Pick<Storage, "db" | "bucket">, rows: BackupRow[]) {
  for (const row of rows) {
    if (row.upload_id) {
      // R2 throws when the upload already finished or expired.
      await bucket
        .resumeMultipartUpload(objectKey(row), row.upload_id)
        .abort()
        .catch(() => {});
    }
    await bucket.delete(objectKey(row));
    await db.prepare("DELETE FROM connect_backups WHERE id = ?").bind(row.id).run();
  }
}

const serverBackups = async (db: D1Database, { accountId, instanceId }: Owner) =>
  (
    await db
      .prepare(
        "SELECT * FROM connect_backups WHERE account_id = ? AND instance_id = ? ORDER BY created_at DESC",
      )
      .bind(accountId, instanceId)
      .all<BackupRow>()
  ).results;

const uploadOf = (db: D1Database, { accountId, instanceId }: Owner, id: string) =>
  db
    .prepare(
      "SELECT * FROM connect_backups WHERE id = ? AND account_id = ? AND instance_id = ? AND upload_id IS NOT NULL",
    )
    .bind(id, accountId, instanceId)
    .first<BackupRow & { upload_id: string }>();

export async function startBackup(storage: Storage, owner: Owner, now = Date.now()) {
  const { db, bucket, secret } = storage;
  const [entitlement, serverName, stored] = await Promise.all([
    getEntitlement(db, owner.accountId, now),
    db
      .prepare("SELECT name FROM connect_servers WHERE instance_id = ? AND owner_account_id = ?")
      .bind(owner.instanceId, owner.accountId)
      .first<string>("name"),
    db
      .prepare(
        // An upload counts at full size until it finishes. This server's own is replaced below.
        `SELECT COALESCE(SUM(CASE WHEN upload_id IS NULL THEN size WHEN instance_id = ?2 THEN 0 ELSE ?3 END), 0) AS size
         FROM connect_backups WHERE account_id = ?1`,
      )
      .bind(owner.accountId, owner.instanceId, MAX_BACKUP_BYTES)
      .first<number>("size"),
  ]);
  if (!entitlement.active) return { ok: false as const, error: "subscription_required" as const };
  if (serverName === null) return { ok: false as const, error: "connect_not_enabled" as const };
  if ((stored ?? 0) + MAX_BACKUP_BYTES > MAX_ACCOUNT_BYTES) {
    return { ok: false as const, error: "backup_storage_full" as const };
  }
  await removeBackups(
    storage,
    (await serverBackups(db, owner)).filter((row) => row.upload_id),
  );

  const row = {
    id: crypto.randomUUID(),
    account_id: owner.accountId,
    instance_id: owner.instanceId,
  };
  const upload = await bucket.createMultipartUpload(objectKey(row), {
    ssecKey: await ssecKey(secret, row),
  });
  await db
    .prepare(
      "INSERT INTO connect_backups (id, account_id, instance_id, server_name, upload_id, created_at) VALUES (?, ?, ?, ?, ?, ?)",
    )
    .bind(row.id, owner.accountId, owner.instanceId, serverName, upload.uploadId, now)
    .run();
  return { ok: true as const, id: row.id, partBytes: PART_BYTES };
}

export async function storePart(
  { db, bucket, secret }: Storage,
  owner: Owner,
  id: string,
  part: { number: number; body: ArrayBuffer },
) {
  const row = await uploadOf(db, owner, id);
  if (!row) return null;
  const { etag } = await bucket
    .resumeMultipartUpload(objectKey(row), row.upload_id)
    .uploadPart(part.number, part.body, { ssecKey: await ssecKey(secret, row) });
  return { etag };
}

function expendable(rows: BackupRow[]) {
  const days = new Set<number>();
  const weeks = new Set<number>();
  return rows.filter(({ created_at }) => {
    const day = Math.floor(created_at / DAY_MS);
    if (days.has(day)) return true;
    if (days.size < KEEP_DAYS) {
      days.add(day);
      return false;
    }
    const week = Math.floor(day / 7);
    if (weeks.has(week) || weeks.size === KEEP_WEEKS) return true;
    weeks.add(week);
    return false;
  });
}

export async function finishBackup(storage: Storage, owner: Owner, id: string, etags: string[]) {
  const { db, bucket } = storage;
  const row = await uploadOf(db, owner, id);
  if (!row) return null;
  const { size } = await bucket
    .resumeMultipartUpload(objectKey(row), row.upload_id)
    .complete(etags.map((etag, index) => ({ partNumber: index + 1, etag })));
  const saved = await db
    .prepare("UPDATE connect_backups SET size = ?, upload_id = NULL WHERE id = ?")
    .bind(size, id)
    .run();
  if (!saved.meta.changes) {
    await bucket.delete(objectKey(row));
    return null;
  }
  const finished = (await serverBackups(db, owner)).filter((backup) => !backup.upload_id);
  await removeBackups(storage, expendable(finished));
  return { size, createdAt: row.created_at };
}

export async function deleteServerBackups(env: Bindings, owner: Owner) {
  if (!env.BACKUPS) return;
  await removeBackups({ db: env.DB, bucket: env.BACKUPS }, await serverBackups(env.DB, owner));
}

export async function deleteAccountBackups(env: Bindings, accountId: string) {
  if (!env.BACKUPS) return;
  const { results } = await env.DB.prepare("SELECT * FROM connect_backups WHERE account_id = ?")
    .bind(accountId)
    .all<BackupRow>();
  await removeBackups({ db: env.DB, bucket: env.BACKUPS }, results);
}

export const backedUpServers = async (db: D1Database, accountId: string) =>
  (
    await db
      .prepare(
        `SELECT instance_id, server_name, MAX(created_at) AS created_at
         FROM connect_backups WHERE account_id = ? AND upload_id IS NULL
         GROUP BY instance_id ORDER BY created_at DESC`,
      )
      .bind(accountId)
      .all<{ instance_id: string; server_name: string; created_at: number }>()
  ).results;

export async function expireBackups(env: Bindings, now = Date.now()) {
  await env.DB.prepare("DELETE FROM connect_restores WHERE expires_at <= ?").bind(now).run();
  if (!env.BACKUPS) return;
  const { results } = await env.DB.prepare(
    `SELECT b.* FROM connect_backups b
     LEFT JOIN connect_entitlements e ON e.account_id = b.account_id
     WHERE (b.upload_id IS NOT NULL AND b.created_at < ?1)
        OR (b.upload_id IS NULL
            AND MAX(COALESCE(e.current_period_end, CASE WHEN e.status = 'active' THEN ?3 ELSE 0 END),
                    (SELECT MAX(n.created_at) FROM connect_backups n
                     WHERE n.account_id = b.account_id AND n.instance_id = b.instance_id)) < ?2)`,
  )
    .bind(now - UPLOAD_MS, now - GRACE_MS, now)
    .all<BackupRow>();
  await removeBackups({ db: env.DB, bucket: env.BACKUPS }, results);
}

export async function requestRestore(
  db: D1Database,
  request: { tokenHash: string; serverName: string },
  now = Date.now(),
) {
  const code = newCode();
  const expiresAt = now + LINK_CODE_MS;
  const inserted = await db
    .prepare(
      "INSERT INTO connect_restores (token_hash, user_code, server_name, expires_at) VALUES (?, ?, ?, ?) ON CONFLICT DO NOTHING",
    )
    .bind(request.tokenHash, code, request.serverName, expiresAt)
    .run();
  return inserted.meta.changes ? { userCode: formatCode(code), expiresAt } : null;
}

export const pendingRestore = (db: D1Database, code: string, now = Date.now()) =>
  db
    .prepare(
      "SELECT server_name FROM connect_restores WHERE user_code = ? AND account_id IS NULL AND expires_at > ?",
    )
    .bind(code, now)
    .first<string>("server_name");

export async function approveRestore(
  db: D1Database,
  code: string,
  accountId: string,
  now = Date.now(),
) {
  const approved = await db
    .prepare(
      "UPDATE connect_restores SET account_id = ?, user_code = NULL, expires_at = ? WHERE user_code = ? AND account_id IS NULL AND expires_at > ?",
    )
    .bind(accountId, now + RESTORE_MS, code, now)
    .run();
  return approved.meta.changes > 0;
}

export async function restoreStatus(db: D1Database, tokenHash: string, now = Date.now()) {
  const restore = await db
    .prepare("SELECT account_id FROM connect_restores WHERE token_hash = ? AND expires_at > ?")
    .bind(tokenHash, now)
    .first<{ account_id: string | null }>();
  if (!restore) return null;
  if (!restore.account_id) return { status: "pending" as const };
  const { results } = await db
    .prepare(
      `SELECT id, server_name AS serverName, size, created_at AS createdAt
       FROM connect_backups WHERE account_id = ? AND upload_id IS NULL ORDER BY created_at DESC`,
    )
    .bind(restore.account_id)
    .all<{ id: string; serverName: string; size: number; createdAt: number }>();
  return { status: "ready" as const, backups: results };
}

export async function openBackup(
  { db, bucket, secret }: Storage,
  tokenHash: string,
  id: string,
  now = Date.now(),
) {
  const row = await db
    .prepare(
      `SELECT b.* FROM connect_backups b
       JOIN connect_restores r ON r.account_id = b.account_id
       WHERE r.token_hash = ? AND r.expires_at > ? AND b.id = ? AND b.upload_id IS NULL`,
    )
    .bind(tokenHash, now, id)
    .first<BackupRow>();
  return row && bucket.get(objectKey(row), { ssecKey: await ssecKey(secret, row) });
}
