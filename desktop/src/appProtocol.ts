import { net, protocol } from "electron";
import fs from "node:fs/promises";
import path from "node:path";

export const APP_SCHEME = "aurral";
export const APP_URL = `${APP_SCHEME}://app/`;

const REMOTE_ORIGIN = "https://music.aurral.org";
const REMOTE_PATH = /^\/(?:assets\/[\w.-]+|r\/[\w.-]+\/(?:[\w-]+\/)*[\w.-]*)$/;
const CONTENT_SECURITY_POLICY = "script-src 'self'; object-src 'none'; base-uri 'none'";

const TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json",
  ".webmanifest": "application/manifest+json",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
  ".wasm": "application/wasm",
};

export const registerAppScheme = () =>
  protocol.registerSchemesAsPrivileged([
    {
      scheme: APP_SCHEME,
      privileges: {
        standard: true,
        secure: true,
        supportFetchAPI: true,
        corsEnabled: true,
        stream: true,
        codeCache: true,
      },
    },
  ]);

const fileIn = (root: string, pathname: string) => {
  const relative = pathname.endsWith("/") ? `${pathname}index.html` : pathname;
  const file = path.resolve(root, `.${relative}`);
  return file.startsWith(root + path.sep) ? file : null;
};

const respond = (body: Buffer, file: string) =>
  new Response(new Uint8Array(body), {
    headers: {
      "Content-Type": TYPES[path.extname(file)] ?? "application/octet-stream",
      "Content-Security-Policy": CONTENT_SECURITY_POLICY,
    },
  });

const read = async (root: string, pathname: string) => {
  const file = fileIn(root, pathname);
  if (!file) return null;
  const body = await fs.readFile(file).catch(() => null);
  return body ? respond(body, file) : null;
};

const fetchRemote = async (cacheRoot: string, pathname: string) => {
  const file = fileIn(cacheRoot, pathname);
  if (!file || !REMOTE_PATH.test(pathname)) return null;
  const response = await net.fetch(`${REMOTE_ORIGIN}${pathname}`).catch(() => null);
  if (!response?.ok) return null;
  const body = Buffer.from(await response.arrayBuffer());
  await fs.mkdir(path.dirname(file), { recursive: true });
  const temp = `${file}.${process.pid}.tmp`;
  await fs.writeFile(temp, body);
  await fs.rename(temp, file);
  return respond(body, file);
};

export const handleAppProtocol = ({ webRoot, cacheRoot }: { webRoot: string; cacheRoot: string }) =>
  protocol.handle(APP_SCHEME, async (request) => {
    const url = new URL(request.url);
    if (url.host !== "app") return new Response(null, { status: 404 });
    const pathname = decodeURIComponent(url.pathname);
    const local = await read(webRoot, pathname);
    if (local) return local;
    if (pathname.startsWith("/assets/") || pathname.startsWith("/r/")) {
      const cached = (await read(cacheRoot, pathname)) ?? (await fetchRemote(cacheRoot, pathname));
      return cached ?? new Response(null, { status: 404 });
    }
    return (await read(webRoot, "/index.html")) ?? new Response(null, { status: 404 });
  });
