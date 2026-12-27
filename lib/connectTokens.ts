import {
  base64url,
  CompactSign,
  createLocalJWKSet,
  exportJWK,
  generateKeyPair,
  jwtVerify,
} from "jose";
import { isRecord } from "./isRecord.ts";

export const CONNECT_SLUG_PATTERN = /^[a-z0-9](?:[a-z0-9-]{1,30}[a-z0-9])?$/;
export const CONNECT_SLUG_HOLD_MS = 90 * 24 * 60 * 60 * 1000;
export const CONNECT_TRIAL_MS = 14 * 24 * 60 * 60 * 1000;
export const CONNECT_TICKET_TTL_MS = 15 * 60 * 1000;
export const CONNECT_ASSERTION_TTL_MS = 60 * 1000;
export const FRIEND_LIBRARY_TOKEN_TTL_MS = 10 * 60 * 1000;
export const CONNECT_MAX_SERVERS_DEFAULT = 3;
export const CONNECT_MAX_USERS_PER_SERVER = 10;
export const CONNECT_MAX_FRIEND_SHARES = 5;

const CLOCK_SKEW_SECONDS = 30;
const BASE64URL_PATTERN = /^[A-Za-z0-9_-]+$/;

export interface ConnectPublicJwk {
  kid: string;
  kty: "OKP";
  crv: "Ed25519";
  x: string;
}

export interface ConnectPrivateJwk {
  kid?: string;
  kty: "OKP";
  crv: "Ed25519";
  x: string;
  d: string;
}

export interface TunnelTicketPayload {
  typ: "aurral-connect-tunnel";
  iss: string;
  aud: "aurral-relay";
  sub: string;
  slug: string;
  connectOrigin: string;
  iat: number;
  exp: number;
}

export interface AuthAssertionPayload {
  typ: "aurral-connect-auth";
  iss: string;
  aud: string;
  sub: string;
  handle: string;
  jti: string;
  iat: number;
  exp: number;
  auth_time?: number;
}

export interface FriendLibraryTokenPayload {
  typ: "aurral-friend-library";
  iss: string;
  aud: string;
  sub: string;
  grantId: string;
  iat: number;
  exp: number;
}

const isFiniteNumber = (value: unknown): value is number =>
  typeof value === "number" && Number.isFinite(value);

const isNonEmptyString = (value: unknown, max = 512): value is string =>
  typeof value === "string" && value.length >= 1 && value.length <= max;

export function parseConnectPublicJwk(value: unknown): ConnectPublicJwk | null {
  if (!isRecord(value)) return null;
  if (
    !isNonEmptyString(value.kid, 64) ||
    value.kty !== "OKP" ||
    value.crv !== "Ed25519" ||
    typeof value.x !== "string" ||
    !BASE64URL_PATTERN.test(value.x)
  ) {
    return null;
  }
  return { kid: value.kid, kty: "OKP", crv: "Ed25519", x: value.x };
}

export function parseConnectPrivateJwk(value: unknown): ConnectPrivateJwk | null {
  if (!isRecord(value)) return null;
  if (value.kid !== undefined && !isNonEmptyString(value.kid, 64)) return null;
  if (
    value.kty !== "OKP" ||
    value.crv !== "Ed25519" ||
    typeof value.x !== "string" ||
    !BASE64URL_PATTERN.test(value.x) ||
    typeof value.d !== "string" ||
    !BASE64URL_PATTERN.test(value.d)
  ) {
    return null;
  }
  return {
    ...(value.kid !== undefined && { kid: value.kid }),
    kty: "OKP",
    crv: "Ed25519",
    x: value.x,
    d: value.d,
  };
}

export function parseConnectJwks(value: unknown): { keys: ConnectPublicJwk[] } | null {
  if (!isRecord(value) || !Array.isArray(value.keys)) return null;
  const keys: ConnectPublicJwk[] = [];
  for (const entry of value.keys) {
    const parsed = parseConnectPublicJwk(entry);
    if (!parsed) return null;
    keys.push(parsed);
  }
  return { keys };
}

