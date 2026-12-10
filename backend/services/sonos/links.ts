import { createHash, randomBytes, randomUUID } from "node:crypto";
import { db } from "../../config/db-sqlite.ts";
import { userOps } from "../../db/helpers/index.ts";
import type { SonosLinksRow } from "../../db/rows.ts";
import { toResolvedUser } from "../auth.ts";

const LINK_CODE_TTL_MS = 10 * 60 * 1000;
const MAX_PENDING_CODES = 200;
const TOUCH_INTERVAL_MS = 60 * 60 * 1000;

type PendingCode = { expiresAt: number; token?: string; nickname?: string };

const pending = new Map<string, PendingCode>();
const hash = (token: string) => createHash("sha256").update(token).digest("hex");

const prune = (now: number) => {
  for (const [code, entry] of pending) if (entry.expiresAt <= now) pending.delete(code);
};

// Sonos caps link codes at 32 characters, so drop the dashes from a UUID.
export function mintLinkCode(now = Date.now()) {
  prune(now);
  if (pending.size >= MAX_PENDING_CODES) throw new Error("Too many pending Sonos link codes");
  const code = randomUUID().replaceAll("-", "");
  pending.set(code, { expiresAt: now + LINK_CODE_TTL_MS });
  return code;
}

export const isOpenLinkCode = (code: string, now = Date.now()) => {
  const entry = pending.get(code);
  return !!entry && entry.expiresAt > now && entry.token === undefined;
};

const insertLink = db.prepare<[number, string, string, number, number]>(
  "INSERT INTO sonos_links (user_id, token_hash, nickname, created_at, last_used_at) VALUES (?, ?, ?, ?, ?)",
);
const selectLink = db.prepare<[string], SonosLinksRow>(
  "SELECT * FROM sonos_links WHERE token_hash = ?",
);
const touchLink = db.prepare<[number, number]>(
  "UPDATE sonos_links SET last_used_at = ? WHERE id = ?",
);
const selectLinks = db.prepare<[number], SonosLinksRow>(
  "SELECT * FROM sonos_links WHERE user_id = ? ORDER BY created_at DESC, id DESC",
);
const deleteLink = db.prepare<[number, number]>(
  "DELETE FROM sonos_links WHERE id = ? AND user_id = ?",
);

export function completeLinkCode(code: string, userId: number, nickname: string, now = Date.now()) {
  if (!isOpenLinkCode(code, now)) return false;
  const token = randomBytes(32).toString("base64url");
  insertLink.run(userId, hash(token), nickname, now, now);
  pending.set(code, { expiresAt: now + LINK_CODE_TTL_MS, token, nickname });
  return true;
}

// Sonos polls getDeviceAuthToken until the person signs in, then collects the token once.
export function claimLinkedToken(code: string, now = Date.now()) {
  const entry = pending.get(code);
  if (!entry || entry.expiresAt <= now) {
    pending.delete(code);
    return { state: "unknown" as const };
  }
  if (entry.token === undefined) return { state: "waiting" as const };
  pending.delete(code);
  return { state: "linked" as const, token: entry.token, nickname: entry.nickname ?? "" };
}

export function activeUser(userId: number) {
  const user = toResolvedUser(userOps.getUserById(userId));
  if (!user || user.status !== "active") return null;
  return { id: user.id, username: user.username, role: user.role, permissions: user.permissions };
}

export function resolveSonosToken(token: string, now = Date.now()) {
  const link = token ? selectLink.get(hash(token)) : undefined;
  if (!link) return null;
  const user = activeUser(link.user_id);
  if (user && now - link.last_used_at > TOUCH_INTERVAL_MS) touchLink.run(now, link.id);
  return user;
}

export const listSonosLinks = (userId: number) =>
  selectLinks.all(userId).map((row) => ({
    id: row.id,
    nickname: row.nickname,
    createdAt: row.created_at,
    lastUsedAt: row.last_used_at,
  }));

export const revokeSonosLink = (userId: number, id: number) =>
  deleteLink.run(id, userId).changes > 0;
