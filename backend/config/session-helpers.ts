import crypto from "crypto";
import { db } from "./db-sqlite.ts";
import { parseStoredPermissions } from "../db/helpers/users.ts";
import type { SessionsRow, UsersRow } from "../db/rows.ts";

const DEFAULT_EXPIRY_HOURS = 24 * 30;
const DAY_MS = 24 * 60 * 60 * 1000;

type SessionWithUserRow = SessionsRow & {
  user_username: UsersRow["username"] | null;
  user_role: UsersRow["role"] | null;
  user_permissions: UsersRow["permissions"] | null;
  user_status: UsersRow["status"] | null;
};

const insertSessionStmt = db.prepare(
  "INSERT INTO sessions (user_id, token, created_at, expires_at, ip_address, user_agent, reauthenticated_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
);
const getSessionByTokenStmt = db.prepare<[string], SessionWithUserRow>(
  `SELECT s.*, u.username AS user_username, u.role AS user_role,
          u.permissions AS user_permissions, u.status AS user_status
   FROM sessions AS s
   LEFT JOIN users AS u ON u.id = s.user_id
   WHERE s.token = ?
   LIMIT 1`,
);
const deleteSessionByTokenStmt = db.prepare("DELETE FROM sessions WHERE token = ?");
const deleteSessionsByUserIdStmt = db.prepare("DELETE FROM sessions WHERE user_id = ?");
const deleteExpiredSessionsStmt = db.prepare("DELETE FROM sessions WHERE expires_at <= ?");
const touchReauthStmt = db.prepare("UPDATE sessions SET reauthenticated_at = ? WHERE token = ?");
const renewSessionStmt = db.prepare<[number, number, number]>(
  "UPDATE sessions SET last_used_at = ?, expires_at = ? WHERE id = ?",
);
const listUserSessionsStmt = db.prepare<[number, number], SessionsRow>(
  "SELECT * FROM sessions WHERE user_id = ? AND expires_at > ? ORDER BY coalesce(last_used_at, created_at) DESC",
);
const liveSessionStmt = db.prepare<[number, number], number>(
  "SELECT 1 FROM sessions WHERE id = ? AND expires_at > ?",
);
const deleteUserSessionStmt = db.prepare<[number, number], { token: string }>(
  "DELETE FROM sessions WHERE id = ? AND user_id = ? RETURNING token",
);

const getSessionExpiryMs = () => {
  const hours = Number(process.env.SESSION_EXPIRY_HOURS);
  const safeHours = Number.isFinite(hours) && hours > 0 ? hours : DEFAULT_EXPIRY_HOURS;
  return safeHours * 60 * 60 * 1000;
};

export const createSession = (
  userId: number,
  ipAddress: string | null = null,
  userAgent: string | null = null,
  {
    reauthenticated = true,
    reauthenticatedAt,
  }: { reauthenticated?: boolean; reauthenticatedAt?: number } = {},
) => {
  const now = Date.now();
  const expiresAt = now + getSessionExpiryMs();
  const token = crypto.randomBytes(32).toString("hex");
  const reauthTimestamp = reauthenticatedAt ?? (reauthenticated ? now : 0);
  insertSessionStmt.run(
    Number(userId),
    token,
    now,
    expiresAt,
    ipAddress ? String(ipAddress).slice(0, 255) : null,
    userAgent ? String(userAgent).slice(0, 1024) : null,
    reauthTimestamp,
  );
  return {
    token,
    expiresAt,
  };
};

export const touchReauth = (token: string | null) => {
  const rawToken = String(token || "").trim();
  if (!rawToken) return false;
  const result = touchReauthStmt.run(Date.now(), rawToken);
  return result.changes > 0;
};

export const getSessionByToken = (token: unknown) => {
  const rawToken = String(token || "").trim();
  if (!rawToken) return null;
  const row = getSessionByTokenStmt.get(rawToken);
  if (!row) return null;
  const now = Date.now();
  if (
    row.expires_at <= now ||
    row.user_username == null ||
    (row.user_status || "active") !== "active"
  ) {
    deleteSessionByTokenStmt.run(rawToken);
    return null;
  }
  const expiryMs = getSessionExpiryMs();
  if (now - (row.last_used_at ?? row.created_at) >= Math.min(DAY_MS, expiryMs / 10)) {
    row.last_used_at = now;
    row.expires_at = now + expiryMs;
    renewSessionStmt.run(row.last_used_at, row.expires_at, row.id);
  }
  return {
    id: row.id,
    token: row.token,
    userId: row.user_id,
    createdAt: row.created_at,
    expiresAt: row.expires_at,
    ipAddress: row.ip_address,
    userAgent: row.user_agent,
    reauthenticatedAt: row.reauthenticated_at ?? row.created_at,
    user: {
      id: row.user_id,
      username: row.user_username,
      role: row.user_role || "user",
      permissions: parseStoredPermissions(row.user_permissions),
    },
  };
};

export const deleteSession = (token: string | null) => {
  const result = deleteSessionByTokenStmt.run(String(token || "").trim());
  return result.changes > 0;
};

export const deleteSessionsByUserId = (userId: number) => {
  const result = deleteSessionsByUserIdStmt.run(Number(userId));
  return result.changes;
};

export const cleanExpiredSessions = () => {
  const result = deleteExpiredSessionsStmt.run(Date.now());
  return result.changes;
};

export const listUserSessions = (userId: number) => listUserSessionsStmt.all(userId, Date.now());

export const deleteUserSession = (userId: number, sessionId: number) =>
  deleteUserSessionStmt.get(sessionId, userId)?.token ?? null;

export const isSessionLive = (sessionId: number) =>
  liveSessionStmt.get(sessionId, Date.now()) !== undefined;
