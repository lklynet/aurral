import {
  channelForServerVersion,
  HOSTED_CHANNEL_COOKIE,
  normalizeHostedChannel,
  type HostedChannel,
} from "../../../lib/hostedChannel.ts";
import { desktop } from "../utils/desktop.ts";

const SWITCH_GUARD_KEY = "aurral.hostedChannelSwitch";
const COOKIE_MAX_AGE_SECONDS = 31_536_000;

export const currentHostedChannel = (): HostedChannel =>
  normalizeHostedChannel(import.meta.env.VITE_RELEASE_CHANNEL);

export const setHostedChannelCookie = (channel: HostedChannel) => {
  const secure = window.location.protocol === "https:" ? "; Secure" : "";
  document.cookie = `${HOSTED_CHANNEL_COOKIE}=${channel}; Path=/; Max-Age=${COOKIE_MAX_AGE_SECONDS}; SameSite=Lax${secure}`;
};

export const needsHostedChannelSwitch = (serverVersion: string | undefined) =>
  !desktop && channelForServerVersion(serverVersion) !== currentHostedChannel();

export const switchHostedChannelIfNeeded = (
  serverVersion: string | undefined,
  options?: {
    current?: HostedChannel;
    reload?: () => void;
    setCookie?: (channel: HostedChannel) => void;
  },
): boolean => {
  if (desktop) return false;
  const current = options?.current ?? currentHostedChannel();
  const desired = channelForServerVersion(serverVersion);

  let previousAttempt: string | null = null;
  try {
    previousAttempt = sessionStorage.getItem(SWITCH_GUARD_KEY);
    if (desired === current) {
      if (previousAttempt !== null) sessionStorage.removeItem(SWITCH_GUARD_KEY);
      return false;
    }
    const attempt = `${current}->${desired}`;
    if (previousAttempt === attempt) {
      sessionStorage.removeItem(SWITCH_GUARD_KEY);
      return false;
    }
    sessionStorage.setItem(SWITCH_GUARD_KEY, attempt);
  } catch {
    return false;
  }

  (options?.setCookie ?? setHostedChannelCookie)(desired);
  (options?.reload ?? (() => window.location.reload()))();
  return true;
};
