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
import { isReauthRequiredError, promptReauth } from "../../utils/reauth.ts";
import { activeServer, hostOf, HOSTED, thisDevice } from "../../utils/server.ts";
import { DotLoader } from "../DotLoader";
import { Check, ExternalLink, X } from "../icons";
import { ModalBackdrop } from "../ModalBackdrop";
import PillToggle from "../PillToggle";
import TooltipButton from "../TooltipButton";

type WizardStep = "publish" | "servers";

interface ConnectOnboardingWizardProps {
  open: boolean;
  session: ConnectSession | null;
  hubOrigin?: string | null;
  onOpenManageAccount: () => void;
  onClose: () => void;
}

const shortDate = (time: number) =>
  new Date(time).toLocaleDateString(undefined, { month: "short", day: "numeric" });

function describeConnectOption(alreadySubscribed: boolean, trialAvailable: boolean) {
  if (alreadySubscribed) {
    return "Listen away from home at an aurral.dev address with no router setup.";
  }
  if (trialAvailable) {
    return "Listen away from home at an aurral.dev address with no router setup. 14-day free trial, no card needed.";
  }
  return "Listen away from home at an aurral.dev address ($5/month or $50/year).";
}

function describeServerPresence(server: ConnectDiscoveredServer, current: boolean) {
  if (current) return "This server";
  if (server.online) return "Online";
  if (server.lastSeenAt) return `Last seen ${shortDate(server.lastSeenAt)}`;
  return "Offline";
}

function ServerRowAction({
  server,
  current,
  onOpen,
}: {
  server: ConnectDiscoveredServer;
  current: boolean;
  onOpen: (server: ConnectDiscoveredServer) => void;
}) {
  if (current) {
    return <span className="aurral-acct-badge aurral-acct-badge--success">Connected</span>;
  }
  if (server.online) {
    return (
      <button type="button" className="btn btn-secondary btn-sm" onClick={() => onOpen(server)}>
        Open
        <ExternalLink size={12} aria-hidden="true" />
      </button>
    );
  }
  return <span className="aurral-acct-muted">Offline</span>;
}

function WizardPublishStep({
  formId,
  sessionHandle,
  canConfigureConnect,
  connectEnabledHere,
  alreadySubscribed,
  trialAvailable,
  enableConnect,
  serverName,
  slug,
  allowSignIn,
  shareListening,
  applying,
  error,
  onEnableConnectChange,
  onServerNameChange,
  onSlugChange,
  onAllowSignInChange,
  onShareListeningChange,
}: {
  formId: string;
  sessionHandle: string | null;
  canConfigureConnect: boolean;
  connectEnabledHere: boolean;
  alreadySubscribed: boolean;
  trialAvailable: boolean;
  enableConnect: boolean;
  serverName: string;
  slug: string;
  allowSignIn: boolean;
  shareListening: boolean;
  applying: boolean;
  error: string | null;
  onEnableConnectChange: (value: boolean) => void;
  onServerNameChange: (value: string) => void;
  onSlugChange: (value: string) => void;
  onAllowSignInChange: (value: boolean) => void;
  onShareListeningChange: (value: boolean) => void;
}) {
  return (
    <>
      <div className="aurral-acct-box-list">
        {canConfigureConnect && !connectEnabledHere ? (
          <>
            <div className="aurral-acct-toggle-row">
              <div className="aurral-acct-toggle-row__copy">
                <p className="aurral-acct-toggle-row__title">Aurral Connect</p>
                <p className="aurral-acct-toggle-row__desc">
                  {describeConnectOption(alreadySubscribed, trialAvailable)}
                </p>
              </div>
              <PillToggle
                id={`${formId}-connect`}
                checked={enableConnect}
                disabled={applying}
                aria-label="Aurral Connect"
                onChange={(event) => onEnableConnectChange(event.target.checked)}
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
                  onChange={(event) => onServerNameChange(event.target.value)}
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
                    onChange={(event) => onSlugChange(event.target.value.toLowerCase())}
                  />
                  <span className="aurral-acct-handle-suffix">.aurral.dev</span>
                </div>
              </div>
            ) : null}
          </>
        ) : null}

        <div className="aurral-acct-toggle-row">
          <div className="aurral-acct-toggle-row__copy">
            <p className="aurral-acct-toggle-row__title">Sign in with Aurral</p>
            <p className="aurral-acct-toggle-row__desc">
              Use {sessionHandle ? `@${sessionHandle}` : "your Aurral account"} on this
              server&apos;s login page instead of your local password.
            </p>
          </div>
          <PillToggle
            id={`${formId}-signin`}
            checked={allowSignIn}
            disabled={applying}
            aria-label="Sign in with Aurral"
            onChange={(event) => onAllowSignInChange(event.target.checked)}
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
            onChange={(event) => onShareListeningChange(event.target.checked)}
          />
        </div>
      </div>

      {error ? (
        <p className="aurral-acct-error" role="alert">
          {error}
        </p>
      ) : null}
    </>
  );
}

