import fs from "node:fs";
import path from "node:path";
import { brotliCompressSync, constants, gzipSync } from "node:zlib";
import { Hono, type Context } from "hono";
import * as v from "valibot";
import type { AppEnv } from "../middleware/requestUser.ts";
import { sendFrom } from "../services/fileResponses.ts";
import { basePath } from "../config/basePath.ts";
import { sendViaNode } from "./shared/sendViaNode.ts";

const uncached = new Set(["/oauth.html", "/spotify-oauth-callback.js"]);
const notBuilt = "Frontend not built. Run 'pnpm run build' first.";

const CONTENT_TYPES: Record<string, string> = {
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".html": "text/html; charset=utf-8",
  ".svg": "image/svg+xml",
  ".json": "application/json; charset=utf-8",
  ".webmanifest": "application/manifest+json",
};
const ENCODINGS = [
  ["br", ".br"],
  ["gzip", ".gz"],
] as const;

const manifestSchema = v.record(
  v.string(),
  v.object({
    file: v.optional(v.string()),
    imports: v.optional(v.array(v.string())),
    css: v.optional(v.array(v.string())),
  }),
);
type ManifestEntry = v.InferOutput<typeof manifestSchema>[string];

type EncodedHtml = { raw: Buffer; br: Buffer; gz: Buffer };

const ROUTE_ENTRIES: [RegExp, string][] = [
  [/^\/$/, "src/pages/DiscoverPage.tsx"],
  [/^\/library\/playlists\/[^/]+$/, "src/pages/playlists/PlaylistDetailPage.tsx"],
  [/^\/library\/playlists\/?$/, "src/pages/playlists/PlaylistsPage.tsx"],
  [/^\/library(?:\/.*)?$/, "src/pages/LibraryPage.tsx"],
  [/^\/flows\/[^/]+$/, "src/pages/playlists/FlowDetailPage.tsx"],
  [/^\/flows\/?$/, "src/pages/playlists/FlowsPage.tsx"],
  [/^\/album\/[^/]+$/, "src/pages/album/AlbumPage.tsx"],
  [/^\/artist\/[^/]+$/, "src/pages/ArtistDetails/ArtistDetailsPage.tsx"],
  [/^\/search\/?$/, "src/pages/SearchResultsPage.tsx"],
];

const acceptedEncodings = (header = "") =>
  new Set(
    header
      .toLowerCase()
      .split(",")
      .map((part) => part.replace(/\s/g, ""))
      .filter((part) => !/;q=0(?:\.0*)?$/.test(part))
      .map((part) => part.split(";", 1).join("")),
  );

const encodeHtml = (html: string): EncodedHtml => {
  const raw = Buffer.from(html, "utf8");
  return {
    raw,
    br: brotliCompressSync(raw, { params: { [constants.BROTLI_PARAM_QUALITY]: 11 } }),
    gz: gzipSync(raw, { level: 9 }),
  };
};

const INDEX_KEY = "index.html";

function buildRouteHtmlCache(dist: string, prefix: string): Map<string, EncodedHtml> {
  const cache = new Map<string, EncodedHtml>();
  const indexPath = path.join(dist, "index.html");
  if (!fs.existsSync(indexPath)) return cache;

  let indexHtml: string;
  try {
    indexHtml = fs.readFileSync(indexPath, "utf8");
  } catch {
    return cache;
  }
  indexHtml = indexHtml.replace("<head>", `<head><base href="${prefix}/">`);
  cache.set(INDEX_KEY, encodeHtml(indexHtml));

  const manifestPath = path.join(dist, ".vite", "manifest.json");
  let manifest: Record<string, ManifestEntry>;
  try {
    manifest = v.parse(manifestSchema, JSON.parse(fs.readFileSync(manifestPath, "utf8")));
  } catch {
    return cache;
  }

  const baseMatch = /<script[^>]*type="module"[^>]*src="([^"]*?)assets\//.exec(indexHtml);
  const basePrefix = baseMatch?.[1] ?? "/";
  const alreadyLinked = new Set(
    [...indexHtml.matchAll(/<(?:script|link)[^>]+(?:src|href)="([^"]+)"/g)].flatMap((match) =>
      match[1] ? [match[1]] : [],
    ),
  );

  const collectAssets = (entryKey: string) => {
    const visited = new Set<string>();
    const js = new Set<string>();
    const css = new Set<string>();
    const walk = (key: string) => {
      if (visited.has(key)) return;
      visited.add(key);
      const entry = manifest[key];
      if (!entry) return;
      if (entry.file) {
        const href = `${basePrefix}${entry.file}`;
        if (!alreadyLinked.has(href)) js.add(href);
      }
      for (const stylesheet of entry.css ?? []) {
        const href = `${basePrefix}${stylesheet}`;
        if (!alreadyLinked.has(href)) css.add(href);
      }
      for (const imp of entry.imports ?? []) walk(imp);
    };
    walk(entryKey);
    return { js: [...js], css: [...css] };
  };

  for (const [, entryKey] of ROUTE_ENTRIES) {
    if (cache.has(entryKey) || !manifest[entryKey]) continue;
    const { js, css } = collectAssets(entryKey);
    if (!js.length && !css.length) continue;
    const tags = [
      ...js.map((href) => `    <link rel="modulepreload" crossorigin href="${href}">`),
      ...css.map((href) => `    <link rel="stylesheet" crossorigin href="${href}">`),
    ].join("\n");
    const html = indexHtml.replace("</head>", `${tags}\n  </head>`);
    cache.set(entryKey, encodeHtml(html));
  }
  return cache;
}

