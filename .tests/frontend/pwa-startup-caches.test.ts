import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "vite-plus/test";
import type { BootstrapPayload } from "../../frontend/src/utils/appHealth.ts";
import {
  clearCachedBootstrap,
  readCachedBootstrap,
  writeCachedBootstrap,
} from "../../frontend/src/utils/authBootstrapCache.ts";
import {
  clearStaleViews,
  getStaleViewGeneration,
  readStaleView,
  writeStaleView,
} from "../../frontend/src/utils/staleViewCache.ts";

class MemoryStorage implements Storage {
  private readonly map = new Map<string, string>();

  get length() {
    return this.map.size;
  }

  clear() {
    this.map.clear();
  }

  getItem(key: string) {
    return this.map.get(key) ?? null;
  }

  key(index: number) {
    return Array.from(this.map.keys())[index] ?? null;
  }

  removeItem(key: string) {
    this.map.delete(key);
  }

  setItem(key: string, value: string) {
    this.map.set(key, value);
  }
}

const originalLocalStorage = Object.getOwnPropertyDescriptor(globalThis, "localStorage");

function installLocalStorage(localStorage: Storage) {
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    value: localStorage,
  });
}

function makeBootstrap(overrides: Partial<BootstrapPayload> = {}): BootstrapPayload {
  return {
    status: "ok",
    authRequired: true,
    onboardingRequired: false,
    proxyAuthEnabled: false,
    dateTimeFormat: "us",
    rootFolderConfigured: true,
    api: { version: 1, features: ["fullPreviews"] },
    user: {
      id: 1,
      username: "lee",
      role: "admin",
      permissions: {
        accessPlaylists: true,
        accessFlows: true,
      },
    },
    ...overrides,
  } as BootstrapPayload;
}

let storage: MemoryStorage;

beforeEach(() => {
  storage = new MemoryStorage();
  installLocalStorage(storage);
});

afterEach(() => {
  if (originalLocalStorage) {
    Object.defineProperty(globalThis, "localStorage", originalLocalStorage);
  } else {
    Reflect.deleteProperty(globalThis, "localStorage");
  }
});

test("authBootstrapCache persists sanitized bootstrap without tokens and enforces auth gates", () => {
  writeCachedBootstrap(makeBootstrap({ token: "secret-token-value" }));

  const storedValues = Array.from({ length: storage.length }, (_, i) =>
    storage.getItem(storage.key(i) ?? ""),
  ).join("\n");
  assert.equal(storedValues.includes("secret-token-value"), false);

  assert.equal(readCachedBootstrap(false), null);
  const restored = readCachedBootstrap(true);
  assert.equal(restored?.user?.username, "lee");
  assert.equal(restored?.token, undefined);

  clearCachedBootstrap();
  assert.equal(readCachedBootstrap(true), null);
});

test("authBootstrapCache refuses proxy-auth, onboarding, and unauthenticated bootstrap states", () => {
  writeCachedBootstrap(makeBootstrap());
  assert.ok(readCachedBootstrap(true));

  writeCachedBootstrap(makeBootstrap({ proxyAuthEnabled: true }));
  assert.equal(readCachedBootstrap(true), null);

  writeCachedBootstrap(makeBootstrap({ onboardingRequired: true }));
  assert.equal(readCachedBootstrap(true), null);

  writeCachedBootstrap(makeBootstrap({ authRequired: true, user: undefined }));
  assert.equal(readCachedBootstrap(true), null);

  writeCachedBootstrap(makeBootstrap({ authRequired: false, user: undefined }));
  assert.equal(readCachedBootstrap(false)?.authRequired, false);
});

test("staleViewCache validates data, skips oversized payloads, and clears only view keys", () => {
  const isEntry = (v: unknown): v is { items: string[] } =>
    Boolean(v && typeof v === "object" && "items" in v && Array.isArray(v.items));

  storage.setItem("unrelated_key", "keep");
  writeStaleView("discover:test", { items: ["a", "b"] });
  assert.deepEqual(readStaleView("discover:test", isEntry), { items: ["a", "b"] });
  assert.equal(
    readStaleView("discover:test", (v): v is { count: number } => typeof v === "number"),
    null,
  );

  writeStaleView("discover:oversized", { items: ["x".repeat(250_000)] });
  assert.equal(readStaleView("discover:oversized", isEntry), null);

  const generationBeforeClear = getStaleViewGeneration();
  clearStaleViews();
  assert.equal(getStaleViewGeneration(), generationBeforeClear + 1);
  assert.equal(readStaleView("discover:test", isEntry), null);
  assert.equal(storage.getItem("unrelated_key"), "keep");
});
