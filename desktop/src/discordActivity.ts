import type { NowPlaying } from "../../lib/desktop.ts";

export type DiscordActivity = {
  type: 2;
  status_display_type: 2;
  details?: string;
  state?: string;
  timestamps?: { start?: number; end?: number };
  assets?: { large_image: string; large_text?: string };
};

const MAX_TEXT_LENGTH = 128;
const MAX_ARTWORK_URL_LENGTH = 256;

const discordText = (value: string | null | undefined) => {
  const trimmed = value?.trim().slice(0, MAX_TEXT_LENGTH);
  if (!trimmed) return undefined;
  return trimmed.length === 1 ? `${trimmed}\u200b` : trimmed;
};

const hasUnsupportedUrlParts = (url: URL) =>
  url.protocol !== "https:" ||
  Boolean(url.username) ||
  Boolean(url.password) ||
  Boolean(url.port) ||
  Boolean(url.search) ||
  Boolean(url.hash);

const PUBLIC_ARTWORK_HOSTS = new Set([
  "img.aurral.org",
  "caa.aurral.org",
  "coverartarchive.org",
  "i.scdn.co",
  "cdn-images.dzcdn.net",
  "e-cdns-images.dzcdn.net",
  "lastfm.freetls.fastly.net",
]);

const isTrustedArtworkHost = (url: URL) => {
  const hostname = url.hostname.toLowerCase();
  return (
    PUBLIC_ARTWORK_HOSTS.has(hostname) ||
    /^is\d+(?:-ssl)?\.mzstatic\.com$/.test(hostname) ||
    (/(^|\.)archive\.org$/.test(hostname) &&
      /^\/download\/mbid-[a-f0-9-]{36}\//i.test(url.pathname))
  );
};

export const isDiscordArtworkUrl = (value: string | null | undefined): value is string => {
  if (!value || value.length > MAX_ARTWORK_URL_LENGTH) return false;
  try {
    const url = new URL(value);
    return !hasUnsupportedUrlParts(url) && isTrustedArtworkHost(url);
  } catch {
    return false;
  }
};

const buildTimestamps = (track: NonNullable<NowPlaying>, now: number) => {
  if (
    !track.playing ||
    typeof track.positionMs !== "number" ||
    !Number.isFinite(track.positionMs) ||
    typeof track.durationMs !== "number" ||
    !Number.isFinite(track.durationMs) ||
    track.durationMs <= 0
  ) {
    return undefined;
  }
  const duration = Math.floor(track.durationMs / 1000);
  if (duration <= 0) return undefined;
  const position = Math.min(Math.max(Math.floor(track.positionMs / 1000), 0), duration);
  const current = Math.floor(now / 1000);
  return {
    start: current - position,
    end: current + (duration - position),
  };
};

const buildAssets = (track: NonNullable<NowPlaying>, coverUrl?: string | null) => {
  if (!isDiscordArtworkUrl(coverUrl)) return undefined;
  const largeText = discordText(track.album);
  return {
    large_image: coverUrl,
    ...(largeText && { large_text: largeText }),
  };
};

export function buildDiscordActivity(
  track: NowPlaying,
  coverUrl?: string | null,
  now = Date.now(),
): DiscordActivity | null {
  if (!track) return null;
  const details = discordText(track.title);
  if (!details) return null;

  const activity: DiscordActivity = { type: 2, status_display_type: 2, details };
  const state = discordText(track.artist);
  if (state) activity.state = state;
  const timestamps = buildTimestamps(track, now);
  if (timestamps) activity.timestamps = timestamps;
  const assets = buildAssets(track, coverUrl);
  if (assets) activity.assets = assets;
  return activity;
}
