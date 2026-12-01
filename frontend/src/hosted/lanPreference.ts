import { DESKTOP_API_FEATURE, type ServerProbe } from "../../../lib/desktop.ts";
import type { SavedServer } from "../utils/server.ts";

export type ServerProbeFn = (address: string, timeoutMs?: number) => Promise<ServerProbe | null>;

const LAN_PICKER_TIMEOUT_MS = 1_200;
const LAN_STARTUP_TIMEOUT_MS = 700;
const LAN_CURRENT_TIMEOUT_MS = 1_200;

function normalizeLanHint(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    const url = new URL(trimmed);
    if ((url.protocol !== "http:" && url.protocol !== "https:") || url.username || url.password) {
      return null;
    }
    return `${url.origin}${url.pathname.replace(/\/+$/, "")}`;
  } catch {
    return null;
  }
}

export function validLanHints(hints: readonly string[] | undefined, exclude?: string): string[] {
  if (!hints?.length) return [];
  const seen = new Set<string>(exclude ? [exclude] : []);
  const result: string[] = [];
  for (const hint of hints) {
    const normalized = normalizeLanHint(hint);
    if (normalized && !seen.has(normalized)) {
      seen.add(normalized);
      result.push(normalized);
    }
  }
  return result;
}

export async function findMatchingLanServer(
  lanHints: readonly string[] | undefined,
  instanceId: string,
  probe: ServerProbeFn,
  options: { timeoutMs?: number; exclude?: string; requireDesktopFeature?: boolean } = {},
): Promise<{ address: string; server: ServerProbe } | null> {
  const candidates = validLanHints(lanHints, options.exclude);
  if (candidates.length === 0) return null;
  const timeoutMs = options.timeoutMs ?? LAN_PICKER_TIMEOUT_MS;
  const requireDesktop = options.requireDesktopFeature ?? true;

  return new Promise((resolve) => {
    let remaining = candidates.length;
    let settled = false;
    const finish = (match: { address: string; server: ServerProbe } | null) => {
      if (settled) return;
      if (match) {
        settled = true;
        resolve(match);
        return;
      }
      remaining -= 1;
      if (remaining <= 0) {
        settled = true;
        resolve(null);
      }
    };

    for (const address of candidates) {
      void probe(address, timeoutMs)
        .then((server) => {
          const valid =
            server !== null &&
            server.connectInstanceId === instanceId &&
            (!requireDesktop || server.features.includes(DESKTOP_API_FEATURE));
          finish(valid ? { address, server } : null);
        })
        .catch(() => finish(null));
    }
  });
}

export async function resolveServerConnection(
  saved: Pick<SavedServer, "address" | "instanceId" | "connectUrl" | "lanHints">,
  probe: ServerProbeFn,
  options: { allowLan: boolean },
): Promise<{ address: string; server: ServerProbe } | null> {
  const safeProbe = (address: string, timeoutMs?: number) =>
    probe(address, timeoutMs).catch(() => null);

  if (!options.allowLan || !saved.connectUrl || !saved.instanceId) {
    const server = await safeProbe(saved.address);
    return server ? { address: saved.address, server } : null;
  }

  const { connectUrl, instanceId } = saved;

  if (saved.address !== connectUrl) {
    const current = await safeProbe(saved.address, LAN_CURRENT_TIMEOUT_MS);
    if (
      current &&
      current.connectInstanceId === instanceId &&
      current.features.includes(DESKTOP_API_FEATURE)
    ) {
      return { address: saved.address, server: current };
    }
    const connectPromise = safeProbe(connectUrl);
    const otherLan = await findMatchingLanServer(saved.lanHints, instanceId, safeProbe, {
      timeoutMs: LAN_STARTUP_TIMEOUT_MS,
      exclude: saved.address,
    });
    if (otherLan) return otherLan;
    const remote = await connectPromise;
    return remote ? { address: connectUrl, server: remote } : null;
  }

  const lanCandidates = validLanHints(saved.lanHints, connectUrl);
  if (lanCandidates.length === 0) {
    const remote = await safeProbe(connectUrl);
    return remote ? { address: connectUrl, server: remote } : null;
  }

  const connectPromise = safeProbe(connectUrl);
  const lan = await findMatchingLanServer(lanCandidates, instanceId, safeProbe, {
    timeoutMs: LAN_STARTUP_TIMEOUT_MS,
  });
  if (lan) return lan;
  const remote = await connectPromise;
  return remote ? { address: connectUrl, server: remote } : null;
}
