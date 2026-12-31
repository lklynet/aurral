import nodeHttp from "node:http";
import nodeHttps from "node:https";
import type { LookupFunction } from "node:net";
import { Readable, type Transform } from "node:stream";
import zlib from "node:zlib";
import { headersForHost } from "./deezer.ts";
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
  responseType?: "buffer" | "json";
  okStatus?: (status: number) => boolean;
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

interface TransportResponse {
  status: number;
  statusText: string;
  headers: Headers;
  arrayBuffer: () => Promise<ArrayBuffer>;
  text: () => Promise<string>;
  json: () => Promise<unknown>;
  cancel: () => void;
}

interface StreamingResponse extends TransportResponse {
  stream: () => Readable;
}

function createDecompressor(encoding: string): Transform | null {
  if (encoding === "gzip" || encoding === "x-gzip") return zlib.createGunzip();
  if (encoding === "deflate") return zlib.createInflate();
  if (encoding === "br") return zlib.createBrotliDecompress();
  if (encoding === "zstd" && typeof zlib.createZstdDecompress === "function") {
    return zlib.createZstdDecompress();
  }
  return null;
}

const isBodylessStatus = (status: number) =>
  (status >= 100 && status < 200) || status === 204 || status === 205 || status === 304;

function buildDecompressors(rawEncoding: string | string[] | undefined): Transform[] {
  const header = Array.isArray(rawEncoding) ? rawEncoding.join(",") : (rawEncoding ?? "");
  const codings = header
    .split(",")
    .map((part) => part.trim().toLowerCase())
    .filter((part) => part.length > 0 && part !== "identity");
  const decoders: Transform[] = [];
  for (const coding of codings.reverse()) {
    const decoder = createDecompressor(coding);
    if (!decoder) {
      for (const created of decoders) created.destroy();
      return [];
    }
    decoders.push(decoder);
  }
  return decoders;
}

