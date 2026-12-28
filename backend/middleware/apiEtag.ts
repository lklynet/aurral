import { createHash } from "node:crypto";
import { createMiddleware } from "hono/factory";
import { asBodyView } from "./bodyView.ts";

function isJsonContentType(contentType: string | null): boolean {
  if (!contentType) return false;
  const mime = contentType.split(";", 1)[0]?.trim().toLowerCase() ?? "";
  return mime === "application/json" || mime.endsWith("+json");
}

function stripWeakPrefix(tag: string): string {
  return tag.startsWith("W/") ? tag.slice(2) : tag;
}

function matchesIfNoneMatch(header: string, etag: string): boolean {
  const target = stripWeakPrefix(etag);
  for (const raw of header.split(",")) {
    const token = raw.trim();
    if (!token) continue;
    if (token === "*" || stripWeakPrefix(token) === target) return true;
  }
  return false;
}

function shouldComputeEtag(method: string, res: Response): boolean {
  if (method !== "GET" && method !== "HEAD") return false;
  if (res.status !== 200 || !res.body) return false;
  if (res.headers.has("ETag") || res.headers.has("Set-Cookie")) return false;
  if (!isJsonContentType(res.headers.get("Content-Type"))) return false;
  const cacheControl = res.headers.get("Cache-Control");
  return !(cacheControl && /\bno-store\b/i.test(cacheControl));
}

function buildNotModifiedHeaders(etag: string, source: Headers): Headers {
  const headers = new Headers();
  headers.set("ETag", etag);
  for (const name of ["Cache-Control", "Expires", "Vary"]) {
    const value = source.get(name);
    if (value) headers.set(name, value);
  }
  return headers;
}

const bufferedBodies = new WeakMap<Response, Buffer>();

export function takeBufferedResponseBody(res: Response): Buffer | undefined {
  const body = bufferedBodies.get(res);
  if (body) bufferedBodies.delete(res);
  return body;
}

export const apiEtag = createMiddleware(async (c, next) => {
  await next();

  const res = c.res;
  if (!shouldComputeEtag(c.req.method, res)) return;

  const body = Buffer.from(await res.arrayBuffer());
  const digest = createHash("sha256").update(body).digest("base64url").slice(0, 22);
  const etag = `W/"${digest}"`;

  const ifNoneMatch = c.req.header("If-None-Match");
  if (ifNoneMatch && matchesIfNoneMatch(ifNoneMatch, etag)) {
    const headers = buildNotModifiedHeaders(etag, res.headers);
    if (!headers.has("Cache-Control")) headers.set("Cache-Control", "private, no-cache");
    c.res = new Response(null, { status: 304, headers });
    return;
  }

  res.headers.set("ETag", etag);
  if (!res.headers.has("Cache-Control")) {
    res.headers.set("Cache-Control", "private, no-cache");
  }

  const nextRes = new Response(c.req.method === "HEAD" ? null : asBodyView(body), {
    status: res.status,
    statusText: res.statusText,
    headers: res.headers,
  });
  c.res = nextRes;
  if (c.req.method !== "HEAD") bufferedBodies.set(c.res, body);
});
