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

function PasswordNeedsSignInNote({
  user,
  onRefreshed,
  onError,
  onLogout,
}: {
  user: { id?: number; username?: string } | null | undefined;
  onRefreshed: () => void;
  onError: (message: string) => void;
  onLogout: () => void;
}) {
  if (HOSTED && isConnectServer(activeServer)) {
    return (
      <SettingsNote tone="warning">
        Confirm on aurral.org to set a password.{" "}
        <button
          type="button"
          className="settings-link"
          onClick={() => {
            void reauthConnectSession({ id: user?.id, username: user?.username })
              .then((refreshed) => {
                if (refreshed) onRefreshed();
              })
              .catch((err) =>
                onError(
                  err instanceof Error
                    ? err.message
                    : "Couldn't start aurral.org sign-in. Try again.",
                ),
              );
          }}
        >
          Continue on aurral.org
        </button>
      </SettingsNote>
    );
  }
  if (HOSTED) {
    return (
      <SettingsNote tone="warning">
        Set a password on your server&apos;s own page.{" "}
        <button type="button" className="settings-link" onClick={continueOnServer}>
          Open it
        </button>
      </SettingsNote>
    );
  }
  return (
    <SettingsNote tone="warning">
      Sign in again to set a password.{" "}
      <button type="button" className="settings-link" onClick={onLogout}>
        Sign in again
      </button>
    </SettingsNote>
  );
}

async function savePasswordWithReauth(
  save: () => Promise<"oidc_reauth" | "signed_in">,
  hasLocalPassword: boolean,
  onNeedsSignIn: () => void,
): Promise<"oidc_reauth" | "signed_in" | null> {
  try {
    return await save();
  } catch (err) {
    if (!isReauthRequiredError(err)) throw err;
    if (!hasLocalPassword) {
      onNeedsSignIn();
      return null;
    }
    if (!(await promptReauth())) return null;
    return save();
  }
}

function isPasswordFormReady(
  hasLocalPassword: boolean,
  currentPassword: string,
  newPassword: string,
  confirmPassword: string,
) {
  if (!newPassword || newPassword !== confirmPassword) return false;
  return !hasLocalPassword || currentPassword.length > 0;
}

