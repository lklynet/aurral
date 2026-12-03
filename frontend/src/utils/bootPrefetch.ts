import { HOSTED } from "./server.ts";

type BootBufferedResponse = {
  status: number;
  contentType: string;
  body: string;
};

type BootPrefetchBag = {
  bootstrap?: Promise<unknown> | null;
  bootstrapValue?: unknown;
  bootstrapInvalidated?: boolean;
  abortBootstrap?: (() => void) | null;
  libraryHome?: Promise<unknown> | null;
  libraryHomeValue?: unknown;
  libraryHomeSource?: string;
  libraryHomeInvalidated?: boolean;
  abortLibraryHome?: (() => void) | null;
  discoverHome?: Promise<unknown> | null;
  discoverHomeValue?: unknown;
  discoverHomeInvalidated?: boolean;
  abortDiscoverHome?: (() => void) | null;
  responses?: Record<string, Promise<BootBufferedResponse | null>>;
  responsesInvalidated?: boolean;
  responseAborts?: (() => void)[];
};

const getBootBag = (): BootPrefetchBag | null => {
  if (HOSTED) return null;
  const candidate: unknown = Reflect.get(globalThis, "__AURRAL_BOOT__");
  return candidate && typeof candidate === "object" ? (candidate as BootPrefetchBag) : null;
};

export function peekBootBootstrap(): unknown {
  const bag = getBootBag();
  if (!bag || bag.bootstrapInvalidated) return null;
  return bag.bootstrapValue ?? null;
}

export function getBootBootstrapPromise(): Promise<unknown> | null {
  const bag = getBootBag();
  if (!bag || bag.bootstrapInvalidated) return null;
  return bag.bootstrap ?? null;
}

export function consumeBootBootstrap(): Promise<unknown> | null {
  const bag = getBootBag();
  if (!bag?.bootstrap || bag.bootstrapInvalidated) return null;
  const promise = bag.bootstrap;
  bag.bootstrap = null;
  return promise.then((data) => (bag.bootstrapInvalidated ? null : data));
}

export function peekBootLibraryHome(source: string): unknown {
  const bag = getBootBag();
  if (!bag?.libraryHomeValue || bag.libraryHomeInvalidated) return null;
  if ((bag.libraryHomeSource || "") !== (source || "")) return null;
  return bag.libraryHomeValue;
}

export function getBootLibraryHomePromise(source: string): Promise<unknown> | null {
  const bag = getBootBag();
  if (!bag?.libraryHome || bag.libraryHomeInvalidated) return null;
  if ((bag.libraryHomeSource || "") !== (source || "")) return null;
  return bag.libraryHome;
}

export function clearBootBootstrap() {
  const bag = getBootBag();
  if (!bag) return;
  bag.bootstrapInvalidated = true;
  bag.bootstrap = null;
  bag.bootstrapValue = null;
  bag.abortBootstrap?.();
  bag.abortBootstrap = null;
}

export function clearBootLibraryHome() {
  const bag = getBootBag();
  if (!bag) return;
  bag.libraryHomeInvalidated = true;
  bag.libraryHome = null;
  bag.libraryHomeValue = null;
  bag.abortLibraryHome?.();
  bag.abortLibraryHome = null;
}

export function consumeBootLibraryHome(source: string): Promise<unknown> | null {
  const bag = getBootBag();
  if (!bag?.libraryHome || bag.libraryHomeInvalidated) return null;
  if ((bag.libraryHomeSource || "") !== (source || "")) return null;
  const promise = bag.libraryHome;
  bag.libraryHome = null;
  return promise.then((data) => (bag.libraryHomeInvalidated ? null : data));
}

export function peekBootDiscoverHome(): unknown {
  const bag = getBootBag();
  if (!bag?.discoverHomeValue || bag.discoverHomeInvalidated) return null;
  return bag.discoverHomeValue;
}

export function getBootDiscoverHomePromise(): Promise<unknown> | null {
  const bag = getBootBag();
  if (!bag?.discoverHome || bag.discoverHomeInvalidated) return null;
  return bag.discoverHome;
}

export function clearBootDiscoverHome() {
  const bag = getBootBag();
  if (!bag) return;
  bag.discoverHomeInvalidated = true;
  bag.discoverHome = null;
  bag.discoverHomeValue = null;
  bag.abortDiscoverHome?.();
  bag.abortDiscoverHome = null;
}

export function consumeBootDiscoverHome(): Promise<unknown> | null {
  const bag = getBootBag();
  if (!bag?.discoverHome || bag.discoverHomeInvalidated) return null;
  const promise = bag.discoverHome;
  bag.discoverHome = null;
  return promise.then((data) => (bag.discoverHomeInvalidated ? null : data));
}

const normalizeBootKey = (url: string) => {
  if (typeof window === "undefined") return url;
  try {
    const parsed = new URL(url, window.location.href);
    if (parsed.origin !== window.location.origin) return null;
    return parsed.pathname + parsed.search;
  } catch {
    return null;
  }
};

export function getBootResponsePromises(): Promise<unknown>[] {
  const bag = getBootBag();
  if (!bag?.responses || bag.responsesInvalidated) return [];
  return Object.values(bag.responses);
}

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
  const bag = getBootBag();
  if (!bag) return;
  bag.responsesInvalidated = true;
  bag.responses = {};
  const aborts = bag.responseAborts ?? [];
  bag.responseAborts = [];
  for (const abort of aborts) abort();
}
