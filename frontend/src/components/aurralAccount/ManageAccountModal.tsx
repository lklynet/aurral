import { useCallback, useEffect, useId, useState } from "react";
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
import { useModalDialog } from "../../hooks/useModalDialog.ts";
import { hostOf } from "../../utils/server.ts";
import { DotLoader } from "../DotLoader";
import { ExternalLink, LogOut, RefreshCw, X } from "../icons";
import { ModalBackdrop } from "../ModalBackdrop";
import TooltipButton from "../TooltipButton";
import { AurralBrandMark } from "./ProviderIcons";

export type ManageAccountTab = "connect" | "links" | "billing" | "profile";

export interface ManageAccountModalProps {
  open: boolean;
  session: ConnectSession | null;
  hubOrigin?: string | null;
  initialTab?: ManageAccountTab;
  currentConnectUrl?: string | null;
  lockedInstanceId?: string | null;
  onOpenConnectSettings?: () => void;
  onAccountChanged?: () => void;
  onSignedOut: () => void;
  onRequireSignIn: () => void;
  onClose: () => void;
}

const shortDate = (time: number) =>
  new Date(time).toLocaleDateString(undefined, { month: "short", day: "numeric", year: "numeric" });

const shortDay = (time: number) =>
  new Date(time).toLocaleDateString(undefined, { month: "short", day: "numeric" });

