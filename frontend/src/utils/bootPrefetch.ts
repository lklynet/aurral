import { HOSTED } from "./server.ts";

type BootPrefetchBag = {
  bootstrap?: Promise<unknown> | null;
  bootstrapValue?: unknown;
  libraryHome?: Promise<unknown> | null;
  libraryHomeValue?: unknown;
  libraryHomeSource?: string;
};

const getBootBag = (): BootPrefetchBag | null => {
  if (HOSTED) return null;
  const candidate: unknown = Reflect.get(globalThis, "__AURRAL_BOOT__");
  return candidate && typeof candidate === "object" ? (candidate as BootPrefetchBag) : null;
};

export function peekBootBootstrap(): unknown {
  return getBootBag()?.bootstrapValue ?? null;
}

export function getBootBootstrapPromise(): Promise<unknown> | null {
  return getBootBag()?.bootstrap ?? null;
}

export function consumeBootBootstrap(): Promise<unknown> | null {
  const bag = getBootBag();
  if (!bag?.bootstrap) return null;
  const promise = bag.bootstrap;
  bag.bootstrap = null;
  return promise;
}

export function peekBootLibraryHome(source: string): unknown {
  const bag = getBootBag();
  if (!bag?.libraryHomeValue) return null;
  if ((bag.libraryHomeSource || "") !== (source || "")) return null;
  return bag.libraryHomeValue;
}

export function getBootLibraryHomePromise(source: string): Promise<unknown> | null {
  const bag = getBootBag();
  if (!bag?.libraryHome) return null;
  if ((bag.libraryHomeSource || "") !== (source || "")) return null;
  return bag.libraryHome;
}

export function clearBootBootstrap() {
  const bag = getBootBag();
  if (!bag) return;
  bag.bootstrap = null;
  bag.bootstrapValue = null;
}

export function clearBootLibraryHome() {
  const bag = getBootBag();
  if (!bag) return;
  bag.libraryHome = null;
  bag.libraryHomeValue = null;
}

export function consumeBootLibraryHome(source: string): Promise<unknown> | null {
  const bag = getBootBag();
  if (!bag?.libraryHome) return null;
  if ((bag.libraryHomeSource || "") !== (source || "")) return null;
  const promise = bag.libraryHome;
  bag.libraryHome = null;
  return promise;
}
