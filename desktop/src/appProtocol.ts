import { protocol } from "electron";
import fs from "node:fs/promises";
import path from "node:path";

const APP_SCHEME = "aurral";
export const APP_URL = `${APP_SCHEME}://app/`;

const CONTENT_SECURITY_POLICY =
  "script-src 'self' 'wasm-unsafe-eval'; object-src 'none'; base-uri 'none'";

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

export const handleAppProtocol = ({ webRoot }: { webRoot: string }) =>
  protocol.handle(APP_SCHEME, async (request) => {
    const url = new URL(request.url);
    if (url.host !== "app") return new Response(null, { status: 404 });
    const pathname = decodeURIComponent(url.pathname);
    const local = await read(webRoot, pathname);
    if (local) return local;
    if (pathname.startsWith("/assets/")) {
      return new Response(null, { status: 404 });
    }
    return (await read(webRoot, "/index.html")) ?? new Response(null, { status: 404 });
  });
