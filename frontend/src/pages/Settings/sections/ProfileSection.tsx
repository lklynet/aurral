import { useEffect, useId, useState, type FormEvent } from "react";
import { Link, useLocation, useNavigate } from "react-router";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { parseResponse } from "hono/client";
import { useAuth } from "../../../contexts/AuthContext";
import { useToast } from "../../../contexts/ToastContext";
import { queryKeys } from "../../../queryClient.ts";
import { usersClient } from "../../../utils/api/clients/users.ts";
import { clearAuthStorage, setStoredAuth } from "../../../utils/api/core.ts";
import { invalidateBootstrapCache } from "../../../utils/appHealth.ts";
import {
  isReauthRequiredError,
  promptReauth,
  reauthConnectSession,
} from "../../../utils/reauth.ts";
import { logIn } from "../../../utils/session.ts";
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
} from "../SettingsLayout";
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
      title="Password"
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

function ApiAccessGroup({ userId }: { userId: number }) {
  return (
    <SettingsGroup title="API access">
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

export function ProfileSection() {
  const { user } = useAuth();
  const hubLink = useHubLink();
  useConnectedNotice();
  const profilePath =
    hubLink.data?.state === "linked"
      ? friendPath(hubLink.data.handle)
      : personPath(user?.username ?? "");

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
        </SettingsGroup>
      ) : null}
      {user?.id != null ? (
        <>
          <PasswordGroup />
          <ConnectedAccountsSection />
          <HubLinkGroup />
          <DevicesGroup userId={user.id} />
          <ApiAccessGroup userId={user.id} />
        </>
      ) : null}
    </SettingsPage>
  );
}
