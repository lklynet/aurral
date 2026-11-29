import { parseServerProbe } from "../../../lib/desktop.ts";
import { desktop } from "../utils/desktop.ts";

const fetchProbe = async (address: string) => {
  const response = await fetch(`${address}/api/health/bootstrap`, {
    credentials: "omit",
    cache: "no-store",
    signal: AbortSignal.timeout(10_000),
  });
  return response.ok ? parseServerProbe(await response.json()) : null;
};

export const checkServer = async (address: string) => {
  const probe = desktop ? await desktop.invoke("server:probe", address) : await fetchProbe(address);
  if (!probe) throw new Error("Not an Aurral server");
  return probe;
};
