import fs from "node:fs";
import path from "node:path";
import { brotliCompressSync, constants, gzipSync } from "node:zlib";
import { Hono, type Context } from "hono";
import * as v from "valibot";
import { isProxyAuthEnabled } from "../config/proxyAuth.ts";
import type { AppEnv } from "../middleware/requestUser.ts";
import { sendFrom } from "../services/fileResponses.ts";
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

function buildRouteHtmlCache(dist: string): Map<string, EncodedHtml> {
  const cache = new Map<string, EncodedHtml>();
  const indexPath = path.join(dist, "index.html");
  const manifestPath = path.join(dist, ".vite", "manifest.json");
  if (!fs.existsSync(indexPath) || !fs.existsSync(manifestPath)) return cache;

  let indexHtml: string;
  let manifest: Record<string, ManifestEntry>;
  try {
    indexHtml = fs.readFileSync(indexPath, "utf8");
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
    const raw = Buffer.from(html, "utf8");
    cache.set(entryKey, {
      raw,
      br: brotliCompressSync(raw, { params: { [constants.BROTLI_PARAM_QUALITY]: 11 } }),
      gz: gzipSync(raw, { level: 9 }),
    });
  }
  return cache;
}

export function serveFrontend(dist: string, options: { isProxyAuthEnabled?: () => boolean } = {}) {
  const proxyAuthActive = options.isProxyAuthEnabled ?? isProxyAuthEnabled;
  const built = fs.existsSync(dist);
  const precompressed = new Set(
    built
      ? fs
          .readdirSync(dist, { recursive: true, encoding: "utf8" })
          .filter((file) => file.endsWith(".br") || file.endsWith(".gz"))
          .map((file) => `/${file.split(path.sep).join("/")}`)
      : [],
  );
  const routeHtmlCache = built ? buildRouteHtmlCache(dist) : new Map<string, EncodedHtml>();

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

  const sendRouteHtml = (c: Context<AppEnv>, pathname: string) => {
    if (!routeHtmlCache.size) return null;
    const matched = ROUTE_ENTRIES.find(([pattern]) => pattern.test(pathname));
    const entry = matched ? routeHtmlCache.get(matched[1]) : undefined;
    if (!entry) return null;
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

  const app = new Hono<AppEnv>();
  // Relative, so it also works when Aurral is served under a path.
  app.get("/callback/spotify", (c) => c.redirect(`../oauth.html${new URL(c.req.url).search}`));
  return app.get("*", async (c, next) => {
    const { pathname } = new URL(c.req.url);
    if (pathname.startsWith("/api")) return next();
    if (!built) return c.text(notBuilt, 503);
    if (uncached.has(pathname)) c.header("Cache-Control", "no-store");
    const caching = pathname.startsWith("/assets/") ? { maxAge: "1y", immutable: true } : {};
    const asset = await send(c, pathname, { dotfiles: "ignore", index: false, ...caching });
    if (asset) return asset;
    if (proxyAuthActive()) {
      c.header("X-Aurral-Proxy-Auth", "1");
      c.header("Cache-Control", "no-store");
    } else {
      c.header("X-Aurral-Shell-Cache", "1");
    }
    return (
      sendRouteHtml(c, pathname) ?? (await send(c, "/index.html", {})) ?? c.text(notBuilt, 503)
    );
  });
}

export default serveFrontend(path.join(import.meta.dirname, "..", "..", "frontend", "dist"));
