import { useCallback, useEffect, useId, useRef, useState } from "react";
import {
  createHubBillingCheckoutUrl,
  createHubBillingPortalUrl,
  deleteHubAccount,
  fetchHubAccountProfile,
  normalizeHubOrigin,
  removeConnectServer,
  signOutConnect,
  unlinkHubAccountLink,
  type ConnectSession,
  type HubAccountProfile,
} from "../../hosted/connectAuth.ts";
import { SettingsGroup, SettingsNote, SettingsRow } from "../../pages/Settings/SettingsLayout";
import { hostOf } from "../../utils/server.ts";
import { ConfirmModal } from "../ConfirmModal";
import { DotLoader } from "../DotLoader";
import { ExternalLink, RefreshCw } from "../icons";
import TooltipButton from "../TooltipButton";
import { describeConnectBilling, type BillingAction } from "./billingPresentation.ts";

export interface AurralAccountViewProps {
  session: ConnectSession | null;
  hubOrigin?: string | null;
  currentConnectUrl?: string | null;
  lockedInstanceId?: string | null;
  disableUnlink?: boolean;
  canConfigureConnect?: boolean;
  focusConnect?: boolean;
  onFocusHandled?: () => void;
  onOpenConnectSettings?: () => void;
  onAccountChanged?: () => void;
  onSignIn?: () => void;
  onSignedOut: () => void;
  onRequireSignIn: () => void;
}

const shortDay = (time: number) =>
  new Date(time).toLocaleDateString(undefined, { month: "short", day: "numeric" });

