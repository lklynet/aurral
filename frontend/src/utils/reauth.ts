import { parseResponse } from "hono/client";
import type { ConnectSession } from "../hosted/connectAuth.ts";
import { authClient } from "./api/clients/auth.ts";
import { asApiError, setStoredAuth } from "./api/core.ts";
import { getApiErrorBody, readApiError } from "./api/errors.ts";
import {
  activeServer,
  HOSTED,
  isConnectServer,
  updateActiveServer,
  type SavedServer,
} from "./server.ts";

export type ReauthMethod = "password" | "hub" | "oidc" | "google";

const VALID_METHODS = new Set<string>(["password", "hub", "oidc", "google"]);

const PASSWORD_ERROR_DEFAULTS: Record<string, string> = {
  no_local_password: "This account has no local password. Sign out and back in to continue.",
  password_sign_in_disabled: "Password sign-in is turned off. Sign in with SSO.",
};

type ReauthHandler = (methods: ReauthMethod[] | null) => Promise<boolean>;

let registeredHandler: ReauthHandler | null = null;

export function registerReauthHandler(handler: ReauthHandler | null) {
  registeredHandler = handler;
  return () => {
    if (registeredHandler === handler) registeredHandler = null;
  };
}

export const isReauthRequiredError = (err: unknown) =>
  asApiError(err)?.response?.status === 401 && getApiErrorBody(err)?.error === "reauth_required";

export function getReauthMethodsFromError(err: unknown): ReauthMethod[] | null {
  const raw = getApiErrorBody(err)?.methods;
  if (!Array.isArray(raw)) return null;
  return raw.filter(
    (entry): entry is ReauthMethod => typeof entry === "string" && VALID_METHODS.has(entry),
  );
}

export function reauthPasswordErrorMessage(err: unknown): string {
  const { status, message, error } = readApiError(err);
  if (status === 429) return message || "Too many attempts. Wait a bit before trying again.";
  const mapped = error ? PASSWORD_ERROR_DEFAULTS[error] : undefined;
  if (mapped) return message || mapped;
  if (status === undefined) {
    return "Couldn't reach your Aurral server. Check that it's running and try again.";
  }
  return "That password wasn't correct.";
}

function storeReauthToken(res: unknown) {
  if (
    res &&
    typeof res === "object" &&
    "token" in res &&
    typeof res.token === "string" &&
    res.token
  ) {
    setStoredAuth({ token: res.token });
  }
}

export async function verifyPasswordReauth(password: string) {
  const res = await parseResponse(authClient.reauth.$post({ json: { currentPassword: password } }));
  storeReauthToken(res);
}

export type HubReauthResult = { ok: true } | { ok: false; cancelled?: boolean; error?: string };

async function startDirectHubReauth() {
  try {
    return {
      ok: true as const,
      started: await parseResponse(authClient.hub.direct.start.$post()),
    };
  } catch (err) {
    const failure = readApiError(err);
    const fallback =
      failure.status === undefined
        ? "Couldn't reach your Aurral server. Check that it's running and try again."
        : "Couldn't start Aurral confirmation. Try again.";
    return {
      ok: false as const,
      status: failure.status,
      error: failure.message || failure.error || fallback,
    };
  }
}

async function finishDirectHubReauth(hub: { code: string; state: string; verifier: string }) {
  try {
    const res = await parseResponse(authClient.reauth.$post({ json: { hub } }));
    storeReauthToken(res);
    return { ok: true as const };
  } catch (err) {
    const failure = readApiError(err);
    return {
      ok: false as const,
      code: failure.error,
      error:
        failure.message ||
        failure.error ||
        "Couldn't confirm your session. Sign out and back in to continue.",
    };
  }
}

async function resolveConnectReauthTarget(server: SavedServer, token: string) {
  if (server.instanceId && server.connectUrl) {
    return {
      ok: true as const,
      target: { instanceId: server.instanceId, connectUrl: server.connectUrl },
    };
  }
  const { fetchConnectServers } = await import("../hosted/connectAuth.ts");
  const discovered = await fetchConnectServers(token);
  if (!discovered.ok) {
    return {
      ok: false as const,
      error: "Couldn't reach aurral.org to confirm your server. Try again.",
    };
  }
  const target = discovered.data.servers.find((entry) =>
    server.instanceId
      ? entry.instanceId === server.instanceId
      : entry.connectUrl === (server.connectUrl ?? server.address),
  );
  if (!target) {
    return {
      ok: false as const,
      error: "That aurral.org account isn't linked to your current server.",
    };
  }
  return { ok: true as const, target };
}

