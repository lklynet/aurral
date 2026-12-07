import crypto from "crypto";
import { isRecord } from "../../lib/isRecord.ts";

const PREFIX = "AURRAL_ENC:";
const ALGO = "aes-256-gcm";
const IV_LEN = 12;
const TAG_LEN = 16;

export function encryptWithKey(text: string | null | undefined, key: Buffer | null | undefined) {
  if (text == null || text === "") return text;
  if (!key || key.length !== 32) return text;
  const iv = crypto.randomBytes(IV_LEN);
  const cipher = crypto.createCipheriv(ALGO, key, iv, {
    authTagLength: TAG_LEN,
  });
  const enc = Buffer.concat([cipher.update(String(text), "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return PREFIX + Buffer.concat([iv, tag, enc]).toString("base64");
}

export function decryptWithKey(text: string | null | undefined, key: Buffer | null | undefined) {
  if (text == null || text === "") return text;
  if (typeof text !== "string" || !text.startsWith(PREFIX)) return text;
  if (!key || key.length !== 32) return text;
  try {
    const buf = Buffer.from(text.slice(PREFIX.length), "base64");
    if (buf.length < IV_LEN + TAG_LEN) return text;
    const iv = buf.subarray(0, IV_LEN);
    const tag = buf.subarray(IV_LEN, IV_LEN + TAG_LEN);
    const enc = buf.subarray(IV_LEN + TAG_LEN);
    const decipher = crypto.createDecipheriv(ALGO, key, iv, {
      authTagLength: TAG_LEN,
    });
    decipher.setAuthTag(tag);
    return decipher.update(enc) + decipher.final("utf8");
  } catch {
    return text;
  }
}

const SENSITIVE_PATHS = [
  ["general", "authPassword"],
  ["slskd", "apiKey"],
  ["slskd", "password"],
  ["prowlarr", "apiKey"],
  ["nzbget", "password"],
  ["tidarr", "apiKey"],
  ["qbittorrent", "password"],
  ["google", "clientSecret"],
];

function getAt(obj: object, path: string[]) {
  let cur: unknown = obj;
  for (const p of path) {
    if (!isRecord(cur)) return undefined;
    cur = cur[p];
  }
  return cur;
}

function setAt(obj: object, path: string[], value: unknown) {
  const last = path.at(-1);
  if (last === undefined || !isRecord(obj)) return;
  let cur: Record<string, unknown> = obj;
  for (const p of path.slice(0, -1)) {
    const next = cur[p];
    if (!isRecord(next)) {
      const created: Record<string, unknown> = {};
      cur[p] = created;
      cur = created;
    } else {
      cur = next;
    }
  }
  cur[last] = value;
}

function eachWebhookHeader(integrations: unknown, update: (value: string) => unknown) {
  if (!isRecord(integrations) || !Array.isArray(integrations.webhooks)) return;
  for (const webhook of integrations.webhooks) {
    if (!isRecord(webhook) || !Array.isArray(webhook.headers)) continue;
    for (const header of webhook.headers) {
      if (isRecord(header) && typeof header.value === "string") {
        header.value = update(header.value);
      }
    }
  }
}

export function decryptIntegrations<Integrations>(
  integrations: Integrations,
  key: Buffer,
): Integrations {
  if (!integrations || typeof integrations !== "object") return integrations;
  const out = structuredClone(integrations);
  for (const path of SENSITIVE_PATHS) {
    const v = getAt(out, path);
    if (v != null && typeof v === "string") setAt(out, path, decryptWithKey(v, key));
  }
  eachWebhookHeader(out, (value) => decryptWithKey(value, key));
  return out;
}

export function encryptIntegrations<Integrations>(
  integrations: Integrations,
  key: Buffer,
): Integrations {
  if (!integrations || typeof integrations !== "object") return integrations;
  const out = structuredClone(integrations);
  for (const path of SENSITIVE_PATHS) {
    const v = getAt(out, path);
    if (v != null && typeof v === "string") setAt(out, path, encryptWithKey(v, key));
  }
  eachWebhookHeader(out, (value) => encryptWithKey(value, key));
  return out;
}
