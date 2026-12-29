import { GUEST } from "./server.ts";
import { queryClient } from "../queryClient.ts";
import { guestArtworkQuery, isGuestArtwork } from "./guestArtwork.ts";
import { useEffect, useState } from "react";
import { isDeezerHost } from "../../../lib/deezer.ts";
import { isRecord } from "../../../lib/isRecord.ts";
import { useThemeDocument } from "../hooks/useThemeDocument.ts";
import { cacheImageLocally } from "./api/endpoints/images.ts";
import { normalizeMediaUrl } from "./normalizeMediaUrl.ts";
import { getStaleViewGeneration, readStaleView, writeStaleView } from "./staleViewCache.ts";
import { getThemeDocument } from "./theme.ts";
import { hexToOklch, oklchToHex, pickVividColor, type HexColor } from "./themeColor.ts";

export type ArtworkWash = NonNullable<ReturnType<typeof pickArtworkWash>>;
type ExtractedArtworkColors = {
  wash: ArtworkWash | null;
  accent: HexColor | null;
};
type StoredArtworkColorEntry = {
  light: HexColor;
  dark: HexColor;
  accent: HexColor | null;
};

const N = 64;
const ARTWORK_COLORS_CACHE_KEY = "artwork:colors";
const MAX_STORED_ARTWORK_COLORS = 120;
const HEX_COLOR_RE = /^#[\da-f]{6}$/i;
const colorsCache = new Map<string, Promise<ExtractedArtworkColors | null>>();
const localCopyCache = new Map<string, Promise<string>>();
const WASH_LIGHTNESS = { dark: [0.3, 0.52], light: [0.78, 0.9] } as const;
const NEUTRAL_CHROMA = 0.012;

let storedColorsMap: Map<string, StoredArtworkColorEntry> | null = null;
let storedColorsGeneration = -1;

const isHexColor = (value: unknown): value is HexColor =>
  typeof value === "string" && HEX_COLOR_RE.test(value);

const isStoredArtworkColorEntry = (value: unknown): value is StoredArtworkColorEntry =>
  isRecord(value) &&
  isHexColor(value.light) &&
  isHexColor(value.dark) &&
  (value.accent === null || isHexColor(value.accent));

const isStoredArtworkColorsRecord = (
  value: unknown,
): value is Record<string, StoredArtworkColorEntry> =>
  isRecord(value) && Object.values(value).every(isStoredArtworkColorEntry);

function artworkColorCacheKey(src: string | null | undefined): string {
  const normalized = normalizeMediaUrl(src);
  if (!normalized) return "";
  try {
    const base = typeof window !== "undefined" ? window.location.href : "http://aurral.local";
    const origin = typeof window !== "undefined" ? window.location.origin : "http://aurral.local";
    const url = new URL(normalized, base);
    url.searchParams.delete("token");
    return url.origin === origin ? url.pathname + url.search : url.href;
  } catch {
    return normalized;
  }
}

// Aurral's own artwork can change behind a URL without a version, so its saved color is only a
// first guess. Read those covers again once per visit.
const hasStableArtwork = (key: string) =>
  Boolean(key) && (!key.includes("/api/") || /[?&]v=/.test(key));

function getStoredColors(): Map<string, StoredArtworkColorEntry> {
  const generation = getStaleViewGeneration();
  if (storedColorsMap !== null && storedColorsGeneration === generation) {
    return storedColorsMap;
  }
  storedColorsGeneration = generation;
  const loaded = readStaleView(ARTWORK_COLORS_CACHE_KEY, isStoredArtworkColorsRecord);
  storedColorsMap = new Map(loaded ? Object.entries(loaded) : []);
  return storedColorsMap;
}

function writeStoredArtworkColor(key: string, entry: StoredArtworkColorEntry) {
  if (!key) return;
  const map = getStoredColors();
  if (map.has(key)) map.delete(key);
  map.set(key, entry);
  while (map.size > MAX_STORED_ARTWORK_COLORS) {
    const oldest = map.keys().next();
    if (oldest.done) break;
    map.delete(oldest.value);
  }
  writeStaleView(ARTWORK_COLORS_CACHE_KEY, Object.fromEntries(map));
}

export function peekArtworkWash(src: string | null | undefined): ArtworkWash | null {
  const key = artworkColorCacheKey(src);
  if (!key) return null;
  const entry = getStoredColors().get(key);
  return entry ? { light: entry.light, dark: entry.dark } : null;
}

export function peekArtworkAccent(src: string | null | undefined): HexColor | null {
  const key = artworkColorCacheKey(src);
  if (!key) return null;
  return getStoredColors().get(key)?.accent ?? null;
}

function averageHex(data: Uint8ClampedArray) {
  let r = 0,
    g = 0,
    b = 0,
    n = 0;
  for (let i = 0; i < data.length; i += 4) {
    if ((data[i + 3] ?? 0) < 128) continue;
    r += data[i] ?? 0;
    g += data[i + 1] ?? 0;
    b += data[i + 2] ?? 0;
    n++;
  }
  if (!n) return null;
  const h = (v: number) =>
    Math.round(v / n)
      .toString(16)
      .padStart(2, "0");
  return `#${h(r)}${h(g)}${h(b)}`;
}

