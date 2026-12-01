import type { D1Database } from "@cloudflare/workers-types/index.ts";
import { toBase64Url } from "../../lib/connectTokens.ts";
import { handleOf } from "./handles.ts";
import { sha256Hex } from "./instances.ts";

export const SERVER_SIGN_IN_REQUEST_MS = 10 * 60 * 1000;
export const SERVER_SIGN_IN_CODE_MS = 2 * 60 * 1000;

const randomToken = () => toBase64Url(crypto.getRandomValues(new Uint8Array(32)));

export function isAllowedServerReturnTo(raw: string): boolean {
  if (!raw || raw.length > 512) return false;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return false;
  }
  return (
    (url.protocol === "http:" || url.protocol === "https:") &&
    Boolean(url.hostname) &&
    !url.username &&
    !url.password &&
    !url.search &&
    !url.hash &&
    url.pathname.endsWith("/api/auth/hub/callback")
  );
}

export async function createServerSignInRequest(
  db: D1Database,
  params: { instanceId: string; returnTo: string; now?: number },
) {
  const now = params.now ?? Date.now();
  const requestId = randomToken();
  const expiresAt = now + SERVER_SIGN_IN_REQUEST_MS;
  await db.batch([
    db.prepare("DELETE FROM sign_in_requests WHERE expires_at <= ?").bind(now),
    db
      .prepare(
        "INSERT INTO sign_in_requests (id, instance_id, return_to, expires_at) VALUES (?, ?, ?, ?)",
      )
      .bind(requestId, params.instanceId, params.returnTo, expiresAt),
  ]);
  return { requestId, expiresAt };
}

export const getPendingServerSignIn = (db: D1Database, requestId: string, now = Date.now()) =>
  db
    .prepare(
      "SELECT id, instance_id, return_to FROM sign_in_requests WHERE id = ? AND code_hash IS NULL AND expires_at > ?",
    )
    .bind(requestId, now)
    .first<{ id: string; instance_id: string; return_to: string }>();

export async function approveServerSignIn(
  db: D1Database,
  params: { requestId: string; accountId: string; now?: number },
) {
  const now = params.now ?? Date.now();
  const code = randomToken();
  const codeHash = await sha256Hex(code);
  const expiresAt = now + SERVER_SIGN_IN_CODE_MS;
  const result = await db
    .prepare(
      "UPDATE sign_in_requests SET code_hash = ?, account_id = ?, expires_at = ? WHERE id = ? AND code_hash IS NULL AND expires_at > ?",
    )
    .bind(codeHash, params.accountId, expiresAt, params.requestId, now)
    .run();
  if (!result.meta.changes) return null;
  return { code, expiresAt };
}

export async function exchangeServerSignInCode(
  db: D1Database,
  params: { instanceId: string; requestId: string; code: string; now?: number },
) {
  const now = params.now ?? Date.now();
  const codeHash = await sha256Hex(params.code);
  const row = await db
    .prepare(
      "SELECT account_id FROM sign_in_requests WHERE id = ? AND instance_id = ? AND code_hash = ? AND account_id IS NOT NULL AND expires_at > ?",
    )
    .bind(params.requestId, params.instanceId, codeHash, now)
    .first<{ account_id: string }>();
  if (!row) return null;

  const consumed = await db
    .prepare(
      "DELETE FROM sign_in_requests WHERE id = ? AND instance_id = ? AND code_hash = ? AND account_id IS NOT NULL AND expires_at > ?",
    )
    .bind(params.requestId, params.instanceId, codeHash, now)
    .run();
  if (!consumed.meta.changes) return null;

  const handle = await handleOf(db, row.account_id);
  if (!handle) return null;
  return { accountId: row.account_id, handle };
}
