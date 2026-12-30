import { parseServerProbe } from "../../../lib/desktop.ts";
import {
  getBootBootstrapPromise,
  peekBootBootstrap,
  seedBootBootstrap,
} from "../utils/bootPrefetch.ts";
import { desktop } from "../utils/desktop.ts";
import { activeServer } from "../utils/server.ts";

const raceTimeout = <T>(promise: Promise<T>, timeoutMs: number): Promise<T | null> =>
  new Promise((resolve) => {
    const timer = setTimeout(() => resolve(null), timeoutMs);
    promise
      .then((value) => {
        clearTimeout(timer);
        resolve(value);
      })
      .catch(() => {
        clearTimeout(timer);
        resolve(null);
      });
  });

const reusePreloadedProbe = async (address: string, timeoutMs: number) => {
  if (address !== activeServer?.address) return null;
  const immediate = peekBootBootstrap();
  if (immediate) return parseServerProbe(immediate);
  const pending = getBootBootstrapPromise();
  if (!pending) return null;
  const loaded = await raceTimeout(pending, timeoutMs);
  return loaded ? parseServerProbe(loaded) : null;
};

const fetchProbe = async (address: string, timeoutMs = 10_000, token?: string) => {
  const deadline = Date.now() + timeoutMs;
  const preloaded = await reusePreloadedProbe(address, timeoutMs);
  if (preloaded) return preloaded;
  const response = await fetch(`${address}/api/health/bootstrap`, {
    credentials: "omit",
    cache: "no-store",
    ...(token && { headers: { Authorization: `Bearer ${token}` } }),
    signal: AbortSignal.timeout(Math.max(0, deadline - Date.now())),
  });
  if (!response.ok) return null;
  const body: unknown = await response.json();
  const probe = parseServerProbe(body);
  if (probe && address === activeServer?.address) {
    seedBootBootstrap(address, body);
  }
  return probe;
};

export const checkServer = async (
  address: string,
  timeoutMs?: number,
  options?: { token?: string },
) => {
  const probe = desktop
    ? await desktop.invoke("server:probe", address, timeoutMs)
    : await fetchProbe(address, timeoutMs, options?.token);
  if (!probe) throw new Error("Not an Aurral server");
  return probe;
};
