import nodeHttp from "node:http";
import nodeHttps from "node:https";
import type { LookupFunction } from "node:net";
import type { Readable, Transform } from "node:stream";
import zlib from "node:zlib";
import { resolvePublicUrl } from "./publicUrl.ts";
import { resolveAppVersion } from "./app-version.ts";
import { DEFAULT_METADATA_BASE_URL, MUSICBRAINZ_API } from "../backend/config/constants.ts";

type HttpQuery = Record<string, string | number | boolean | null | undefined>;

export interface HttpOptions {
  method?: string;
  query?: HttpQuery;
  headers?: Record<string, string>;
  basicAuth?: { username?: string; password?: string };
  body?: unknown;
  timeoutMs?: number;
  bodyTimeoutMs?: number;
  signal?: AbortSignal;
  responseType?: "buffer";
  okStatus?: (status: number) => boolean;
  insecureTls?: boolean;
  publicOnly?: boolean;
  keepMethodOnRedirect?: boolean;
}

export interface HttpResponse {
  status: number;
  statusText: string;
  headers: Record<string, string>;
  data: unknown;
}

export class HttpError extends Error {
  readonly method: string;
  readonly url: string;
  readonly response: HttpResponse | undefined;
  readonly code: string | undefined;

  constructor(
    message: string,
    request: { method: string; url: string },
    { response, code, cause }: { response?: HttpResponse; code?: string; cause?: unknown } = {},
  ) {
    super(message, { cause });
    this.name = "HttpError";
    this.method = request.method;
    this.url = request.url;
    this.response = response;
    this.code = code;
  }
}

const TRANSIENT_NETWORK_CODES = new Set([
  "TIMEOUT",
  "ETIMEDOUT",
  "ECONNRESET",
  "ENOTFOUND",
  "EAI_AGAIN",
  "EPIPE",
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_SOCKET",
]);

export const waitBeforeRetry = (retryCount: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, 300 * 2 ** retryCount + retryCount * 200));

export const isTransientNetworkError = (error: unknown) =>
  error instanceof HttpError && !error.response && TRANSIENT_NETWORK_CODES.has(error.code ?? "");

export const isServiceUnavailable = (error: unknown) =>
  error instanceof HttpError && (!error.response || error.response.status >= 500);

type RequestFailure = {
  method: string;
  url: string;
  status: number | null;
  code: string | null;
  ms: number;
  message: string;
};

let reportFailure: ((failure: RequestFailure) => void) | null = null;

export function onRequestFailure(listener: (failure: RequestFailure) => void) {
  reportFailure = listener;
}

const usesNativeFetch = () =>
  Function.prototype.toString.call(globalThis.fetch).includes("internal/deps/undici");

const SHARED_HOSTS = new Set(
  [DEFAULT_METADATA_BASE_URL, MUSICBRAINZ_API].map((url) => new URL(url).host),
);

function refuseSharedHostInTests(url: string) {
  const { host } = new URL(url);
  if (process.env.NODE_ENV === "test" && SHARED_HOSTS.has(host)) {
    throw new Error(
      `Tests never call ${host}, which every Aurral install shares. Fake it or use Eden.`,
    );
  }
}

function joinUrl(baseUrl: string | undefined, url: string) {
  if (!baseUrl || url.startsWith("http://") || url.startsWith("https://")) return url;
  if (!url) return baseUrl;
  return `${baseUrl.replace(/\/+$/, "")}/${url.replace(/^\/+/, "")}`;
}

function appendQuery(url: string, query: HttpQuery | undefined) {
  if (!query) return url;
  const target = new URL(url);
  for (const [key, value] of Object.entries(query)) {
    if (value == null) continue;
    target.searchParams.set(key, String(value));
  }
  return target.toString();
}

function headersToObject(headers: Headers): Record<string, string> {
  const output: Record<string, string> = {};
  headers.forEach((value: string, key: string) => {
    output[key] = value;
  });
  return output;
}

