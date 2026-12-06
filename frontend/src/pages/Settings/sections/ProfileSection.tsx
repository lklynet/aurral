import { useEffect, useId, useState, type FormEvent } from "react";
import { Link, useLocation, useNavigate } from "react-router";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { parseResponse } from "hono/client";
import { useAurralAccount } from "../../../contexts/AurralAccountContext";
import { useAuth } from "../../../contexts/AuthContext";
import { useToast } from "../../../contexts/ToastContext";
import { normalizeHubOrigin } from "../../../hosted/connectAuth.ts";
import { useSettingsRoute } from "../../../navigation/settingsRoute";
import { queryKeys } from "../../../queryClient.ts";
import { connectStatusQueryOptions } from "../../../queryOptions.ts";
import { authClient } from "../../../utils/api/clients/auth.ts";
import { shareLinksClient } from "../../../utils/api/clients/shareLinks.ts";
import { usersClient } from "../../../utils/api/clients/users.ts";
import { clearAuthStorage, setStoredAuth } from "../../../utils/api/core.ts";
import { invalidateBootstrapCache } from "../../../utils/appHealth.ts";
import {
  isReauthRequiredError,
  promptReauth,
  reauthConnectSession,
} from "../../../utils/reauth.ts";
import { logIn } from "../../../utils/session.ts";
import { AurralAccountView } from "../../../components/aurralAccount/AurralAccountView";
import { DotLoader } from "../../../components/DotLoader";
import PillToggle from "../../../components/PillToggle";
import { useHubLink } from "../../../components/PlayerFriends";
import { friendPath, personPath } from "../../../../../lib/profilePaths.ts";
import { ApiKeyRow } from "../components/ApiKeyRow";
import { ConnectedAccountsSection, useMyIdentities } from "../components/ConnectedAccountsSection";
import { DevicesGroup } from "../components/DevicesGroup";
import { HubLinkGroup } from "../components/HubLinkGroup";
import { SettingsInput } from "../components/SettingsField";
import {
  SettingsActions,
  SettingsGroup,
  SettingsNote,
  SettingsPage,
  SettingsRow,
  SettingsServiceRow,
  useSettingsItem,
} from "../SettingsLayout";
import { SharedLinksSection } from "./SharedLinksSection";
import { readApiError } from "../../../utils/api/errors.ts";
import { activeServer, continueOnServer, HOSTED, isConnectServer } from "../../../utils/server.ts";

const CONNECTED_LABELS: Partial<Record<string, string>> = {
  google: "Google",
  oidc: "single sign-on",
};

function useConnectedNotice() {
  const location = useLocation();
  const navigate = useNavigate();
  const { showSuccess } = useToast();

  useEffect(() => {
    const params = new URLSearchParams(location.search);
    const provider = params.get("connected");
    if (!provider) return;
    showSuccess(`Connected your ${CONNECTED_LABELS[provider] || provider} account.`);
    params.delete("connected");
    const state: unknown = location.state;
    navigate(
      { pathname: location.pathname, search: `?${params}`, hash: location.hash },
      { replace: true, state },
    );
  }, [location, navigate, showSuccess]);
}

