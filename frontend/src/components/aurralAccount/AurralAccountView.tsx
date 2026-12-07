import { useCallback, useEffect, useId, useRef, useState, type RefObject } from "react";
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

function formatOwnedServerStatus(online: boolean, lastSeenAt: number | null) {
  if (online) return "Online";
  return lastSeenAt ? `Offline · Last seen ${shortDay(lastSeenAt)}` : "Offline";
}

function formatPublicPlaylistsLabel(count: number) {
  if (count === 0) return "No public playlists";
  return count === 1 ? "1 public playlist" : `${count} public playlists`;
}

function BillingActionControl({
  action,
  origin,
  busy,
  billingBusy,
  onOpenConnectSettings,
  onOpenPortal,
  onCheckout,
}: {
  action: BillingAction;
  origin: string;
  busy: boolean;
  billingBusy: boolean;
  onOpenConnectSettings?: () => void;
  onOpenPortal: () => void;
  onCheckout: () => void;
}) {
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
      <a href={`${origin}/account`} target="_blank" rel="noopener noreferrer" className={className}>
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
      onClick={() => (action.kind === "portal" ? onOpenPortal() : onCheckout())}
    >
      {billingBusy ? <DotLoader size="xs" label={null} /> : null}
      {action.label}
      <ExternalLink aria-hidden="true" />
    </button>
  );
}