function incomingHeadersToHeaders(raw: nodeHttp.IncomingHttpHeaders): Headers {
  const headers = new Headers();
  for (const [key, value] of Object.entries(raw)) {
    if (value === undefined) continue;
    if (Array.isArray(value)) {
      for (const entry of value) headers.append(key, entry);
    } else {
      headers.set(key, value);
    }
  }
  return headers;
}

let insecureHttpsAgent: nodeHttps.Agent | null = null;
let defaultHttpAgent: nodeHttp.Agent | null = null;
let proxyAgentsKey = "";
let proxyHttpAgent: nodeHttp.Agent | null = null;
let proxyHttpsAgent: nodeHttps.Agent | null = null;

function resolveProxyEnv() {
  const httpProxy = process.env.http_proxy ?? process.env.HTTP_PROXY;
  const httpsProxy = process.env.https_proxy ?? process.env.HTTPS_PROXY;
  const resolvedHttpsProxy = httpsProxy || httpProxy;
  const noProxy = process.env.no_proxy ?? process.env.NO_PROXY;
  const proxyEnv: Record<string, string> = {};
  if (httpProxy) {
    proxyEnv.http_proxy = httpProxy;
  }
  if (resolvedHttpsProxy) {
    proxyEnv.https_proxy = resolvedHttpsProxy;
  }
  if (noProxy) {
    proxyEnv.no_proxy = noProxy;
  }
  const key = `${proxyEnv.http_proxy ?? ""}\0${proxyEnv.https_proxy ?? ""}\0${proxyEnv.no_proxy ?? ""}`;
  return { key, proxyEnv };
}

function getEnvProxyAgent(protocol: string) {
  const { key, proxyEnv } = resolveProxyEnv();
  if (key !== proxyAgentsKey) {
    proxyHttpAgent?.destroy();
    proxyHttpsAgent?.destroy();
    proxyHttpAgent = null;
    proxyHttpsAgent = null;
    proxyAgentsKey = key;
  }
  if (protocol === "https:") {
    proxyHttpsAgent ||= new nodeHttps.Agent({
      keepAlive: true,
      maxSockets: 16,
      keepAliveMsecs: 30_000,
      proxyEnv,
    });
    return proxyHttpsAgent;
  }
  proxyHttpAgent ||= new nodeHttp.Agent({
    keepAlive: true,
    maxSockets: 16,
    keepAliveMsecs: 30_000,
    proxyEnv,
  });
  return proxyHttpAgent;
}

function getInsecureAgent(protocol: string) {
  if (protocol === "https:") {
    insecureHttpsAgent ||= new nodeHttps.Agent({
      keepAlive: true,
      maxSockets: 16,
      keepAliveMsecs: 30_000,
      rejectUnauthorized: false,
    });
    return insecureHttpsAgent;
  }
  defaultHttpAgent ||= new nodeHttp.Agent({
    keepAlive: true,
    maxSockets: 16,
    keepAliveMsecs: 30_000,
  });
  return defaultHttpAgent;
}

interface TransportResponse {
  status: number;
  statusText: string;
  headers: Headers;
  arrayBuffer: () => Promise<ArrayBuffer>;
  text: () => Promise<string>;
  json: () => Promise<unknown>;
  cancel: () => void;
}

function decodeBodyStream(res: nodeHttp.IncomingMessage): Readable {
  const encoding = String(res.headers["content-encoding"] || "")
    .trim()
    .toLowerCase();
  let decompressor: Transform | null = null;
  if (encoding === "gzip" || encoding === "x-gzip") decompressor = zlib.createGunzip();
  else if (encoding === "deflate") decompressor = zlib.createInflate();
  else if (encoding === "br") decompressor = zlib.createBrotliDecompress();
  else if (encoding === "zstd" && typeof zlib.createZstdDecompress === "function") {
    decompressor = zlib.createZstdDecompress();
  }
  if (!decompressor) return res;
  const output = res.pipe(decompressor);
  res.on("error", (error) => output.destroy(error));
  res.on("close", () => {
    if (!res.complete) {
      output.destroy(
        Object.assign(new Error("Connection closed prematurely"), { code: "ECONNRESET" }),
      );
    }
  });
  return output;
}

