import { parseServerProbe } from "../../../lib/desktop.ts";
import { desktop } from "../utils/desktop.ts";

const fetchProbe = async (address: string, timeoutMs = 10_000) => {
  const response = await fetch(`${address}/api/health/bootstrap`, {
    credentials: "omit",
    cache: "no-store",
    signal: AbortSignal.timeout(timeoutMs),
  });
  return response.ok ? parseServerProbe(await response.json()) : null;
};

export const checkServer = async (address: string, timeoutMs?: number) => {
  const probe = desktop
    ? await desktop.invoke("server:probe", address, timeoutMs)
    : await fetchProbe(address, timeoutMs);
  if (!probe) throw new Error("Not an Aurral server");
  return probe;
};
