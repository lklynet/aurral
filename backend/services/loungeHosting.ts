import path from "node:path";
import { getShareInstance, SHARE_ORIGIN } from "./shareLinks/store.ts";

const normalizeOrigin = (value: string) => {
  const raw = String(value || "")
    .trim()
    .replace(/\/+$/, "");
  if (!raw) return null;
  try {
    const url = new URL(raw);
    if (url.protocol !== "http:" && url.protocol !== "https:") return null;
    return url.origin;
  } catch {
    return null;
  }
};

// Set AURRAL_LOUNGE_ORIGIN to this server's public URL to serve Lounge guest links directly,
// instead of the hosted aurral.org guest page and lookup.
export function getLoungeOrigin() {
  return normalizeOrigin(process.env.AURRAL_LOUNGE_ORIGIN || "");
}

export function isLocalLoungeHosting() {
  return getLoungeOrigin() !== null;
}

export function buildLoungeInviteUrl(shareToken: string) {
  const origin = getLoungeOrigin() ?? SHARE_ORIGIN;
  return `${origin}/l/${getShareInstance().id}/${shareToken}`;
}

export const LOUNGE_GUEST_ASSETS = new Map<
  string,
  { file: readonly string[]; contentType: string }
>([
  ["/lounge-page.js", { file: ["lounge-page.js"], contentType: "text/javascript; charset=utf-8" }],
  ["/lounge-page.css", { file: ["lounge-page.css"], contentType: "text/css; charset=utf-8" }],
  ["/lounge-music-icon.svg", { file: ["lounge-music-icon.svg"], contentType: "image/svg+xml" }],
  [
    "/fonts/inter-latin-opsz-normal.woff2",
    {
      file: ["fonts", "inter-latin-opsz-normal.woff2"],
      contentType: "font/woff2",
    },
  ],
  ["/logo.svg", { file: ["logo.svg"], contentType: "image/svg+xml" }],
  ["/favicon.ico", { file: ["favicon.ico"], contentType: "image/x-icon" }],
  ["/favicon.svg", { file: ["favicon.svg"], contentType: "image/svg+xml" }],
  ["/icon-192.png", { file: ["icon-192.png"], contentType: "image/png" }],
  ["/apple-touch-icon.png", { file: ["apple-touch-icon.png"], contentType: "image/png" }],
]);

export function loungeGuestAssetPath(file: readonly string[]) {
  return path.resolve(import.meta.dirname, "..", "..", "web", ...file);
}