export function serveFrontend(dist: string, prefix = basePath) {
  const built = fs.existsSync(dist);
  const precompressed = new Set(
    built
      ? fs
          .readdirSync(dist, { recursive: true, encoding: "utf8" })
          .filter((file) => file.endsWith(".br") || file.endsWith(".gz"))
          .map((file) => `/${file.split(path.sep).join("/")}`)
      : [],
  );
  const routeHtmlCache = built ? buildRouteHtmlCache(dist, prefix) : new Map<string, EncodedHtml>();

  const send = (c: Context<AppEnv>, pathname: string, options: Parameters<typeof sendFrom>[4]) => {
    const contentType = CONTENT_TYPES[path.extname(pathname)];
    if (!contentType) return sendViaNode(c, sendFrom, dist, pathname, options);
    c.header("Vary", "Accept-Encoding");
    const accepted = acceptedEncodings(c.req.header("Accept-Encoding"));
    const match = ENCODINGS.find(
      ([name, suffix]) => accepted.has(name) && precompressed.has(pathname + suffix),
    );
    if (!match) return sendViaNode(c, sendFrom, dist, pathname, options);
    c.header("Content-Encoding", match[0]);
    return sendViaNode(c, sendFrom, dist, pathname + match[1], { ...options, contentType });
  };

  const sendHtml = (c: Context<AppEnv>, entry: EncodedHtml) => {
    c.header("Content-Type", "text/html; charset=utf-8");
    c.header("Vary", "Accept-Encoding");
    const accepted = acceptedEncodings(c.req.header("Accept-Encoding"));
    if (accepted.has("br")) {
      c.header("Content-Encoding", "br");
      return c.body(new Uint8Array(entry.br), 200);
    }
    if (accepted.has("gzip")) {
      c.header("Content-Encoding", "gzip");
      return c.body(new Uint8Array(entry.gz), 200);
    }
    return c.body(new Uint8Array(entry.raw), 200);
  };

  const sendRouteHtml = (c: Context<AppEnv>, pathname: string) => {
    const matched = ROUTE_ENTRIES.find(([pattern]) => pattern.test(pathname));
    const entry = routeHtmlCache.get(matched?.[1] ?? "") ?? routeHtmlCache.get(INDEX_KEY);
    return entry ? sendHtml(c, entry) : null;
  };

  return new Hono<AppEnv>().get("*", async (c, next) => {
    const { pathname } = new URL(c.req.url);
    if (pathname.startsWith("/api")) return next();
    if (!built) return c.text(notBuilt, 503);
    if (uncached.has(pathname)) c.header("Cache-Control", "no-store");
    const caching = pathname.startsWith("/assets/") ? { maxAge: "1y", immutable: true } : {};
    const asset =
      pathname === "/index.html"
        ? null
        : await send(c, pathname, { dotfiles: "ignore", index: false, ...caching });
    return asset ?? sendRouteHtml(c, pathname) ?? c.text(notBuilt, 503);
  });
}

export default serveFrontend(path.join(import.meta.dirname, "..", "..", "frontend", "dist"));
