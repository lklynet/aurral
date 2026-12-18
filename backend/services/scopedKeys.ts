import { createHash, randomBytes } from "node:crypto";
import { db } from "../config/db-sqlite.ts";
import type { PluginDevKeysRow } from "../db/rows.ts";
import { logger } from "./logger.ts";

const KEY_TTL_MS = 24 * 60 * 60_000;

export const SCOPED_KEY_CONFIG = {
  plugins: {
    prefix: "aurral_dev_",
    category: "plugins",
    label: "Plugin developer key",
  },
  triage: {
    prefix: "aurral_triage_",
    category: "logs",
    label: "Log triage key",
  },
} as const;

export type ScopedKeyScope = keyof typeof SCOPED_KEY_CONFIG;

const insertKey = db.prepare<[string, string, string, number, number]>(
  "INSERT INTO plugin_dev_keys (scope, key_hash, hint, created_at, expires_at) VALUES (?, ?, ?, ?, ?)",
);
const selectKeys = db.prepare<[string, number], PluginDevKeysRow>(
  "SELECT * FROM plugin_dev_keys WHERE scope = ? AND expires_at > ? ORDER BY created_at DESC",
);
const selectKey = db.prepare<[string, string, number], PluginDevKeysRow>(
  "SELECT * FROM plugin_dev_keys WHERE scope = ? AND key_hash = ? AND expires_at > ?",
);
const touchKey = db.prepare<[number, number]>(
  "UPDATE plugin_dev_keys SET last_used_at = ? WHERE id = ?",
);
const deleteKey = db.prepare<[number, string]>(
  "DELETE FROM plugin_dev_keys WHERE id = ? AND scope = ?",
);
const deleteExpired = db.prepare<[number]>("DELETE FROM plugin_dev_keys WHERE expires_at <= ?");

const hash = (key: string) => createHash("sha256").update(key).digest("hex");

export function extractScopedBearerKey(
  scope: ScopedKeyScope,
  authorization: string | null | undefined,
) {
  if (!authorization?.startsWith("Bearer ")) return null;
  const key = authorization.slice(7).trim();
  return key.startsWith(SCOPED_KEY_CONFIG[scope].prefix) ? key : null;
}

export function createScopedKey(scope: ScopedKeyScope) {
  const { prefix, category, label } = SCOPED_KEY_CONFIG[scope];
  const now = Date.now();
  deleteExpired.run(now);
  const key = `${prefix}${randomBytes(24).toString("base64url")}`;
  insertKey.run(scope, hash(key), key.slice(-4), now, now + KEY_TTL_MS);
  logger.info(category, `${label} created`);
  return { key, expiresAt: now + KEY_TTL_MS };
}

export function listScopedKeys(scope: ScopedKeyScope) {
  return selectKeys.all(scope, Date.now()).map((row) => ({
    id: row.id,
    hint: row.hint,
    createdAt: row.created_at,
    expiresAt: row.expires_at,
    lastUsedAt: row.last_used_at,
  }));
}

export function revokeScopedKey(scope: ScopedKeyScope, id: number) {
  const { category, label } = SCOPED_KEY_CONFIG[scope];
  const result = deleteKey.run(id, scope);
  if (result.changes > 0) logger.info(category, `${label} revoked`);
}

export function verifyScopedKey(scope: ScopedKeyScope, key: string | null | undefined) {
  if (!key?.startsWith(SCOPED_KEY_CONFIG[scope].prefix)) return false;
  const row = selectKey.get(scope, hash(key), Date.now());
  if (!row) return false;
  touchKey.run(Date.now(), row.id);
  return true;
}
