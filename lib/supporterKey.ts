import { fromBase64Url, toBase64Url, type ConnectPrivateJwk } from "./connectTokens.ts";

export const SUPPORTER_PUBLIC_KEY = "MYzF8PBs0ftr-FQh52Yl8we1C3R-Scc1HX6pu1-yUU4";

const encoder = new TextEncoder();

export async function issueSupporterKey(issuer: ConnectPrivateJwk, orderId?: string) {
  const privateKey = await crypto.subtle.importKey("jwk", issuer, "Ed25519", false, ["sign"]);
  const bytes = orderId
    ? new Uint8Array(await crypto.subtle.digest("SHA-256", encoder.encode(orderId)), 0, 16)
    : crypto.getRandomValues(new Uint8Array(16));
  const id = "AURRAL-" + toBase64Url(bytes);
  const signature = await crypto.subtle.sign("Ed25519", privateKey, encoder.encode(id));
  return id + "." + toBase64Url(new Uint8Array(signature));
}

export async function verifySupporterKey(key: string, publicKey: string) {
  const match = /^(AURRAL-[A-Za-z0-9_-]{22})\.([A-Za-z0-9_-]{86})$/.exec(key);
  if (!match?.[1] || !match[2]) return false;
  const signature = fromBase64Url(match[2]);
  if (!signature || toBase64Url(signature) !== match[2]) return false;
  const issuer = await crypto.subtle.importKey(
    "jwk",
    { kty: "OKP", crv: "Ed25519", x: publicKey },
    "Ed25519",
    false,
    ["verify"],
  );
  return crypto.subtle.verify("Ed25519", issuer, signature, encoder.encode(match[1]));
}
