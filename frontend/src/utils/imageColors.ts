import { GUEST } from "./server.ts";
import { queryClient } from "../queryClient.ts";
import { guestArtworkQuery, isGuestArtwork } from "./guestArtwork.ts";
import { useEffect, useState } from "react";
import { isDeezerHost } from "../../../lib/deezer.ts";
import { useThemeDocument } from "../hooks/useThemeDocument.ts";
import { cacheImageLocally } from "./api/endpoints/images.ts";
import { normalizeMediaUrl } from "./normalizeMediaUrl.ts";
import { getThemeDocument } from "./theme.ts";
import { hexToOklch, oklchToHex, pickVividColor, type HexColor } from "./themeColor.ts";

type ArtworkWash = NonNullable<ReturnType<typeof pickArtworkWash>>;

const N = 64;
const washCache = new Map<string, Promise<ArtworkWash | null>>();
const accentCache = new Map<string, Promise<HexColor | null>>();
const localCopyCache = new Map<string, Promise<string>>();
const WASH_LIGHTNESS = { dark: [0.3, 0.52], light: [0.78, 0.9] } as const;
const NEUTRAL_CHROMA = 0.012;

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

function pickArtworkWash(data: Uint8ClampedArray) {
  const vivid = pickVividColor(data);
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

export function extractArtworkAccent(src: string | null | undefined) {
  if (!src) return Promise.resolve(null);
  const cached = accentCache.get(src);
  if (cached) return cached;
  evictOldestEntry(accentCache);
  const request = readImagePixels(src)
    .then((data) => (data ? pickVividColor(data) : null))
    .catch(() => null);
  accentCache.set(src, request);
  return request;
}

export async function extractArtworkWash(src: string | null | undefined) {
  if (!src) return null;
  const cached = washCache.get(src);
  if (cached) return cached;
  evictOldestEntry(washCache);
  const request = readImagePixels(src)
    .then((data) => (data ? pickArtworkWash(data) : null))
    .catch(() => null);
  washCache.set(src, request);
  const result = await request;
  if (!result) washCache.delete(src);
  return result;
}

export function useArtworkWash(src: string | null | undefined) {
  const { matchArtwork: immersiveMode } = useThemeDocument();
  const artwork = immersiveMode ? src : null;
  const [wash, setWash] = useState<ArtworkWash | null>(null);
  if (!artwork && wash) setWash(null);
  useEffect(() => {
    if (!artwork) return undefined;
    let dead = false;
    extractArtworkWash(artwork).then((value) => !dead && setWash(value));
    return () => {
      dead = true;
    };
  }, [artwork]);
  return wash;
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
