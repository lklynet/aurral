import app from "../package.json" with { type: "json" };
import { resolveGuestLocation } from "./location.ts";
import { previewSearch } from "./preview.ts";
import { headersForHost } from "../lib/deezer.ts";
import { UUID_REGEX } from "../lib/uuid.ts";
import { chartSource, storeChartResponse } from "./charts.ts";

export type CatalogLimit = { limit(options: { key: string }): Promise<{ success: boolean }> };

const base = "https://data.aurral.org/v1/";
const community = "https://aurral.org/v1/playlists";

function labelQuery(params: URLSearchParams) {
  const offset = Number(params.get("offset"));
  if (!Number.isSafeInteger(offset) || offset < 0 || offset > 100000) return null;
  const sort = params.get("sort") ?? "";
  const type = params.get("type") ?? "";
  const query = new URLSearchParams({ limit: "100", offset: String(offset) });
  if (["dateDesc", "dateAsc", "titleAsc", "popular"].includes(sort)) query.set("sort", sort);
  if (["Album", "EP", "Single"].includes(type)) query.set("type", type);
  return query;
}

function detailSource(path: string, params: URLSearchParams) {
  const [kind, id, extra] = path.split("/");
  if (!id || extra !== undefined || !UUID_REGEX.test(id)) return null;
  if (kind === "community") return community + "/" + id;
  if (kind === "album" || kind === "artist") return base + path;
  if (kind !== "label") return null;
  const query = labelQuery(params);
  return query ? base + path + "?" + query : null;
}

function playlistSource(path: string, params: URLSearchParams) {
  const version = params.get("v") ?? "";
  if (!/^[0-2][0-9a-f]{16}$/.test(version) || !path.endsWith("/" + version[0])) return null;
  return base + path + "?v=" + version;
}

function chartIds(params: URLSearchParams) {
  const keys = (params.get("keys") ?? "").split(",");
  if (keys.length > 50 || keys.some((key) => !/^apple-(?:album|artist):\d{1,18}$/.test(key)))
    return null;
  return base + "ids?" + new URLSearchParams({ keys: [...new Set(keys)].sort().join(",") });
}

function showsSource(params: URLSearchParams) {
  const artist = params.get("artist");
  const lat = params.get("lat");
  const lon = params.get("lon");
  if (artist !== null)
    return UUID_REGEX.test(artist) && lat === null && lon === null
      ? base + "shows?artist=" + artist
      : null;
  if (!lat || !lon || !/^-?\d{1,2}$/.test(lat) || !/^-?\d{1,3}$/.test(lon)) return null;
  if (Math.abs(Number(lat)) > 90 || Math.abs(Number(lon)) > 180) return null;
  return base + "shows?lat=" + Number(lat) + "&lon=" + Number(lon);
}

function searchSource(params: URLSearchParams) {
  const q = params.get("q")?.trim().replace(/\s+/g, " ").toLowerCase();
  if (!q || q.length > 160) return null;
  return base + "search?" + new URLSearchParams({ q, limit: "50" });
}

function catalogSource({ pathname, searchParams }: URL) {
  const path = pathname.slice("/catalog/".length);
  if (path.length > 180) return null;
  if (path === "community") return community;
  if (path === "preview") return previewSearch(searchParams);
  if (path.startsWith("charts/")) return chartSource(path);
  if (path === "shows") return showsSource(searchParams);
  if (path === "chart-ids") return chartIds(searchParams);
  if (path === "search") return searchSource(searchParams);
  if (/^(?:playlists|editorial|fresh-releases)$/.test(path)) return base + path;
  if (/^genre\/[a-z0-9]+(?:-[a-z0-9]+)*$/.test(path)) return base + path;
  if (/^(?:editorial|playlist)-artists\/[0-9a-f]{2}$/.test(path)) return base + path;
  if (/^(?:playlists|editorial)\/[a-z0-9]+(?:-[a-z0-9]+)*\/[0-2]$/.test(path))
    return playlistSource(path, searchParams);
  return detailSource(path, searchParams);
}

function unavailable(status?: number) {
  return new Response(null, { status: status === 404 || status === 429 ? status : 502 });
}

async function fetchPublic(url: string, preview = false) {
  const init = {
    headers: headersForHost(new URL(url).hostname, {
      Accept: "application/json",
      "User-Agent": `Aurral/${app.version}`,
    }),
    signal: AbortSignal.timeout(preview ? 4500 : 10000),
    redirect: "manual" as const,
    cf: preview
      ? { cacheEverything: false, cacheTtl: 0 }
      : { cacheEverything: true, cacheTtlByStatus: { "200-299": 600, "404": 60, "500-599": 0 } },
  };
  return fetch(url, init).catch(() => null);
}

const pausedUntil = new Map<string, number>();

async function previewResponse(source: NonNullable<ReturnType<typeof previewSearch>>) {
  if ((pausedUntil.get(source.provider) ?? 0) > Date.now()) return unavailable(429);
  const response = await fetchPublic(source.url, true);
  if (!response) return unavailable();
  const data: unknown = response.ok ? await response.json().catch(() => null) : null;
  if (response.status === 429 || source.quotaExceeded?.(data)) {
    pausedUntil.set(source.provider, Date.now() + 60_000);
    return unavailable(429);
  }
  if (!response.ok) return unavailable(response.status);
  const clip = source.match(data);
  if (!clip) return unavailable(404);
  return new Response(null, {
    status: 302,
    headers: { Location: clip, "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" },
  });
}

async function chartResponse(source: NonNullable<ReturnType<typeof chartSource>>) {
  const response = await fetchPublic(source.url);
  if (response?.status !== 403) return catalogResponse(response);
  const store = await fetchPublic(source.storeChart);
  if (!store?.ok) return unavailable(store?.status);
  return catalogResponse(storeChartResponse(await store.json().catch(() => null)));
}

function catalogResponse(response: Response | null) {
  if (!response?.ok) return unavailable(response?.status);
  if (!response.headers.get("Content-Type")?.includes("application/json")) return unavailable();
  return new Response(response.body, {
    headers: {
      "Content-Type": "application/json",
      "X-Content-Type-Options": "nosniff",
      "Cache-Control": "public, max-age=300, stale-while-revalidate=300",
    },
  });
}

export async function serveCatalog(request: Request, limiter: CatalogLimit) {
  const url = new URL(request.url);
  const isLocation = url.pathname === "/catalog/location";
  const method = isLocation ? "POST" : "GET";
  if (request.method !== method)
    return new Response(null, { status: 405, headers: { Allow: method } });
  const source = catalogSource(url);
  if (!source && !isLocation) return unavailable(404);
  const { success } = await limiter.limit({
    key: request.headers.get("CF-Connecting-IP") ?? "unknown",
  });
  if (!success) return new Response(null, { status: 429, headers: { "Retry-After": "60" } });
  if (!source) return resolveGuestLocation(request);
  if (typeof source === "string") return catalogResponse(await fetchPublic(source));
  if ("match" in source) return previewResponse(source);
  return chartResponse(source);
}
