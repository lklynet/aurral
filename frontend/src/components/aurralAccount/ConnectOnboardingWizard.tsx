import { useEffect, useId, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { parseResponse } from "hono/client";
import { CONNECT_SLUG_PATTERN } from "../../../../lib/connectTokens.ts";
import { useAuth } from "../../contexts/AuthContext";
import { useToast } from "../../contexts/ToastContext";
import {
  createHubBillingCheckoutUrl,
  fetchConnectServers,
  normalizeHubOrigin,
  setConnectOnboardingOptOut,
  type ConnectDiscoveredServer,
  type ConnectSession,
} from "../../hosted/connectAuth.ts";
import { useModalDialog } from "../../hooks/useModalDialog.ts";
import { queryKeys } from "../../queryClient.ts";
import { connectClient } from "../../utils/api/clients/connect.ts";
import { hubLinkClient } from "../../utils/api/clients/hubLink.ts";
import { readApiError } from "../../utils/api/errors.ts";
import { onThisComputer } from "../../utils/desktop.ts";
import { activeServer, hostOf, HOSTED } from "../../utils/server.ts";
import { DotLoader } from "../DotLoader";
import { Check, ExternalLink, Globe, X } from "../icons";
import { ModalBackdrop } from "../ModalBackdrop";
import PillToggle from "../PillToggle";
import TooltipButton from "../TooltipButton";

type WizardStep = "publish" | "servers";

export interface ConnectOnboardingWizardProps {
  open: boolean;
  session: ConnectSession | null;
  hubOrigin?: string | null;
  onOpenManageAccount: () => void;
  onClose: () => void;
}

const shortDate = (time: number) =>
  new Date(time).toLocaleDateString(undefined, { month: "short", day: "numeric" });

export function ConnectOnboardingWizard({
  open,
  session,
  hubOrigin,
  onOpenManageAccount,
  onClose,
}: ConnectOnboardingWizardProps) {
  const origin = normalizeHubOrigin(hubOrigin ?? session?.origin);
  const { user } = useAuth();
  const { showSuccess } = useToast();
  const queryClient = useQueryClient();
  const titleId = useId();
  const formId = useId();
  const isAdmin = user?.role === "admin";

  const [step, setStep] = useState<WizardStep>("publish");
  const [canShowPublish, setCanShowPublish] = useState(false);
  const [loadingInit, setLoadingInit] = useState(true);

  const [enableConnect, setEnableConnect] = useState(true);
  const [serverName, setServerName] = useState(onThisComputer ? "This computer" : "Home Server");
  const [slug, setSlug] = useState("");
  const [allowSignIn, setAllowSignIn] = useState(true);
  const [shareListening, setShareListening] = useState(true);
  const [alreadySubscribed, setAlreadySubscribed] = useState(false);
  const [trialAvailable, setTrialAvailable] = useState(true);
  const [currentConnectUrl, setCurrentConnectUrl] = useState<string | null>(null);
  const [dontShowAgain, setDontShowAgain] = useState(false);
  const [applying, setApplying] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const [servers, setServers] = useState<ConnectDiscoveredServer[]>([]);
  const [loadingServers, setLoadingServers] = useState(false);
  const [serversFailed, setServersFailed] = useState(false);

  const finishClose = () => {
    if (applying) return;
    if (dontShowAgain && session?.accountId) {
      setConnectOnboardingOptOut(session.accountId);
    }
    onClose();
  };

  const { dialogRef, handleBackdropClick } = useModalDialog({
    open,
    onClose: finishClose,
    closeDisabled: applying,
  });

  useEffect(() => {
    if (!open || !session) return;
    let cancelled = false;
    setError(null);
    setApplying(false);
    setDontShowAgain(false);
    setLoadingInit(true);

    const loadInitial = async () => {
      if (!isAdmin) {
        if (cancelled) return;
        setCanShowPublish(false);
        setStep("servers");
        setLoadingInit(false);
        return;
      }
      const [status, accountRes, linkRes] = await Promise.all([
        parseResponse(connectClient.$get()).catch(() => null),
        parseResponse(connectClient.account.$get()).catch(() => null),
        parseResponse(hubLinkClient.$get()).catch(() => null),
      ]);
      if (cancelled) return;

      const connectAlreadyOn = Boolean(status?.enabled);
      setCurrentConnectUrl(status?.connectUrl ?? null);
      if (status?.name) setServerName(status.name);
      const suggested =
        status?.slug ||
        accountRes?.account?.suggestedSlug ||
        (session.handle ? session.handle.replace(/_/g, "-") : "home");
      setSlug(suggested);
      setAlreadySubscribed(accountRes?.account?.entitlement?.active === true);
      setTrialAvailable(accountRes?.account?.entitlement?.trialAvailable ?? true);
      if (linkRes?.state === "linked") {
        setAllowSignIn(linkRes.allowSignIn);
        setShareListening(linkRes.sharing);
      }

      if (connectAlreadyOn) {
        setCanShowPublish(false);
        setStep("servers");
      } else {
        setCanShowPublish(true);
        setEnableConnect(true);
        setStep("publish");
      }
      setLoadingInit(false);
    };

    void loadInitial();
    return () => {
      cancelled = true;
    };
  }, [open, session, isAdmin]);

  useEffect(() => {
    if (!open || !session || step !== "servers") return;
    let cancelled = false;
    setLoadingServers(true);
    setServersFailed(false);
    void fetchConnectServers(session.token, origin).then((result) => {
      if (cancelled) return;
      setLoadingServers(false);
      if (!result.ok) {
        setServersFailed(true);
        return;
      }
      setServers(result.data.servers);
    });
    return () => {
      cancelled = true;
    };
  }, [open, session, step, origin]);

  if (!open || !session) return null;

  const normalizedSlug = slug.trim().toLowerCase();
  const slugValid = CONNECT_SLUG_PATTERN.test(normalizedSlug);
  const needsCheckout = enableConnect && !alreadySubscribed && !trialAvailable;

  const handleApplyPublish = async () => {
    if (applying) return;
    setError(null);

    if (enableConnect) {
      if (!serverName.trim()) {
        setError("Enter a name for this server.");
        return;
      }
      if (!slugValid) {
        setError("Subdomain must be 3 to 32 lowercase letters, numbers, or hyphens.");
        return;
      }
      if (needsCheckout) {
        setApplying(true);
        const checkout = await createHubBillingCheckoutUrl(session.token, "monthly", {
          hubOrigin: origin,
          returnUrl: window.location.href,
        });
        setApplying(false);
        if (checkout.ok) {
          window.open(checkout.url, "_blank", "noopener,noreferrer");
        } else {
          setError("Couldn't open checkout right now. Try again in Billing.");
        }
        return;
      }
    }

    setApplying(true);
    try {
      if (enableConnect) {
        const nextStatus = await parseResponse(
          connectClient.enable.$post({
            json: {
              name: serverName.trim(),
              slug: normalizedSlug,
              startTrial: !alreadySubscribed && trialAvailable,
              allowHubSignIn: allowSignIn,
            },
          }),
        );
        setCurrentConnectUrl(nextStatus.connectUrl ?? `https://${normalizedSlug}.aurral.dev`);
        queryClient.setQueryData(queryKeys.connectStatus, nextStatus);
        void queryClient.invalidateQueries({ queryKey: queryKeys.connectAccount(user?.id) });
        showSuccess("Aurral Connect is on");
      } else {
        await parseResponse(hubLinkClient["sign-in"].$put({ json: { allowSignIn } })).catch(
          () => null,
        );
      }

      await parseResponse(hubLinkClient.sharing.$put({ json: { shared: shareListening } })).catch(
        () => null,
      );
      void queryClient.invalidateQueries({ queryKey: queryKeys.hubLink(user?.id) });
      setStep("servers");
    } catch (err) {
      const apiErr = readApiError(err);
      setError(apiErr.message || apiErr.error || "Couldn't turn on Aurral Connect. Try again.");
    } finally {
      setApplying(false);
    }
  };

  const isCurrentServer = (server: ConnectDiscoveredServer) => {
    if (currentConnectUrl && server.connectUrl === currentConnectUrl) return true;
    if (activeServer?.instanceId && server.instanceId === activeServer.instanceId) return true;
    if (activeServer?.connectUrl && server.connectUrl === activeServer.connectUrl) return true;
    return false;
  };

  const handleOpenServer = (server: ConnectDiscoveredServer) => {
    if (HOSTED) {
      window.location.assign(`/connect#${server.connectUrl}/`);
      return;
    }
    window.open(server.connectUrl, "_blank", "noopener,noreferrer");
  };

  return (
    <ModalBackdrop onClick={handleBackdropClick}>
      <div
        ref={dialogRef}
        className="aurral-acct-modal aurral-acct-modal--wizard"
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        tabIndex={-1}
      >
        <div className="aurral-acct-wiz__header">
          <div className="aurral-acct-modal__head">
            <div>
              <h2 id={titleId} className="aurral-acct-modal__title">
                {step === "publish" ? "Set up Aurral Connect" : "Other servers on your account"}
              </h2>
              <p className="aurral-acct-modal__sub">
                {step === "publish"
                  ? `Choose what to turn on for this server as @${session.handle ?? "your account"}.`
                  : `Servers attached to @${session.handle ?? "your account"}.`}
              </p>
            </div>
            <TooltipButton
              label="Close"
              className="btn btn-ghost btn-icon aurral-acct-modal__close"
              onClick={finishClose}
              disabled={applying}
            >
              <X aria-hidden="true" />
            </TooltipButton>
          </div>

          {canShowPublish ? (
            <div className="aurral-acct-wiz__steps" aria-label="Setup steps">
              <span
                className={`aurral-acct-wiz__step${step === "publish" ? " is-active" : " is-done"}`}
              >
                <span className="aurral-acct-wiz__dot">
                  {step === "servers" ? <Check size={12} aria-hidden="true" /> : "1"}
                </span>
                This server
              </span>
              <span className={`aurral-acct-wiz__step${step === "servers" ? " is-active" : ""}`}>
                <span className="aurral-acct-wiz__dot">2</span>
                Your other servers
              </span>
            </div>
          ) : null}
        </div>

        <div className="aurral-acct-wiz__body">
          {loadingInit ? (
            <div className="aurral-acct-waiting">
              <DotLoader size="md" label={null} />
            </div>
          ) : step === "publish" ? (
            <>
              <div className="aurral-acct-box-list">
                <div className="aurral-acct-toggle-row">
                  <div className="aurral-acct-toggle-row__copy">
                    <p className="aurral-acct-toggle-row__title">Listen away from home</p>
                    <p className="aurral-acct-toggle-row__desc">
                      {alreadySubscribed
                        ? "Give this server an aurral.dev address with no router setup."
                        : trialAvailable
                          ? "Give this server an aurral.dev address with no router setup. 14-day free trial, no card needed."
                          : "Give this server an aurral.dev address ($5/month or $50/year)."}
                    </p>
                  </div>
                  <PillToggle
                    id={`${formId}-connect`}
                    checked={enableConnect}
                    disabled={applying}
                    aria-label="Listen away from home"
                    onChange={(event) => {
                      setEnableConnect(event.target.checked);
                      setError(null);
                    }}
                  />
                </div>

                {enableConnect ? (
                  <div className="aurral-acct-slug-inline">
                    <input
                      type="text"
                      className="aurral-acct-input aurral-acct-input--sm"
                      placeholder="Home Server"
                      aria-label="Server name"
                      maxLength={64}
                      value={serverName}
                      disabled={applying}
                      onChange={(event) => {
                        setServerName(event.target.value);
                        setError(null);
                      }}
                    />
                    <div className="aurral-acct-handle-wrap aurral-acct-handle-wrap--sm">
                      <input
                        type="text"
                        placeholder="home"
                        aria-label="Subdomain"
                        autoCapitalize="none"
                        autoCorrect="off"
                        spellCheck={false}
                        maxLength={32}
                        value={slug}
                        disabled={applying}
                        onChange={(event) => {
                          setSlug(event.target.value.toLowerCase());
                          setError(null);
                        }}
                      />
                      <span className="aurral-acct-handle-suffix">.aurral.dev</span>
                    </div>
                  </div>
                ) : null}

                <div className="aurral-acct-toggle-row">
                  <div className="aurral-acct-toggle-row__copy">
                    <p className="aurral-acct-toggle-row__title">Sign in with Aurral</p>
                    <p className="aurral-acct-toggle-row__desc">
                      Use your Aurral account to sign in to this server on any device.
                    </p>
                  </div>
                  <PillToggle
                    id={`${formId}-signin`}
                    checked={allowSignIn}
                    disabled={applying}
                    aria-label="Sign in with Aurral"
                    onChange={(event) => setAllowSignIn(event.target.checked)}
                  />
                </div>

                <div className="aurral-acct-toggle-row">
                  <div className="aurral-acct-toggle-row__copy">
                    <p className="aurral-acct-toggle-row__title">Share listening with friends</p>
                    <p className="aurral-acct-toggle-row__desc">
                      Show now playing and 30-day top plays to mutual friends.
                    </p>
                  </div>
                  <PillToggle
                    id={`${formId}-share`}
                    checked={shareListening}
                    disabled={applying}
                    aria-label="Share listening with friends"
                    onChange={(event) => setShareListening(event.target.checked)}
                  />
                </div>
              </div>

              {error ? (
                <p className="aurral-acct-error" role="alert">
                  {error}
                </p>
              ) : null}
            </>
          ) : (
            <>
              <div className="aurral-acct-box-list">
                {loadingServers ? (
                  <div className="aurral-acct-waiting">
                    <DotLoader size="sm" label={null} />
                  </div>
                ) : serversFailed ? (
                  <div className="aurral-acct-empty">
                    Couldn&apos;t load your other servers right now.
                  </div>
                ) : servers.length === 0 ? (
                  <div className="aurral-acct-empty">
                    No other servers are published to your account yet. Turn on Aurral Connect on
                    another machine and it will show up here.
                  </div>
                ) : (
                  servers.map((server) => {
                    const current = isCurrentServer(server);
                    return (
                      <div key={server.instanceId} className="aurral-acct-server-row">
                        <div className="aurral-acct-server-row__left">
                          <span className="aurral-acct-server-row__icon" aria-hidden="true">
                            <Globe size={15} />
                          </span>
                          <div className="aurral-acct-server-row__copy">
                            <div className="aurral-acct-server-row__name">
                              <span
                                className={`aurral-acct-dot${server.online ? " aurral-acct-dot--online" : ""}`}
                                aria-hidden="true"
                              />
                              <span>{server.name}</span>
                            </div>
                            <div className="aurral-acct-server-row__meta">
                              {hostOf(server.connectUrl)} ·{" "}
                              {current
                                ? "This server"
                                : server.online
                                  ? "Online"
                                  : server.lastSeenAt
                                    ? `Last seen ${shortDate(server.lastSeenAt)}`
                                    : "Offline"}
                            </div>
                          </div>
                        </div>
                        {current ? (
                          <span className="aurral-acct-badge aurral-acct-badge--success">
                            Connected
                          </span>
                        ) : server.online ? (
                          <button
                            type="button"
                            className="btn btn-secondary btn-sm"
                            onClick={() => handleOpenServer(server)}
                          >
                            Open
                            <ExternalLink size={12} aria-hidden="true" />
                          </button>
                        ) : (
                          <span className="aurral-acct-muted">Offline</span>
                        )}
                      </div>
                    );
                  })
                )}
              </div>

              <p className="aurral-acct-legal">
                Manage connected servers and billing anytime in{" "}
                <button
                  type="button"
                  className="aurral-acct-link"
                  onClick={() => {
                    finishClose();
                    onOpenManageAccount();
                  }}
                >
                  Manage account
                </button>
                .
              </p>
            </>
          )}
        </div>

        <div className="aurral-acct-wiz__footer">
          <label className="aurral-acct-check">
            <input
              type="checkbox"
              checked={dontShowAgain}
              disabled={applying}
              onChange={(event) => setDontShowAgain(event.target.checked)}
            />
            <span>Don&apos;t ask again</span>
          </label>

          <div className="aurral-acct-wiz__actions">
            {step === "publish" ? (
              <>
                <button
                  type="button"
                  className="btn btn-secondary btn-sm"
                  disabled={applying}
                  onClick={() => setStep("servers")}
                >
                  Skip
                </button>
                <button
                  type="button"
                  className="btn btn-primary btn-sm"
                  disabled={applying || loadingInit}
                  onClick={() => void handleApplyPublish()}
                >
                  {applying ? <DotLoader size="xs" label={null} /> : null}
                  {needsCheckout
                    ? "Subscribe & continue"
                    : enableConnect
                      ? "Turn on & continue"
                      : "Continue"}
                </button>
              </>
            ) : (
              <>
                {canShowPublish ? (
                  <button
                    type="button"
                    className="btn btn-secondary btn-sm"
                    onClick={() => setStep("publish")}
                  >
                    Back
                  </button>
                ) : null}
                <button type="button" className="btn btn-primary btn-sm" onClick={finishClose}>
                  Done
                </button>
              </>
            )}
          </div>
        </div>
      </div>
    </ModalBackdrop>
  );
}
