import { ANDROID_ORIGIN, DESKTOP_ORIGIN } from "./desktop.ts";

// The relay answers preflights itself, so a header added here needs a relay deploy before servers use it.
export const API_CORS_EXPOSE_HEADERS = "Content-Range, Content-Disposition, X-Aurral-Loudness";
export const API_CORS_PREFLIGHT_HEADERS = {
  "Access-Control-Allow-Methods": "GET,HEAD,PUT,PATCH,POST,DELETE",
  "Access-Control-Allow-Headers": "Content-Type, Authorization, Range",
  "Access-Control-Max-Age": "7200",
};

export const SHARE_CORS_EXPOSE_HEADERS = "Content-Length, Content-Range, Content-Disposition";
export const shareCorsPreflightHeaders = (path: string) => {
  const isLounge = path.startsWith("/share/lounge/");
  return {
    "Access-Control-Allow-Methods": isLounge ? "GET, HEAD, POST" : "GET, HEAD",
    "Access-Control-Allow-Headers": isLounge
      ? "Range, Authorization, Content-Type"
      : "Range, Authorization",
    "Access-Control-Max-Age": "86400",
  };
};

export const isAppOrigin = (origin: string | undefined, appOrigin: string): origin is string =>
  origin === appOrigin || origin === DESKTOP_ORIGIN || origin === ANDROID_ORIGIN;