export function parseTunnelTicket(value: unknown): TunnelTicketPayload | null {
  if (!isRecord(value)) return null;
  if (
    value.typ !== "aurral-connect-tunnel" ||
    !isNonEmptyString(value.iss) ||
    value.aud !== "aurral-relay" ||
    !isNonEmptyString(value.sub, 64) ||
    typeof value.slug !== "string" ||
    !CONNECT_SLUG_PATTERN.test(value.slug) ||
    !isNonEmptyString(value.connectOrigin) ||
    !isFiniteNumber(value.iat) ||
    !isFiniteNumber(value.exp)
  ) {
    return null;
  }
  return {
    typ: "aurral-connect-tunnel",
    iss: value.iss,
    aud: "aurral-relay",
    sub: value.sub,
    slug: value.slug,
    connectOrigin: value.connectOrigin,
    iat: value.iat,
    exp: value.exp,
  };
}

const isOptionalPositiveInt = (value: unknown): value is number | undefined =>
  value === undefined || (isFiniteNumber(value) && Number.isInteger(value) && value > 0);

const isValidJti = (value: unknown): value is string =>
  typeof value === "string" && value.length >= 8 && value.length <= 128;

export function parseAuthAssertion(value: unknown): AuthAssertionPayload | null {
  if (!isRecord(value)) return null;
  if (
    value.typ !== "aurral-connect-auth" ||
    !isNonEmptyString(value.iss) ||
    !isNonEmptyString(value.aud, 64) ||
    !isNonEmptyString(value.sub, 128) ||
    !isNonEmptyString(value.handle, 64) ||
    !isValidJti(value.jti) ||
    !isFiniteNumber(value.iat) ||
    !isFiniteNumber(value.exp) ||
    !isOptionalPositiveInt(value.auth_time)
  ) {
    return null;
  }
  return {
    typ: "aurral-connect-auth",
    iss: value.iss,
    aud: value.aud,
    sub: value.sub,
    handle: value.handle,
    jti: value.jti,
    iat: value.iat,
    exp: value.exp,
    ...(value.auth_time !== undefined && { auth_time: value.auth_time }),
  };
}

export function parseFriendLibraryToken(value: unknown): FriendLibraryTokenPayload | null {
  if (!isRecord(value)) return null;
  if (
    value.typ !== "aurral-friend-library" ||
    !isNonEmptyString(value.iss) ||
    !isNonEmptyString(value.aud, 64) ||
    !isNonEmptyString(value.sub, 128) ||
    !isNonEmptyString(value.grantId, 128) ||
    !isFiniteNumber(value.iat) ||
    !isFiniteNumber(value.exp)
  ) {
    return null;
  }
  return {
    typ: "aurral-friend-library",
    iss: value.iss,
    aud: value.aud,
    sub: value.sub,
    grantId: value.grantId,
    iat: value.iat,
    exp: value.exp,
  };
}

const encoder = new TextEncoder();

export const toBase64Url = (bytes: Uint8Array): string => base64url.encode(bytes);

export function fromBase64Url(value: string): Uint8Array<ArrayBuffer> | null {
  if (value === "") return new Uint8Array(0);
  if (!BASE64URL_PATTERN.test(value)) return null;
  try {
    return new Uint8Array(base64url.decode(value));
  } catch {
    return null;
  }
}

export async function sha256Base64Url(value: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", encoder.encode(value));
  return toBase64Url(new Uint8Array(digest));
}