function PasswordFormFields({
  formId,
  username,
  hasLocalPassword,
  currentPassword,
  newPassword,
  confirmPassword,
  mismatch,
  onCurrentPasswordChange,
  onNewPasswordChange,
  onConfirmPasswordChange,
}: {
  formId: string;
  username: string;
  hasLocalPassword: boolean;
  currentPassword: string;
  newPassword: string;
  confirmPassword: string;
  mismatch: boolean;
  onCurrentPasswordChange: (value: string) => void;
  onNewPasswordChange: (value: string) => void;
  onConfirmPasswordChange: (value: string) => void;
}) {
  return (
    <>
      <input type="text" name="username" autoComplete="username" value={username} readOnly hidden />
      {hasLocalPassword ? (
        <SettingsRow label="Current password" htmlFor={`${formId}-current`}>
          <SettingsInput
            id={`${formId}-current`}
            type="password"
            autoComplete="current-password"
            value={currentPassword}
            onChange={(event) => onCurrentPasswordChange(event.target.value)}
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
          onChange={(event) => onNewPasswordChange(event.target.value)}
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
          onChange={(event) => onConfirmPasswordChange(event.target.value)}
        />
      </SettingsRow>
    </>
  );
}

function passwordCopy(hasLocalPassword: boolean) {
  return {
    note: hasLocalPassword
      ? undefined
      : "You don't have a local password yet. Set one for an offline fallback when aurral.org is down, for Subsonic apps, and before you unlink.",
    submitLabel: hasLocalPassword ? "Change password" : "Set password",
  };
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
  const oidcOnly = Boolean(bootstrap?.oidcEnabled && bootstrap.oidcOnly);
  const mismatch = confirmPassword.length > 0 && confirmPassword !== newPassword;
  const ready = isPasswordFormReady(
    hasLocalPassword,
    currentPassword,
    newPassword,
    confirmPassword,
  );
  const { note, submitLabel } = passwordCopy(hasLocalPassword);

  const save = async () => {
    await parseResponse(
      usersClient.me.password.$post({
        json: { currentPassword: hasLocalPassword ? currentPassword : undefined, newPassword },
      }),
    );
    if (oidcOnly) return "oidc_reauth" as const;
    const session = await logIn(user?.username, newPassword);
    if (session.token) setStoredAuth({ token: session.token });
    return "signed_in" as const;
  };

  const finishPasswordSave = async (outcome: "oidc_reauth" | "signed_in") => {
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
  };

  const handleSubmit = async (event: FormEvent) => {
    event.preventDefault();
    if (!ready) return;
    setSaving(true);
    try {
      const outcome = await savePasswordWithReauth(save, hasLocalPassword, () =>
        setNeedsSignIn(true),
      );
      if (outcome) await finishPasswordSave(outcome);
    } catch (err) {
      const failure = readApiError(err);
      showError(failure.error || failure.message || failure.text || "Couldn't save your password");
    } finally {
      setSaving(false);
    }
  };

  return (
    <SettingsGroup note={note}>
      <form onSubmit={handleSubmit}>
        <PasswordFormFields
          formId={formId}
          username={user?.username ?? ""}
          hasLocalPassword={hasLocalPassword}
          currentPassword={currentPassword}
          newPassword={newPassword}
          confirmPassword={confirmPassword}
          mismatch={mismatch}
          onCurrentPasswordChange={setCurrentPassword}
          onNewPasswordChange={setNewPassword}
          onConfirmPasswordChange={setConfirmPassword}
        />
        {needsSignIn ? (
          <PasswordNeedsSignInNote
            user={user}
            onRefreshed={() => setNeedsSignIn(false)}
            onError={showError}
            onLogout={() => logout()}
          />
        ) : null}
        <SettingsActions>
          <button type="submit" className="btn btn-primary btn-sm" disabled={!(ready && !saving)}>
            {saving ? <DotLoader size="xs" label={null} /> : null}
            {submitLabel}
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

function passwordRowStatus(hasLocalPassword: boolean | undefined) {
  if (hasLocalPassword === undefined) return null;
  return hasLocalPassword ? { label: "Set" } : { label: "Not set", tone: "muted" as const };
}

function signInMethodsRowStatus(isPending: boolean, connectedCount: number) {
  if (isPending) return null;
  if (connectedCount > 0) return { label: `${connectedCount} connected` };
  return { label: "Not set up", tone: "muted" as const };
}

function devicesRowStatus(deviceCount: number | undefined) {
  if (deviceCount === undefined) return null;
  return {
    label: deviceCount === 1 ? "1 device" : `${deviceCount} devices`,
    tone: deviceCount ? ("default" as const) : ("muted" as const),
  };
}

function shareLinksRowStatus(shareLinkCount: number | undefined) {
  if (shareLinkCount === undefined) return null;
  if (shareLinkCount > 0) return { label: `${shareLinkCount} active` };
  return { label: "None", tone: "muted" as const };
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
        status={passwordRowStatus(hasLocalPassword)}
      />
      {showSignInMethods ? (
        <SettingsServiceRow
          to="profile/sign-in"
          name="Sign-in methods"
          status={signInMethodsRowStatus(identities.isPending, connectedCount)}
        />
      ) : null}
      <SettingsServiceRow
        to="profile/devices"
        name="Devices"
        status={devicesRowStatus(deviceCount)}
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

function resolveLockedInstanceId(link: ReturnType<typeof useHubLink>["data"]) {
  if (link?.state !== "linked") return null;
  if (!link.allowSignIn || link.canRemoveSignIn) return null;
  return link.instanceId || null;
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
  const [hydratedOrigin, setHydratedOrigin] = useState<string | null>(() =>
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

  const lockedInstanceId = resolveLockedInstanceId(hubLink.data);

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
  const openConnectSettings = isAdmin ? () => settingsRoute.open("connect") : undefined;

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
          onOpenConnectSettings={openConnectSettings}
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

function renderProfileSubpage(item: string | null, userId: number | null | undefined) {
  if (item === "aurral-account") return <AurralAccountSubpage />;
  if (item === "shared-links") return <SharedLinksSection back="Profile" />;
  if (userId == null) return null;
  if (item === "password") {
    return (
      <SettingsPage title="Password" back="Profile">
        <PasswordGroup />
      </SettingsPage>
    );
  }
  if (item === "sign-in") {
    return (
      <SettingsPage title="Sign-in methods" back="Profile">
        <ConnectedAccountsSection showTitle={false} />
      </SettingsPage>
    );
  }
  if (item === "devices") {
    return (
      <SettingsPage title="Devices" back="Profile">
        <DevicesGroup userId={userId} showTitle={false} />
      </SettingsPage>
    );
  }
  return null;
}

function ProfileOverview({
  username,
  userId,
  profilePath,
  shareLinkCount,
}: {
  username?: string;
  userId?: number | null;
  profilePath: string;
  shareLinkCount: number | undefined;
}) {
  return (
    <SettingsPage title="Profile">
      {username ? (
        <SettingsGroup>
          <SettingsRow label="Username">
            <>
              <span className="settings-row__value">{username}</span>
              <Link className="btn btn-secondary btn-sm" to={profilePath}>
                View profile
              </Link>
            </>
          </SettingsRow>
          {userId != null ? (
            <>
              <BlendRow userId={userId} />
              <SettingsServiceRow
                to="profile/shared-links"
                name="Shared links"
                status={shareLinksRowStatus(shareLinkCount)}
              />
            </>
          ) : null}
        </SettingsGroup>
      ) : null}
      {userId != null ? (
        <>
          <HubLinkGroup />
          <SecurityGroup userId={userId} />
        </>
      ) : null}
    </SettingsPage>
  );
}

function resolveProfilePath(
  link: ReturnType<typeof useHubLink>["data"],
  username: string | undefined,
) {
  if (link?.state === "linked") return friendPath(link.handle);
  return personPath(username ?? "");
}

export function ProfileSection() {
  const { user } = useAuth();
  const item = useSettingsItem();
  const hubLink = useHubLink();
  const userId = user?.id;
  const shareLinks = useQuery({
    queryKey: queryKeys.shareLinks(userId),
    queryFn: ({ signal }) => parseResponse(shareLinksClient.$get(undefined, { init: { signal } })),
    enabled: userId != null && item === null,
  });
  useConnectedNotice();

  const subpage = renderProfileSubpage(item, userId);
  if (subpage) return subpage;

  return (
    <ProfileOverview
      username={user?.username}
      userId={userId}
      profilePath={resolveProfilePath(hubLink.data, user?.username)}
      shareLinkCount={shareLinks.data?.links.length}
    />
  );
}
