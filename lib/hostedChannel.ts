import { parseNightlyVersion } from "./release-version.ts";

export type HostedChannel = "stable" | "nightly";

export const HOSTED_CHANNEL_COOKIE = "aurral_channel";
export const DEFAULT_HOSTED_CHANNEL: HostedChannel = "stable";

export const isHostedChannel = (value: unknown): value is HostedChannel =>
  value === "stable" || value === "nightly";

export const normalizeHostedChannel = (value: unknown): HostedChannel =>
  value === "nightly" ? "nightly" : DEFAULT_HOSTED_CHANNEL;

export const channelForServerVersion = (version: string | undefined): HostedChannel =>
  parseNightlyVersion(version) ? "nightly" : "stable";

export const channelFromCookieHeader = (cookieHeader: string | null | undefined): HostedChannel => {
  if (!cookieHeader) return DEFAULT_HOSTED_CHANNEL;
  for (const part of cookieHeader.split(";")) {
    const eq = part.indexOf("=");
    if (eq === -1) continue;
    if (part.slice(0, eq).trim() !== HOSTED_CHANNEL_COOKIE) continue;
    return normalizeHostedChannel(part.slice(eq + 1).trim());
  }
  return DEFAULT_HOSTED_CHANNEL;
};
