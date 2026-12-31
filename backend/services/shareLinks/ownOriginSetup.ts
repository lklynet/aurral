import { asAppError } from "../../../lib/errors.ts";
import { logger } from "../logger.ts";
import { getOwnShareOrigin, saveOwnShareOrigin, whileVerifying } from "./ownOrigin.ts";
import {
  callLookup,
  isOwnShareOriginFailing,
  isSharing,
  reconcileShareTunnel,
  resetOwnShareOrigin,
} from "./tunnel.ts";

export function getOwnShareOriginStatus() {
  const origin = getOwnShareOrigin();
  return { origin, failing: origin !== null && isOwnShareOriginFailing() };
}

// Returns why aurral.org refused the address, or null once it is in use.
export async function useOwnShareOrigin(origin: string) {
  try {
    await whileVerifying(() => callLookup("PUT", { url: origin }));
  } catch (error) {
    const failure = asAppError(error);
    logger.warn("share", `Could not verify ${origin} for sharing:`, { message: failure?.message });
    return failure?.status === 400 || failure?.status === 422 ? "unverified" : "unavailable";
  }
  saveOwnShareOrigin(origin);
  resetOwnShareOrigin();
  if (isSharing()) void reconcileShareTunnel();
  else await callLookup("DELETE", {}).catch(() => {});
  return null;
}

export function stopOwnShareOrigin() {
  saveOwnShareOrigin(null);
  resetOwnShareOrigin();
  void reconcileShareTunnel();
}
