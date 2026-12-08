import type { D1Database } from "@cloudflare/workers-types/index.ts";
import { toBase64Url } from "../../lib/connectTokens.ts";
import { sha256Hex } from "./instances.ts";

export const EMAIL_OTP_TTL_MS = 10 * 60 * 1000;
const EMAIL_OTP_MAX_ATTEMPTS = 5;
const EMAIL_OTP_PATTERN = /^\d{6}$/;

const otpIdentifier = (email: string) => `email-otp:${email}`;

const OTP_SPACE = 1_000_000;
const OTP_MAX_UNBIASED = Math.floor(0x1_0000_0000 / OTP_SPACE) * OTP_SPACE;

function randomSixDigitCode(): string {
  const bytes = new Uint32Array(1);
  let value = OTP_MAX_UNBIASED;
  while (value >= OTP_MAX_UNBIASED) {
    crypto.getRandomValues(bytes);
    value = bytes[0] ?? 0;
  }
  return String(value % OTP_SPACE).padStart(6, "0");
}

function sameHex(left: string, right: string): boolean {
  if (left.length !== right.length) return false;
  let diff = 0;
  for (let i = 0; i < left.length; i += 1) {
    diff |= left.charCodeAt(i) ^ right.charCodeAt(i);
  }
  return diff === 0;
}

export async function createEmailOtp(
  db: D1Database,
  email: string,
  now = Date.now(),
): Promise<{ code: string; expiresAt: number }> {
  const code = randomSixDigitCode();
  const codeHash = await sha256Hex(`${email}:${code}`);
  const expiresAt = now + EMAIL_OTP_TTL_MS;
  const id = toBase64Url(crypto.getRandomValues(new Uint8Array(18)));
  const identifier = otpIdentifier(email);
  const value = JSON.stringify({ codeHash, attempts: 0 });
  const nowIso = new Date(now).toISOString();
  const expiresIso = new Date(expiresAt).toISOString();

  await db.batch([
    db.prepare("DELETE FROM verifications WHERE identifier = ?").bind(identifier),
    db
      .prepare(
        "INSERT INTO verifications (id, identifier, value, expires_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)",
      )
      .bind(id, identifier, value, expiresIso, nowIso, nowIso),
  ]);

  return { code, expiresAt };
}

type StoredOtp = { codeHash: string; attempts: number };

function parseStoredOtp(raw: string): StoredOtp | null {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (
      parsed &&
      typeof parsed === "object" &&
      "codeHash" in parsed &&
      "attempts" in parsed &&
      typeof parsed.codeHash === "string" &&
      typeof parsed.attempts === "number"
    ) {
      return { codeHash: parsed.codeHash, attempts: parsed.attempts };
    }
  } catch {}
  return null;
}

async function recordFailedOtpAttempt(
  db: D1Database,
  rowId: string,
  now: number,
): Promise<{ ok: false; reason: "invalid" | "expired" }> {
  const updated = await db
    .prepare(
      "UPDATE verifications SET value = json_set(value, '$.attempts', COALESCE(CAST(json_extract(value, '$.attempts') AS INTEGER), 0) + 1), updated_at = ? WHERE id = ? AND COALESCE(CAST(json_extract(value, '$.attempts') AS INTEGER), 0) < ? RETURNING CAST(json_extract(value, '$.attempts') AS INTEGER) AS attempts",
    )
    .bind(new Date(now).toISOString(), rowId, EMAIL_OTP_MAX_ATTEMPTS)
    .first<{ attempts: number }>();
  if (!updated || updated.attempts >= EMAIL_OTP_MAX_ATTEMPTS) {
    await db.prepare("DELETE FROM verifications WHERE id = ?").bind(rowId).run();
    return { ok: false, reason: "expired" };
  }
  return { ok: false, reason: "invalid" };
}

export async function verifyEmailOtp(
  db: D1Database,
  email: string,
  rawCode: string,
  now = Date.now(),
): Promise<{ ok: true; accountId: string } | { ok: false; reason: "invalid" | "expired" }> {
  const code = rawCode.replace(/\s+/g, "");
  if (!EMAIL_OTP_PATTERN.test(code)) return { ok: false, reason: "invalid" };

  const identifier = otpIdentifier(email);
  const row = await db
    .prepare(
      "SELECT id, value, expires_at FROM verifications WHERE identifier = ? ORDER BY created_at DESC LIMIT 1",
    )
    .bind(identifier)
    .first<{ id: string; value: string; expires_at: string }>();

  if (!row) return { ok: false, reason: "expired" };
  const expiresMs = Date.parse(row.expires_at);
  const stored = Number.isFinite(expiresMs) && expiresMs > now ? parseStoredOtp(row.value) : null;
  if (!stored) {
    await db.prepare("DELETE FROM verifications WHERE id = ?").bind(row.id).run();
    return { ok: false, reason: "expired" };
  }

  const candidateHash = await sha256Hex(`${email}:${code}`);
  if (!sameHex(candidateHash, stored.codeHash)) {
    return await recordFailedOtpAttempt(db, row.id, now);
  }

  const consumed = await db.prepare("DELETE FROM verifications WHERE id = ?").bind(row.id).run();
  if (!consumed.meta.changes) return { ok: false, reason: "expired" };

  const existing = await db
    .prepare("SELECT id FROM accounts WHERE LOWER(email) = LOWER(?) LIMIT 1")
    .bind(email)
    .first<{ id: string }>();
  if (existing) {
    await db
      .prepare("UPDATE accounts SET email_verified = 1, updated_at = ? WHERE id = ?")
      .bind(new Date(now).toISOString(), existing.id)
      .run();
    return { ok: true, accountId: existing.id };
  }

  const accountId = toBase64Url(crypto.getRandomValues(new Uint8Array(24)));
  const nowIso = new Date(now).toISOString();
  await db
    .prepare(
      "INSERT INTO accounts (id, name, email, email_verified, image, created_at, updated_at) VALUES (?, '', ?, 1, NULL, ?, ?) ON CONFLICT (email) DO NOTHING",
    )
    .bind(accountId, email, nowIso, nowIso)
    .run();

  const created = await db
    .prepare("SELECT id FROM accounts WHERE LOWER(email) = LOWER(?) LIMIT 1")
    .bind(email)
    .first<{ id: string }>();
  return created ? { ok: true, accountId: created.id } : { ok: false, reason: "expired" };
}