function readNodeStream(stream: Readable, signal: AbortSignal): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    const onAbort = () => {
      cleanup();
      stream.destroy();
      reject(signal.reason instanceof Error ? signal.reason : new Error("Request aborted"));
    };
    const cleanup = () => {
      signal.removeEventListener("abort", onAbort);
    };
    if (signal.aborted) {
      onAbort();
      return;
    }
    signal.addEventListener("abort", onAbort, { once: true });
    stream.on("data", (chunk: Buffer | Uint8Array | string) => {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    });
    stream.on("end", () => {
      cleanup();
      resolve(Buffer.concat(chunks));
    });
    stream.on("error", (error) => {
      cleanup();
      reject(error);
    });
  });
}

async function sendViaNodeHttp(
  url: string,
  {
    method,
    headers,
    body,
    signal,
    insecureTls,
    useEnvProxy,
    lookup,
  }: {
    method: string;
    headers: Record<string, string>;
    body?: string | URLSearchParams | Uint8Array;
    signal: AbortSignal;
    insecureTls?: boolean;
    useEnvProxy?: boolean;
    lookup?: LookupFunction;
  },
): Promise<TransportResponse> {
  const parsed = new URL(url);
  const isHttps = parsed.protocol === "https:";
  const transport = isHttps ? nodeHttps : nodeHttp;
  const payload =
    body == null
      ? undefined
      : typeof body === "string"
        ? Buffer.from(body)
        : body instanceof URLSearchParams
          ? Buffer.from(body.toString())
          : Buffer.from(body.buffer, body.byteOffset, body.byteLength);
  const requestHeaders = { ...headers };
  if (
    body instanceof URLSearchParams &&
    !Object.keys(requestHeaders).some((key) => key.toLowerCase() === "content-type")
  ) {
    requestHeaders["Content-Type"] = "application/x-www-form-urlencoded;charset=UTF-8";
  }
  if (
    payload !== undefined &&
    !Object.keys(requestHeaders).some((key) => key.toLowerCase() === "content-length")
  ) {
    requestHeaders["Content-Length"] = String(payload.byteLength);
  }
  if (!Object.keys(requestHeaders).some((key) => key.toLowerCase() === "accept-encoding")) {
    requestHeaders["Accept-Encoding"] = "gzip, deflate, br";
  }

  return new Promise((resolve, reject) => {
    const agent = lookup
      ? false
      : insecureTls
        ? getInsecureAgent(parsed.protocol)
        : useEnvProxy
          ? getEnvProxyAgent(parsed.protocol)
          : undefined;
    const req = transport.request(
      parsed,
      {
        method,
        headers: requestHeaders,
        signal,
        agent,
        ...(lookup && { lookup }),
        ...(isHttps && insecureTls && { rejectUnauthorized: false }),
      },
      (res) => {
        const responseHeaders = incomingHeadersToHeaders(res.headers);
        let bufferPromise: Promise<Buffer> | null = null;
        const readAll = () => (bufferPromise ??= readNodeStream(decodeBodyStream(res), signal));
        resolve({
          status: res.statusCode ?? 0,
          statusText: res.statusMessage ?? "",
          headers: responseHeaders,
          arrayBuffer: async () => Uint8Array.from(await readAll()).buffer,
          text: async () => (await readAll()).toString("utf8"),
          json: async (): Promise<unknown> => {
            const parsedJson: unknown = JSON.parse((await readAll()).toString("utf8"));
            return parsedJson;
          },
          cancel: () => {
            res.resume();
            res.destroy();
          },
        });
      },
    );
    req.on("error", (error) => reject(error));
    if (payload !== undefined) req.end(payload);
    else req.end();
  });
}

async function readBody(response: TransportResponse | Response, options: HttpOptions) {
  if (options.responseType === "buffer") {
    return Buffer.from(await response.arrayBuffer());
  }
  const contentType = response.headers.get("content-type") || "";
  if (contentType.includes("json")) {
    try {
      const json: unknown = await response.json();
      return json;
    } catch {
      return null;
    }
  }
  return response.text();
}

function basicAuthHeader(auth: HttpOptions["basicAuth"]) {
  if (!auth?.username && !auth?.password) return null;
  const encoded = Buffer.from(`${auth.username || ""}:${auth.password || ""}`).toString("base64");
  return `Basic ${encoded}`;
}

