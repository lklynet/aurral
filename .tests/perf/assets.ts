import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { bundleName } from "../../scripts/perf-report.mts";

const routes = {
  discover: "/",
  library: "/library/albums",
  playlists: "/library/playlists",
  playlist: "/library/playlists/perf",
  flows: "/flows",
  flow: "/flows/perf",
  album: "/album/perf",
  artist: "/artist/perf",
  search: "/search",
};

const totalName = "all JS and CSS, gzip";
const routeName = (name: string) => `${name} JS and CSS, gzip`;
export const assetNames = [bundleName, totalName, ...Object.keys(routes).map(routeName)];
const gzipBytes = (contents: Buffer | string) => gzipSync(contents, { level: 9 }).length;

export function pageBytes(html: string, assets: Map<string, number>) {
  const paths = new Set<string>();
  for (const [tag] of html.matchAll(/<(?:script|link)\b[^>]*>/gi)) {
    if (tag.startsWith("<link") && !/\brel=["'](?:modulepreload|stylesheet)["']/.test(tag))
      continue;
    const url = /\b(?:src|href)=["']([^"']+)["']/.exec(tag)?.[1];
    if (!url) continue;
    const { origin, pathname } = new URL(url, "http://local");
    if (origin === "http://local") paths.add(pathname);
  }
  if (!paths.size) throw new Error("No scripts or stylesheets found in frontend HTML");
  let total = gzipBytes(html);
  for (const path of paths) {
    const bytes = assets.get(path);
    if (!bytes) throw new Error(`Missing frontend asset ${path}`);
    total += bytes;
  }
  return total;
}

// The server injects different preload tags per route. Count the assets it
// actually linked, then count all chunks once to include other lazy imports.
export async function measureAssets(baseUrl: string, dist: string) {
  const index = join(dist, "index.html");
  if (!existsSync(index)) return null;
  const files = new Map<string, number>();
  for (const file of readdirSync(dist, { recursive: true, encoding: "utf8" })) {
    if (/\.(js|css)$/.test(file)) {
      files.set(`/${file.replaceAll("\\", "/")}`, gzipBytes(readFileSync(join(dist, file))));
    }
  }
  const sizes: Record<string, number> = {
    [bundleName]: pageBytes(readFileSync(index, "utf8"), files),
    [totalName]: [...files.values()].reduce((sum, bytes) => sum + bytes, 0),
  };
  for (const [name, path] of Object.entries(routes)) {
    const response = await fetch(baseUrl + path);
    if (!response.ok || !response.headers.get("content-type")?.startsWith("text/html")) {
      throw new Error(`Could not load ${path} from the frontend build`);
    }
    sizes[routeName(name)] = pageBytes(await response.text(), files);
  }
  return sizes;
}
