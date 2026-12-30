import type { Context } from "hono";
import { createMiddleware } from "hono/factory";
import type { AppEnv } from "./requestUser.ts";
import {
  API_CORS_EXPOSE_HEADERS,
  API_CORS_PREFLIGHT_HEADERS,
  isAppOrigin,
} from "../../lib/connectCors.ts";

const isPublic = (c: Context<AppEnv>) => {
  const { method, path } = c.req;
  return (
    path === "/rest" ||
    path.startsWith("/rest/") ||
    ((method === "GET" || method === "HEAD") &&
      (path.startsWith("/api/image-proxy/") || path.startsWith("/api/deezer/preview/")))
  );
};

export const appOrigin = (process.env.AURRAL_APP_ORIGIN || "https://music.aurral.org").replace(
  /\/+$/,
  "",
);

const allowedOrigins = new Set(
  (process.env.CORS_ORIGIN || "")
    .split(",")
    .map((origin) => origin.trim())
    .filter(Boolean),
);

const isAllowed = (origin: string, path: string) =>
  allowedOrigins.has(origin) || (isAppOrigin(origin, appOrigin) && path.startsWith("/api/"));

export const corsHeaders = createMiddleware<AppEnv>(async (c, next) => {
  const publicRoute = isPublic(c);
  if (!publicRoute) c.res.headers.append("Vary", "Origin");
  const origin = c.req.header("origin") ?? "";
  let allowOrigin: string | null = null;
  if (publicRoute) allowOrigin = "*";
  else if (isAllowed(origin, c.req.path)) allowOrigin = origin;
  if (!allowOrigin) return next();
  c.res.headers.set("Access-Control-Allow-Origin", allowOrigin);
  c.res.headers.set("Access-Control-Expose-Headers", API_CORS_EXPOSE_HEADERS);
  if (c.req.method !== "OPTIONS") return next();
  for (const [name, value] of Object.entries(API_CORS_PREFLIGHT_HEADERS)) {
    c.res.headers.set(name, value);
  }
  return c.body(null, 204);
});

const shareOrigin = (process.env.AURRAL_SHARE_ORIGIN || "https://aurral.org").replace(/\/+$/, "");

const connectSources = [
  "'self'",
  "ws:",
  "wss:",
  shareOrigin,
  process.env.AUTH_PROXY_DOMAIN,
  process.env.OIDC_DOMAIN,
].filter(Boolean);

const headers = Object.entries({
  "Content-Security-Policy": [
    "default-src 'self'",
    "base-uri 'self'",
    "font-src 'self' data:",
    "form-action 'self'",
    "img-src 'self' data: blob: https:",
    "object-src 'none'",
    "script-src 'self' 'wasm-unsafe-eval'",
    "script-src-attr 'none'",
    "style-src 'self' 'unsafe-inline'",
    `connect-src ${connectSources.join(" ")}`,
    "media-src 'self' data: blob: https:",
    "frame-src 'self' https://www.youtube-nocookie.com https://www.youtube.com",
  ].join(";"),
  "Cross-Origin-Opener-Policy": "same-origin-allow-popups",
  "Origin-Agent-Cluster": "?1",
  "Referrer-Policy": "no-referrer",
  "Strict-Transport-Security": "max-age=31536000; includeSubDomains",
  "X-Content-Type-Options": "nosniff",
  "X-DNS-Prefetch-Control": "off",
  "X-Download-Options": "noopen",
  "X-Frame-Options": "SAMEORIGIN",
  "X-Permitted-Cross-Domain-Policies": "none",
  "X-XSS-Protection": "0",
});

// Connect serves no pages, but the image proxy can return a remote SVG, which runs scripts when opened.
const connectHeaders = Object.entries({
  "Content-Security-Policy": "default-src 'self'; script-src 'none'; frame-ancestors 'none'",
  "Referrer-Policy": "no-referrer",
  "Strict-Transport-Security": "max-age=31536000; includeSubDomains",
  "X-Content-Type-Options": "nosniff",
});

export const securityHeaders = createMiddleware<AppEnv>(async (c, next) => {
  for (const [name, value] of headers) c.res.headers.set(name, value);
  c.res.headers.set("Cross-Origin-Resource-Policy", isPublic(c) ? "cross-origin" : "same-origin");
  await next();
});

export const connectSecurityHeaders = createMiddleware<AppEnv>(async (c, next) => {
  for (const [name, value] of connectHeaders) c.res.headers.set(name, value);
  c.res.headers.set("Cross-Origin-Resource-Policy", isPublic(c) ? "cross-origin" : "same-origin");
  await next();
});