const APP_USER_AGENT = `Aurral/${resolveAppVersion({ envValue: process.env.APP_VERSION })}`;

const MAX_REDIRECTS = 5;
const SENSITIVE_REDIRECT_HEADERS = new Set([
  "authorization",
  "proxy-authorization",
  "cookie",
  "x-api-key",
  "x-gotify-key",
  "x-plex-token",
  "x-nd-authorization",
]);
const BODY_HEADERS = new Set(["content-length", "content-type", "transfer-encoding"]);

function removeHeaders(headers: Record<string, string>, names: Set<string>) {
  for (const name of Object.keys(headers)) {
    if (names.has(name.toLowerCase())) delete headers[name];
  }
}

async function createPublicLookup(url: string): Promise<LookupFunction> {
  const { addresses } = await resolvePublicUrl(url);
  return ((_hostname, options, callback) => {
    queueMicrotask(() => {
      if (typeof options === "object" && options?.all) {
        callback(null, addresses);
      } else {
        callback(null, addresses[0].address, addresses[0].family);
      }
    });
  }) as LookupFunction;
}

const causeCode = (error: unknown) => {
  if (error instanceof Error && "code" in error && typeof error.code === "string") {
    return error.code;
  }
  const cause = error instanceof Error ? error.cause : undefined;
  return cause instanceof Error && "code" in cause && typeof cause.code === "string"
    ? cause.code
    : undefined;
};

