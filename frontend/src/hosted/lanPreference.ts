import type { ServerProbe } from "../../../lib/desktop.ts";
import { INSTALLED_APP_FEATURE, type SavedServer } from "../utils/server.ts";

type ServerProbeFn = (address: string, timeoutMs?: number) => Promise<ServerProbe | null>;

const LAN_PICKER_TIMEOUT_MS = 600;
const LAN_STARTUP_TIMEOUT_MS = 1_200;
const LAN_HEAD_START_MS = 450;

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

function validLanHints(hints: readonly string[] | undefined, exclude?: string): string[] {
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
  options: { timeoutMs?: number; requireDesktopFeature?: boolean } = {},
): Promise<{ address: string; server: ServerProbe } | null> {
  const candidates = validLanHints(lanHints);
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
            (!requireDesktop || server.features.includes(INSTALLED_APP_FEATURE));
          finish(valid ? { address, server } : null);
        })
        .catch(() => finish(null));
    }
  });
}

async function resolveLanOrConnect(
  lanCandidates: readonly string[],
  connectUrl: string,
  instanceId: string,
  safeProbe: ServerProbeFn,
) {
  const connectProbe = safeProbe(connectUrl);
  const headStart = new Promise((resolve) => setTimeout(resolve, LAN_HEAD_START_MS));
  const lanProbe = findMatchingLanServer(lanCandidates, instanceId, safeProbe, {
    timeoutMs: LAN_STARTUP_TIMEOUT_MS,
  });
  const lan = await Promise.race([
    lanProbe,
    Promise.all([connectProbe, headStart]).then(([remote]) => (remote ? null : lanProbe)),
  ]);
  if (lan) return lan;
  const remote = await connectProbe;
  return remote ? { address: connectUrl, server: remote } : null;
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
  const rawLanCandidates =
    saved.address !== connectUrl
      ? [saved.address, ...(saved.lanHints ?? [])]
      : (saved.lanHints ?? []);
  const lanCandidates = validLanHints(rawLanCandidates, connectUrl);
  if (lanCandidates.length === 0) {
    const remote = await safeProbe(connectUrl);
    return remote ? { address: connectUrl, server: remote } : null;
  }
  return resolveLanOrConnect(lanCandidates, connectUrl, instanceId, safeProbe);
}