function PasswordGroup() {
  const formId = useId();
  const { user, bootstrap, logout, refreshAuth } = useAuth();
  const { showSuccess, showError } = useToast();
  const queryClient = useQueryClient();
  const identities = useMyIdentities();
  const [currentPassword, setCurrentPassword] = useState("");
  const [newPassword, setNewPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  const [saving, setSaving] = useState(false);
  const [needsSignIn, setNeedsSignIn] = useState(false);

  if (identities.isPending) return null;

  const hasLocalPassword = identities.data?.hasLocalPassword !== false;
  const oidcOnly = Boolean(bootstrap?.oidcEnabled && bootstrap?.oidcOnly);
  const mismatch = confirmPassword.length > 0 && confirmPassword !== newPassword;
  const ready =
    newPassword.length > 0 &&
    newPassword === confirmPassword &&
    (!hasLocalPassword || currentPassword.length > 0);

  const save = async () => {
    await parseResponse(
      usersClient.me.password.$post({
        json: { currentPassword: hasLocalPassword ? currentPassword : undefined, newPassword },
      }),
    );
    if (oidcOnly) return "oidc_reauth" as const;
    const session = await logIn(user?.username, newPassword);
    if (session?.token) setStoredAuth({ token: session.token });
    return "signed_in" as const;
  };

  const handleSubmit = async (event: FormEvent) => {
    event.preventDefault();
    if (!ready) return;
    setSaving(true);
    try {
      let outcome: "oidc_reauth" | "signed_in";
      try {
        outcome = await save();
      } catch (err) {
        if (!isReauthRequiredError(err)) throw err;
        if (!hasLocalPassword) {
          setNeedsSignIn(true);
          return;
        }
        if (!(await promptReauth())) return;
        outcome = await save();
      }
      setCurrentPassword("");
      setNewPassword("");
      setConfirmPassword("");
      if (outcome === "oidc_reauth") {
        clearAuthStorage();
        invalidateBootstrapCache();
        showSuccess(
          hasLocalPassword
            ? "Password changed. Sign in with SSO to continue."
            : "Password set. Sign in with SSO to continue.",
        );
        await refreshAuth();
        return;
      }
      showSuccess(hasLocalPassword ? "Password changed" : "Password set");
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: queryKeys.myIdentities(user?.id) }),
        queryClient.invalidateQueries({ queryKey: queryKeys.mySessions(user?.id) }),
        queryClient.invalidateQueries({ queryKey: queryKeys.hubLink(user?.id) }),
      ]);
    } catch (err) {
      const failure = readApiError(err);
      showError(failure.error || failure.message || failure.text || "Couldn't save your password");
    } finally {
      setSaving(false);
    }
  };

  return (
    <SettingsGroup
      note={
        hasLocalPassword
          ? undefined
          : "You don't have a local password yet. Set one for an offline fallback when aurral.org is down, for Subsonic apps, and before you unlink."
      }
    >
      <form onSubmit={handleSubmit}>
        <input
          type="text"
          name="username"
          autoComplete="username"
          value={user?.username ?? ""}
          readOnly
          hidden
        />
        {hasLocalPassword ? (
          <SettingsRow label="Current password" htmlFor={`${formId}-current`}>
            <SettingsInput
              id={`${formId}-current`}
              type="password"
              autoComplete="current-password"
              value={currentPassword}
              onChange={(event) => setCurrentPassword(event.target.value)}
            />
          </SettingsRow>
        ) : null}
        <SettingsRow
          label="New password"
          htmlFor={`${formId}-new`}
          help="Subsonic apps use this password too."
        >
          <SettingsInput
            id={`${formId}-new`}
            type="password"
            autoComplete="new-password"
            value={newPassword}
            onChange={(event) => setNewPassword(event.target.value)}
          />
        </SettingsRow>
        <SettingsRow
          label="Confirm password"
          htmlFor={`${formId}-confirm`}
          help={mismatch ? "Passwords don't match." : undefined}
          tone="error"
        >
          <SettingsInput
            id={`${formId}-confirm`}
            type="password"
            autoComplete="new-password"
            value={confirmPassword}
            onChange={(event) => setConfirmPassword(event.target.value)}
          />
        </SettingsRow>
        {needsSignIn ? (
          <SettingsNote tone="warning">
            {HOSTED && isConnectServer(activeServer) ? (
              <>
                Confirm on aurral.org to set a password.{" "}
                <button
                  type="button"
                  className="settings-link"
                  onClick={() => {
                    void reauthConnectSession({ id: user?.id, username: user?.username })
                      .then((refreshed) => {
                        if (refreshed) setNeedsSignIn(false);
                      })
                      .catch((err) =>
                        showError(
                          err instanceof Error
                            ? err.message
                            : "Couldn't start aurral.org sign-in. Try again.",
                        ),
                      );
                  }}
                >
                  Continue on aurral.org
                </button>
              </>
            ) : HOSTED ? (
              <>
                Set a password on your server&apos;s own page.{" "}
                <button type="button" className="settings-link" onClick={continueOnServer}>
                  Open it
                </button>
              </>
            ) : (
              <>
                Sign in again to set a password.{" "}
                <button type="button" className="settings-link" onClick={() => logout()}>
                  Sign in again
                </button>
              </>
            )}
          </SettingsNote>
        ) : null}
        <SettingsActions>
          <button type="submit" className="btn btn-primary btn-sm" disabled={!ready || saving}>
            {saving ? <DotLoader size="xs" label={null} /> : null}
            {hasLocalPassword ? "Change password" : "Set password"}
          </button>
          <span className="settings-group__note">This signs you out on your other devices.</span>
        </SettingsActions>
      </form>
    </SettingsGroup>
  );
}

const nameList = new Intl.ListFormat("en", { style: "long", type: "conjunction" });