function decodeBodyStream(res: nodeHttp.IncomingMessage, method: string): Readable {
  if (method.toUpperCase() === "HEAD" || isBodylessStatus(res.statusCode ?? 0)) return res;
  const decoders = buildDecompressors(res.headers["content-encoding"]);
  const output = decoders[decoders.length - 1];
  if (!output) return res;
  const streams: Readable[] = [res, ...decoders];
  const destroyUpstream = () => {
    for (const stream of streams) {
      if (stream !== output && !stream.destroyed) stream.destroy();
    }
  };
  const destroyAll = (error: Error) => {
    destroyUpstream();
    if (!output.destroyed) output.destroy(error);
  };
  let current: Readable = res;
  for (const decoder of decoders) {
    current.on("error", (error) => destroyAll(error));
    current = current.pipe(decoder);
  }
  output.on("error", destroyUpstream);
  output.on("close", destroyUpstream);
  res.on("close", () => {
    if (!res.complete) {
      destroyAll(Object.assign(new Error("Connection closed prematurely"), { code: "ECONNRESET" }));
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

function toPayloadBuffer(
  body: string | URLSearchParams | Uint8Array | undefined,
): Buffer | undefined {
  if (body == null) return undefined;
  if (typeof body === "string") return Buffer.from(body);
  if (body instanceof URLSearchParams) return Buffer.from(body.toString());
  return Buffer.from(body.buffer, body.byteOffset, body.byteLength);
}

function resolveNodeAgent(
  protocol: string,
  lookup: LookupFunction | undefined,
  useEnvProxy: boolean | undefined,
) {
  if (lookup) return false;
  return useEnvProxy ? getEnvProxyAgent(protocol) : undefined;
}

async function sendViaNodeHttp(
  url: string,
  {
    method,
    headers,
    body,
    signal,
    useEnvProxy,
    lookup,
  }: {
    method: string;
    headers: Record<string, string>;
    body?: string | URLSearchParams | Uint8Array;
    signal: AbortSignal;
    useEnvProxy?: boolean;
    lookup?: LookupFunction;
  },
): Promise<StreamingResponse> {
  const parsed = new URL(url);
  const isHttps = parsed.protocol === "https:";
  const transport = isHttps ? nodeHttps : nodeHttp;
  const payload = toPayloadBuffer(body);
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
    let settled = false;
    const settleResolve = (value: StreamingResponse) => {
      if (settled) return;
      settled = true;
      resolve(value);
    };
    const settleReject = (error: Error) => {
      if (settled) return;
      settled = true;
      reject(error);
    };
    const agent = resolveNodeAgent(parsed.protocol, lookup, useEnvProxy);
    const req = transport.request(
      parsed,
      {
        method,
        headers: requestHeaders,
        signal,
        agent,
        ...(lookup && { lookup }),
      },
      (res) => {
        const responseHeaders = incomingHeadersToHeaders(res.headers);
        let bufferPromise: Promise<Buffer> | null = null;
        const readAll = () =>
          (bufferPromise ??= readNodeStream(decodeBodyStream(res, method), signal));
        settleResolve({
          status: res.statusCode ?? 0,
          statusText: res.statusMessage ?? "",
          headers: responseHeaders,
          stream: () => decodeBodyStream(res, method),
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
    req.on("error", settleReject);
    req.on("upgrade", (_res, socket) => {
      socket.destroy();
      settleReject(new Error("Unexpected HTTP upgrade response"));
    });
    req.on("connect", (_res, socket) => {
      socket.destroy();
      settleReject(new Error("Unexpected HTTP connect response"));
    });
    req.on("close", () => {
      settleReject(
        Object.assign(new Error("Request closed without a response"), { code: "ECONNRESET" }),
      );
    });
    if (payload !== undefined) req.end(payload);
    else req.end();
  });
}

async function readBody(response: TransportResponse | Response, options: HttpOptions) {
  if (options.responseType === "buffer") {
    return Buffer.from(await response.arrayBuffer());
  }
  const contentType = response.headers.get("content-type") || "";
  if (options.responseType === "json" || contentType.includes("json")) {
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
  return (_hostname, options, callback) => {
    queueMicrotask(() => {
      if (typeof options === "object" && options.all) {
        callback(null, addresses);
      } else {
        callback(null, addresses[0].address, addresses[0].family);
      }
    });
  };
}

// Like fetch, but connects only to the public addresses it checked. Redirects are not followed.
export async function fetchPublic(
  url: string,
  init: { method?: string; headers?: Record<string, string>; signal: AbortSignal },
): Promise<Response> {
  if (!usesNativeFetch()) {
    await resolvePublicUrl(url);
    return globalThis.fetch(url, { ...init, redirect: "manual" });
  }
  const { method = "GET", headers = {}, signal } = init;
  const lookup = await createPublicLookup(url);
  const response = await sendViaNodeHttp(url, { method, headers, signal, lookup });
  // Node and the DOM type the same stream class differently.
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  const body = Readable.toWeb(response.stream()) as ReadableStream;
  const { status, statusText } = response;
  const bodyless = method === "HEAD" || isBodylessStatus(status);
  if (bodyless) await body.cancel();
  return new Response(bodyless ? null : body, { status, statusText, headers: response.headers });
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

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

async function encodeRequestBody(
  body: unknown,
  method: string,
  headers: Record<string, string>,
): Promise<string | URLSearchParams | Uint8Array | undefined> {
  if (body instanceof FormData) {
    const encoded = new Response(body);
    headers["Content-Type"] = String(encoded.headers.get("content-type"));
    return new Uint8Array(await encoded.arrayBuffer());
  }
  if (body == null || method === "GET" || method === "HEAD") return undefined;
  if (typeof body === "string" || body instanceof URLSearchParams || body instanceof Uint8Array) {
    return body;
  }
  if (!headers["Content-Type"] && !headers["content-type"]) {
    headers["Content-Type"] = "application/json";
  }
  return JSON.stringify(body);
}

async function sendSingleAttempt(
  url: string,
  method: string,
  headers: Record<string, string>,
  encodedBody: string | URLSearchParams | Uint8Array | undefined,
  signal: AbortSignal,
  options: HttpOptions,
): Promise<TransportResponse | Response> {
  const nativeFetch = usesNativeFetch();
  if (nativeFetch) refuseSharedHostInTests(url);
  const useEnvProxy = nativeFetch && !options.publicOnly && process.env.NODE_USE_ENV_PROXY === "1";
  if (nativeFetch && (options.publicOnly || useEnvProxy)) {
    const lookup = options.publicOnly ? await createPublicLookup(url) : undefined;
    return sendViaNodeHttp(url, {
      method,
      headers,
      body: encodedBody,
      signal,
      useEnvProxy,
      lookup,
    });
  }
  if (options.publicOnly) await resolvePublicUrl(url);
  return globalThis.fetch(url, {
    method,
    headers,
    body: encodedBody instanceof Uint8Array ? new Uint8Array(encodedBody) : encodedBody,
    signal,
    redirect: "manual",
  });
}

function shouldSwitchToGet(status: number, method: string, keepMethod: boolean | undefined) {
  if (keepMethod) return false;
  if ((status === 301 || status === 302) && method === "POST") return true;
  return status === 303 && method !== "GET" && method !== "HEAD";
}

function advanceRedirect(
  response: TransportResponse | Response,
  state: {
    url: string;
    method: string;
    requestMethod: string;
    encodedBody: string | URLSearchParams | Uint8Array | undefined;
    headers: Record<string, string>;
  },
  redirectCount: number,
  options: HttpOptions,
): boolean {
  const location = response.headers.get("location");
  if (!REDIRECT_STATUSES.has(response.status) || !location) return false;
  if (!/^https?:$/u.test(new URL(location, state.url).protocol)) return false;
  if ("cancel" in response) response.cancel();
  else void response.body?.cancel();
  if (redirectCount === MAX_REDIRECTS) {
    throw new HttpError(
      "Maximum number of redirects exceeded",
      { method: state.method, url: state.url },
      { code: "TOO_MANY_REDIRECTS" },
    );
  }
  const nextUrl = new URL(location, state.url).href;
  if (new URL(state.url).origin !== new URL(nextUrl).origin) {
    removeHeaders(state.headers, SENSITIVE_REDIRECT_HEADERS);
    if (options.keepMethodOnRedirect && state.encodedBody != null) {
      throw new HttpError("Refusing to redirect request body across origins", {
        method: state.method,
        url: state.url,
      });
    }
  }
  if (shouldSwitchToGet(response.status, state.requestMethod, options.keepMethodOnRedirect)) {
    state.requestMethod = "GET";
    state.encodedBody = undefined;
    removeHeaders(state.headers, BODY_HEADERS);
  }
  state.url = nextUrl;
  return true;
}

function toRequestFailure(
  error: unknown,
  context: { method: string; url: string; timedOut: boolean; aborted: boolean },
) {
  if (error instanceof HttpError) return error;
  let message: string;
  if (context.timedOut) message = `Request to ${new URL(context.url).host} timed out`;
  else if (error instanceof Error) message = error.message;
  else message = String(error);
  let code: string | undefined;
  if (context.timedOut) code = "TIMEOUT";
  else if (context.aborted) code = "ABORTED";
  else code = causeCode(error);
  return new HttpError(
    message,
    { method: context.method, url: context.url },
    { cause: error, code },
  );
}

function maybeReportRequestFailure(
  failure: HttpError,
  context: {
    method: string;
    url: string;
    startedAt: number;
    timedOut: boolean;
    externalAborted: boolean;
  },
) {
  if (!context.timedOut && context.externalAborted) return;
  const cause = failure.cause instanceof Error ? failure.cause.cause : undefined;
  try {
    reportFailure?.({
      method: context.method,
      url: context.url,
      status: failure.response?.status ?? null,
      code: failure.code ?? null,
      ms: Date.now() - context.startedAt,
      message:
        cause instanceof Error && cause.message
          ? `${failure.message}: ${cause.message}`
          : failure.message,
    });
  } catch {}
}

function buildRequestHeaders(options: HttpOptions) {
  const headers = { ...options.headers };
  if (!Object.keys(headers).some((key) => key.toLowerCase() === "user-agent")) {
    headers["User-Agent"] = APP_USER_AGENT;
  }
  const authHeader = basicAuthHeader(options.basicAuth);
  if (authHeader) headers.Authorization = authHeader;
  return headers;
}

function createAbortTimeout(externalSignal: AbortSignal | undefined, timeoutMs: number) {
  const controller = new AbortController();
  const handleExternalAbort = () => controller.abort(externalSignal?.reason);
  if (externalSignal?.aborted) controller.abort(externalSignal.reason);
  else externalSignal?.addEventListener("abort", handleExternalAbort, { once: true });

  const state = { timer: undefined as ReturnType<typeof setTimeout> | undefined, timedOut: false };
  const startTimer = (ms: number) => {
    clearTimeout(state.timer);
    if (ms <= 0) return;
    state.timer = setTimeout(() => {
      state.timedOut = true;
      controller.abort();
    }, ms);
  };
  startTimer(timeoutMs);
  const cleanup = () => {
    clearTimeout(state.timer);
    externalSignal?.removeEventListener("abort", handleExternalAbort);
  };
  return { controller, state, startTimer, cleanup };
}

async function request(inputUrl: string, options: HttpOptions = {}): Promise<HttpResponse> {
  const method = String(options.method || "GET").toUpperCase();
  const headers = buildRequestHeaders(options);
  const externalSignal = options.signal;
  const abort = createAbortTimeout(externalSignal, Number(options.timeoutMs || 0));
  const startedAt = Date.now();
  const state = {
    url: appendQuery(inputUrl, options.query),
    method,
    requestMethod: method,
    encodedBody: await encodeRequestBody(options.body, method, headers),
    headers,
  };

  try {
    let response: TransportResponse | Response;
    for (let redirectCount = 0; ; redirectCount += 1) {
      response = await sendSingleAttempt(
        state.url,
        state.requestMethod,
        headersForHost(new URL(state.url).hostname, state.headers),
        state.encodedBody,
        abort.controller.signal,
        options,
      );
      if (!advanceRedirect(response, state, redirectCount, options)) break;
    }
    if (options.bodyTimeoutMs) abort.startTimer(options.bodyTimeoutMs);
    const data = await readBody(response, options);
    abort.controller.signal.throwIfAborted();
    const result = {
      status: response.status,
      statusText: response.statusText,
      headers: headersToObject(response.headers),
      data,
    };
    const ok = options.okStatus ?? ((status: number) => status >= 200 && status < 300);
    if (!ok(response.status)) {
      throw new HttpError(
        `Request to ${new URL(state.url).host} failed with status code ${response.status}`,
        { method, url: state.url },
        { response: result },
      );
    }
    return result;
  } catch (error) {
    const failure = toRequestFailure(error, {
      method,
      url: state.url,
      timedOut: abort.state.timedOut,
      aborted: abort.controller.signal.aborted,
    });
    maybeReportRequestFailure(failure, {
      method,
      url: state.url,
      startedAt,
      timedOut: abort.state.timedOut,
      externalAborted: Boolean(externalSignal?.aborted),
    });
    throw failure;
  } finally {
    abort.cleanup();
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