function WizardServersList({
  loadingServers,
  serversFailed,
  servers,
  isCurrentServer,
  onOpenServer,
}: {
  loadingServers: boolean;
  serversFailed: boolean;
  servers: ConnectDiscoveredServer[];
  isCurrentServer: (server: ConnectDiscoveredServer) => boolean;
  onOpenServer: (server: ConnectDiscoveredServer) => void;
}) {
  if (loadingServers) {
    return (
      <div className="aurral-acct-waiting">
        <DotLoader size="sm" label={null} />
      </div>
    );
  }
  if (serversFailed) {
    return (
      <div className="aurral-acct-empty">Couldn&apos;t load your other servers right now.</div>
    );
  }
  if (servers.length === 0) {
    return (
      <div className="aurral-acct-empty">
        No other servers are published to your account yet. Turn on Aurral Connect on another
        machine and it will show up here.
      </div>
    );
  }
  return (
    <>
      {servers.map((server) => {
        const current = isCurrentServer(server);
        return (
          <div key={server.instanceId} className="aurral-acct-server-row">
            <div className="aurral-acct-server-row__copy">
              <div className="aurral-acct-server-row__name">
                <span
                  className={`aurral-acct-dot${server.online ? " aurral-acct-dot--online" : ""}`}
                  aria-hidden="true"
                />
                <span>{server.name}</span>
              </div>
              <div className="aurral-acct-server-row__meta">
                {hostOf(server.connectUrl)} · {describeServerPresence(server, current)}
              </div>
            </div>
            <ServerRowAction server={server} current={current} onOpen={onOpenServer} />
          </div>
        );
      })}
    </>
  );
}

function WizardServersStep({
  loadingServers,
  serversFailed,
  servers,
  isCurrentServer,
  onOpenServer,
  onOpenManageAccount,
}: {
  loadingServers: boolean;
  serversFailed: boolean;
  servers: ConnectDiscoveredServer[];
  isCurrentServer: (server: ConnectDiscoveredServer) => boolean;
  onOpenServer: (server: ConnectDiscoveredServer) => void;
  onOpenManageAccount: () => void;
}) {
  return (
    <>
      <div className="aurral-acct-box-list">
        <WizardServersList
          loadingServers={loadingServers}
          serversFailed={serversFailed}
          servers={servers}
          isCurrentServer={isCurrentServer}
          onOpenServer={onOpenServer}
        />
      </div>

      <p className="aurral-acct-legal">
        Manage servers using Connect and billing anytime in{" "}
        <button type="button" className="aurral-acct-link" onClick={onOpenManageAccount}>
          Aurral account
        </button>
        .
      </p>
    </>
  );
}

function resolveSuggestedSlug(
  statusSlug: string | null | undefined,
  accountSuggestedSlug: string | null | undefined,
  handle: string | null,
) {
  if (statusSlug) return statusSlug;
  if (accountSuggestedSlug) return accountSuggestedSlug;
  return handle ? handle.replace(/_/g, "-") : "home";
}

async function fetchAdminConnectData(isAdmin: boolean) {
  if (!isAdmin) return { status: null, accountRes: null };
  const [status, accountRes] = await Promise.all([
    parseResponse(connectClient.$get()).catch(() => null),
    parseResponse(connectClient.account.$get()).catch(() => null),
  ]);
  return { status, accountRes };
}

function extractLinkedSettings(
  linkRes: { state: string; allowSignIn?: boolean; sharing?: boolean } | null,
) {
  if (
    linkRes?.state !== "linked" ||
    typeof linkRes.allowSignIn !== "boolean" ||
    typeof linkRes.sharing !== "boolean"
  ) {
    return null;
  }
  return { allowSignIn: linkRes.allowSignIn, sharing: linkRes.sharing };
}