function BlendRow({ userId }: { userId: number }) {
  const { showError } = useToast();
  const queryClient = useQueryClient();
  const queryKey = queryKeys.myBlend(userId);
  const blend = useQuery({
    queryKey,
    queryFn: ({ signal }) => parseResponse(usersClient.me.blend.$get({}, { init: { signal } })),
  });
  const toggle = useMutation({
    mutationFn: (enabled: boolean) =>
      parseResponse(usersClient.me.blend.$put({ json: { enabled } })),
    onSuccess: (next) => {
      queryClient.setQueryData(queryKey, next);
      void queryClient.invalidateQueries({ queryKey: queryKeys.madeForYou(userId) });
      void queryClient.invalidateQueries({ queryKey: queryKeys.people(userId) });
    },
    onError: (error) => showError(readApiError(error).error || "Couldn't save your Blend setting"),
  });
  const waiting = blend.data?.waiting ?? [];
  return (
    <>
      <SettingsRow
        label="Share listening on this server"
        help="People on this server see what you play and get Blends with you."
      >
        <PillToggle
          id="profile-blend"
          checked={toggle.isPending ? toggle.variables : (blend.data?.enabled ?? false)}
          disabled={!blend.data || toggle.isPending}
          aria-label="Share listening on this server"
          onChange={(event) => toggle.mutate(event.target.checked)}
        />
      </SettingsRow>
      {waiting.length ? (
        <SettingsNote>
          {waiting.length === 1
            ? `The Blend with ${waiting[0]} fills in once you both have played a few more tracks.`
            : `Your Blends with ${nameList.format(waiting)} fill in once you each have played a few more tracks.`}
        </SettingsNote>
      ) : null}
    </>
  );
}

function SecurityGroup({ userId }: { userId: number }) {
  const { bootstrap } = useAuth();
  const identities = useMyIdentities();
  const sessions = useQuery({
    queryKey: queryKeys.mySessions(userId),
    queryFn: ({ signal }) => parseResponse(authClient.sessions.$get({}, { init: { signal } })),
  });

  const hasLocalPassword = identities.data?.hasLocalPassword;
  const connectedCount = identities.data?.identities.length ?? 0;
  const showSignInMethods = Boolean(
    bootstrap?.oidcEnabled || bootstrap?.googleLoginEnabled || connectedCount > 0,
  );
  const deviceCount = sessions.data?.sessions.length;

  return (
    <SettingsGroup title="Security & access">
      <SettingsServiceRow
        to="profile/password"
        name="Password"
        status={
          hasLocalPassword === undefined
            ? null
            : hasLocalPassword
              ? { label: "Set" }
              : { label: "Not set", tone: "muted" }
        }
      />
      {showSignInMethods ? (
        <SettingsServiceRow
          to="profile/sign-in"
          name="Sign-in methods"
          status={
            identities.isPending
              ? null
              : connectedCount > 0
                ? { label: `${connectedCount} connected` }
                : { label: "Not set up", tone: "muted" }
          }
        />
      ) : null}
      <SettingsServiceRow
        to="profile/devices"
        name="Devices"
        status={
          deviceCount === undefined
            ? null
            : {
                label: deviceCount === 1 ? "1 device" : `${deviceCount} devices`,
                tone: deviceCount ? "default" : "muted",
              }
        }
      />
      <ApiKeyRow
        queryKey={queryKeys.myApiKey(userId)}
        load={(signal) => parseResponse(usersClient.me["api-key"].$get({}, { init: { signal } }))}
        rotate={() => parseResponse(usersClient.me["api-key"].rotate.$post())}
        help={
          <>
            Acts as you. Send it as an <code>X-Api-Key</code> header or <code>api_key</code> query
            parameter.
          </>
        }
      />
    </SettingsGroup>
  );
}