async function computeKid(x: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", encoder.encode(x));
  return Array.from(new Uint8Array(digest).slice(0, 8), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
}

export async function parseEd25519PrivateJwk(
  raw: string,
): Promise<{ privateJwk: ConnectPrivateJwk; publicJwk: ConnectPublicJwk } | null> {
  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(raw);
  } catch {
    return null;
  }
  const parsed = parseConnectPrivateJwk(parsedJson);
  if (!parsed) return null;
  const kid = parsed.kid ?? (await computeKid(parsed.x));
  return {
    privateJwk: { ...parsed, kid },
    publicJwk: { kid, kty: "OKP", crv: "Ed25519", x: parsed.x },
  };
}

export async function generateEd25519KeyPair(): Promise<{
  privateJwk: ConnectPrivateJwk;
  publicJwk: ConnectPublicJwk;
}> {
  const pair = await generateKeyPair("EdDSA", { extractable: true });
  const parsed = parseConnectPrivateJwk(await exportJWK(pair.privateKey));
  if (!parsed) throw new Error("Failed to export Ed25519 key pair");
  const kid = await computeKid(parsed.x);
  return {
    privateJwk: { ...parsed, kid },
    publicJwk: { kid, kty: "OKP", crv: "Ed25519", x: parsed.x },
  };
}

export async function signConnectToken(
  privateJwkRaw: string | ConnectPrivateJwk,
  payload: object,
): Promise<string> {
  const key =
    typeof privateJwkRaw === "string"
      ? await parseEd25519PrivateJwk(privateJwkRaw)
      : (() => {
          const parsed = parseConnectPrivateJwk(privateJwkRaw);
          return parsed ? { privateJwk: parsed } : null;
        })();
  if (!key) throw new Error("Invalid Connect Ed25519 signing key");
  const kid = key.privateJwk.kid ?? (await computeKid(key.privateJwk.x));
  return new CompactSign(encoder.encode(JSON.stringify(payload)))
    .setProtectedHeader({ alg: "EdDSA", typ: "JWT", kid })
    .sign(key.privateJwk);
}

export async function verifyConnectToken<
  Payload extends { iss: string; aud: string; iat: number; exp: number },
>(
  token: string,
  keys: readonly ConnectPublicJwk[],
  parsePayload: (value: unknown) => Payload | null,
  options: { expectedIss?: string; expectedAud?: string; nowMs?: number } = {},
): Promise<Payload | null> {
  const nowMs = options.nowMs ?? Date.now();
  const verified = await jwtVerify(token, createLocalJWKSet({ keys: [...keys] }), {
    algorithms: ["EdDSA"],
    typ: "JWT",
    issuer: options.expectedIss || undefined,
    audience: options.expectedAud || undefined,
    clockTolerance: CLOCK_SKEW_SECONDS,
    currentDate: new Date(nowMs),
  }).catch(() => null);
  // jose picks the only key when a token names none, but every Connect token must name its key.
  if (!verified?.protectedHeader.kid) return null;
  const payload = parsePayload(verified.payload);
  if (!payload || payload.exp <= payload.iat) return null;
  // jose only rejects a future iat when a maximum token age is set.
  if (payload.iat > Math.floor(nowMs / 1000) + CLOCK_SKEW_SECONDS) return null;
  return payload;
}

const isCleanHttpOrigin = (url: URL) =>
  (url.protocol === "http:" || url.protocol === "https:") &&
  !url.username &&
  !url.password &&
  !url.search &&
  !url.hash &&
  (!url.pathname || url.pathname === "/") &&
  url.origin.length <= 128;

function parseLanHintOrigin(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 128) return null;
  try {
    const url = new URL(trimmed);
    return isCleanHttpOrigin(url) ? url.origin : null;
  } catch {
    return null;
  }
}

export function normalizeLanHints(hints: readonly string[]): string[] {
  const seen = new Set<string>();
  const normalized: string[] = [];
  for (const raw of hints) {
    const origin = parseLanHintOrigin(raw);
    if (!origin || seen.has(origin)) continue;
    seen.add(origin);
    normalized.push(origin);
    if (normalized.length >= 8) break;
  }
  return normalized;
}