async function fetchInitialWizardState(isAdmin: boolean, handle: string | null) {
  const [{ status, accountRes }, linkRes] = await Promise.all([
    fetchAdminConnectData(isAdmin),
    parseResponse(hubLinkClient.$get()).catch(() => null),
  ]);
  const account = accountRes?.account;
  const entitlement = account?.entitlement;
  return {
    connectAlreadyOn: Boolean(status?.enabled),
    connectUrl: status?.connectUrl ?? null,
    serverName: status?.name || null,
    suggestedSlug: resolveSuggestedSlug(status?.slug, account?.suggestedSlug, handle),
    isSubscribed: entitlement?.active === true,
    canStartTrial: entitlement ? entitlement.trialAvailable : true,
    linkedSettings: extractLinkedSettings(linkRes),
  };
}

async function updateHubLinkSignIn(allowSignIn: boolean) {
  try {
    await parseResponse(hubLinkClient["sign-in"].$put({ json: { allowSignIn } }));
    return true;
  } catch (err) {
    if (!isReauthRequiredError(err)) throw err;
    if (!(await promptReauth(err))) return false;
    await parseResponse(hubLinkClient["sign-in"].$put({ json: { allowSignIn } }));
    return true;
  }
}

function validateConnectPublishFields(serverName: string, slugValid: boolean) {
  if (!serverName.trim()) return "Enter a name for this server.";
  if (!slugValid) return "Subdomain must be 3 to 32 lowercase letters, numbers, or hyphens.";
  return null;
}

function resolvePublishButtonLabel(
  needsCheckout: boolean,
  willEnableConnect: boolean,
  alreadySubscribed: boolean,
) {
  if (needsCheckout) return "Subscribe to Aurral Connect";
  if (!willEnableConnect) return "Continue";
  return alreadySubscribed ? "Turn on Aurral Connect" : "Start 14-day free trial";
}

function WizardHeader({
  titleId,
  step,
  handleLabel,
  applying,
  onClose,
}: {
  titleId: string;
  step: WizardStep;
  handleLabel: string;
  applying: boolean;
  onClose: () => void;
}) {
  return (
    <div className="aurral-acct-wiz__header">
      <div className="aurral-acct-modal__head">
        <div>
          <h2 id={titleId} className="aurral-acct-modal__title">
            {step === "publish" ? "Set up your Aurral account" : "Other servers on your account"}
          </h2>
          <p className="aurral-acct-modal__sub">
            {step === "publish"
              ? `Linked as @${handleLabel}. Choose what to turn on for this server.`
              : `Servers attached to @${handleLabel}.`}
          </p>
        </div>
        <TooltipButton
          label="Close"
          className="btn btn-ghost btn-icon aurral-acct-modal__close"
          onClick={onClose}
          disabled={applying}
        >
          <X aria-hidden="true" />
        </TooltipButton>
      </div>

      <div className="aurral-acct-wiz__steps" aria-label="Setup steps">
        <span className={`aurral-acct-wiz__step${step === "publish" ? " is-active" : " is-done"}`}>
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
    </div>
  );
}

function WizardFooter({
  step,
  dontShowAgain,
  applying,
  loadingInit,
  needsCheckout,
  willEnableConnect,
  alreadySubscribed,
  onDontShowAgainChange,
  onSkip,
  onPublish,
  onBack,
  onDone,
}: {
  step: WizardStep;
  dontShowAgain: boolean;
  applying: boolean;
  loadingInit: boolean;
  needsCheckout: boolean;
  willEnableConnect: boolean;
  alreadySubscribed: boolean;
  onDontShowAgainChange: (checked: boolean) => void;
  onSkip: () => void;
  onPublish: () => void;
  onBack: () => void;
  onDone: () => void;
}) {
  const publishLabel = resolvePublishButtonLabel(
    needsCheckout,
    willEnableConnect,
    alreadySubscribed,
  );
  return (
    <div className="aurral-acct-wiz__footer">
      <label className="aurral-acct-check">
        <input
          type="checkbox"
          checked={dontShowAgain}
          disabled={applying}
          onChange={(event) => onDontShowAgainChange(event.target.checked)}
        />
        <span>Don&apos;t ask again</span>
      </label>

      <div className="aurral-acct-wiz__actions">
        {step === "publish" ? (
          <>
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              disabled={applying || loadingInit}
              onClick={onSkip}
            >
              Skip
            </button>
            <button
              type="button"
              className="btn btn-primary btn-sm"
              disabled={applying || loadingInit}
              onClick={onPublish}
            >
              {applying ? <DotLoader size="xs" label={null} /> : null}
              <span>{publishLabel}</span>
              {needsCheckout ? <ExternalLink size={12} aria-hidden="true" /> : null}
            </button>
          </>
        ) : (
          <>
            <button type="button" className="btn btn-secondary btn-sm" onClick={onBack}>
              Back
            </button>
            <button type="button" className="btn btn-primary btn-sm" onClick={onDone}>
              Done
            </button>
          </>
        )}
      </div>
    </div>
  );
}