function AurralAccountSubpage() {
  const { hasPermission } = useAuth();
  const isAdmin = hasPermission("accessSettings");
  const settingsRoute = useSettingsRoute();
  const hubLink = useHubLink();
  const {
    session,
    focusConnectSection,
    clearFocusConnect,
    hydrateSession,
    clearSession,
    notifyAccountChanged,
    signIn,
  } = useAurralAccount();
  const connectStatus = useQuery({
    ...connectStatusQueryOptions,
    enabled: isAdmin,
  });

  const hubOrigin = hubLink.data?.origin ?? null;
  const targetOrigin = normalizeHubOrigin(hubOrigin);
  const matchingSession =
    session && normalizeHubOrigin(session.origin) === targetOrigin ? session : null;
  const [hydratedOrigin, setHydratedOrigin] = useState<string | null>(
    !hubLink.isPending && matchingSession ? targetOrigin : null,
  );

  useEffect(() => {
    if (hubLink.isPending) return;
    let active = true;
    void hydrateSession(hubOrigin).finally(() => {
      if (active) setHydratedOrigin(targetOrigin);
    });
    return () => {
      active = false;
    };
  }, [hubLink.isPending, hubOrigin, targetOrigin, hydrateSession]);

  const lockedInstanceId =
    hubLink.data?.state === "linked" &&
    hubLink.data.allowSignIn &&
    !hubLink.data.canRemoveSignIn &&
    hubLink.data.instanceId
      ? hubLink.data.instanceId
      : null;

  const promptSignIn = (forceFresh = false) => {
    void signIn({
      hubOrigin,
      forceFresh,
      title: "Sign in to manage account",
      subtitle: "Sign in to manage your Aurral account, Connect add-on, and linked servers.",
    });
  };

  const waitingForSetup =
    hubLink.isPending || (hydratedOrigin !== targetOrigin && !matchingSession);

  return (
    <SettingsPage title="Aurral account" back="Profile">
      {waitingForSetup ? (
        <SettingsGroup>
          <p className="settings-loading">
            <DotLoader size="sm" label={null} /> Loading Aurral account…
          </p>
        </SettingsGroup>
      ) : (
        <AurralAccountView
          session={matchingSession}
          hubOrigin={hubOrigin}
          currentConnectUrl={connectStatus.data?.connectUrl ?? null}
          lockedInstanceId={lockedInstanceId}
          disableUnlink={hubLink.isError}
          canConfigureConnect={isAdmin}
          focusConnect={focusConnectSection}
          onFocusHandled={clearFocusConnect}
          onOpenConnectSettings={isAdmin ? () => settingsRoute.open("connect") : undefined}
          onAccountChanged={notifyAccountChanged}
          onSignIn={() => promptSignIn(false)}
          onSignedOut={clearSession}
          onRequireSignIn={() => {
            clearSession();
            promptSignIn(true);
          }}
        />
      )}
    </SettingsPage>
  );
}

export function ProfileSection() {
  const { user } = useAuth();
  const item = useSettingsItem();
  const hubLink = useHubLink();
  const shareLinks = useQuery({
    queryKey: queryKeys.shareLinks(user?.id),
    queryFn: ({ signal }) => parseResponse(shareLinksClient.$get(undefined, { init: { signal } })),
    enabled: user?.id != null && item === null,
  });
  useConnectedNotice();

  if (item === "aurral-account") return <AurralAccountSubpage />;
  if (item === "shared-links") return <SharedLinksSection back="Profile" />;
  if (item === "password" && user?.id != null) {
    return (
      <SettingsPage title="Password" back="Profile">
        <PasswordGroup />
      </SettingsPage>
    );
  }
  if (item === "sign-in" && user?.id != null) {
    return (
      <SettingsPage title="Sign-in methods" back="Profile">
        <ConnectedAccountsSection showTitle={false} />
      </SettingsPage>
    );
  }
  if (item === "devices" && user?.id != null) {
    return (
      <SettingsPage title="Devices" back="Profile">
        <DevicesGroup userId={user.id} showTitle={false} />
      </SettingsPage>
    );
  }

  const profilePath =
    hubLink.data?.state === "linked"
      ? friendPath(hubLink.data.handle)
      : personPath(user?.username ?? "");
  const shareLinkCount = shareLinks.data?.links.length;

  return (
    <SettingsPage title="Profile">
      {user?.username ? (
        <SettingsGroup>
          <SettingsRow label="Username">
            <>
              <span className="settings-row__value">{user.username}</span>
              <Link className="btn btn-secondary btn-sm" to={profilePath}>
                View profile
              </Link>
            </>
          </SettingsRow>
          {user.id != null ? <BlendRow userId={user.id} /> : null}
          {user.id != null ? (
            <SettingsServiceRow
              to="profile/shared-links"
              name="Shared links"
              status={
                shareLinkCount === undefined
                  ? null
                  : shareLinkCount > 0
                    ? { label: `${shareLinkCount} active` }
                    : { label: "None", tone: "muted" }
              }
            />
          ) : null}
        </SettingsGroup>
      ) : null}
      {user?.id != null ? (
        <>
          <HubLinkGroup />
          <SecurityGroup userId={user.id} />
        </>
      ) : null}
    </SettingsPage>
  );
}
