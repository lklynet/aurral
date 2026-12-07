import { getApiErrorBody } from "./api/errors.ts";
import { asApiError, setStoredAuth } from "./api/core.ts";
import { parseResponse } from "hono/client";
import { authClient } from "./api/clients/auth.ts";
import { usersClient } from "./api/clients/users.ts";
import { desktop } from "./desktop.ts";
import {
  activeServer,
  continueOnServer,
  HOSTED,
  isConnectServer,
  saveServer,
  updateActiveServer,
} from "./server.ts";

export const isReauthRequiredError = (err: unknown) =>
  asApiError(err)?.response?.status === 401 && getApiErrorBody(err)?.error === "reauth_required";

function exchangeFailureMessage(reason: string | undefined) {
  if (reason === "offline") return "Couldn't reach your server. Try again.";
  if (reason === "account_not_linked") {
    return "That aurral.org account isn't linked to this server.";
  }
  if (reason === "rate_limited") return "Too many attempts. Wait a minute, then try again.";
  return "Couldn't confirm on aurral.org. Try again.";
}

async function resolveDesktopConnectTarget(token: string) {
  if (activeServer?.instanceId && activeServer.connectUrl) {
    return { instanceId: activeServer.instanceId, connectUrl: activeServer.connectUrl };
  }
  const { fetchConnectServers } = await import("../hosted/connectAuth.ts");
  const discovered = await fetchConnectServers(token);
  if (!discovered.ok) {
    throw new Error("Couldn't reach aurral.org to confirm your server. Try again.");
  }
  const target = discovered.data.servers.find((entry) =>
    activeServer?.instanceId
      ? entry.instanceId === activeServer.instanceId
      : entry.connectUrl === (activeServer?.connectUrl ?? activeServer?.address),
  );
  if (!target) {
    throw new Error("That aurral.org account isn't linked to your current server.");
  }
  return target;
}

async function reauthDesktopConnectSession(
  desktopBridge: NonNullable<typeof desktop>,
  expectedUserId: number | null,
  expectedUsername: string | null,
) {
  const { exchangeServerSession, signInWithDesktop } = await import("../hosted/connectAuth.ts");
  const signed = await signInWithDesktop(desktopBridge);
  if (!signed.ok) {
    if (signed.cancelled) return false;
    throw new Error("Couldn't confirm on aurral.org. Try again.");
  }
  const target = await resolveDesktopConnectTarget(signed.session.token);
  const exchanged = await exchangeServerSession(signed.session.token, target, {
    preferredAddress: activeServer?.address,
  });
  if (!exchanged.ok) throw new Error(exchangeFailureMessage(exchanged.reason));
  const userMismatch =
    (expectedUserId !== null && exchanged.userId !== expectedUserId) ||
    (expectedUsername !== null && exchanged.username.toLowerCase() !== expectedUsername);
  if (userMismatch) {
    throw new Error("That aurral.org account belongs to a different user on this server.");
  }
  if (activeServer && exchanged.address !== activeServer.address) {
    saveServer({
      ...activeServer,
      address: exchanged.address,
      token: exchanged.sessionToken,
      username: exchanged.username,
      instanceId: target.instanceId,
      connectUrl: target.connectUrl,
    });
    window.location.reload();
    return false;
  }
  updateActiveServer({ token: exchanged.sessionToken });
  return true;
}

function resolveExpectedReauthIdentity(expectedUser?: {
  id?: number | null;
  username?: string | null;
}) {
  const expectedUserId =
    typeof expectedUser?.id === "number" && Number.isInteger(expectedUser.id)
      ? expectedUser.id
      : null;
  const expectedUsername =
    (expectedUser?.username ?? activeServer?.username ?? "").trim().toLowerCase() || null;
  return { expectedUserId, expectedUsername };
}

export async function reauthConnectSession(expectedUser?: {
  id?: number | null;
  username?: string | null;
}): Promise<boolean> {
  const { expectedUserId, expectedUsername } = resolveExpectedReauthIdentity(expectedUser);
  if (desktop) {
    return reauthDesktopConnectSession(desktop, expectedUserId, expectedUsername);
  }

  const { startConnectSignIn } = await import("../hosted/connectAuth.ts");
  await startConnectSignIn({
    returnTo: window.location.pathname + window.location.search,
    instanceId: activeServer?.instanceId ?? null,
    serverAddress: activeServer?.connectUrl ?? activeServer?.address ?? null,
    expectedUserId,
    expectedUsername,
  });
  return false;
}

function reauthPasswordErrorMessage(err: unknown) {
  const status = asApiError(err)?.response?.status;
  const body = getApiErrorBody(err);
  if (status === 429) {
    return body?.message || "Too many attempts. Wait a bit before trying again.";
  }
  if (body?.error === "no_local_password") {
    return body.message || "This account has no local password. Sign out and back in to continue.";
  }
  if (body?.error === "password_sign_in_disabled") {
    return body.message || "Password sign-in is turned off. Sign in with SSO.";
  }
  return "That password wasn't correct.";
}

async function tryHostedPasswordlessReauth(): Promise<{ handled: boolean; ok: boolean }> {
  if (!HOSTED) return { handled: false, ok: false };
  const identities = await parseResponse(usersClient.me.identities.$get()).catch(() => null);
  if (identities?.hasLocalPassword !== false) return { handled: false, ok: false };
  if (!isConnectServer(activeServer)) {
    continueOnServer();
    return { handled: true, ok: false };
  }
  try {
    return { handled: true, ok: await reauthConnectSession() };
  } catch (err) {
    window.alert(err instanceof Error ? err.message : "Couldn't confirm on aurral.org.");
    return { handled: true, ok: false };
  }
}

export async function promptReauth() {
  const hostedResult = await tryHostedPasswordlessReauth();
  if (hostedResult.handled) return hostedResult.ok;
  const password = window.prompt("Enter your password to continue:");
  if (!password) return false;
  try {
    const res = await parseResponse(
      authClient.reauth.$post({ json: { currentPassword: password } }),
    );
    if ("token" in res && typeof res.token === "string" && res.token) {
      setStoredAuth({ token: res.token });
    }
    return true;
  } catch (err) {
    window.alert(reauthPasswordErrorMessage(err));
    return false;
  }
}
