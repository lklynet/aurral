import { promisify } from "node:util";
import { constants, deflate, gzip, zstdCompress } from "node:zlib";
import { createMiddleware } from "hono/factory";
import { takeBufferedResponseBody } from "./apiEtag.ts";

const asBodyView = (buf: Buffer): Uint8Array<ArrayBuffer> =>
  buf.buffer instanceof ArrayBuffer
    ? new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength)
    : new Uint8Array(buf);

const compressZstd = promisify(zstdCompress);
const compressGzip = promisify(gzip);
const compressDeflate = promisify(deflate);

const MIN_COMPRESS_BYTES = 1024;
const ZSTD_OPTIONS = { params: { [constants.ZSTD_c_compressionLevel]: 3 } };

type SupportedEncoding = "zstd" | "gzip" | "deflate";
const PREFERRED_ENCODINGS: readonly SupportedEncoding[] = ["zstd", "gzip", "deflate"];

const COMPRESSIBLE_TYPES = new Set([
  "application/json",
  "application/javascript",
  "text/javascript",
  "application/xml",
  "application/xhtml+xml",
  "image/svg+xml",
  "application/manifest+json",
  "application/problem+json",
]);

function isCompressibleContentType(contentType: string | null): boolean {
  if (!contentType) return false;
  const mime = contentType.split(";", 1)[0]?.trim().toLowerCase() ?? "";
  if (!mime || mime === "text/event-stream") return false;
  return (
    mime.startsWith("text/") ||
    COMPRESSIBLE_TYPES.has(mime) ||
    mime.endsWith("+json") ||
    mime.endsWith("+xml")
  );
}

function parseQuality(params: string[]): number {
  for (const param of params) {
    const [key, value] = param.trim().split("=");
    if (key?.trim() === "q" && value !== undefined) {
      const parsed = Number.parseFloat(value.trim());
      if (Number.isFinite(parsed)) return parsed;
    }
  }
  return 1;
}

function negotiateEncoding(acceptEncoding: string | undefined): SupportedEncoding | null {
  if (!acceptEncoding) return null;
  const qualities = new Map<string, number>();
  for (const part of acceptEncoding.split(",")) {
    const [rawName, ...params] = part.trim().toLowerCase().split(";");
    const name = rawName?.trim();
    if (name) qualities.set(name, parseQuality(params));
  }

  let best: SupportedEncoding | null = null;
  let bestQ = 0;
  for (const encoding of PREFERRED_ENCODINGS) {
    const q = qualities.get(encoding) ?? qualities.get("*") ?? 0;
    if (q > bestQ) {
      best = encoding;
      bestQ = q;
    }
  }
  return best;
}

function appendVary(headers: Headers, value: string) {
  const existing = headers.get("Vary");
  if (!existing) {
    headers.set("Vary", value);
    return;
  }
  const parts = existing.split(",").map((item) => item.trim().toLowerCase());
  if (!parts.includes(value.toLowerCase())) {
    headers.set("Vary", `${existing}, ${value}`);
  }
}

function shouldAttemptCompression(method: string, res: Response): boolean {
  if (method === "HEAD" || !res.body) return false;
  if (res.status < 200 || res.status === 204 || res.status === 304) return false;
  if (res.headers.has("Content-Encoding")) return false;
  const cacheControl = res.headers.get("Cache-Control");
  if (cacheControl && /\bno-transform\b/i.test(cacheControl)) return false;
  if (!isCompressibleContentType(res.headers.get("Content-Type"))) return false;
  const declaredLength = Number(res.headers.get("Content-Length"));
  return !(
    Number.isFinite(declaredLength) &&
    declaredLength > 0 &&
    declaredLength < MIN_COMPRESS_BYTES
  );
}

async function encodeBody(encoding: SupportedEncoding, input: Buffer): Promise<Buffer> {
  if (encoding === "zstd") return compressZstd(input, ZSTD_OPTIONS);
  if (encoding === "gzip") return compressGzip(input);
  return compressDeflate(input);
}

export const httpCompress = createMiddleware(async (c, next) => {
  await next();

  const res = c.res;
  if (res.status === 304 && res.headers.has("ETag")) {
    const cacheControl = res.headers.get("Cache-Control");
    if (!cacheControl || !/\bno-transform\b/i.test(cacheControl)) {
      appendVary(res.headers, "Accept-Encoding");
    }
    return;
  }
  if (!shouldAttemptCompression(c.req.method, res)) return;

  const encoding = negotiateEncoding(c.req.header("Accept-Encoding"));
  if (!encoding) {
    appendVary(res.headers, "Accept-Encoding");
    return;
  }

  const raw = takeBufferedResponseBody(res) ?? Buffer.from(await res.arrayBuffer());
  if (raw.byteLength < MIN_COMPRESS_BYTES) {
    const headers = new Headers(res.headers);
    headers.set("Content-Length", String(raw.byteLength));
    c.res = new Response(asBodyView(raw), {
      status: res.status,
      statusText: res.statusText,
      headers,
    });
    appendVary(c.res.headers, "Accept-Encoding");
    return;
  }

  const compressed = await encodeBody(encoding, raw);
  const headers = new Headers(res.headers);
  headers.set("Content-Encoding", encoding);
  headers.set("Content-Length", String(compressed.byteLength));

  const etag = headers.get("ETag");
  if (etag && !etag.startsWith("W/")) {
    headers.set("ETag", `W/${etag}`);
  }

  c.res = new Response(asBodyView(compressed), {
    status: res.status,
    statusText: res.statusText,
    headers,
  });
  appendVary(c.res.headers, "Accept-Encoding");
});