export function ManageAccountModal({
  open,
  session,
  hubOrigin,
  initialTab = "connect",
  currentConnectUrl = null,
  lockedInstanceId = null,
  onOpenConnectSettings,
  onAccountChanged,
  onSignedOut,
  onRequireSignIn,
  onClose,
}: ManageAccountModalProps) {
  const origin = normalizeHubOrigin(hubOrigin ?? session?.origin);
  const titleId = useId();
  const [tab, setTab] = useState<ManageAccountTab>(initialTab);
  const [profile, setProfile] = useState<HubAccountProfile | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const [confirmRemoveId, setConfirmRemoveId] = useState<string | null>(null);
  const [removingId, setRemovingId] = useState<string | null>(null);

  const [confirmUnlinkId, setConfirmUnlinkId] = useState<string | null>(null);
  const [unlinkingId, setUnlinkingId] = useState<string | null>(null);

  const [billingBusy, setBillingBusy] = useState(false);

  const [confirmDelete, setConfirmDelete] = useState(false);
  const [deleteConfirmInput, setDeleteConfirmInput] = useState("");
  const [deletingAccount, setDeletingAccount] = useState(false);

  const busy = Boolean(removingId || unlinkingId || billingBusy || deletingAccount);

  const { dialogRef, handleBackdropClick } = useModalDialog({
    open,
    onClose,
    closeDisabled: busy,
  });

  const loadProfile = useCallback(async () => {
    if (!session) return;
    setLoading(true);
    setError(null);
    const result = await fetchHubAccountProfile(session.token, origin);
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
  }, [session, origin, onRequireSignIn]);

  useEffect(() => {
    if (!open) return;
    setTab(initialTab);
    setConfirmRemoveId(null);
    setConfirmUnlinkId(null);
    setConfirmDelete(false);
    setDeleteConfirmInput("");
    setError(null);
    if (session) {
      void loadProfile();
    }
  }, [open, initialTab, session, loadProfile]);

  if (!open || !session) return null;

  const handle = profile?.account.handle ?? session.handle;
  const maxServers = profile?.entitlement.maxServers ?? 3;
  const serverCount = profile?.ownedServers.length ?? 0;
  const slotPercent = Math.min(100, Math.round((serverCount / Math.max(1, maxServers)) * 100));

  const handleRemoveServer = async (instanceId: string) => {
    setRemovingId(instanceId);
    setError(null);
    const result = await removeConnectServer(session.token, instanceId, origin);
    setRemovingId(null);
    if (!result.ok) {
      if (result.reason === "unauthorized") {
        onRequireSignIn();
        return;
      }
      setError("Couldn't remove that server. Try again.");
      return;
    }
    setConfirmRemoveId(null);
    onAccountChanged?.();
    await loadProfile();
  };

  const handleUnlink = async (linkId: string) => {
    setUnlinkingId(linkId);
    setError(null);
    const result = await unlinkHubAccountLink(session.token, linkId, origin);
    setUnlinkingId(null);
    if (!result.ok) {
      if (result.reason === "unauthorized") {
        onRequireSignIn();
        return;
      }
      setError("Couldn't unlink that server account. Try again.");
      return;
    }
    setConfirmUnlinkId(null);
    onAccountChanged?.();
    await loadProfile();
  };

  const handleOpenPortal = async () => {
    setBillingBusy(true);
    setError(null);
    const result = await createHubBillingPortalUrl(session.token, {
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
    window.open(result.url, "_blank", "noopener,noreferrer");
  };

  const handleCheckout = async (plan: "monthly" | "yearly") => {
    setBillingBusy(true);
    setError(null);
    const result = await createHubBillingCheckoutUrl(session.token, plan, {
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
    window.open(result.url, "_blank", "noopener,noreferrer");
  };

  const handleSignOut = async () => {
    await signOutConnect(origin);
    onSignedOut();
    onClose();
  };

  const handleDeleteAccount = async () => {
    setDeletingAccount(true);
    setError(null);
    const result = await deleteHubAccount(session.token, deleteConfirmInput, origin);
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
    onClose();
  };

  const entitlement = profile?.entitlement;
  const planTitle =
    entitlement?.status === "active"
      ? entitlement.billingInterval === "year"
        ? "Aurral Connect Yearly"
        : "Aurral Connect Monthly"
      : entitlement?.status === "trial"
        ? "Aurral Connect Trial"
        : entitlement?.status === "past_due"
          ? "Aurral Connect (Past due)"
          : "No active subscription";

  const expectedDeleteText = handle ?? "DELETE";

  return (
    <ModalBackdrop onClick={handleBackdropClick}>
      <div
        ref={dialogRef}
        className="aurral-acct-modal aurral-acct-modal--account"
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        tabIndex={-1}
      >
        <div className="aurral-acct-shell">
          <aside className="aurral-acct-nav">
            <div>
              <div className="aurral-acct-nav__head">
                <div className="aurral-acct-nav__title">
                  <AurralBrandMark size={18} />
                  <span>Aurral account</span>
                </div>
                {handle ? <span className="aurral-acct-nav__handle">@{handle}</span> : null}
              </div>

              <div className="aurral-acct-nav__list" role="tablist" aria-label="Account sections">
                {(
                  [
                    ["connect", "Aurral Connect"],
                    ["links", "Linked servers"],
                    ["billing", "Billing"],
                    ["profile", "Profile"],
                  ] as const
                ).map(([id, label]) => (
                  <button
                    key={id}
                    type="button"
                    role="tab"
                    className="aurral-acct-nav__item"
                    aria-selected={tab === id}
                    onClick={() => {
                      setTab(id);
                      setError(null);
                    }}
                  >
                    {label}
                  </button>
                ))}
              </div>
            </div>

            <button
              type="button"
              className="aurral-acct-nav__signout"
              disabled={busy}
              onClick={() => void handleSignOut()}
            >
              <LogOut size={14} aria-hidden="true" />
              <span>Sign out of Aurral</span>
            </button>
          </aside>

          <div className="aurral-acct-pane">
            {tab === "connect" ? (
              <>
                <div className="aurral-acct-pane__head">
                  <div>
                    <h2 id={titleId} className="aurral-acct-pane__title">
                      Aurral Connect
                    </h2>
                    <p className="aurral-acct-pane__desc">
                      Servers published for away-from-home listening. Turn Connect on or off for
                      this server in Settings &gt; Aurral Connect.
                    </p>
                  </div>
                  <div className="aurral-acct-pane__actions">
                    <button
                      type="button"
                      className="btn btn-secondary btn-sm"
                      disabled={loading}
                      onClick={() => void loadProfile()}
                    >
                      <RefreshCw size={13} aria-hidden="true" />
                      Refresh
                    </button>
                    <TooltipButton
                      label="Close"
                      className="btn btn-ghost btn-icon aurral-acct-modal__close"
                      onClick={onClose}
                      disabled={busy}
                    >
                      <X aria-hidden="true" />
                    </TooltipButton>
                  </div>
                </div>

                {error ? (
                  <p className="aurral-acct-error" role="alert">
                    {error}
                  </p>
                ) : null}

                {loading && !profile ? (
                  <div className="aurral-acct-waiting">
                    <DotLoader size="md" label={null} />
                  </div>
                ) : (
                  <>
                    <div className="aurral-acct-meter">
                      <div className="aurral-acct-meter__top">
                        <span>Server slots</span>
                        <strong>
                          {serverCount} of {maxServers} used
                        </strong>
                      </div>
                      <div className="aurral-acct-meter__track">
                        <div
                          className="aurral-acct-meter__fill"
                          style={{ width: `${slotPercent}%` }}
                        />
                      </div>
                    </div>

                    <div className="aurral-acct-box-list">
                      {!profile || profile.ownedServers.length === 0 ? (
                        <div className="aurral-acct-empty">
                          <span>
                            No servers are using Aurral Connect yet. Turn it on in Settings &gt;
                            Aurral Connect.
                          </span>
                          {onOpenConnectSettings ? (
                            <div>
                              <button
                                type="button"
                                className="btn btn-secondary btn-sm"
                                onClick={() => {
                                  onClose();
                                  onOpenConnectSettings();
                                }}
                              >
                                Open Connect settings
                              </button>
                            </div>
                          ) : null}
                        </div>
                      ) : (
                        profile.ownedServers.map((server) => {
                          const isCurrent =
                            Boolean(currentConnectUrl) && server.connectUrl === currentConnectUrl;
                          const confirming = confirmRemoveId === server.instanceId;
                          const removing = removingId === server.instanceId;
                          return (
                            <div key={server.instanceId} className="aurral-acct-server-block">
                              <div className="aurral-acct-server-row">
                                <div className="aurral-acct-server-row__left">
                                  <span className="aurral-acct-server-row__icon" aria-hidden="true">
                                    <span
                                      className={`aurral-acct-dot${server.online ? " aurral-acct-dot--online" : ""}`}
                                    />
                                  </span>
                                  <div className="aurral-acct-server-row__copy">
                                    <div className="aurral-acct-server-row__name">
                                      {server.name}
                                    </div>
                                    <div className="aurral-acct-server-row__meta">
                                      {hostOf(server.connectUrl)}
                                      {isCurrent ? " · This server" : ""} ·{" "}
                                      {server.online
                                        ? "Online"
                                        : server.lastSeenAt
                                          ? `Offline · Last seen ${shortDay(server.lastSeenAt)}`
                                          : "Offline"}
                                    </div>
                                  </div>
                                </div>
                                <div className="aurral-acct-pane__actions">
                                  {isCurrent && onOpenConnectSettings ? (
                                    <button
                                      type="button"
                                      className="btn btn-secondary btn-sm"
                                      onClick={() => {
                                        onClose();
                                        onOpenConnectSettings();
                                      }}
                                    >
                                      Settings
                                    </button>
                                  ) : null}
                                  <button
                                    type="button"
                                    className="aurral-acct-btn-danger-outline"
                                    disabled={busy}
                                    onClick={() =>
                                      setConfirmRemoveId(confirming ? null : server.instanceId)
                                    }
                                  >
                                    Remove
                                  </button>
                                </div>
                              </div>

                              {confirming ? (
                                <div className="aurral-acct-confirm-inline">
                                  <h4>Remove {server.name}?</h4>
                                  <p>
                                    Turns off Aurral Connect for {hostOf(server.connectUrl)} and
                                    frees a server slot. Music and files on that machine stay
                                    untouched.
                                  </p>
                                  <div className="aurral-acct-confirm-inline__actions">
                                    <button
                                      type="button"
                                      className="btn btn-secondary btn-sm"
                                      disabled={removing}
                                      onClick={() => setConfirmRemoveId(null)}
                                    >
                                      Cancel
                                    </button>
                                    <button
                                      type="button"
                                      className="btn btn-danger btn-sm"
                                      disabled={removing}
                                      onClick={() => void handleRemoveServer(server.instanceId)}
                                    >
                                      {removing ? <DotLoader size="xs" label={null} /> : null}
                                      {removing ? "Removing…" : "Remove server"}
                                    </button>
                                  </div>
                                </div>
                              ) : null}
                            </div>
                          );
                        })
                      )}
                    </div>
                  </>
                )}
              </>
            ) : null}

            {tab === "links" ? (
              <>
                <div className="aurral-acct-pane__head">
                  <div>
                    <h2 id={titleId} className="aurral-acct-pane__title">
                      Linked servers
                    </h2>
                    <p className="aurral-acct-pane__desc">
                      Local server logins linked to {handle ? `@${handle}` : "this account"} for
                      sign-in, friends, and public playlists.
                    </p>
                  </div>
                  <TooltipButton
                    label="Close"
                    className="btn btn-ghost btn-icon aurral-acct-modal__close"
                    onClick={onClose}
                    disabled={busy}
                  >
                    <X aria-hidden="true" />
                  </TooltipButton>
                </div>

                {error ? (
                  <p className="aurral-acct-error" role="alert">
                    {error}
                  </p>
                ) : null}

                {loading && !profile ? (
                  <div className="aurral-acct-waiting">
                    <DotLoader size="md" label={null} />
                  </div>
                ) : (
                  <div className="aurral-acct-box-list">
                    {!profile || profile.links.length === 0 ? (
                      <div className="aurral-acct-empty">No linked server accounts yet.</div>
                    ) : (
                      profile.links.map((link) => {
                        const confirming = confirmUnlinkId === link.id;
                        const unlinking = unlinkingId === link.id;
                        const lockedCurrent =
                          lockedInstanceId !== null && link.instanceId === lockedInstanceId;
                        return (
                          <div key={link.id} className="aurral-acct-server-block">
                            <div className="aurral-acct-server-row">
                              <div className="aurral-acct-server-row__copy">
                                <div className="aurral-acct-server-row__name">{link.userName}</div>
                                <div className="aurral-acct-server-row__meta">
                                  Linked {shortDay(link.linkedAt)} · {link.publicCount}{" "}
                                  {link.publicCount === 1 ? "public playlist" : "public playlists"}
                                  {lockedCurrent ? " · Set a local password first" : ""}
                                </div>
                              </div>
                              <button
                                type="button"
                                className="aurral-acct-btn-danger-outline"
                                disabled={busy || lockedCurrent}
                                onClick={() => setConfirmUnlinkId(confirming ? null : link.id)}
                              >
                                Unlink
                              </button>
                            </div>
                            {confirming ? (
                              <div className="aurral-acct-confirm-inline">
                                <h4>Unlink {link.userName}?</h4>
                                <p>
                                  Stops Aurral sign-in, friends, and public playlists for this
                                  server. Your local account and music library stay untouched. If
                                  you sign in to that server with your Aurral account, set a local
                                  password there first so you aren&apos;t locked out.
                                </p>
                                <div className="aurral-acct-confirm-inline__actions">
                                  <button
                                    type="button"
                                    className="btn btn-secondary btn-sm"
                                    disabled={unlinking}
                                    onClick={() => setConfirmUnlinkId(null)}
                                  >
                                    Cancel
                                  </button>
                                  <button
                                    type="button"
                                    className="btn btn-danger btn-sm"
                                    disabled={unlinking}
                                    onClick={() => void handleUnlink(link.id)}
                                  >
                                    {unlinking ? <DotLoader size="xs" label={null} /> : null}
                                    {unlinking ? "Unlinking…" : "Unlink"}
                                  </button>
                                </div>
                              </div>
                            ) : null}
                          </div>
                        );
                      })
                    )}
                  </div>
                )}
              </>
            ) : null}

            {tab === "billing" ? (
              <>
                <div className="aurral-acct-pane__head">
                  <div>
                    <h2 id={titleId} className="aurral-acct-pane__title">
                      Billing
                    </h2>
                    <p className="aurral-acct-pane__desc">
                      Aurral Connect subscription managed through Polar.
                    </p>
                  </div>
                  <TooltipButton
                    label="Close"
                    className="btn btn-ghost btn-icon aurral-acct-modal__close"
                    onClick={onClose}
                    disabled={busy}
                  >
                    <X aria-hidden="true" />
                  </TooltipButton>
                </div>

                {error ? (
                  <p className="aurral-acct-error" role="alert">
                    {error}
                  </p>
                ) : null}

                {loading && !profile ? (
                  <div className="aurral-acct-waiting">
                    <DotLoader size="md" label={null} />
                  </div>
                ) : (
                  <div className="aurral-acct-info-list">
                    <div className="aurral-acct-info-row">
                      <div>
                        <div className="aurral-acct-info-row__k">Plan</div>
                        <div className="aurral-acct-info-row__v">
                          <span>{planTitle}</span>
                          {entitlement?.active ? (
                            <span className="aurral-acct-badge aurral-acct-badge--success">
                              Active
                            </span>
                          ) : null}
                        </div>
                      </div>
                      {entitlement?.status === "active" ? (
                        <span className="aurral-acct-muted">
                          {entitlement.billingInterval === "year" ? "$50 / year" : "$5 / month"}
                        </span>
                      ) : null}
                    </div>

                    {entitlement?.currentPeriodEnd ? (
                      <div className="aurral-acct-info-row">
                        <div>
                          <div className="aurral-acct-info-row__k">
                            {entitlement.status === "trial"
                              ? "Trial ends"
                              : entitlement.cancelAtPeriodEnd
                                ? "Ends on"
                                : "Next renewal"}
                          </div>
                          <div className="aurral-acct-info-row__v">
                            {shortDate(entitlement.currentPeriodEnd)}
                          </div>
                        </div>
                      </div>
                    ) : null}

                    <div className="aurral-acct-info-row">
                      <div>
                        <div className="aurral-acct-info-row__k">Subscription</div>
                        <div className="aurral-acct-info-row__sub">
                          {profile?.billing.hasManagedSubscription
                            ? "Update your card, view invoices, or cancel anytime."
                            : "Listen to up to 3 servers away from home with no router setup."}
                        </div>
                      </div>
                      <div className="aurral-acct-pane__actions">
                        {profile?.billing.hasManagedSubscription &&
                        profile.billing.hasCustomerPortal ? (
                          <button
                            type="button"
                            className="btn btn-primary btn-sm"
                            disabled={billingBusy}
                            onClick={() => void handleOpenPortal()}
                          >
                            {billingBusy ? <DotLoader size="xs" label={null} /> : null}
                            Manage in Polar
                            <ExternalLink size={12} aria-hidden="true" />
                          </button>
                        ) : (
                          <>
                            {profile?.billing.hasMonthlyPlan ? (
                              <button
                                type="button"
                                className="btn btn-primary btn-sm"
                                disabled={billingBusy}
                                onClick={() => void handleCheckout("monthly")}
                              >
                                $5 / month
                              </button>
                            ) : null}
                            {profile?.billing.hasYearlyPlan ? (
                              <button
                                type="button"
                                className="btn btn-secondary btn-sm"
                                disabled={billingBusy}
                                onClick={() => void handleCheckout("yearly")}
                              >
                                $50 / year
                              </button>
                            ) : null}
                            {profile?.billing.hasCustomerPortal ? (
                              <button
                                type="button"
                                className="btn btn-secondary btn-sm"
                                disabled={billingBusy}
                                onClick={() => void handleOpenPortal()}
                              >
                                {billingBusy ? <DotLoader size="xs" label={null} /> : null}
                                Billing history
                                <ExternalLink size={12} aria-hidden="true" />
                              </button>
                            ) : null}
                            {!profile?.billing.hasMonthlyPlan &&
                            !profile?.billing.hasYearlyPlan &&
                            !profile?.billing.hasCustomerPortal ? (
                              <a
                                href={`${origin}/account`}
                                target="_blank"
                                rel="noopener noreferrer"
                                className="btn btn-secondary btn-sm"
                              >
                                Open aurral.org
                                <ExternalLink size={12} aria-hidden="true" />
                              </a>
                            ) : null}
                          </>
                        )}
                      </div>
                    </div>
                  </div>
                )}
              </>
            ) : null}

            {tab === "profile" ? (
              <>
                <div className="aurral-acct-pane__head">
                  <div>
                    <h2 id={titleId} className="aurral-acct-pane__title">
                      Profile
                    </h2>
                    <p className="aurral-acct-pane__desc">
                      Your free aurral.org identity, separate from your local server login.
                    </p>
                  </div>
                  <TooltipButton
                    label="Close"
                    className="btn btn-ghost btn-icon aurral-acct-modal__close"
                    onClick={onClose}
                    disabled={busy}
                  >
                    <X aria-hidden="true" />
                  </TooltipButton>
                </div>

                {error ? (
                  <p className="aurral-acct-error" role="alert">
                    {error}
                  </p>
                ) : null}

                <div className="aurral-acct-info-list">
                  <div className="aurral-acct-info-row">
                    <div>
                      <div className="aurral-acct-info-row__k">Handle</div>
                      <div className="aurral-acct-info-row__v">
                        {handle ? `@${handle}` : "Not set"}
                      </div>
                    </div>
                    <span className="aurral-acct-muted">Permanent</span>
                  </div>

                  <div className="aurral-acct-info-row">
                    <div>
                      <div className="aurral-acct-info-row__k">Sign-in method</div>
                      <div className="aurral-acct-info-row__v">
                        {profile?.account.signedInLabel ?? "Signed in"}
                      </div>
                      <div className="aurral-acct-info-row__sub">
                        Signing out here only signs out of your Aurral account in this browser —
                        your local server session stays signed in.
                      </div>
                    </div>
                    <button
                      type="button"
                      className="btn btn-secondary btn-sm"
                      disabled={busy}
                      onClick={() => void handleSignOut()}
                    >
                      Sign out
                    </button>
                  </div>

                  <div className="aurral-acct-info-row">
                    <div>
                      <div className="aurral-acct-info-row__k aurral-acct-info-row__k--danger">
                        Danger zone
                      </div>
                      <div className="aurral-acct-info-row__sub">
                        Deletes {handle ? `@${handle}` : "your account"}, revokes all linked
                        servers, and removes public playlists. Your local servers and music library
                        are not touched.
                      </div>
                    </div>
                    <button
                      type="button"
                      className="aurral-acct-btn-danger-outline"
                      disabled={busy}
                      onClick={() => setConfirmDelete((prev) => !prev)}
                    >
                      Delete account
                    </button>
                  </div>

                  {confirmDelete ? (
                    <div className="aurral-acct-confirm-inline">
                      <h4>Delete your Aurral account?</h4>
                      <p>
                        This cannot be undone. If you sign in to a server with your Aurral account,
                        set a local password there first so you aren&apos;t locked out.
                      </p>
                      {profile?.billing.hasManagedSubscription ? (
                        <p>
                          Cancel your Aurral Connect subscription in Billing first so Polar stops
                          charging you.
                        </p>
                      ) : null}
                      <p>
                        Type <strong>{expectedDeleteText}</strong> to confirm.
                      </p>
                      <input
                        type="text"
                        className="aurral-acct-input aurral-acct-input--sm"
                        placeholder={expectedDeleteText}
                        value={deleteConfirmInput}
                        disabled={deletingAccount}
                        onChange={(event) => setDeleteConfirmInput(event.target.value)}
                      />
                      <div className="aurral-acct-confirm-inline__actions">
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
                </div>
              </>
            ) : null}
          </div>
        </div>
      </div>
    </ModalBackdrop>
  );
}