export function AurralAccountView({
  session,
  hubOrigin,
  currentConnectUrl = null,
  lockedInstanceId = null,
  disableUnlink = false,
  canConfigureConnect = false,
  focusConnect = false,
  onFocusHandled,
  onOpenConnectSettings,
  onAccountChanged,
  onSignIn,
  onSignedOut,
  onRequireSignIn,
}: AurralAccountViewProps) {
  const origin = normalizeHubOrigin(hubOrigin ?? session?.origin);
  const matchingSession = session && normalizeHubOrigin(session.origin) === origin ? session : null;
  const deleteInputId = useId();
  const connectGroupRef = useRef<HTMLDivElement>(null);
  const loadGenRef = useRef(0);

  const [profile, setProfile] = useState<HubAccountProfile | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const [pendingRemoveServer, setPendingRemoveServer] = useState<
    HubAccountProfile["ownedServers"][number] | null
  >(null);
  const [removingServer, setRemovingServer] = useState(false);

  const [pendingUnlink, setPendingUnlink] = useState<HubAccountProfile["links"][number] | null>(
    null,
  );
  const [unlinking, setUnlinking] = useState(false);

  const [billingBusy, setBillingBusy] = useState(false);
  const [awaitingBillingReturn, setAwaitingBillingReturn] = useState(false);

  const [confirmDelete, setConfirmDelete] = useState(false);
  const [deleteConfirmInput, setDeleteConfirmInput] = useState("");
  const [deletingAccount, setDeletingAccount] = useState(false);

  const busy = Boolean(removingServer || unlinking || billingBusy || deletingAccount);

  const loadProfile = useCallback(async () => {
    if (!matchingSession) return;
    const gen = ++loadGenRef.current;
    setLoading(true);
    setError(null);
    const result = await fetchHubAccountProfile(matchingSession.token, origin);
    if (gen !== loadGenRef.current) return;
    setLoading(false);
    if (!result.ok) {
      if (result.reason === "unauthorized") {
        onRequireSignIn();
        return;
      }
      setError(`Couldn't reach ${new URL(origin).host}. Try again.`);
      return;
    }
    setProfile(result.profile);
  }, [matchingSession, origin, onRequireSignIn]);

  useEffect(() => {
    loadGenRef.current += 1;
    if (!matchingSession) {
      setProfile(null);
      setLoading(false);
      setError(null);
      return;
    }
    setConfirmDelete(false);
    setDeleteConfirmInput("");
    setPendingRemoveServer(null);
    setPendingUnlink(null);
    void loadProfile();
    return () => {
      loadGenRef.current += 1;
    };
  }, [matchingSession, loadProfile]);

  useEffect(() => {
    if (!focusConnect || !profile) return;
    connectGroupRef.current?.scrollIntoView({ block: "start" });
    onFocusHandled?.();
  }, [focusConnect, profile, onFocusHandled]);

  useEffect(() => {
    if (!awaitingBillingReturn || !matchingSession) return;
    const refreshFromBilling = () => {
      setAwaitingBillingReturn(false);
      void loadProfile();
      onAccountChanged?.();
    };
    const onVisibility = () => {
      if (document.visibilityState === "visible") refreshFromBilling();
    };
    window.addEventListener("focus", refreshFromBilling);
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      window.removeEventListener("focus", refreshFromBilling);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [awaitingBillingReturn, matchingSession, loadProfile, onAccountChanged]);

  if (!matchingSession) {
    return (
      <SettingsGroup>
        <SettingsRow
          label="Sign in to aurral.org"
          help="Manage your handle, Aurral Connect subscription, and linked server accounts."
        >
          {onSignIn ? (
            <button type="button" className="btn btn-primary btn-sm" onClick={onSignIn}>
              Sign in to Aurral
            </button>
          ) : null}
        </SettingsRow>
      </SettingsGroup>
    );
  }

  const handle = profile?.account.handle ?? matchingSession.handle;
  const maxServers = profile?.entitlement.maxServers ?? 3;
  const serverCount = profile?.ownedServers.length ?? 0;
  const expectedDeleteText = handle ?? "DELETE";
  const showConnectSlots = Boolean(
    profile &&
    (profile.entitlement.active ||
      profile.entitlement.status === "past_due" ||
      profile.ownedServers.length > 0),
  );

  const handleRemoveServer = async () => {
    if (!pendingRemoveServer) return;
    setRemovingServer(true);
    setError(null);
    const result = await removeConnectServer(
      matchingSession.token,
      pendingRemoveServer.instanceId,
      origin,
    );
    setRemovingServer(false);
    if (!result.ok) {
      setPendingRemoveServer(null);
      if (result.reason === "unauthorized") {
        onRequireSignIn();
        return;
      }
      setError("Couldn't remove that server from Connect. Try again.");
      return;
    }
    setPendingRemoveServer(null);
    onAccountChanged?.();
    await loadProfile();
  };

  const handleUnlink = async () => {
    if (!pendingUnlink) return;
    setUnlinking(true);
    setError(null);
    const result = await unlinkHubAccountLink(matchingSession.token, pendingUnlink.id, origin);
    setUnlinking(false);
    if (!result.ok) {
      setPendingUnlink(null);
      if (result.reason === "unauthorized") {
        onRequireSignIn();
        return;
      }
      setError("Couldn't unlink that server account. Try again.");
      return;
    }
    setPendingUnlink(null);
    onAccountChanged?.();
    await loadProfile();
  };

  const handleOpenPortal = async () => {
    setBillingBusy(true);
    setError(null);
    const result = await createHubBillingPortalUrl(matchingSession.token, {
      hubOrigin: origin,
      returnUrl: window.location.href,
    });
    setBillingBusy(false);
    if (!result.ok) {
      if (result.reason === "unauthorized") {
        onRequireSignIn();
        return;
      }
      setError("Couldn't open the billing portal right now.");
      return;
    }
    setAwaitingBillingReturn(true);
    window.open(result.url, "_blank", "noopener,noreferrer");
  };

  const handleCheckout = async () => {
    setBillingBusy(true);
    setError(null);
    const plan = profile?.billing.hasMonthlyPlan ? "monthly" : "yearly";
    const result = await createHubBillingCheckoutUrl(matchingSession.token, plan, {
      hubOrigin: origin,
      returnUrl: window.location.href,
    });
    setBillingBusy(false);
    if (!result.ok) {
      if (result.reason === "unauthorized") {
        onRequireSignIn();
        return;
      }
      setError("Couldn't start checkout right now.");
      return;
    }
    setAwaitingBillingReturn(true);
    window.open(result.url, "_blank", "noopener,noreferrer");
  };

  const handleSignOut = async () => {
    await signOutConnect(origin);
    onSignedOut();
  };

  const handleDeleteAccount = async () => {
    setDeletingAccount(true);
    setError(null);
    const result = await deleteHubAccount(matchingSession.token, deleteConfirmInput, origin);
    setDeletingAccount(false);
    if (!result.ok) {
      if (result.reason === "unauthorized") {
        onRequireSignIn();
        return;
      }
      setError(
        result.reason === "mismatch"
          ? `Type ${handle ? `@${handle}` : "DELETE"} to confirm.`
          : "Couldn't delete your account right now. Try again.",
      );
      return;
    }
    onAccountChanged?.();
    onSignedOut();
  };

  const renderBillingAction = (action: BillingAction) => {
    const className = `btn ${action.primary ? "btn-primary" : "btn-secondary"} btn-sm`;
    if (action.kind === "setup-connect") {
      return (
        <button
          type="button"
          className={className}
          disabled={busy}
          onClick={() => onOpenConnectSettings?.()}
        >
          {action.label}
        </button>
      );
    }
    if (action.kind === "hub-link") {
      return (
        <a
          href={`${origin}/account`}
          target="_blank"
          rel="noopener noreferrer"
          className={className}
        >
          {action.label}
          <ExternalLink aria-hidden="true" />
        </a>
      );
    }
    return (
      <button
        type="button"
        className={className}
        disabled={busy}
        onClick={() => void (action.kind === "portal" ? handleOpenPortal() : handleCheckout())}
      >
        {billingBusy ? <DotLoader size="xs" label={null} /> : null}
        {action.label}
        <ExternalLink aria-hidden="true" />
      </button>
    );
  };

  const billingView = profile
    ? describeConnectBilling(profile, {
        canConfigureConnect: canConfigureConnect && Boolean(onOpenConnectSettings),
      })
    : null;

  return (
    <>
      {error ? (
        <SettingsGroup>
          <SettingsNote tone="error">
            {error}{" "}
            <button type="button" className="settings-link" onClick={() => void loadProfile()}>
              Try again
            </button>
          </SettingsNote>
        </SettingsGroup>
      ) : null}

      <SettingsGroup>
        <SettingsRow
          label={handle ? `@${handle}` : "Aurral account"}
          help={`${profile?.account.signedInLabel ?? "Signed in"}. Separate from your local server login; signing out only signs out of aurral.org in this browser.`}
        >
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            disabled={busy}
            onClick={() => void handleSignOut()}
          >
            Sign out
          </button>
        </SettingsRow>
      </SettingsGroup>

      {loading && !profile ? (
        <SettingsGroup>
          <p className="settings-loading">
            <DotLoader size="sm" label={null} /> Loading Aurral account…
          </p>
        </SettingsGroup>
      ) : profile && billingView ? (
        <>
          <div ref={connectGroupRef}>
            <SettingsGroup
              title="Aurral Connect"
              actions={
                <>
                  <span className="settings-group__meta">
                    {showConnectSlots
                      ? `${serverCount} of ${maxServers} servers used`
                      : "Optional add-on"}
                  </span>
                  <TooltipButton
                    label="Refresh account status"
                    className="btn btn-ghost btn-icon btn-sm"
                    disabled={loading}
                    onClick={() => void loadProfile()}
                  >
                    <RefreshCw aria-hidden="true" />
                  </TooltipButton>
                </>
              }
            >
              <SettingsRow
                label={
                  <span className="aurral-acct-label-row">
                    <span>{billingView.label}</span>
                    {billingView.status ? (
                      <span
                        className={`aurral-acct-status aurral-acct-status--${billingView.status.tone}`}
                      >
                        {billingView.status.text}
                      </span>
                    ) : null}
                  </span>
                }
                help={billingView.help}
              >
                {billingView.primaryAction || billingView.secondaryAction ? (
                  <>
                    {billingView.secondaryAction
                      ? renderBillingAction(billingView.secondaryAction)
                      : null}
                    {billingView.primaryAction
                      ? renderBillingAction(billingView.primaryAction)
                      : null}
                  </>
                ) : null}
              </SettingsRow>

              {profile.ownedServers.length > 0 ? (
                <>
                  <div className="aurral-acct-subhead">Servers using Connect</div>
                  {profile.ownedServers.map((server) => {
                    const isCurrent =
                      Boolean(currentConnectUrl) && server.connectUrl === currentConnectUrl;
                    return (
                      <SettingsRow
                        key={server.instanceId}
                        label={
                          <span className="aurral-acct-label-row">
                            <span
                              className={`aurral-acct-dot${server.online ? " aurral-acct-dot--online" : ""}`}
                              aria-hidden="true"
                            />
                            <span>{server.name}</span>
                          </span>
                        }
                        help={
                          <>
                            <code>{hostOf(server.connectUrl)}</code>
                            {isCurrent ? " · This server" : ""} ·{" "}
                            {server.online
                              ? "Online"
                              : server.lastSeenAt
                                ? `Offline · Last seen ${shortDay(server.lastSeenAt)}`
                                : "Offline"}
                          </>
                        }
                      >
                        <>
                          {isCurrent && onOpenConnectSettings ? (
                            <button
                              type="button"
                              className="btn btn-secondary btn-sm"
                              disabled={busy}
                              onClick={onOpenConnectSettings}
                            >
                              Settings
                            </button>
                          ) : null}
                          <button
                            type="button"
                            className="btn btn-secondary btn-sm"
                            disabled={busy}
                            onClick={() => setPendingRemoveServer(server)}
                          >
                            Remove from Connect
                          </button>
                        </>
                      </SettingsRow>
                    );
                  })}
                </>
              ) : null}
            </SettingsGroup>
          </div>

          <SettingsGroup
            title="Linked server accounts"
            actions={
              <span className="settings-group__meta">Sign-in, friends, public playlists</span>
            }
          >
            {profile.links.length === 0 ? (
              <SettingsNote>No linked server accounts yet.</SettingsNote>
            ) : (
              profile.links.map((link) => {
                const lockedCurrent =
                  lockedInstanceId !== null && link.instanceId === lockedInstanceId;
                return (
                  <SettingsRow
                    key={link.id}
                    label={link.userName}
                    help={`Linked ${shortDay(link.linkedAt)} · ${
                      link.publicCount === 0
                        ? "No public playlists"
                        : link.publicCount === 1
                          ? "1 public playlist"
                          : `${link.publicCount} public playlists`
                    }${lockedCurrent ? " · Set a local password first" : ""}`}
                  >
                    <button
                      type="button"
                      className="btn btn-secondary btn-sm"
                      disabled={busy || lockedCurrent || disableUnlink}
                      onClick={() => setPendingUnlink(link)}
                    >
                      Unlink
                    </button>
                  </SettingsRow>
                );
              })
            )}
          </SettingsGroup>

          <SettingsGroup>
            <SettingsRow
              label="Delete Aurral account"
              help={`Deletes ${handle ? `@${handle}` : "your account"}, revokes all linked server accounts, and removes public playlists. Your local servers and music library stay untouched.`}
            >
              <button
                type="button"
                className="btn btn-danger btn-sm"
                disabled={busy}
                onClick={() => {
                  setConfirmDelete((prev) => !prev);
                  setDeleteConfirmInput("");
                  setError(null);
                }}
              >
                Delete account
              </button>
            </SettingsRow>
            {confirmDelete ? (
              <div className="aurral-acct-delete-confirm">
                {profile.billing.hasManagedSubscription ? (
                  <p className="aurral-acct-delete-confirm__body">
                    Cancel your Aurral Connect subscription in Manage billing before deleting your
                    account. Deleting your account does not cancel your subscription.
                  </p>
                ) : null}
                <p className="aurral-acct-delete-confirm__body">
                  This cannot be undone. If you sign in to a server with your Aurral account, set a
                  local password there first so you aren&apos;t locked out. Type{" "}
                  <code>{handle ? `@${handle}` : "DELETE"}</code> to confirm.
                </p>
                <div className="aurral-acct-delete-confirm__controls">
                  <input
                    id={deleteInputId}
                    type="text"
                    className="input aurral-acct-delete-confirm__input"
                    value={deleteConfirmInput}
                    placeholder={handle ? `@${handle}` : "DELETE"}
                    aria-label="Confirm account deletion"
                    autoComplete="off"
                    autoCapitalize="none"
                    autoCorrect="off"
                    spellCheck={false}
                    disabled={deletingAccount}
                    onChange={(event) => {
                      setDeleteConfirmInput(event.target.value);
                      if (error) setError(null);
                    }}
                  />
                  <button
                    type="button"
                    className="btn btn-secondary btn-sm"
                    disabled={deletingAccount}
                    onClick={() => {
                      setConfirmDelete(false);
                      setDeleteConfirmInput("");
                    }}
                  >
                    Cancel
                  </button>
                  <button
                    type="button"
                    className="btn btn-danger btn-sm"
                    disabled={
                      deletingAccount ||
                      deleteConfirmInput.trim().replace(/^@/, "").toLowerCase() !==
                        expectedDeleteText.toLowerCase()
                    }
                    onClick={() => void handleDeleteAccount()}
                  >
                    {deletingAccount ? <DotLoader size="xs" label={null} /> : null}
                    {deletingAccount ? "Deleting…" : "Delete permanently"}
                  </button>
                </div>
              </div>
            ) : null}
          </SettingsGroup>
        </>
      ) : null}

      <ConfirmModal
        open={pendingRemoveServer !== null}
        title={pendingRemoveServer ? `Remove ${pendingRemoveServer.name} from Connect?` : "Remove?"}
        body={
          pendingRemoveServer
            ? `Turns off remote access for ${hostOf(pendingRemoveServer.connectUrl)} and frees a server slot. Your linked server account, music, and files on that machine stay untouched.`
            : ""
        }
        confirmLabel="Remove from Connect"
        busyLabel="Removing…"
        tone="danger"
        busy={removingServer}
        onCancel={() => setPendingRemoveServer(null)}
        onConfirm={() => void handleRemoveServer()}
      />

      <ConfirmModal
        open={pendingUnlink !== null}
        title={pendingUnlink ? `Unlink ${pendingUnlink.userName}?` : "Unlink?"}
        body="Stops Aurral sign-in, friends, and public playlists for this server account. Your local account and music library stay untouched. If you sign in to that server with your Aurral account, set a local password there first so you aren't locked out."
        confirmLabel="Unlink"
        busyLabel="Unlinking…"
        tone="danger"
        busy={unlinking}
        onCancel={() => setPendingUnlink(null)}
        onConfirm={() => void handleUnlink()}
      />
    </>
  );
}