async function fallbackConnectExchangeReauth(
  token: string,
  expectedUsername: string | null,
): Promise<HubReauthResult> {
  const server = activeServer;
  if (!HOSTED || !server || !isConnectServer(server)) {
    return { ok: false, error: "Couldn't confirm your session. Sign out and back in to continue." };
  }
  const resolved = await resolveConnectReauthTarget(server, token);
  if (!resolved.ok) return resolved;

  const { exchangeServerSession } = await import("../hosted/connectAuth.ts");
  const exchanged = await exchangeServerSession(token, resolved.target, {
    preferredAddress: server.address,
  });
  if (!exchanged.ok) {
    return {
      ok: false,
      error:
        exchanged.reason === "account_not_linked"
          ? "That aurral.org account isn't linked to this server."
          : "Couldn't confirm on aurral.org. Try again.",
    };
  }
  if (expectedUsername && exchanged.username.toLowerCase() !== expectedUsername) {
    return {
      ok: false,
      error: "That aurral.org account belongs to a different user on this server.",
    };
  }
  updateActiveServer({ token: exchanged.sessionToken });
  return { ok: true };
}

async function completeHubReauthWithSession(
  signed: ConnectSession,
  init: Awaited<ReturnType<typeof startDirectHubReauth>>,
  canConnectFallback: boolean,
): Promise<HubReauthResult> {
  const expectedUsername = activeServer?.username.trim().toLowerCase() || null;
  if (!init.ok) {
    return fallbackConnectExchangeReauth(signed.token, expectedUsername);
  }
  const { approveHubServerSignIn } = await import("../hosted/connectAuth.ts");
  const approved = await approveHubServerSignIn(
    signed.token,
    init.started.requestId,
    init.started.origin,
  );
  if (!approved.ok) {
    return {
      ok: false,
      error:
        approved.reason === "rate_limited"
          ? "Too many attempts. Wait a minute and try again."
          : "Couldn't finish confirming with aurral.org. Try again.",
    };
  }
  const finished = await finishDirectHubReauth({
    code: approved.code,
    state: init.started.state,
    verifier: init.started.verifier,
  });
  if (!finished.ok && finished.code === "no_local_password" && canConnectFallback) {
    return fallbackConnectExchangeReauth(signed.token, expectedUsername);
  }
  return finished;
}

export async function verifyHubReauth(
  signIn: (options: {
    hubOrigin?: string | null;
    title?: string;
    subtitle?: string;
    confirmLabel?: (handle: string) => string;
    forceFresh?: boolean;
  }) => Promise<ConnectSession | null>,
  options: { onRestoreSession?: (previous: ConnectSession | null) => void } = {},
): Promise<HubReauthResult> {
  const { readConnectSession, writeConnectSession } = await import("../hosted/connectAuth.ts");
  const init = await startDirectHubReauth();
  const canConnectFallback = Boolean(HOSTED && isConnectServer(activeServer));
  const legacyStartMissing = !init.ok && (init.status === 404 || init.status === 403);
  if (!init.ok && !(canConnectFallback && legacyStartMissing)) {
    return init;
  }

  const origin = init.ok ? init.started.origin : undefined;
  const previousSession = readConnectSession(origin);
  const signed = await signIn({
    hubOrigin: origin,
    forceFresh: true,
    title: "Confirm your Aurral account",
    subtitle: "Sign in again to continue.",
    confirmLabel: (handle) => `Confirm as @${handle}`,
  });
  if (!signed) return { ok: false, cancelled: true };

  const result = await completeHubReauthWithSession(signed, init, canConnectFallback);
  if (!result.ok) {
    writeConnectSession(previousSession);
    options.onRestoreSession?.(previousSession);
  }
  return result;
}

export async function promptReauth(errorOrMethods?: unknown): Promise<boolean> {
  if (!registeredHandler) return false;
  const methods = Array.isArray(errorOrMethods)
    ? errorOrMethods.filter(
        (entry): entry is ReauthMethod => typeof entry === "string" && VALID_METHODS.has(entry),
      )
    : getReauthMethodsFromError(errorOrMethods);
  return registeredHandler(methods);
}
