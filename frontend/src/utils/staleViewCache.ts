import { getBrowserStorage } from "./browserCapabilities.ts";
import { serverScoped } from "./server.ts";
import { isRecord } from "../../../lib/isRecord.ts";

const VIEW_CACHE_PREFIX = "aurral:view:v1:";
const MAX_CACHE_CHARS = 240_000;
let staleViewGeneration = 0;

const viewKey = (name: string) => serverScoped(`${VIEW_CACHE_PREFIX}${name}`);

export function getStaleViewGeneration(): number {
  return staleViewGeneration;
}

export function readStaleView<T>(name: string, guard: (value: unknown) => value is T): T | null {
  const storage = getBrowserStorage("local");
  if (!storage) return null;
  try {
    const raw = storage.getItem(viewKey(name));
    if (!raw) return null;
    const parsed: unknown = JSON.parse(raw);
    if (!isRecord(parsed) || !("data" in parsed)) return null;
    return guard(parsed.data) ? parsed.data : null;
  } catch {
    return null;
  }
}

export function writeStaleView(name: string, data: unknown): void {
  const storage = getBrowserStorage("local");
  if (!storage) return;
  try {
    const encoded = JSON.stringify({ data });
    if (encoded.length > MAX_CACHE_CHARS) return;
    storage.setItem(viewKey(name), encoded);
  } catch {}
}

export function clearStaleViews(): void {
  staleViewGeneration += 1;
  const storage = getBrowserStorage("local");
  if (!storage) return;
  try {
    const viewPrefix = serverScoped(VIEW_CACHE_PREFIX);
    const toRemove: string[] = [];
    for (let i = 0; i < storage.length; i += 1) {
      const key = storage.key(i);
      if (key?.startsWith(viewPrefix)) toRemove.push(key);
    }
    for (const key of toRemove) storage.removeItem(key);
  } catch {}
}
