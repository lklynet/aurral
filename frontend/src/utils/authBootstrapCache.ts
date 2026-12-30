import type { BootstrapPayload } from "./appHealth.ts";
import { getBrowserStorage } from "./browserCapabilities.ts";
import { serverScoped } from "./server.ts";
import { isRecord } from "../../../lib/isRecord.ts";

const BOOTSTRAP_CACHE_KEY = "aurral:bootstrap:v1";

const storageKey = () => serverScoped(BOOTSTRAP_CACHE_KEY);

const isBootstrapUser = (value: unknown): value is NonNullable<BootstrapPayload["user"]> =>
  isRecord(value) &&
  typeof value.role === "string" &&
  isRecord(value.permissions) &&
  (value.id === undefined || typeof value.id === "number") &&
  (value.username === undefined || typeof value.username === "string");

const isCachedBootstrap = (value: unknown): value is BootstrapPayload =>
  isRecord(value) &&
  value.status === "ok" &&
  typeof value.authRequired === "boolean" &&
  typeof value.onboardingRequired === "boolean" &&
  typeof value.proxyAuthEnabled === "boolean" &&
  typeof value.dateTimeFormat === "string" &&
  isRecord(value.api) &&
  Array.isArray(value.api.features) &&
  (value.user === undefined || isBootstrapUser(value.user));

export function readCachedBootstrap(hasToken: boolean): BootstrapPayload | null {
  const storage = getBrowserStorage("local");
  if (!storage) return null;
  try {
    const raw = storage.getItem(storageKey());
    if (!raw) return null;
    const parsed: unknown = JSON.parse(raw);
    if (!isCachedBootstrap(parsed)) return null;
    if (parsed.proxyAuthEnabled || parsed.onboardingRequired) return null;
    if (parsed.authRequired && (!hasToken || !parsed.user)) return null;
    return parsed;
  } catch {
    return null;
  }
}

export function writeCachedBootstrap(payload: BootstrapPayload): void {
  const storage = getBrowserStorage("local");
  if (!storage) return;
  if (
    payload.status !== "ok" ||
    payload.proxyAuthEnabled ||
    payload.onboardingRequired ||
    (payload.authRequired && !payload.user)
  ) {
    clearCachedBootstrap();
    return;
  }
  const { token: _omittedToken, ...sanitized } = payload;
  try {
    storage.setItem(storageKey(), JSON.stringify(sanitized));
  } catch {}
}

export function clearCachedBootstrap(): void {
  try {
    getBrowserStorage("local")?.removeItem(storageKey());
  } catch {}
}
