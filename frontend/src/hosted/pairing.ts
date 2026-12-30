import { isRecord } from "../../../lib/isRecord.ts";
import type { SavedServer } from "../utils/server.ts";

const pairError = (status: number | null) => {
  if (status === 401) {
    return "This code has expired or was already used. Get a new one in Settings on your server.";
  }
  if (status === 429) return "Too many attempts. Wait a few minutes, then try again.";
  if (status === null) return "Couldn't reach this server.";
  return "Something went wrong. Try again.";
};

/** Trades a code from Settings on the server for a session of this device's own. */
export async function pairWithServer(
  address: string,
  code: string,
): Promise<{ server: SavedServer } | { error: string }> {
  const response = await fetch(`${address}/api/auth/pair`, {
    method: "POST",
    credentials: "omit",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ code }),
    signal: AbortSignal.timeout(15_000),
  }).catch(() => null);
  const body: unknown = response?.ok ? await response.json().catch(() => null) : null;
  const user = isRecord(body) && isRecord(body.user) ? body.user : null;
  if (!isRecord(body) || typeof body.token !== "string" || typeof user?.username !== "string") {
    return { error: pairError(response?.status ?? null) };
  }
  return { server: { address, token: body.token, username: user.username } };
}
