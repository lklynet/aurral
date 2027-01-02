import { addLinkPreview } from "./linkPreview.ts";
import { serveCatalog, type CatalogEnv } from "./metadataProvider.ts";
import { channelFromCookieHeader } from "../lib/hostedChannel.ts";

type Fetcher = { fetch: (request: Request) => Promise<Response> };

type HostedRouterEnv = CatalogEnv & {
  STABLE: Fetcher;
  NIGHTLY: Fetcher;
};

const isImmutableAssetPath = (pathname: string) => pathname.startsWith("/assets/");

const isHtmlResponse = (headers: Headers) =>
  (headers.get("content-type") ?? "").toLowerCase().includes("text/html");

const addVaryCookie = (headers: Headers) => {
  const vary = headers.get("Vary");
  if (!vary) {
    headers.set("Vary", "Cookie");
    return;
  }
  if (!vary.split(",").some((token) => token.trim().toLowerCase() === "cookie")) {
    headers.set("Vary", `${vary}, Cookie`);
  }
};

export const routeHostedRequest = async (request: Request, env: HostedRouterEnv) => {
  const url = new URL(request.url);
  if (url.pathname.startsWith("/catalog/")) return serveCatalog(request, env);
  const channel = channelFromCookieHeader(request.headers.get("cookie"));
  const target = channel === "nightly" ? env.NIGHTLY : env.STABLE;
  const upstream = await target.fetch(request);

  if (isImmutableAssetPath(url.pathname)) return upstream;

  const headers = new Headers(upstream.headers);
  addVaryCookie(headers);
  const isHtml = isHtmlResponse(headers);
  if (isHtml) {
    headers.set("Cache-Control", "no-store");
    headers.delete("Content-Length");
    headers.delete("ETag");
  } else if (!headers.has("Cache-Control")) {
    headers.set("Cache-Control", "private, no-cache");
  }
  const body = isHtml ? await addLinkPreview(await upstream.text(), request, env) : upstream.body;
  return new Response(body, {
    status: upstream.status,
    statusText: upstream.statusText,
    headers,
  });
};

export default {
  fetch: routeHostedRequest,
};