function AccountConnectSection({
  profile,
  billingView,
  origin,
  currentConnectUrl,
  loading,
  busy,
  billingBusy,
  onRefresh,
  onOpenConnectSettings,
  onOpenPortal,
  onCheckout,
  onRemoveServer,
}: {
  profile: HubAccountProfile;
  billingView: ReturnType<typeof describeConnectBilling>;
  origin: string;
  currentConnectUrl: string | null;
  loading: boolean;
  busy: boolean;
  billingBusy: boolean;
  onRefresh: () => void;
  onOpenConnectSettings?: () => void;
  onOpenPortal: () => void;
  onCheckout: () => void;
  onRemoveServer: (server: HubAccountProfile["ownedServers"][number]) => void;
}) {
  const showConnectSlots =
    profile.entitlement.active ||
    profile.entitlement.status === "past_due" ||
    profile.ownedServers.length > 0;

  return (
    <SettingsGroup
      title="Aurral Connect"
      actions={
        <>
          <span className="settings-group__meta">
            {showConnectSlots
              ? `${profile.ownedServers.length} of ${profile.entitlement.maxServers} servers used`
              : "Optional add-on"}
          </span>
          <TooltipButton
            label="Refresh account status"
            className="btn btn-ghost btn-icon btn-sm"
            disabled={loading}
            onClick={onRefresh}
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
              <span className={`aurral-acct-status aurral-acct-status--${billingView.status.tone}`}>
                {billingView.status.text}
              </span>
            ) : null}
          </span>
        }
        help={billingView.help}
      >
        {billingView.primaryAction || billingView.secondaryAction ? (
          <>
            {billingView.secondaryAction ? (
              <BillingActionControl
                action={billingView.secondaryAction}
                origin={origin}
                busy={busy}
                billingBusy={billingBusy}
                onOpenConnectSettings={onOpenConnectSettings}
                onOpenPortal={onOpenPortal}
                onCheckout={onCheckout}
              />
            ) : null}
            {billingView.primaryAction ? (
              <BillingActionControl
                action={billingView.primaryAction}
                origin={origin}
                busy={busy}
                billingBusy={billingBusy}
                onOpenConnectSettings={onOpenConnectSettings}
                onOpenPortal={onOpenPortal}
                onCheckout={onCheckout}
              />
            ) : null}
          </>
        ) : null}
      </SettingsRow>

      {profile.ownedServers.length > 0 ? (
        <>
          <div className="aurral-acct-subhead">Servers using Connect</div>
          {profile.ownedServers.map((server) => {
            const isCurrent = Boolean(currentConnectUrl) && server.connectUrl === currentConnectUrl;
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
                    {formatOwnedServerStatus(server.online, server.lastSeenAt)}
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
                    onClick={() => onRemoveServer(server)}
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
  );
}

function LinkedServersSection({
  links,
  lockedInstanceId,
  disableUnlink,
  busy,
  onSelectUnlink,
}: {
  links: HubAccountProfile["links"];
  lockedInstanceId: string | null;
  disableUnlink: boolean;
  busy: boolean;
  onSelectUnlink: (link: HubAccountProfile["links"][number]) => void;
}) {
  return (
    <SettingsGroup
      title="Linked server accounts"
      actions={<span className="settings-group__meta">Sign-in, friends, public playlists</span>}
    >
      {links.length === 0 ? (
        <SettingsNote>No linked server accounts yet.</SettingsNote>
      ) : (
        links.map((link) => {
          const lockedCurrent = lockedInstanceId !== null && link.instanceId === lockedInstanceId;
          return (
            <SettingsRow
              key={link.id}
              label={link.userName}
              help={`Linked ${shortDay(link.linkedAt)} · ${formatPublicPlaylistsLabel(link.publicCount)}${lockedCurrent ? " · Set a local password first" : ""}`}
            >
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                disabled={busy || lockedCurrent || disableUnlink}
                onClick={() => onSelectUnlink(link)}
              >
                Unlink
              </button>
            </SettingsRow>
          );
        })
      )}
    </SettingsGroup>
  );
}

function DeleteAccountSection({
  handle,
  hasManagedSubscription,
  deleteInputId,
  confirmDelete,
  deleteConfirmInput,
  deletingAccount,
  busy,
  onToggleConfirm,
  onInputChange,
  onCancel,
  onDelete,
}: {
  handle: string | null;
  hasManagedSubscription: boolean;
  deleteInputId: string;
  confirmDelete: boolean;
  deleteConfirmInput: string;
  deletingAccount: boolean;
  busy: boolean;
  onToggleConfirm: () => void;
  onInputChange: (value: string) => void;
  onCancel: () => void;
  onDelete: () => void;
}) {
  const expectedDeleteText = handle ?? "DELETE";
  const confirmationMismatch =
    deleteConfirmInput.trim().replace(/^@/, "").toLowerCase() !== expectedDeleteText.toLowerCase();

  return (
    <SettingsGroup>
      <SettingsRow
        label="Delete Aurral account"
        help={`Deletes ${handle ? `@${handle}` : "your account"}, revokes all linked server accounts, and removes public playlists. Your local servers and music library stay untouched.`}
      >
        <button
          type="button"
          className="btn btn-danger btn-sm"
          disabled={busy}
          onClick={onToggleConfirm}
        >
          Delete account
        </button>
      </SettingsRow>
      {confirmDelete ? (
        <div className="aurral-acct-delete-confirm">
          {hasManagedSubscription ? (
            <p className="aurral-acct-delete-confirm__body">
              Cancel your Aurral Connect subscription in Manage billing before deleting your
              account. Deleting your account does not cancel your subscription.
            </p>
          ) : null}
          <p className="aurral-acct-delete-confirm__body">
            This cannot be undone. If you sign in to a server with your Aurral account, set a local
            password there first so you aren&apos;t locked out. Type{" "}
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
              onChange={(event) => onInputChange(event.target.value)}
            />
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              disabled={deletingAccount}
              onClick={onCancel}
            >
              Cancel
            </button>
            <button
              type="button"
              className="btn btn-danger btn-sm"
              disabled={deletingAccount || confirmationMismatch}
              onClick={onDelete}
            >
              {deletingAccount ? <DotLoader size="xs" label={null} /> : null}
              {deletingAccount ? "Deleting…" : "Delete permanently"}
            </button>
          </div>
        </div>
      ) : null}
    </SettingsGroup>
  );
}

function AccountViewBody({
  loading,
  profile,
  billingView,
  origin,
  currentConnectUrl,
  lockedInstanceId,
  disableUnlink,
  busy,
  billingBusy,
  handle,
  deleteInputId,
  confirmDelete,
  deleteConfirmInput,
  deletingAccount,
  connectGroupRef,
  onRefresh,
  onOpenConnectSettings,
  onOpenPortal,
  onCheckout,
  onRemoveServer,
  onSelectUnlink,
  onToggleDeleteConfirm,
  onDeleteInputChange,
  onCancelDelete,
  onDeleteAccount,
}: {
  loading: boolean;
  profile: HubAccountProfile | null;
  billingView: ReturnType<typeof describeConnectBilling> | null;
  origin: string;
  currentConnectUrl: string | null;
  lockedInstanceId: string | null;
  disableUnlink: boolean;
  busy: boolean;
  billingBusy: boolean;
  handle: string | null;
  deleteInputId: string;
  confirmDelete: boolean;
  deleteConfirmInput: string;
  deletingAccount: boolean;
  connectGroupRef: RefObject<HTMLDivElement | null>;
  onRefresh: () => void;
  onOpenConnectSettings?: () => void;
  onOpenPortal: () => void;
  onCheckout: () => void;
  onRemoveServer: (server: HubAccountProfile["ownedServers"][number]) => void;
  onSelectUnlink: (link: HubAccountProfile["links"][number]) => void;
  onToggleDeleteConfirm: () => void;
  onDeleteInputChange: (value: string) => void;
  onCancelDelete: () => void;
  onDeleteAccount: () => void;
}) {
  if (loading && !profile) {
    return (
      <SettingsGroup>
        <p className="settings-loading">
          <DotLoader size="sm" label={null} /> Loading Aurral account…
        </p>
      </SettingsGroup>
    );
  }
  if (!profile || !billingView) return null;
  return (
    <>
      <div ref={connectGroupRef}>
        <AccountConnectSection
          profile={profile}
          billingView={billingView}
          origin={origin}
          currentConnectUrl={currentConnectUrl}
          loading={loading}
          busy={busy}
          billingBusy={billingBusy}
          onRefresh={onRefresh}
          onOpenConnectSettings={onOpenConnectSettings}
          onOpenPortal={onOpenPortal}
          onCheckout={onCheckout}
          onRemoveServer={onRemoveServer}
        />
      </div>

      <LinkedServersSection
        links={profile.links}
        lockedInstanceId={lockedInstanceId}
        disableUnlink={disableUnlink}
        busy={busy}
        onSelectUnlink={onSelectUnlink}
      />

      <DeleteAccountSection
        handle={handle}
        hasManagedSubscription={profile.billing.hasManagedSubscription}
        deleteInputId={deleteInputId}
        confirmDelete={confirmDelete}
        deleteConfirmInput={deleteConfirmInput}
        deletingAccount={deletingAccount}
        busy={busy}
        onToggleConfirm={onToggleDeleteConfirm}
        onInputChange={onDeleteInputChange}
        onCancel={onCancelDelete}
        onDelete={onDeleteAccount}
      />
    </>
  );
}

function AccountConfirmDialogs({
  pendingRemoveServer,
  removingServer,
  pendingUnlink,
  unlinking,
  onCancelRemove,
  onConfirmRemove,
  onCancelUnlink,
  onConfirmUnlink,
}: {
  pendingRemoveServer: HubAccountProfile["ownedServers"][number] | null;
  removingServer: boolean;
  pendingUnlink: HubAccountProfile["links"][number] | null;
  unlinking: boolean;
  onCancelRemove: () => void;
  onConfirmRemove: () => void;
  onCancelUnlink: () => void;
  onConfirmUnlink: () => void;
}) {
  return (
    <>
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
        onCancel={onCancelRemove}
        onConfirm={onConfirmRemove}
      />

      <ConfirmModal
        open={pendingUnlink !== null}
        title={pendingUnlink ? `Unlink ${pendingUnlink.userName}?` : "Unlink?"}
        body="Stops Aurral sign-in, friends, and public playlists for this server account. Your local account and music library stay untouched. If you sign in to that server with your Aurral account, set a local password there first so you aren't locked out."
        confirmLabel="Unlink"
        busyLabel="Unlinking…"
        tone="danger"
        busy={unlinking}
        onCancel={onCancelUnlink}
        onConfirm={onConfirmUnlink}
      />
    </>
  );
}

function AccountSignedInBanner({
  handle,
  signedInLabel,
  busy,
  error,
  onRetry,
  onSignOut,
}: {
  handle: string | null;
  signedInLabel: string | undefined;
  busy: boolean;
  error: string | null;
  onRetry: () => void;
  onSignOut: () => void;
}) {
  return (
    <>
      {error ? (
        <SettingsGroup>
          <SettingsNote tone="error">
            {error}{" "}
            <button type="button" className="settings-link" onClick={onRetry}>
              Try again
            </button>
          </SettingsNote>
        </SettingsGroup>
      ) : null}

      <SettingsGroup>
        <SettingsRow
          label={handle ? `@${handle}` : "Aurral account"}
          help={`${signedInLabel ?? "Signed in"}. Separate from your local server login; signing out only signs out of aurral.org in this browser.`}
        >
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            disabled={busy}
            onClick={onSignOut}
          >
            Sign out
          </button>
        </SettingsRow>
      </SettingsGroup>
    </>
  );
}

function useBillingReturnRefresh(
  awaitingBillingReturn: boolean,
  hasSession: boolean,
  onReturn: () => void,
) {
  useEffect(() => {
    if (!awaitingBillingReturn || !hasSession) return;
    const onVisibility = () => {
      if (document.visibilityState === "visible") onReturn();
    };
    window.addEventListener("focus", onReturn);
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      window.removeEventListener("focus", onReturn);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [awaitingBillingReturn, hasSession, onReturn]);
}

const ACCOUNT_VIEW_DEFAULTS = {
  currentConnectUrl: null as string | null,
  lockedInstanceId: null as string | null,
  disableUnlink: false,
  canConfigureConnect: false,
  focusConnect: false,
};

function SignedOutAccountGroup({ onSignIn }: { onSignIn?: () => void }) {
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

function resolveMatchingSession(session: ConnectSession | null, origin: string) {
  return session && normalizeHubOrigin(session.origin) === origin ? session : null;
}

export function AurralAccountView(rawProps: AurralAccountViewProps) {
  const {
    session,
    hubOrigin,
    currentConnectUrl,
    lockedInstanceId,
    disableUnlink,
    canConfigureConnect,
    focusConnect,
    onFocusHandled,
    onOpenConnectSettings,
    onAccountChanged,
    onSignIn,
    onSignedOut,
    onRequireSignIn,
  } = { ...ACCOUNT_VIEW_DEFAULTS, ...rawProps };

  const origin = normalizeHubOrigin(hubOrigin ?? session?.origin);
  const matchingSession = resolveMatchingSession(session, origin);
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

  const busy = [removingServer, unlinking, billingBusy, deletingAccount].some(Boolean);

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

  const [prevSession, setPrevSession] = useState(matchingSession);
  if (prevSession !== matchingSession) {
    setPrevSession(matchingSession);
    if (!matchingSession) {
      setProfile(null);
      setLoading(false);
      setError(null);
    } else {
      setConfirmDelete(false);
      setDeleteConfirmInput("");
      setPendingRemoveServer(null);
      setPendingUnlink(null);
    }
  }

  useEffect(() => {
    loadGenRef.current += 1;
    if (!matchingSession) return undefined;
    void Promise.resolve().then(() => loadProfile());
    return () => {
      loadGenRef.current += 1;
    };
  }, [matchingSession, loadProfile]);

  useEffect(() => {
    if (!focusConnect || !profile) return;
    connectGroupRef.current?.scrollIntoView({ block: "start" });
    onFocusHandled?.();
  }, [focusConnect, profile, onFocusHandled]);

  const handleBillingReturn = useCallback(() => {
    setAwaitingBillingReturn(false);
    void loadProfile();
    onAccountChanged?.();
  }, [loadProfile, onAccountChanged]);

  useBillingReturnRefresh(awaitingBillingReturn, Boolean(matchingSession), handleBillingReturn);

  if (!matchingSession) return <SignedOutAccountGroup onSignIn={onSignIn} />;

  const handle = profile?.account.handle ?? matchingSession.handle;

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
    setPendingRemoveServer(null);
    if (!result.ok) {
      if (result.reason === "unauthorized") onRequireSignIn();
      else setError("Couldn't remove that server from Connect. Try again.");
      return;
    }
    onAccountChanged?.();
    await loadProfile();
  };

  const handleUnlink = async () => {
    if (!pendingUnlink) return;
    setUnlinking(true);
    setError(null);
    const result = await unlinkHubAccountLink(matchingSession.token, pendingUnlink.id, origin);
    setUnlinking(false);
    setPendingUnlink(null);
    if (!result.ok) {
      if (result.reason === "unauthorized") onRequireSignIn();
      else setError("Couldn't unlink that server account. Try again.");
      return;
    }
    onAccountChanged?.();
    await loadProfile();
  };

  const openBillingUrl = async (
    request: Promise<{ ok: true; url: string } | { ok: false; reason: "unauthorized" | "failed" }>,
    fallbackError: string,
  ) => {
    setBillingBusy(true);
    setError(null);
    const result = await request;
    setBillingBusy(false);
    if (!result.ok) {
      if (result.reason === "unauthorized") onRequireSignIn();
      else setError(fallbackError);
      return;
    }
    setAwaitingBillingReturn(true);
    window.open(result.url, "_blank", "noopener,noreferrer");
  };

  const handleOpenPortal = () =>
    openBillingUrl(
      createHubBillingPortalUrl(matchingSession.token, {
        hubOrigin: origin,
        returnUrl: window.location.href,
      }),
      "Couldn't open the billing portal right now.",
    );

  const handleCheckout = () => {
    const plan = profile?.billing.hasMonthlyPlan ? "monthly" : "yearly";
    return openBillingUrl(
      createHubBillingCheckoutUrl(matchingSession.token, plan, {
        hubOrigin: origin,
        returnUrl: window.location.href,
      }),
      "Couldn't start checkout right now.",
    );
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

  const billingView = profile
    ? describeConnectBilling(profile, {
        canConfigureConnect: canConfigureConnect && Boolean(onOpenConnectSettings),
      })
    : null;

  return (
    <>
      <AccountSignedInBanner
        handle={handle}
        signedInLabel={profile?.account.signedInLabel}
        busy={busy}
        error={error}
        onRetry={() => void loadProfile()}
        onSignOut={() => void handleSignOut()}
      />

      <AccountViewBody
        loading={loading}
        profile={profile}
        billingView={billingView}
        origin={origin}
        currentConnectUrl={currentConnectUrl}
        lockedInstanceId={lockedInstanceId}
        disableUnlink={disableUnlink}
        busy={busy}
        billingBusy={billingBusy}
        handle={handle}
        deleteInputId={deleteInputId}
        confirmDelete={confirmDelete}
        deleteConfirmInput={deleteConfirmInput}
        deletingAccount={deletingAccount}
        connectGroupRef={connectGroupRef}
        onRefresh={() => void loadProfile()}
        onOpenConnectSettings={onOpenConnectSettings}
        onOpenPortal={() => void handleOpenPortal()}
        onCheckout={() => void handleCheckout()}
        onRemoveServer={setPendingRemoveServer}
        onSelectUnlink={setPendingUnlink}
        onToggleDeleteConfirm={() => {
          setConfirmDelete((prev) => !prev);
          setDeleteConfirmInput("");
          setError(null);
        }}
        onDeleteInputChange={(value) => {
          setDeleteConfirmInput(value);
          if (error) setError(null);
        }}
        onCancelDelete={() => {
          setConfirmDelete(false);
          setDeleteConfirmInput("");
        }}
        onDeleteAccount={() => void handleDeleteAccount()}
      />

      <AccountConfirmDialogs
        pendingRemoveServer={pendingRemoveServer}
        removingServer={removingServer}
        pendingUnlink={pendingUnlink}
        unlinking={unlinking}
        onCancelRemove={() => setPendingRemoveServer(null)}
        onConfirmRemove={() => void handleRemoveServer()}
        onCancelUnlink={() => setPendingUnlink(null)}
        onConfirmUnlink={() => void handleUnlink()}
      />
    </>
  );
}
