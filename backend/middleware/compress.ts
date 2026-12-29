import { promisify } from "node:util";
import { brotliCompress, constants, deflate, gzip, zstdCompress } from "node:zlib";
import { createMiddleware } from "hono/factory";
import { takeBufferedResponseBody } from "./apiEtag.ts";
import { asBodyView } from "./bodyView.ts";

const compressZstd = promisify(zstdCompress);
const compressBrotli = promisify(brotliCompress);
const compressGzip = promisify(gzip);
const compressDeflate = promisify(deflate);

const MIN_COMPRESS_BYTES = 1024;
const ZSTD_OPTIONS = { params: { [constants.ZSTD_c_compressionLevel]: 3 } };
// Below 5, Brotli can come out larger than gzip on repetitive JSON.
const BROTLI_OPTIONS = {
  params: {
    [constants.BROTLI_PARAM_QUALITY]: 5,
    [constants.BROTLI_PARAM_MODE]: constants.BROTLI_MODE_TEXT,
  },
};

type SupportedEncoding = "zstd" | "br" | "gzip" | "deflate";
const PREFERRED_ENCODINGS: readonly SupportedEncoding[] = ["zstd", "br", "gzip", "deflate"];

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

const encodingCache = new Map<string, SupportedEncoding | null>();

function negotiateEncoding(acceptEncoding: string | undefined): SupportedEncoding | null {
  if (!acceptEncoding) return null;
  const cached = encodingCache.get(acceptEncoding);
  if (cached !== undefined) return cached;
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
  if (encodingCache.size < 64) encodingCache.set(acceptEncoding, best);
  return best;
}

function appendVary(headers: Headers, value: string) {
  const existing = headers.get("Vary");
  if (!existing) {
    headers.set("Vary", value);
    return;
  }
  const lower = value.toLowerCase();
  if (!existing.split(",").some((item) => item.trim().toLowerCase() === lower)) {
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
  if (encoding === "br") return compressBrotli(input, BROTLI_OPTIONS);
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

  const buffered = takeBufferedResponseBody(res);
  const raw = buffered ?? Buffer.from(await res.arrayBuffer());
  if (raw.byteLength < MIN_COMPRESS_BYTES) {
    res.headers.set("Content-Length", String(raw.byteLength));
    appendVary(res.headers, "Accept-Encoding");
    if (!buffered) {
      c.res = new Response(asBodyView(raw), {
        status: res.status,
        statusText: res.statusText,
        headers: res.headers,
      });
    }
    return;
  }

  const compressed = await encodeBody(encoding, raw);
  res.headers.set("Content-Encoding", encoding);
  res.headers.set("Content-Length", String(compressed.byteLength));

  const etag = res.headers.get("ETag");
  if (etag && !etag.startsWith("W/")) {
    res.headers.set("ETag", `W/${etag}`);
  }
  appendVary(res.headers, "Accept-Encoding");

  c.res = new Response(asBodyView(compressed), {
    status: res.status,
    statusText: res.statusText,
    headers: res.headers,
  });
});