function pickArtworkWash(data: Uint8ClampedArray, vivid = pickVividColor(data)) {
  const base = hexToOklch(vivid || averageHex(data));
  if (!base) return null;
  const chroma = vivid ? base.c : Math.min(base.c, NEUTRAL_CHROMA);
  const tone = ([min, max]: readonly [number, number]) =>
    oklchToHex({ l: Math.min(max, Math.max(min, base.l)), c: chroma, h: base.h });
  return { dark: tone(WASH_LIGHTNESS.dark), light: tone(WASH_LIGHTNESS.light) };
}

function evictOldestEntry<K, V>(cache: Map<K, V>, maxSize = 200) {
  if (cache.size < maxSize) return;
  const oldest = cache.keys().next();
  if (!oldest.done) cache.delete(oldest.value);
}

function sameOriginCopy(src: string) {
  const cached = localCopyCache.get(src);
  if (cached) return cached;
  evictOldestEntry(localCopyCache);
  const request = cacheImageLocally(src)
    .then((url) => {
      if (!url) throw new Error("No local image");
      return url;
    })
    .catch((error) => {
      localCopyCache.delete(src);
      throw error;
    });
  localCopyCache.set(src, request);
  return request;
}

function loadImage(src: string) {
  return new Promise<HTMLImageElement>((ok, err) => {
    const img = new Image();
    img.crossOrigin = "anonymous";
    img.onload = () => ok(img);
    img.onerror = err;
    img.src = src;
  });
}

export async function loadCanvasImage(src: string) {
  if (GUEST)
    return loadImage(
      isGuestArtwork(src) ? await queryClient.fetchQuery(guestArtworkQuery(src)) : src,
    );
  const url = new URL(src, window.location.href);
  if (isDeezerHost(url.hostname)) {
    return loadImage(await sameOriginCopy(src));
  }
  try {
    return await loadImage(src);
  } catch (error) {
    if (!/^https?:$/.test(url.protocol) || url.origin === window.location.origin) throw error;
    return loadImage(await sameOriginCopy(src));
  }
}

function readImagePixels(src: string) {
  return loadCanvasImage(normalizeMediaUrl(src)).then((img) => {
    const c = Object.assign(document.createElement("canvas"), { width: N, height: N });
    const ctx = c.getContext("2d");
    if (!ctx) return null;
    ctx.drawImage(img, 0, 0, N, N);
    return ctx.getImageData(0, 0, N, N).data;
  });
}

function extractArtworkColors(src: string): Promise<ExtractedArtworkColors | null> {
  const key = artworkColorCacheKey(src);
  const stored = getStoredColors().get(key);
  const saved = stored
    ? { wash: { light: stored.light, dark: stored.dark }, accent: stored.accent }
    : null;
  if (saved && hasStableArtwork(key)) return Promise.resolve(saved);
  const cacheKey = key || src;
  const cached = colorsCache.get(cacheKey);
  if (cached) return cached;
  evictOldestEntry(colorsCache);
  const request = readImagePixels(src)
    .then((data): ExtractedArtworkColors | null => {
      if (!data) return saved;
      const accent = pickVividColor(data);
      const wash = pickArtworkWash(data, accent);
      if (wash && key) {
        writeStoredArtworkColor(key, { light: wash.light, dark: wash.dark, accent });
      }
      return wash || accent ? { wash, accent } : null;
    })
    .catch(() => saved);
  colorsCache.set(cacheKey, request);
  void request.then((result) => {
    if (!result && colorsCache.get(cacheKey) === request) colorsCache.delete(cacheKey);
  });
  return request;
}

export function extractArtworkAccent(src: string | null | undefined) {
  if (!src) return Promise.resolve(null);
  return extractArtworkColors(src).then((colors) => colors?.accent ?? null);
}

export async function extractArtworkWash(src: string | null | undefined) {
  if (!src) return null;
  return (await extractArtworkColors(src))?.wash ?? null;
}

export function useArtworkWash(src: string | null | undefined) {
  const { matchArtwork: immersiveMode } = useThemeDocument();
  const artwork = immersiveMode && src ? src : null;
  const [shown, setShown] = useState(() => ({ artwork, wash: peekArtworkWash(artwork) }));
  if (shown.artwork !== artwork) {
    // Hold the last wash until the next one is ready so the color doesn't blink between songs.
    setShown({ artwork, wash: artwork ? (peekArtworkWash(artwork) ?? shown.wash) : null });
  }
  useEffect(() => {
    if (!artwork) return undefined;
    let dead = false;
    void extractArtworkWash(artwork).then((wash) => {
      if (dead) return;
      setShown((current) =>
        current.wash?.light === wash?.light && current.wash?.dark === wash?.dark
          ? current
          : { artwork, wash },
      );
    });
    return () => {
      dead = true;
    };
  }, [artwork]);
  return shown.wash;
}

export function tintCardElement(card: HTMLElement) {
  if (!getThemeDocument().matchArtwork) {
    card.style.removeProperty("--card-tint-surface");
    card.style.removeProperty("--card-tint-text");
    return;
  }
  const image = card.querySelector("img");
  if (!image?.naturalWidth) return;
  void extractArtworkWash(image.currentSrc).then((wash) => {
    if (!wash || !getThemeDocument().matchArtwork) return;
    card.style.setProperty(
      "--card-tint-surface",
      `color-mix(in oklch, light-dark(${wash.light}, ${wash.dark}) 35%, var(--aurral-surface-raised))`,
    );
    card.style.setProperty(
      "--card-tint-text",
      `color-mix(in oklch, light-dark(${wash.dark}, ${wash.light}) 65%, var(--aurral-text-muted))`,
    );
  });
}