function wizardInitKey(open: boolean, session: ConnectSession | null, isAdmin: boolean) {
  return open && session ? `${session.accountId}\0${String(isAdmin)}` : "";
}

function wizardServersKey(
  open: boolean,
  session: ConnectSession | null,
  step: WizardStep,
  origin: string,
) {
  return open && session && step === "servers" ? `${session.token}\0${origin}` : "";
}

function useResetWhenChanged<T>(value: T, active: boolean, onChange: () => void) {
  const [prev, setPrev] = useState(value);
  if (prev !== value) {
    setPrev(value);
    if (active) onChange();
  }
}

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
  const [canConfigureConnect, setCanConfigureConnect] = useState(false);
  const [connectEnabledHere, setConnectEnabledHere] = useState(false);
  const [loadingInit, setLoadingInit] = useState(true);

  const [enableConnect, setEnableConnect] = useState(true);
  const [serverName, setServerName] = useState(
    onThisComputer ? `This ${thisDevice}` : "Home Server",
  );
  const [slug, setSlug] = useState("");
  const [allowSignIn, setAllowSignIn] = useState(true);
  const [shareListening, setShareListening] = useState(true);
  const [alreadySubscribed, setAlreadySubscribed] = useState(false);
  const [trialAvailable, setTrialAvailable] = useState(true);
  const [awaitingCheckout, setAwaitingCheckout] = useState(false);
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

  const initKey = wizardInitKey(open, session, isAdmin);
  useResetWhenChanged(initKey, Boolean(initKey), () => {
    setError(null);
    setApplying(false);
    setAwaitingCheckout(false);
    setDontShowAgain(false);
    setLoadingInit(true);
  });

  useEffect(() => {
    if (!open || !session) return;
    let cancelled = false;

    void fetchInitialWizardState(isAdmin, session.handle).then((initial) => {
      if (cancelled) return;
      setConnectEnabledHere(initial.connectAlreadyOn);
      setCurrentConnectUrl(initial.connectUrl);
      if (initial.serverName) setServerName(initial.serverName);
      setSlug(initial.suggestedSlug);
      setAlreadySubscribed(initial.isSubscribed);
      setTrialAvailable(initial.canStartTrial);
      if (initial.linkedSettings) {
        setAllowSignIn(initial.linkedSettings.allowSignIn);
        setShareListening(initial.linkedSettings.sharing);
      }
      const showConnectToggle = isAdmin && !initial.connectAlreadyOn;
      setCanConfigureConnect(showConnectToggle);
      setEnableConnect(showConnectToggle && (initial.isSubscribed || initial.canStartTrial));
      setStep("publish");
      setLoadingInit(false);
    });

    return () => {
      cancelled = true;
    };
  }, [open, session, isAdmin]);

  useEffect(() => {
    if (!open || !awaitingCheckout) return;
    let active = true;
    const checkEntitlement = async () => {
      const accountRes = await parseResponse(connectClient.account.$get()).catch(() => null);
      if (!active || !accountRes?.account) return;
      const isSub = accountRes.account.entitlement.active === true;
      setAlreadySubscribed(isSub);
      setTrialAvailable(accountRes.account.entitlement.trialAvailable);
      if (isSub) {
        setAwaitingCheckout(false);
        setError(null);
      }
    };
    const onFocus = () => void checkEntitlement();
    window.addEventListener("focus", onFocus);
    return () => {
      active = false;
      window.removeEventListener("focus", onFocus);
    };
  }, [open, awaitingCheckout]);

  const serversKey = wizardServersKey(open, session, step, origin);
  useResetWhenChanged(serversKey, Boolean(serversKey), () => {
    setLoadingServers(true);
    setServersFailed(false);
  });

  useEffect(() => {
    if (!open || !session || step !== "servers") return;
    let cancelled = false;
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
  const willEnableConnect = canConfigureConnect && !connectEnabledHere && enableConnect;
  const needsCheckout = willEnableConnect && !alreadySubscribed && !trialAvailable;

  const ensureConnectEntitlement = async () => {
    if (alreadySubscribed || trialAvailable) {
      return { ready: true as const, subscribed: alreadySubscribed, trial: trialAvailable };
    }
    setApplying(true);
    const refreshed = await parseResponse(connectClient.account.$get()).catch(() => null);
    let subscribed = false;
    let trial = false;
    if (refreshed?.account) {
      subscribed = refreshed.account.entitlement.active === true;
      trial = refreshed.account.entitlement.trialAvailable;
      setAlreadySubscribed(subscribed);
      setTrialAvailable(trial);
    }
    if (subscribed || trial) {
      setAwaitingCheckout(false);
      return { ready: true as const, subscribed, trial };
    }
    const checkout = await createHubBillingCheckoutUrl(session.token, "monthly", {
      hubOrigin: origin,
      returnUrl: window.location.href,
    });
    setApplying(false);
    if (checkout.ok) {
      setAwaitingCheckout(true);
      window.open(checkout.url, "_blank", "noopener,noreferrer");
    } else {
      setError("Couldn't open checkout right now. Try again in Billing.");
    }
    return { ready: false as const };
  };

  const enableConnectOnServer = async (startTrial: boolean) => {
    const nextStatus = await parseResponse(
      connectClient.enable.$post({
        json: { name: serverName.trim(), slug: normalizedSlug, startTrial },
      }),
    );
    setConnectEnabledHere(true);
    setCurrentConnectUrl(nextStatus.connectUrl ?? `https://${normalizedSlug}.aurral.dev`);
    queryClient.setQueryData(queryKeys.connectStatus, nextStatus);
    void queryClient.invalidateQueries({ queryKey: queryKeys.connectAccount(user?.id) });
    showSuccess("Aurral Connect is on");
  };

  const handleApplyPublish = async () => {
    if (applying) return;
    setError(null);

    let startTrial = false;
    if (willEnableConnect) {
      const validationError = validateConnectPublishFields(serverName, slugValid);
      if (validationError) {
        setError(validationError);
        return;
      }
      const entitlement = await ensureConnectEntitlement();
      if (!entitlement.ready) return;
      startTrial = !entitlement.subscribed && entitlement.trial;
    }

    setApplying(true);
    try {
      if (willEnableConnect) await enableConnectOnServer(startTrial);
      if (!(await updateHubLinkSignIn(allowSignIn))) return;
      await parseResponse(hubLinkClient.sharing.$put({ json: { shared: shareListening } }));
      void queryClient.invalidateQueries({ queryKey: queryKeys.hubLink(user?.id) });
      setStep("servers");
    } catch (err) {
      const apiErr = readApiError(err);
      setError(apiErr.message || apiErr.error || "Couldn't save your settings. Try again.");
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

  const body = (() => {
    if (loadingInit) {
      return (
        <div className="aurral-acct-waiting">
          <DotLoader size="md" label={null} />
        </div>
      );
    }
    if (step === "publish") {
      return (
        <WizardPublishStep
          formId={formId}
          sessionHandle={session.handle}
          canConfigureConnect={canConfigureConnect}
          connectEnabledHere={connectEnabledHere}
          alreadySubscribed={alreadySubscribed}
          trialAvailable={trialAvailable}
          enableConnect={enableConnect}
          serverName={serverName}
          slug={slug}
          allowSignIn={allowSignIn}
          shareListening={shareListening}
          applying={applying}
          error={error}
          onEnableConnectChange={(value) => {
            setEnableConnect(value);
            setError(null);
          }}
          onServerNameChange={(value) => {
            setServerName(value);
            setError(null);
          }}
          onSlugChange={(value) => {
            setSlug(value);
            setError(null);
          }}
          onAllowSignInChange={setAllowSignIn}
          onShareListeningChange={setShareListening}
        />
      );
    }
    return (
      <WizardServersStep
        loadingServers={loadingServers}
        serversFailed={serversFailed}
        servers={servers}
        isCurrentServer={isCurrentServer}
        onOpenServer={handleOpenServer}
        onOpenManageAccount={() => {
          finishClose();
          onOpenManageAccount();
        }}
      />
    );
  })();

  const handleLabel = session.handle ?? "your account";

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
        <WizardHeader
          titleId={titleId}
          step={step}
          handleLabel={handleLabel}
          applying={applying}
          onClose={finishClose}
        />

        <div className="aurral-acct-wiz__body">{body}</div>

        <WizardFooter
          step={step}
          dontShowAgain={dontShowAgain}
          applying={applying}
          loadingInit={loadingInit}
          needsCheckout={needsCheckout}
          willEnableConnect={willEnableConnect}
          alreadySubscribed={alreadySubscribed}
          onDontShowAgainChange={setDontShowAgain}
          onSkip={() => setStep("servers")}
          onPublish={() => void handleApplyPublish()}
          onBack={() => setStep("publish")}
          onDone={finishClose}
        />
      </div>
    </ModalBackdrop>
  );
}
