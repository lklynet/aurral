// DOM lib types mark optional/secure-context APIs (serviceWorker, caches,
// clipboard, crypto.subtle, vibrate, canShare, mediaSession, matchMedia,
// dispatchEvent, storage) as unconditionally present even though LAN HTTP
// origins, Safari/Firefox, and Node test runs omit them.
const browserEnv: Partial<typeof globalThis> = globalThis;

const browserNavigator = (): Partial<Navigator> | undefined => browserEnv.navigator;

export const getBrowserDocument = (): Document | null => browserEnv.document ?? null;

export const getBrowserStorage = (kind: "local" | "session"): Storage | null => {
  try {
    return (kind === "local" ? browserEnv.localStorage : browserEnv.sessionStorage) ?? null;
  } catch {
    return null;
  }
};

export const getServiceWorker = (): ServiceWorkerContainer | null =>
  browserNavigator()?.serviceWorker ?? null;

export const getBrowserCaches = (): CacheStorage | null => browserEnv.caches ?? null;

export const getClipboard = (): Clipboard | null => browserNavigator()?.clipboard ?? null;

export const getCryptoSubtle = (): SubtleCrypto | null => {
  const cryptoApi: Partial<Crypto> | undefined = browserEnv.crypto;
  return cryptoApi?.subtle ?? null;
};

export const getMediaSession = (): MediaSession | null => browserNavigator()?.mediaSession ?? null;

export const vibrateDevice = (pattern: VibratePattern) => {
  const nav = browserNavigator();
  if (typeof nav?.vibrate === "function") nav.vibrate(pattern);
};

export const canShareFiles = (files: File[]) => {
  const nav = browserNavigator();
  return typeof nav?.canShare === "function" && nav.canShare({ files });
};

export const shareFiles = (data: ShareData) =>
  navigator.share(data).catch((error) => {
    if (!(error instanceof Error && error.name === "AbortError")) throw error;
  });

// Only iOS and iPadOS browsers set `standalone`.
export const isIosHomeScreenApp = () => {
  const nav = browserNavigator();
  return nav !== undefined && "standalone" in nav && nav.standalone === true;
};

export const matchMediaQuery = (query: string): MediaQueryList | null =>
  typeof browserEnv.matchMedia === "function" ? browserEnv.matchMedia(query) : null;

export const dispatchWindowEvent = (event: Event) => {
  if (typeof browserEnv.dispatchEvent === "function") browserEnv.dispatchEvent(event);
};

export const addWindowEventListener = <K extends keyof WindowEventMap>(
  type: K,
  listener: (event: WindowEventMap[K]) => void,
) => {
  if (typeof browserEnv.addEventListener === "function") {
    browserEnv.addEventListener(type, listener);
  }
};

export const cancelBrowserAnimationFrame = (frame: number) => {
  if (typeof browserEnv.cancelAnimationFrame === "function") {
    browserEnv.cancelAnimationFrame(frame);
  }
};

export const getBrowserComputedStyle = (element: Element): CSSStyleDeclaration | null =>
  typeof browserEnv.getComputedStyle === "function" ? browserEnv.getComputedStyle(element) : null;

export const nowMs = () =>
  typeof browserEnv.performance?.now === "function" ? browserEnv.performance.now() : Date.now();
