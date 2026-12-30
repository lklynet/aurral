import type { InferResponseType } from "hono/client";
import { isRecord } from "../../../lib/isRecord.ts";
import type { healthClient } from "./api/clients/health.ts";
import type { libraryClient } from "./api/clients/library.ts";
import { activeServer, HOSTED } from "./server.ts";

type BootBootstrapPayload = InferResponseType<typeof healthClient.bootstrap.$get, 200>;
type BootLibraryHomePayload = InferResponseType<typeof libraryClient.home.$get, 200>;

type BootBufferedResponse = {
  status: number;
  contentType: string;
  body: string;
};

type BootPrefetchBag = {
  origin?: string;
  bootstrap?: Promise<BootBootstrapPayload | null> | null;
  bootstrapValue?: BootBootstrapPayload | null;
  bootstrapInvalidated?: boolean;
  abortBootstrap?: (() => void) | null;
  libraryHome?: Promise<BootLibraryHomePayload | null> | null;
  libraryHomeValue?: BootLibraryHomePayload | null;
  libraryHomeSource?: string;
  libraryHomeInvalidated?: boolean;
  abortLibraryHome?: (() => void) | null;
  responses?: Record<string, Promise<BootBufferedResponse | null>>;
  responsesInvalidated?: boolean;
  responseAborts?: (() => void)[];
};

declare global {
  var __AURRAL_BOOT__: BootPrefetchBag | undefined;
}

const getRawBootBag = (): BootPrefetchBag | null => {
  const candidate = globalThis.__AURRAL_BOOT__;
  return candidate && typeof candidate === "object" ? candidate : null;
};

const getBootBag = (): BootPrefetchBag | null => {
  const candidate = getRawBootBag();
  if (!candidate) return null;
  if (HOSTED) {
    if (!activeServer?.address || candidate.origin !== activeServer.address) return null;
  } else if (candidate.origin) {
    return null;
  }
  return candidate;
};

const isBootBootstrapPayload = (value: unknown): value is BootBootstrapPayload =>
  isRecord(value) &&
  value.status === "ok" &&
  typeof value.authRequired === "boolean" &&
  typeof value.onboardingRequired === "boolean" &&
  typeof value.proxyAuthEnabled === "boolean" &&
  typeof value.dateTimeFormat === "string" &&
  isRecord(value.api) &&
  Array.isArray(value.api.features);

export function seedBootBootstrap(origin: string, payload: unknown) {
  if (!isBootBootstrapPayload(payload)) return;
  const existing = getRawBootBag();
  const bag: BootPrefetchBag = existing && existing.origin === origin ? existing : { origin };
  bag.bootstrapInvalidated = false;
  bag.bootstrapValue = payload;
  bag.bootstrap = Promise.resolve(payload);
  globalThis.__AURRAL_BOOT__ = bag;
}

export function peekBootBootstrap(): BootBootstrapPayload | null {
  const bag = getBootBag();
  if (!bag || bag.bootstrapInvalidated) return null;
  return bag.bootstrapValue ?? null;
}

export function getBootBootstrapPromise(): Promise<BootBootstrapPayload | null> | null {
  const bag = getBootBag();
  if (!bag || bag.bootstrapInvalidated) return null;
  return bag.bootstrap ?? null;
}

export function consumeBootBootstrap(): Promise<BootBootstrapPayload | null> | null {
  const bag = getBootBag();
  if (!bag?.bootstrap || bag.bootstrapInvalidated) return null;
  const promise = bag.bootstrap;
  bag.bootstrap = null;
  return promise.then((data) => (bag.bootstrapInvalidated ? null : data));
}

export function peekBootLibraryHome(source: string): BootLibraryHomePayload | null {
  const bag = getBootBag();
  if (!bag?.libraryHomeValue || bag.libraryHomeInvalidated) return null;
  if ((bag.libraryHomeSource || "") !== (source || "")) return null;
  return bag.libraryHomeValue;
}

export function clearBootBootstrap() {
  const bag = getRawBootBag();
  if (!bag) return;
  bag.bootstrapInvalidated = true;
  bag.bootstrap = null;
  bag.bootstrapValue = null;
  bag.abortBootstrap?.();
  bag.abortBootstrap = null;
}

export function clearBootLibraryHome() {
  const bag = getRawBootBag();
  if (!bag) return;
  bag.libraryHomeInvalidated = true;
  bag.libraryHome = null;
  bag.libraryHomeValue = null;
  bag.abortLibraryHome?.();
  bag.abortLibraryHome = null;
}

export function consumeBootLibraryHome(
  source: string,
): Promise<BootLibraryHomePayload | null> | null {
  const bag = getBootBag();
  if (!bag?.libraryHome || bag.libraryHomeInvalidated) return null;
  if ((bag.libraryHomeSource || "") !== (source || "")) return null;
  const promise = bag.libraryHome;
  bag.libraryHome = null;
  return promise.then((data) => (bag.libraryHomeInvalidated ? null : data));
}

const resolveExpectedBootOrigin = (): string | null => {
  if (!HOSTED) return window.location.origin;
  if (!activeServer?.address) return null;
  return new URL(activeServer.address).origin;
};

const normalizeBootKey = (url: string) => {
  if (typeof window === "undefined") return url;
  try {
    const expectedOrigin = resolveExpectedBootOrigin();
    if (!expectedOrigin) return null;
    const parsed = new URL(url, window.location.href);
    if (parsed.origin !== expectedOrigin) return null;
    return parsed.pathname + parsed.search;
  } catch {
    return null;
  }
};

export function consumeBootResponse(url: string): Promise<Response | null> | null {
  const bag = getBootBag();
  if (!bag?.responses || bag.responsesInvalidated) return null;
  const key = normalizeBootKey(url);
  if (!key) return null;
  const pending = bag.responses[key];
  if (!pending) return null;
  delete bag.responses[key];
  return pending.then((buffered) => {
    if (!buffered || bag.responsesInvalidated) return null;
    return new Response(buffered.body, {
      status: buffered.status,
      headers: { "content-type": buffered.contentType },
    });
  });
}

export function clearBootResponses() {
  const bag = getRawBootBag();
  if (!bag) return;
  bag.responsesInvalidated = true;
  bag.responses = {};
  const aborts = bag.responseAborts ?? [];
  bag.responseAborts = [];
  for (const abort of aborts) abort();
}

export function clearAllBootPrefetch() {
  clearBootBootstrap();
  clearBootLibraryHome();
  clearBootResponses();
}