async function request(inputUrl: string, options: HttpOptions = {}): Promise<HttpResponse> {
  const method = String(options.method || "GET").toUpperCase();
  let url = appendQuery(inputUrl, options.query);

  const headers = { ...options.headers };
  if (!Object.keys(headers).some((key) => key.toLowerCase() === "user-agent")) {
    headers["User-Agent"] = APP_USER_AGENT;
  }
  const authHeader = basicAuthHeader(options.basicAuth);
  if (authHeader) headers.Authorization = authHeader;

  const controller = new AbortController();
  const externalSignal = options.signal;
  const handleExternalAbort = () => controller.abort(externalSignal!.reason);
  if (externalSignal?.aborted) {
    controller.abort(externalSignal.reason);
  } else {
    externalSignal?.addEventListener("abort", handleExternalAbort, { once: true });
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  let timedOut = false;
  const startTimer = (ms: number) => {
    clearTimeout(timer);
    if (ms <= 0) return;
    timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, ms);
  };
  startTimer(Number(options.timeoutMs || 0));

  const startedAt = Date.now();
  let encodedBody: string | URLSearchParams | Uint8Array | undefined;

  const body = options.body;
  if (body instanceof FormData) {
    const encoded = new Response(body);
    encodedBody = new Uint8Array(await encoded.arrayBuffer());
    headers["Content-Type"] = String(encoded.headers.get("content-type"));
  } else if (body != null && method !== "GET" && method !== "HEAD") {
    if (typeof body === "string" || body instanceof URLSearchParams || body instanceof Uint8Array) {
      encodedBody = body;
    } else {
      encodedBody = JSON.stringify(body);
      if (!headers["Content-Type"] && !headers["content-type"]) {
        headers["Content-Type"] = "application/json";
      }
    }
  }

  try {
    let response!: TransportResponse | Response;
    let requestMethod = method;
    for (let redirectCount = 0; ; redirectCount += 1) {
      const nativeFetch = usesNativeFetch();
      if (nativeFetch) refuseSharedHostInTests(url);
      const useEnvProxy =
        nativeFetch && !options.publicOnly && process.env.NODE_USE_ENV_PROXY === "1";
      if (nativeFetch && (options.insecureTls || options.publicOnly || useEnvProxy)) {
        const lookup = options.publicOnly ? await createPublicLookup(url) : undefined;
        response = await sendViaNodeHttp(url, {
          method: requestMethod,
          headers,
          body: encodedBody,
          signal: controller.signal,
          insecureTls: options.insecureTls,
          useEnvProxy,
          lookup,
        });
      } else {
        if (options.publicOnly) await resolvePublicUrl(url);
        response = await globalThis.fetch(url, {
          method: requestMethod,
          headers,
          body: encodedBody instanceof Uint8Array ? new Uint8Array(encodedBody) : encodedBody,
          signal: controller.signal,
          redirect: "manual",
        });
      }
      const location = response.headers.get("location");
      if (![301, 302, 303, 307, 308].includes(response.status) || !location) break;
      if (!/^https?:$/u.test(new URL(location, url).protocol)) break;
      if ("cancel" in response) response.cancel();
      else void response.body?.cancel();
      if (redirectCount === MAX_REDIRECTS) {
        throw new HttpError(
          "Maximum number of redirects exceeded",
          { method, url },
          { code: "TOO_MANY_REDIRECTS" },
        );
      }
      const nextUrl = new URL(location, url).href;
      const crossesOrigin = new URL(url).origin !== new URL(nextUrl).origin;
      if (crossesOrigin) {
        removeHeaders(headers, SENSITIVE_REDIRECT_HEADERS);
        if (options.keepMethodOnRedirect && encodedBody != null) {
          throw new HttpError("Refusing to redirect request body across origins", { method, url });
        }
      }
      if (
        !options.keepMethodOnRedirect &&
        (([301, 302].includes(response.status) && requestMethod === "POST") ||
          (response.status === 303 && !["GET", "HEAD"].includes(requestMethod)))
      ) {
        requestMethod = "GET";
        encodedBody = undefined;
        removeHeaders(headers, BODY_HEADERS);
      }
      url = nextUrl;
    }
    if (options.bodyTimeoutMs) startTimer(options.bodyTimeoutMs);
    const data = await readBody(response, options);
    controller.signal.throwIfAborted();
    const result = {
      status: response.status,
      statusText: response.statusText,
      headers: headersToObject(response.headers),
      data,
    };
    const ok = options.okStatus ?? ((status: number) => status >= 200 && status < 300);
    if (!ok(response.status)) {
      throw new HttpError(
        `Request to ${new URL(url).host} failed with status code ${response.status}`,
        { method, url },
        { response: result },
      );
    }
    return result;
  } catch (error) {
    const failure =
      error instanceof HttpError
        ? error
        : new HttpError(
            timedOut
              ? `Request to ${new URL(url).host} timed out`
              : error instanceof Error
                ? error.message
                : String(error),
            { method, url },
            {
              cause: error,
              code: timedOut ? "TIMEOUT" : controller.signal.aborted ? "ABORTED" : causeCode(error),
            },
          );
    if (timedOut || !externalSignal?.aborted) {
      const cause = failure.cause instanceof Error ? failure.cause.cause : undefined;
      try {
        reportFailure?.({
          method,
          url,
          status: failure.response?.status ?? null,
          code: failure.code ?? null,
          ms: Date.now() - startedAt,
          message:
            cause instanceof Error && cause.message
              ? `${failure.message}: ${cause.message}`
              : failure.message,
        });
      } catch {}
    }
    throw failure;
  } finally {
    clearTimeout(timer);
    externalSignal?.removeEventListener("abort", handleExternalAbort);
  }
}

const withVerbs = (send: (url: string, options?: HttpOptions) => Promise<HttpResponse>) => ({
  request: send,
  get: (url: string, options: HttpOptions = {}) => send(url, { ...options, method: "GET" }),
  post: (url: string, body?: unknown, options: HttpOptions = {}) =>
    send(url, { ...options, method: "POST", body }),
  put: (url: string, body?: unknown, options: HttpOptions = {}) =>
    send(url, { ...options, method: "PUT", body }),
  delete: (url: string, options: HttpOptions = {}) => send(url, { ...options, method: "DELETE" }),
});

export const http = withVerbs(request);

export const createHttpClient = ({ baseUrl, ...defaults }: HttpOptions & { baseUrl: string }) =>
  withVerbs((url, options = {}) =>
    http.request(joinUrl(baseUrl, url), {
      ...defaults,
      ...options,
      headers: { ...defaults.headers, ...options.headers },
    }),
  );
