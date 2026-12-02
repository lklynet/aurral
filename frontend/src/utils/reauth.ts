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

export async function reauthConnectSession(expectedUser?: {
  id?: number | null;
  username?: string | null;
}): Promise<boolean> {
  const { exchangeServerSession, fetchConnectServers, signInWithDesktop, startConnectSignIn } =
    await import("../hosted/connectAuth.ts");
  const expectedUserId =
    typeof expectedUser?.id === "number" && Number.isInteger(expectedUser.id)
      ? expectedUser.id
      : null;
  const expectedUsername =
    (expectedUser?.username ?? activeServer?.username ?? "").trim().toLowerCase() || null;

  if (desktop) {
    const signed = await signInWithDesktop(desktop);
    if (!signed.ok) {
      if (signed.cancelled) return false;
      throw new Error("Couldn't confirm on aurral.org. Try again.");
    }
    let target =
      activeServer?.instanceId && activeServer.connectUrl
        ? { instanceId: activeServer.instanceId, connectUrl: activeServer.connectUrl }
        : null;
    if (!target) {
      const discovered = await fetchConnectServers(signed.session.token);
      if (!discovered.ok) {
        throw new Error("Couldn't reach aurral.org to confirm your server. Try again.");
      }
      target =
        discovered.data.servers.find((entry) =>
          activeServer?.instanceId
            ? entry.instanceId === activeServer.instanceId
            : entry.connectUrl === (activeServer?.connectUrl ?? activeServer?.address),
        ) ?? null;
    }
    if (!target) {
      throw new Error("That aurral.org account isn't linked to your current server.");
    }
    const exchanged = await exchangeServerSession(signed.session.token, target, {
      preferredAddress: activeServer?.address,
    });
    if (!exchanged.ok) {
      const message =
        exchanged.reason === "offline"
          ? "Couldn't reach your server. Try again."
          : exchanged.reason === "account_not_linked"
            ? "That aurral.org account isn't linked to this server."
            : exchanged.reason === "rate_limited"
              ? "Too many attempts. Wait a minute, then try again."
              : "Couldn't confirm on aurral.org. Try again.";
      throw new Error(message);
    }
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

  await startConnectSignIn({
    returnTo: window.location.pathname + window.location.search,
    instanceId: activeServer?.instanceId ?? null,
    serverAddress: activeServer?.connectUrl ?? activeServer?.address ?? null,
    expectedUserId,
    expectedUsername,
  });
  return false;
}

export async function promptReauth() {
  if (HOSTED) {
    const identities = await parseResponse(usersClient.me.identities.$get()).catch(() => null);
    if (identities?.hasLocalPassword === false) {
      if (isConnectServer(activeServer)) {
        try {
          return await reauthConnectSession();
        } catch (err) {
          window.alert(err instanceof Error ? err.message : "Couldn't confirm on aurral.org.");
          return false;
        }
      }
      continueOnServer();
      return false;
    }
  }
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
    const status = asApiError(err)?.response?.status;
    const body = getApiErrorBody(err);
    window.alert(
      status === 429
        ? body?.message || "Too many attempts. Wait a bit before trying again."
        : body?.error === "no_local_password"
          ? body.message || "This account has no local password. Sign out and back in to continue."
          : body?.error === "password_sign_in_disabled"
            ? body.message || "Password sign-in is turned off. Sign in with SSO."
            : "That password wasn't correct.",
    );
    return false;
  }
}
