import type { Context } from "hono";
import ipaddr from "ipaddr.js";
import type { AppEnv } from "./requestUser.ts";

const clientKeyCache = new Map<string, string>();

function clientKey(ip: string) {
  const cached = clientKeyCache.get(ip);
  if (cached !== undefined) return cached;
  let key = ip;
  if (ipaddr.isValid(ip)) {
    const address = ipaddr.process(ip);
    key =
      address.kind() === "ipv6" ? address.toByteArray().slice(0, 7).join(".") : address.toString();
  }
  if (clientKeyCache.size >= 512) clientKeyCache.clear();
  clientKeyCache.set(ip, key);
  return key;
}

// Local network bypass signs every device on the LAN in as the one admin, and the admin API key and plugin admin keys carry ids below 1, so none of them names an account.
function signedInAccount(c: Context<AppEnv>) {
  if (c.get("localBypass")) return undefined;
  const id = c.get("user")?.id;
  return id !== undefined && id > 0 ? id : undefined;
}

export function rateLimit({
  windowMs,
  limit,
  skipSuccessfulRequests = false,
  scope = "client",
  onLimit,
}: {
  windowMs: number;
  limit: number;
  skipSuccessfulRequests?: boolean;
  scope?: "client" | "anonymous" | "account";
  onLimit?: (c: Context<AppEnv>) => void;
}) {
  const windows = new Map<string, { hits: number; resetAt: number; reported: boolean }>();
  setInterval(() => {
    const now = Date.now();
    for (const [key, window] of windows) if (window.resetAt <= now) windows.delete(key);
  }, windowMs).unref();

  const mayRefund = skipSuccessfulRequests || scope === "anonymous";

  return (c: Context<AppEnv>, next: () => Promise<void>) => {
    const account = scope === "account" ? signedInAccount(c) : undefined;
    if (scope === "account" && account === undefined) return next();
    const now = Date.now();
    const key = account === undefined ? clientKey(c.get("clientIp") || "") : String(account);
    let window = windows.get(key);
    if (!window || window.resetAt <= now) {
      window = { hits: 0, resetAt: now + windowMs, reported: false };
      windows.set(key, window);
    }
    window.hits += 1;
    if (window.hits > limit) {
      if (!window.reported) onLimit?.(c);
      window.reported = true;
      c.header("Retry-After", String(Math.ceil((window.resetAt - now) / 1000)));
      return Promise.resolve(c.text("Too many requests, please try again later.", 429));
    }
    if (!mayRefund) return next();
    return next().then(() => {
      const refund =
        (skipSuccessfulRequests && c.res.status < 400) ||
        (scope === "anonymous" && signedInAccount(c) !== undefined);
      if (refund) window.hits -= 1;
    });
  };
}

const requestLimit = { windowMs: 15 * 60 * 1000, limit: 5000 };
export const anonymousRequestLimit = rateLimit({ ...requestLimit, scope: "anonymous" });
export const accountRequestLimit = rateLimit({ ...requestLimit, scope: "account" });
