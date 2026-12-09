import "../pages/AuthPages.css";
import {
  StrictMode,
  useCallback,
  useEffect,
  useRef,
  useState,
  type FormEvent,
  type ReactNode,
} from "react";
import { createRoot } from "react-dom/client";
import "@fontsource-variable/plus-jakarta-sans";
import "@fontsource-variable/mona-sans";
import "../index.css";
import { API_VERSION } from "../../../lib/apiContract.ts";
import {
  DESKTOP_API_FEATURE,
  DESKTOP_SERVER_ADDRESS,
  DESKTOP_SERVER_PORT,
  type AurralDesktop,
  type LocalServerState,
} from "../../../lib/desktop.ts";
import { channelForServerVersion } from "../../../lib/hostedChannel.ts";
import { isRecord } from "../../../lib/isRecord.ts";
import { DotLoader } from "../components/DotLoader";
import { ChevronLeft, ChevronRight } from "../components/icons";
import { initializeTheme } from "../utils/theme.ts";
import {
  desktop,
  localServerFetch,
  onThisComputer,
  openThisComputer,
  whenLocalServerSettles,
} from "../utils/desktop.ts";
import {
  activeServer,
  forgetServerByInstance,
  hostOf,
  normalizeAddress,
  saveServer,
} from "../utils/server.ts";
import { needsHostedChannelSwitch, setHostedChannelCookie } from "./channel.ts";
import { checkServer } from "./checkServer.ts";
import {
  approveConnectLink,
  completeConnectCallback,
  exchangeServerSession,
  fetchConnectServers,
  normalizeConnectReturnTo,
  readConnectSession,
  removeConnectServer,
  setHostedLoginNotice,
  signOutConnect,
  type ConnectDiscoveredServer,
  type ConnectReauthTarget,
  type ConnectSession,
} from "./connectAuth.ts";
import { AurralAccountView } from "../components/aurralAccount/AurralAccountView";
import { AurralSignInModal } from "../components/aurralAccount/AurralSignInModal";
import { findMatchingLanServer } from "./lanPreference.ts";
import { SuiteLockup } from "./SuiteLockup.tsx";

type LocalServerFailure = Extract<LocalServerState, { status: "failed" }>;

export type HostedScreen =
  | { kind: "choose" }
  | { kind: "localStarting" }
  | { kind: "localFailed"; failure: LocalServerFailure }
  | { kind: "connect"; initialError?: string; address?: string }
  | { kind: "connectCallback"; code: string; state: string }
  | { kind: "pair"; code: string; address: string }
  | { kind: "unreachable"; address: string; name?: string; isConnect?: boolean }
  | { kind: "ownAddress"; address: string; setup: boolean }
  | {
      kind: "unsupported";
      address: string;
      version: string;
      reason: "server_too_old" | "client_too_old";
    };

const HTTPS_DOCS = "https://docs.aurral.org/using/music-aurral-org/";

const continueAfterConnecting = (returnTo?: string | null) => {
  const safeReturnTo = normalizeConnectReturnTo(returnTo);
  if (safeReturnTo) {
    window.location.assign(safeReturnTo);
    return;
  }
  const { pathname } = window.location;
  if (pathname === "/connect" || pathname === "/connect/callback" || pathname === "/pair") {
    window.location.assign("/");
  } else {
    window.location.reload();
  }
};

const useAnotherServer = () => window.location.assign("/connect");

const probeOptional = (address: string, timeoutMs?: number) =>
  checkServer(address, timeoutMs).catch(() => null);

type Exit = { label: string; onExit: () => void };

function Card({
  title,
  subtitle,
  address,
  children,
}: {
  title?: string;
  subtitle?: ReactNode;
  address?: string;
  children: ReactNode;
}) {
  return (
    <main className="login-page hosted-page">
      <div className="login-card hosted-card">
        <div className="hosted-header">
          <SuiteLockup suffix={desktop ? "Desktop" : undefined} />
          {title ? <h1 className="login-title">{title}</h1> : null}
          {address ? <p className="hosted-address">{address}</p> : null}
          {subtitle ? <p className="login-subtitle">{subtitle}</p> : null}
        </div>
        <div className="login-form">{children}</div>
      </div>
    </main>
  );
}

function UnreachableCauses({ isConnect, typed }: { isConnect?: boolean; typed?: boolean }) {
  if (isConnect) {
    return (
      <ul className="hosted-list">
        <li>The server is off or asleep</li>
        <li>Its internet connection dropped</li>
      </ul>
    );
  }
  if (desktop) {
    return (
      <ul className="hosted-list">
        <li>The server is off, or this computer can&apos;t reach it</li>
        {typed ? <li>A home network address usually needs http:// in front</li> : null}
        <li>A sign-in proxy like Authelia or Authentik sits in front of it</li>
      </ul>
    );
  }
  return (
    <ul className="hosted-list">
      <li>The server is off, or this device can&apos;t reach it</li>
      <li>Chrome asked to access devices on your network, and it wasn&apos;t allowed</li>
      <li>The server runs a version of Aurral from before music.aurral.org</li>
      <li>A sign-in proxy like Authelia or Authentik sits in front of it</li>
    </ul>
  );
}

function UnreachableCard({
  address,
  name,
  isConnect,
  error,
  onRetry,
  onUseAnother,
  onRemove,
}: {
  address: string;
  name?: string;
  isConnect?: boolean;
  error?: string | null;
  onRetry: () => void;
  onUseAnother: () => void;
  onRemove?: () => void;
}) {
  const host = hostOf(address);
  return (
    <Card title={`Couldn't reach ${name || host}`} address={name ? host : undefined}>
      {error ? (
        <p className="login-error" role="alert">
          {error}
        </p>
      ) : null}
      <UnreachableCauses isConnect={isConnect} />
      <div className="hosted-actions">
        <button type="button" className="btn btn-primary btn--full login-submit" onClick={onRetry}>
          Try again
        </button>
        <button
          type="button"
          className="btn btn-secondary btn--full login-submit"
          onClick={onUseAnother}
        >
          Use another server
        </button>
        {onRemove ? (
          <button
            type="button"
            className="btn btn-danger btn--full login-submit"
            onClick={onRemove}
          >
            Remove server
          </button>
        ) : null}
      </div>
    </Card>
  );
}

function ConfirmRemoveServerCard({
  server,
  removing,
  onConfirm,
  onCancel,
}: {
  server: ConnectDiscoveredServer;
  removing: boolean;
  onConfirm: () => void;
  onCancel: () => void;
}) {
  const host = hostOf(server.connectUrl);
  return (
    <Card
      title={`Remove ${server.name}?`}
      address={host}
      subtitle={`This turns off Aurral Connect for ${host} and removes it from your account. Music and files on that computer stay untouched.`}
    >
      <div className="hosted-actions">
        <button
          type="button"
          className="btn btn-danger btn--full login-submit"
          disabled={removing}
          onClick={onConfirm}
        >
          {removing ? (
            <>
              <DotLoader size="sm" label={null} />
              Removing…
            </>
          ) : (
            "Remove server"
          )}
        </button>
        <button
          type="button"
          className="btn btn-secondary btn--full login-submit"
          disabled={removing}
          onClick={onCancel}
        >
          Cancel
        </button>
      </div>
    </Card>
  );
}

function SavedUnreachableScreen({
  address,
  name,
  isConnect,
  onRetry,
  onUseAnother,
}: {
  address: string;
  name?: string;
  isConnect?: boolean;
  onRetry: () => void;
  onUseAnother: () => void;
}) {
  const [owned, setOwned] = useState<{
    session: ConnectSession;
    server: ConnectDiscoveredServer;
  } | null>(null);
  const [confirming, setConfirming] = useState(false);
  const [removing, setRemoving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!isConnect) return;
    const session = readConnectSession();
    if (!session) return;
    let active = true;
    void fetchConnectServers(session.token).then((result) => {
      if (!active || !result.ok) return;
      const match = result.data.servers.find(
        (entry) =>
          entry.isOwner &&
          (activeServer?.instanceId
            ? entry.instanceId === activeServer.instanceId
            : entry.connectUrl === address),
      );
      if (match) setOwned({ session, server: match });
    });
    return () => {
      active = false;
    };
  }, [address, isConnect]);

  const handleRemove = async () => {
    if (!owned || removing) return;
    setRemoving(true);
    setError(null);
    const result = await removeConnectServer(owned.session.token, owned.server.instanceId);
    setRemoving(false);
    if (!result.ok) {
      setConfirming(false);
      if (result.reason === "unauthorized") {
        setOwned(null);
        setError("Your Aurral sign-in expired. Use another server to sign in again.");
        return;
      }
      setError("Couldn't remove that server. Try again.");
      return;
    }
    forgetServerByInstance(owned.server.instanceId, owned.server.connectUrl);
    window.location.assign("/");
  };

  if (confirming && owned) {
    return (
      <ConfirmRemoveServerCard
        server={owned.server}
        removing={removing}
        onConfirm={() => void handleRemove()}
        onCancel={() => setConfirming(false)}
      />
    );
  }

  return (
    <UnreachableCard
      address={address}
      name={name}
      isConnect={isConnect}
      error={error}
      onRetry={onRetry}
      onUseAnother={onUseAnother}
      onRemove={owned ? () => setConfirming(true) : undefined}
    />
  );
}

function ExitFooter({ exit }: { exit: Exit }) {
  return (
    <p className="hosted-footer">
      <button type="button" className="hosted-footer__action" onClick={exit.onExit}>
        {exit.label}
      </button>
    </p>
  );
}

function LocalServerStarting({
  firstStart,
  onBack,
}: {
  firstStart?: boolean;
  onBack?: () => void;
}) {
  return (
    <Card
      title="Starting Aurral"
      subtitle={firstStart ? "The first start takes a little longer." : undefined}
    >
      <div className="hosted-actions">
        <button type="button" className="btn btn-primary btn--full login-submit" disabled>
          <DotLoader size="sm" label={null} />
          Starting…
        </button>
        {onBack ? (
          <button
            type="button"
            className="btn btn-secondary btn--full login-submit"
            onClick={onBack}
          >
            Back
          </button>
        ) : null}
      </div>
    </Card>
  );
}

function LocalServerFailed({
  failure,
  onRetry,
  secondary,
}: {
  failure: LocalServerFailure;
  onRetry: () => void;
  secondary: { label: string; onClick: () => void };
}) {
  return (
    <Card title="Couldn't start Aurral">
      <p className="login-error" role="alert">
        {failure.reason === "portInUse"
          ? `Another app is using port ${DESKTOP_SERVER_PORT}. Quit it, then try again.`
          : "Aurral couldn't finish starting."}
      </p>
      <div className="hosted-actions">
        <button type="button" className="btn btn-primary btn--full login-submit" onClick={onRetry}>
          Try again
        </button>
        <button
          type="button"
          className="btn btn-secondary btn--full login-submit"
          onClick={secondary.onClick}
        >
          {secondary.label}
        </button>
      </div>
      {failure.reason === "crashed" ? (
        <p className="hosted-footer">
          <button
            type="button"
            className="hosted-footer__action"
            onClick={() => void desktop?.invoke("server:reveal", "log")}
          >
            Show log
          </button>
        </p>
      ) : null}
    </Card>
  );
}

function CustomServerForm({
  initialAddress = "",
  error,
  onError,
}: {
  initialAddress?: string;
  error: string | null;
  onError: (message: string | null) => void;
}) {
  const [address, setAddress] = useState(initialAddress);
  const [checking, setChecking] = useState(false);
  const attempt = useRef(0);

  useEffect(
    () => () => {
      attempt.current += 1;
    },
    [],
  );

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const normalized = normalizeAddress(address);
    if (!normalized) {
      onError(desktop ? "Enter your server's address." : "Enter your server's HTTPS address.");
      return;
    }
    const current = ++attempt.current;
    onError(null);
    setChecking(true);
    const server = await checkServer(normalized).catch(() => null);
    if (current !== attempt.current) return;
    setChecking(false);
    if (!server) {
      onError(`Couldn't reach ${hostOf(normalized)}.`);
      return;
    }
    if (needsHostedChannelSwitch(server.version)) {
      setHostedChannelCookie(channelForServerVersion(server.version));
      saveServer({ address: normalized, token: "", username: "" });
      continueAfterConnecting();
      return;
    }
    if (
      (desktop && !server.features.includes(DESKTOP_API_FEATURE)) ||
      server.apiVersion < API_VERSION
    ) {
      onError(
        `${hostOf(normalized)} runs Aurral ${server.version}, which is too old for ${desktop ? "this app" : "music.aurral.org"}. Update the server first.`,
      );
      return;
    }
    if (server.apiVersion > API_VERSION) {
      onError(
        `${hostOf(normalized)} runs Aurral ${server.version}, which needs a newer version of ${desktop ? "Aurral Desktop" : "music.aurral.org"}.`,
      );
      return;
    }
    saveServer({ address: normalized, token: "", username: "" });
    continueAfterConnecting();
  };

  return (
    <form className="login-form" onSubmit={submit}>
      <div className="login-labeled">
        <label htmlFor="server-address" className="login-label">
          {desktop
            ? "Custom server (Tailscale, local IP, or domain)"
            : "Custom server (Tailscale or domain)"}
        </label>
        <div className="hosted-inline-form">
          <div className="login-field">
            <input
              id="server-address"
              type="text"
              inputMode="url"
              autoComplete="url"
              autoCapitalize="none"
              autoCorrect="off"
              spellCheck={false}
              className="login-input"
              placeholder={
                desktop
                  ? "https://music.tailnet.ts.net or http://192.168.1.20:2875"
                  : "https://music.tailnet.ts.net"
              }
              value={address}
              onChange={(event) => setAddress(event.target.value)}
            />
          </div>
          <button
            type="submit"
            className="btn btn-secondary hosted-inline-submit"
            disabled={checking}
          >
            {checking ? <DotLoader size="sm" label={null} /> : null}
            Connect
          </button>
        </div>
        {!desktop ? (
          <p className="hosted-hint">
            Needs an HTTPS address this device can reach.{" "}
            <a href={HTTPS_DOCS} target="_blank" rel="noopener noreferrer" className="hosted-link">
              How to get one
            </a>
          </p>
        ) : null}
      </div>
      {error ? (
        <div className="login-error" role="alert">
          {error}
          {error.startsWith("Couldn't reach") ? <UnreachableCauses typed /> : null}
        </div>
      ) : null}
    </form>
  );
}

async function approveLocalOnboardingLink(
  hubLinkUrl: string,
  session: ConnectSession,
  isCancelled: () => boolean,
  clearHubLink: () => Promise<unknown>,
) {
  const startedRes = await localServerFetch(hubLinkUrl, { method: "POST" }).catch(() => null);
  if (isCancelled()) {
    await clearHubLink();
    return;
  }
  const started: unknown = startedRes?.ok ? await startedRes.json().catch(() => null) : null;
  if (!isRecord(started) || started.state !== "pending" || typeof started.code !== "string") {
    return;
  }
  const approved = await approveConnectLink(session.token, started.code);
  if (isCancelled()) {
    await clearHubLink();
    return;
  }
  if (!approved.ok) return;
  await localServerFetch(hubLinkUrl, { method: "GET" }).catch(() => null);
  if (isCancelled()) await clearHubLink();
}

async function prepareLocalOnboarding(
  bridge: AurralDesktop,
  session: ConnectSession | undefined,
  isCancelled: () => boolean,
) {
  const probed = await bridge.invoke("server:probe", DESKTOP_SERVER_ADDRESS).catch(() => null);
  if (!probed?.onboardingRequired || isCancelled()) return;
  const hubLinkUrl = `${DESKTOP_SERVER_ADDRESS}/api/onboarding/hub-link`;
  const clearHubLink = () => localServerFetch(hubLinkUrl, { method: "DELETE" }).catch(() => null);
  if (!session) {
    await clearHubLink();
    return;
  }
  await approveLocalOnboardingLink(hubLinkUrl, session, isCancelled, clearHubLink);
}

type ChooseView =
  | { kind: "menu" }
  | { kind: "custom" }
  | { kind: "starting"; autoLinkSession?: ConnectSession }
  | { kind: "failed"; failure: LocalServerFailure; autoLinkSession?: ConnectSession }
  | {
      kind: "picker";
      session: ConnectSession;
      autoConnect: boolean;
      autoSetupLocalIfEmpty: boolean;
    };

function ChooseMenuCard({
  savedSession,
  error,
  onError,
  onOpenConnect,
  onRunHere,
  onCustom,
}: {
  savedSession: ConnectSession | null;
  error: string | null;
  onError: (value: string | null) => void;
  onOpenConnect: () => void;
  onRunHere: () => void;
  onCustom: () => void;
}) {
  if (!activeServer) {
    return (
      <Card
        title="Sign in to get started"
        subtitle="Finds your servers, or sets up Aurral on this computer in one step."
      >
        {error ? (
          <p className="login-error" role="alert">
            {error}
          </p>
        ) : null}
        <div className="hosted-actions">
          <button
            type="button"
            className="btn btn-primary btn--full login-submit"
            onClick={onOpenConnect}
          >
            {savedSession ? "Choose from your servers" : "Sign in with Aurral"}
          </button>
          <div className="login-divider">
            <span>or</span>
          </div>
          <button
            type="button"
            className="btn btn-secondary btn--full login-submit"
            onClick={onRunHere}
          >
            Use offline on this computer
          </button>
          <button type="button" className="login-local-toggle" onClick={onCustom}>
            Connect to a server address
          </button>
        </div>
      </Card>
    );
  }
  return (
    <Card
      subtitle={
        onThisComputer
          ? "Sign in with your Aurral account to add another server, or enter an address directly."
          : "Sign in with your Aurral account, switch to this computer, or enter a server address."
      }
    >
      <div className="hosted-actions">
        <button
          type="button"
          className="btn btn-primary btn--full login-submit"
          onClick={onOpenConnect}
        >
          {savedSession ? "Choose from your servers" : "Sign in with Aurral"}
        </button>
        {onThisComputer ? null : (
          <button
            type="button"
            className="btn btn-secondary btn--full login-submit"
            onClick={onRunHere}
          >
            Run on this computer
          </button>
        )}
      </div>
      <div className="login-divider">
        <span>or connect directly</span>
      </div>
      <CustomServerForm error={error} onError={onError} />
      <ExitFooter exit={backToOpenServer} />
    </Card>
  );
}

function ChooseServer({ bridge }: { bridge: AurralDesktop }) {
  const [view, setView] = useState<ChooseView>({ kind: "menu" });
  const [savedSession, setSavedSession] = useState<ConnectSession | null>(() =>
    readConnectSession(),
  );
  const [error, setError] = useState<string | null>(null);
  const [signInOpen, setSignInOpen] = useState(false);
  const attempt = useRef(0);
  const preparingRef = useRef<Promise<void> | null>(null);
  const back = () => {
    setError(null);
    setView({ kind: "menu" });
  };

  const runHere = async (autoLinkSession?: ConnectSession) => {
    const current = ++attempt.current;
    setError(null);
    setView({ kind: "starting", autoLinkSession });
    if (preparingRef.current) {
      await preparingRef.current.catch(() => null);
      if (current !== attempt.current) return;
    }
    const state = await whenLocalServerSettles(bridge, "server:start");
    if (current !== attempt.current) return;
    if (state.status === "running") {
      const prep = prepareLocalOnboarding(
        bridge,
        autoLinkSession,
        () => current !== attempt.current,
      );
      preparingRef.current = prep;
      try {
        await prep;
      } finally {
        if (preparingRef.current === prep) preparingRef.current = null;
      }
      if (current !== attempt.current) return;
      return openThisComputer();
    }
    setView(
      state.status === "failed"
        ? { kind: "failed", failure: state, autoLinkSession }
        : { kind: "menu" },
    );
  };

  const stopAndGoBack = () => {
    const cancelled = ++attempt.current;
    back();
    const pendingPrep = preparingRef.current;
    if (pendingPrep) {
      void pendingPrep.finally(() => {
        if (attempt.current === cancelled) void bridge.invoke("server:stop");
      });
    } else {
      void bridge.invoke("server:stop");
    }
  };

  const openConnect = () => {
    setError(null);
    const existing = readConnectSession();
    if (existing) {
      setSavedSession(existing);
      setView({
        kind: "picker",
        session: existing,
        autoConnect: false,
        autoSetupLocalIfEmpty: false,
      });
      return;
    }
    setSignInOpen(true);
  };

  const signInModal = signInOpen ? (
    <AurralSignInModal
      open={signInOpen}
      onClose={() => setSignInOpen(false)}
      onComplete={(session) => {
        setSignInOpen(false);
        setSavedSession(session);
        setView({
          kind: "picker",
          session,
          autoConnect: true,
          autoSetupLocalIfEmpty: !activeServer,
        });
      }}
    />
  ) : null;

  switch (view.kind) {
    case "starting":
      return <LocalServerStarting firstStart onBack={stopAndGoBack} />;
    case "failed":
      return (
        <LocalServerFailed
          failure={view.failure}
          onRetry={() => void runHere(view.autoLinkSession)}
          secondary={{ label: "Back", onClick: stopAndGoBack }}
        />
      );
    case "custom":
      return (
        <Card
          title="Connect to a server"
          subtitle="Enter the address of an Aurral server on your network or the web."
        >
          <CustomServerForm error={error} onError={setError} />
          <ExitFooter exit={{ label: "Back", onExit: back }} />
        </Card>
      );
    case "picker":
      return (
        <ConnectPicker
          session={view.session}
          autoConnectSingle={view.autoConnect}
          autoSetupLocalIfEmpty={view.autoSetupLocalIfEmpty}
          exit={{ label: "Back", onExit: back }}
          onManualEntry={() => {
            setError(null);
            setView({ kind: "custom" });
          }}
          onSetupLocal={onThisComputer ? undefined : (session) => void runHere(session)}
          onSignedOut={(message) => {
            setSavedSession(null);
            back();
            if (message) setError(message);
          }}
        />
      );
    case "menu":
      return (
        <>
          <ChooseMenuCard
            savedSession={savedSession}
            error={error}
            onError={setError}
            onOpenConnect={openConnect}
            onRunHere={() => void runHere()}
            onCustom={() => {
              setError(null);
              setView({ kind: "custom" });
            }}
          />
          {signInModal}
        </>
      );
  }
}

function isReauthUserMismatch(
  reauth: ConnectReauthTarget | null | undefined,
  result: { userId?: number; username: string },
) {
  if (!reauth) return false;
  if (reauth.expectedUserId !== null && result.userId !== reauth.expectedUserId) return true;
  return (
    reauth.expectedUsername !== null && result.username.toLowerCase() !== reauth.expectedUsername
  );
}

function redirectToHostedLoginWithNotice(
  server: ConnectDiscoveredServer,
  lanAddress: string | null,
  linkedHandle: string | null,
  reason: "sign_in_off" | "account_not_linked" | "ambiguous_link",
) {
  const linkedAs = linkedHandle ? `@${linkedHandle}` : "Your Aurral account";
  const notice = {
    sign_in_off: `${server.name} doesn't allow Sign in with Aurral. Use your username and password.`,
    account_not_linked: `${linkedAs} isn't linked on ${server.name} yet. Sign in with your username and password, then link it in Settings > Profile.`,
    ambiguous_link: `More than one account on ${server.name} is linked to ${linkedAs}. Sign in with the username and password you want.`,
  }[reason];
  const targetAddress = lanAddress ?? server.connectUrl;
  setHostedLoginNotice(targetAddress, notice);
  saveServer({
    address: targetAddress,
    token: "",
    username: "",
    name: server.name,
    instanceId: server.instanceId,
    connectUrl: server.connectUrl,
    lanHints: server.lanHints,
  });
  continueAfterConnecting();
}

function resolveExchangeFailureError(reason: string, serverName: string) {
  if (reason === "rate_limited") return "Too many attempts. Wait a minute, then try again.";
  if (reason === "subscription_required") {
    return `Aurral Connect isn't active on ${serverName}. Its owner can renew on aurral.org.`;
  }
  return `Couldn't sign in to ${serverName}. Try again.`;
}

function serverReachabilityLabel(lanAddress: string | null, online: boolean) {
  if (lanAddress) return "Local network";
  return online ? "Aurral Connect" : "Offline";
}

function ConnectPickerReauthCard({
  accountBar,
  error,
  matched,
  reauth,
  footer,
  onRetry,
}: {
  accountBar: ReactNode;
  error: string | null;
  matched: ConnectDiscoveredServer | null;
  reauth: ConnectReauthTarget;
  footer: ReactNode;
  onRetry: (server: ConnectDiscoveredServer) => void;
}) {
  return (
    <Card title="Couldn't confirm sign-in">
      {accountBar}
      {error ? (
        <p className="login-error" role="alert">
          {error}
        </p>
      ) : null}
      <div className="hosted-actions">
        {matched ? (
          <button
            type="button"
            className="btn btn-primary btn--full login-submit"
            onClick={() => onRetry(matched)}
          >
            Try again
          </button>
        ) : null}
        <button
          type="button"
          className="btn btn-secondary btn--full login-submit"
          onClick={() => continueAfterConnecting(reauth.returnTo ?? "/")}
        >
          Back to Aurral
        </button>
      </div>
      {footer}
    </Card>
  );
}

type ConnectDiscoveryData = Extract<
  Awaited<ReturnType<typeof fetchConnectServers>>,
  { ok: true }
>["data"];

async function resolvePreferredLanAddress(
  server: ConnectDiscoveredServer,
  initialLan: string | null,
) {
  if (initialLan) return initialLan;
  if (!desktop || server.lanHints.length === 0) return null;
  const match = await findMatchingLanServer(server.lanHints, server.instanceId, probeOptional);
  return match?.address ?? null;
}

function ConnectPickerOpeningCard({
  connecting,
  reauth,
  onBack,
}: {
  connecting: { server: ConnectDiscoveredServer; address: string };
  reauth?: ConnectReauthTarget | null;
  onBack: () => void;
}) {
  return (
    <Card title={`Opening ${connecting.server.name}…`} address={hostOf(connecting.address)}>
      <div className="hosted-actions">
        <button type="button" className="btn btn-primary btn--full login-submit" disabled>
          <DotLoader size="sm" label={null} />
          Opening…
        </button>
        <button type="button" className="btn btn-secondary btn--full login-submit" onClick={onBack}>
          {reauth ? "Back to Aurral" : "Choose another server"}
        </button>
      </div>
    </Card>
  );
}

function ConnectPickerManageAccountView({
  session,
  onBack,
  onSignedOut,
  onRequireSignIn,
  onAccountChanged,
}: {
  session: ConnectSession;
  onBack: () => void;
  onSignedOut: () => void;
  onRequireSignIn: () => void;
  onAccountChanged: () => void;
}) {
  return (
    <main className="login-page hosted-page hosted-account-page">
      <div className="hosted-account-shell">
        <header className="hosted-account-bar-top">
          <button
            type="button"
            className="btn btn-ghost btn-sm hosted-account-back"
            onClick={onBack}
          >
            <ChevronLeft aria-hidden="true" />
            Back to servers
          </button>
          <h1 className="hosted-account-title">Aurral account</h1>
        </header>
        <div className="settings-page__content hosted-account-content">
          <AurralAccountView
            session={session}
            onSignedOut={onSignedOut}
            onRequireSignIn={onRequireSignIn}
            onAccountChanged={onAccountChanged}
          />
        </div>
      </div>
    </main>
  );
}

function ConnectPickerLoadFailedCard({
  reauth,
  accountBar,
  footer,
  onRetry,
  onManualEntry,
}: {
  reauth?: ConnectReauthTarget | null;
  accountBar: ReactNode;
  footer: ReactNode;
  onRetry: () => void;
  onManualEntry: () => void;
}) {
  return (
    <Card title="Couldn't load your servers">
      <p className="login-error" role="alert">
        Couldn&apos;t reach aurral.org. Check your connection and try again.
      </p>
      <div className="hosted-actions">
        <button type="button" className="btn btn-primary btn--full login-submit" onClick={onRetry}>
          Try again
        </button>
        <button
          type="button"
          className="btn btn-secondary btn--full login-submit"
          onClick={reauth ? () => continueAfterConnecting(reauth.returnTo ?? "/") : onManualEntry}
        >
          {reauth ? "Back to Aurral" : "Connect a custom server"}
        </button>
      </div>
      {accountBar}
      {footer}
    </Card>
  );
}

function ConnectPickerServerList({
  servers,
  lanByInstance,
  handle,
  accountBar,
  error,
  footer,
  onSelectServer,
  onRemoveServer,
  onManualEntry,
  onSetupLocal,
}: {
  servers: ConnectDiscoveredServer[];
  lanByInstance: Record<string, string>;
  handle: string | null;
  accountBar: ReactNode;
  error: string | null;
  footer: ReactNode;
  onSelectServer: (
    server: ConnectDiscoveredServer,
    linkedHandle: string | null,
    lanAddress: string | null,
  ) => void;
  onRemoveServer: (server: ConnectDiscoveredServer) => void;
  onManualEntry: () => void;
  onSetupLocal?: () => void;
}) {
  return (
    <Card title="Choose a server">
      {accountBar}
      {error ? (
        <p className="login-error" role="alert">
          {error}
        </p>
      ) : null}
      <div className="hosted-server-list">
        {servers.map((server) => {
          const lanAddress = lanByInstance[server.instanceId] ?? null;
          const reachable = Boolean(lanAddress) || server.online;
          return (
            <div key={server.instanceId} className="hosted-server-item">
              <button
                type="button"
                className="hosted-server-row"
                onClick={() => onSelectServer(server, handle, lanAddress)}
              >
                <span className="hosted-server-row__main">
                  <span
                    className={`hosted-server-row__name${reachable ? "" : " hosted-server-row__name--offline"}`}
                  >
                    {server.name}
                  </span>
                  <span className="hosted-server-row__host">
                    {hostOf(lanAddress ?? server.connectUrl)}
                  </span>
                </span>
                <span className="hosted-server-row__meta">
                  <span>{serverReachabilityLabel(lanAddress, server.online)}</span>
                  <ChevronRight aria-hidden="true" />
                </span>
              </button>
              {server.isOwner && !reachable ? (
                <button
                  type="button"
                  className="btn btn-ghost-danger btn-sm"
                  onClick={() => onRemoveServer(server)}
                >
                  Remove
                </button>
              ) : null}
            </div>
          );
        })}
      </div>
      <div className="hosted-actions">
        <button
          type="button"
          className="btn btn-secondary btn--full login-submit"
          onClick={onManualEntry}
        >
          Connect a custom server
        </button>
        {onSetupLocal ? (
          <button type="button" className="login-local-toggle" onClick={onSetupLocal}>
            Set up on this computer
          </button>
        ) : null}
      </div>
      {footer}
    </Card>
  );
}

function ConnectPickerEmptyCard({
  handle,
  accountBar,
  footer,
  onSetupLocal,
  onManualEntry,
  onReload,
}: {
  handle: string | null;
  accountBar: ReactNode;
  footer: ReactNode;
  onSetupLocal?: () => void;
  onManualEntry: () => void;
  onReload: () => void;
}) {
  return (
    <Card
      title={handle ? `No servers for @${handle}` : "No servers yet"}
      subtitle={`Link ${handle ? `@${handle}` : "your Aurral account"} in Settings > Profile on a server with Aurral Connect. If you already did, ask the server's owner to check Aurral Connect, or enter the server's address.`}
    >
      {accountBar}
      <div className="hosted-actions">
        {onSetupLocal ? (
          <button
            type="button"
            className="btn btn-primary btn--full login-submit"
            onClick={onSetupLocal}
          >
            Set up Aurral on this computer
          </button>
        ) : null}
        <button
          type="button"
          className={`btn ${onSetupLocal ? "btn-secondary" : "btn-primary"} btn--full login-submit`}
          onClick={onManualEntry}
        >
          Connect a custom server
        </button>
        <button
          type="button"
          className="btn btn-secondary btn--full login-submit"
          onClick={onReload}
        >
          Check again
        </button>
      </div>
      {footer}
    </Card>
  );
}

function ConnectPickerAccountBar({
  handle,
  onManage,
  onSignOut,
}: {
  handle: string | null;
  onManage: () => void;
  onSignOut: () => void;
}) {
  return (
    <div className="hosted-account-bar">
      <span>
        Signed in{handle ? " as " : " with "}
        <strong>{handle ? `@${handle}` : "Aurral"}</strong>
      </span>
      <span className="hosted-account-bar__actions">
        <button type="button" className="hosted-footer__action" onClick={onManage}>
          Manage account
        </button>
        <button type="button" className="hosted-footer__action" onClick={onSignOut}>
          Sign out
        </button>
      </span>
    </div>
  );
}

function ConnectPicker({
  session,
  autoConnectSingle,
  autoSetupLocalIfEmpty = false,
  reauth,
  exit,
  onManualEntry,
  onSetupLocal,
  onSignedOut,
}: {
  session: ConnectSession;
  autoConnectSingle: boolean;
  autoSetupLocalIfEmpty?: boolean;
  reauth?: ConnectReauthTarget | null;
  exit?: Exit;
  onManualEntry: () => void;
  onSetupLocal?: (session: ConnectSession) => void;
  onSignedOut: (message?: string) => void;
}) {
  const [loading, setLoading] = useState(true);
  const [loadFailed, setLoadFailed] = useState(false);
  const [handle, setHandle] = useState<string | null>(session.handle);
  const [servers, setServers] = useState<ConnectDiscoveredServer[]>([]);
  const [lanByInstance, setLanByInstance] = useState<Record<string, string>>({});
  const [connecting, setConnecting] = useState<{
    server: ConnectDiscoveredServer;
    address: string;
  } | null>(null);
  const [offlineServer, setOfflineServer] = useState<ConnectDiscoveredServer | null>(null);
  const [confirmRemove, setConfirmRemove] = useState<ConnectDiscoveredServer | null>(null);
  const [removing, setRemoving] = useState(false);
  const [manageOpen, setManageOpen] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const attempt = useRef(0);
  const onSetupLocalRef = useRef(onSetupLocal);
  useEffect(() => {
    onSetupLocalRef.current = onSetupLocal;
  }, [onSetupLocal]);

  const matchesReauthServer = useCallback(
    (server: ConnectDiscoveredServer) => {
      if (!reauth) return true;
      if (reauth.instanceId) return server.instanceId === reauth.instanceId;
      if (reauth.serverAddress) return server.connectUrl === reauth.serverAddress;
      return true;
    },
    [reauth],
  );

  const handleExchangeFailure = useCallback(
    (
      server: ConnectDiscoveredServer,
      lanAddress: string | null,
      linkedHandle: string | null,
      reason: Extract<Awaited<ReturnType<typeof exchangeServerSession>>, { ok: false }>["reason"],
    ) => {
      setConnecting(null);
      if (reason === "unauthorized") {
        onSignedOut("Your Aurral sign-in expired. Sign in again.");
        return;
      }
      if (reason === "offline") {
        setOfflineServer(server);
        return;
      }
      if (
        reason === "sign_in_off" ||
        reason === "account_not_linked" ||
        reason === "ambiguous_link"
      ) {
        redirectToHostedLoginWithNotice(server, lanAddress, linkedHandle, reason);
        return;
      }
      setError(resolveExchangeFailureError(reason, server.name));
    },
    [onSignedOut],
  );

  const openServer = useCallback(
    async (
      server: ConnectDiscoveredServer,
      linkedHandle: string | null,
      knownLanAddress?: string | null,
    ) => {
      if (reauth && !matchesReauthServer(server)) {
        setError(
          "That aurral.org account isn't linked to your current server. Sign out below and use the matching account.",
        );
        return;
      }
      const current = ++attempt.current;
      setError(null);
      setOfflineServer(null);
      const initialLan = knownLanAddress ?? null;
      setConnecting({ server, address: initialLan ?? server.connectUrl });

      const lanAddress = await resolvePreferredLanAddress(server, initialLan);
      if (current !== attempt.current) return;
      if (lanAddress && lanAddress !== initialLan) {
        setConnecting({ server, address: lanAddress });
      }

      const result = await exchangeServerSession(session.token, server, {
        preferredAddress: lanAddress,
      });
      if (current !== attempt.current) return;
      if (!result.ok) {
        handleExchangeFailure(server, lanAddress, linkedHandle, result.reason);
        return;
      }
      if (isReauthUserMismatch(reauth, result)) {
        setConnecting(null);
        setError(
          "That aurral.org account belongs to a different user on this server. Sign out below and use the matching account.",
        );
        return;
      }
      saveServer({
        address: result.address,
        token: result.sessionToken,
        username: result.username,
        name: server.name,
        instanceId: server.instanceId,
        connectUrl: server.connectUrl,
        lanHints: server.lanHints,
      });
      continueAfterConnecting(reauth ? reauth.returnTo : null);
    },
    [handleExchangeFailure, matchesReauthServer, reauth, session.token],
  );

  const shouldAutoSetupLocal = useCallback(
    (data: ConnectDiscoveryData) =>
      data.servers.length === 0 &&
      data.hasLinkedServers === false &&
      autoSetupLocalIfEmpty &&
      !reauth &&
      Boolean(onSetupLocalRef.current),
    [autoSetupLocalIfEmpty, reauth],
  );

  const maybeAutoConnect = useCallback(
    (data: ConnectDiscoveryData) => {
      if (reauth && (reauth.instanceId || reauth.serverAddress)) {
        const matched = data.servers.find(matchesReauthServer);
        if (!matched) {
          setError(
            "That aurral.org account isn't linked to your current server. Sign out below and use the matching account.",
          );
          return;
        }
        if (!matched.online) {
          setOfflineServer(matched);
          return;
        }
        void openServer(matched, data.account.handle);
        return;
      }
      if (shouldAutoSetupLocal(data)) {
        onSetupLocalRef.current?.({
          token: session.token,
          expiresAt: session.expiresAt,
          handle: data.account.handle,
        });
        return;
      }
      if (data.servers.length === 1 && data.servers[0]?.online) {
        void openServer(data.servers[0], data.account.handle);
      }
    },
    [
      matchesReauthServer,
      openServer,
      reauth,
      session.expiresAt,
      session.token,
      shouldAutoSetupLocal,
    ],
  );

  const loadServers = useCallback(
    async (allowAuto: boolean) => {
      setLoading(true);
      setLoadFailed(false);
      setError(null);
      setOfflineServer(null);
      setLanByInstance({});
      const result = await fetchConnectServers(session.token);
      if (!result.ok) {
        setLoading(false);
        if (result.reason === "unauthorized") {
          onSignedOut("Your Aurral sign-in expired. Sign in again.");
          return;
        }
        setLoadFailed(true);
        return;
      }
      setHandle(result.data.account.handle);
      setServers(result.data.servers);
      setLoading(false);
      if (allowAuto) maybeAutoConnect(result.data);
    },
    [maybeAutoConnect, onSignedOut, session.token],
  );

  useEffect(() => {
    void Promise.resolve().then(() => loadServers(autoConnectSingle));
  }, [autoConnectSingle, loadServers]);

  useEffect(() => {
    if (!desktop || servers.length === 0) return;
    let active = true;
    for (const server of servers) {
      if (server.lanHints.length === 0) continue;
      void findMatchingLanServer(server.lanHints, server.instanceId, probeOptional).then(
        (match) => {
          if (!active || !match) return;
          setLanByInstance((prev) =>
            prev[server.instanceId] === match.address
              ? prev
              : { ...prev, [server.instanceId]: match.address },
          );
        },
      );
    }
    return () => {
      active = false;
    };
  }, [servers]);

  const handleSignOut = async () => {
    await signOutConnect();
    onSignedOut();
  };

  const handleConfirmRemove = async () => {
    if (!confirmRemove || removing) return;
    const target = confirmRemove;
    setRemoving(true);
    setError(null);
    const result = await removeConnectServer(session.token, target.instanceId);
    setRemoving(false);
    if (!result.ok) {
      setConfirmRemove(null);
      if (result.reason === "unauthorized") {
        onSignedOut("Your Aurral sign-in expired. Sign in again.");
        return;
      }
      setOfflineServer(null);
      setError("Couldn't remove that server. Try again.");
      return;
    }
    forgetServerByInstance(target.instanceId, target.connectUrl);
    setServers((prev) => prev.filter((entry) => entry.instanceId !== target.instanceId));
    setOfflineServer((prev) => (prev?.instanceId === target.instanceId ? null : prev));
    setConfirmRemove(null);
  };

  const accountBar = (
    <ConnectPickerAccountBar
      handle={handle}
      onManage={() => setManageOpen(true)}
      onSignOut={() => void handleSignOut()}
    />
  );

  const footer = exit ? <ExitFooter exit={exit} /> : null;

  if (confirmRemove) {
    return (
      <ConfirmRemoveServerCard
        server={confirmRemove}
        removing={removing}
        onConfirm={() => void handleConfirmRemove()}
        onCancel={() => setConfirmRemove(null)}
      />
    );
  }

  if (connecting) {
    return (
      <ConnectPickerOpeningCard
        connecting={connecting}
        reauth={reauth}
        onBack={() => {
          attempt.current += 1;
          if (reauth) {
            continueAfterConnecting(reauth.returnTo ?? "/");
            return;
          }
          setConnecting(null);
        }}
      />
    );
  }

  if (offlineServer) {
    return (
      <UnreachableCard
        address={offlineServer.connectUrl}
        name={offlineServer.name}
        isConnect
        onRetry={() =>
          void openServer(offlineServer, handle, lanByInstance[offlineServer.instanceId])
        }
        onUseAnother={() =>
          reauth ? continueAfterConnecting(reauth.returnTo ?? "/") : setOfflineServer(null)
        }
        onRemove={
          offlineServer.isOwner && !reauth ? () => setConfirmRemove(offlineServer) : undefined
        }
      />
    );
  }

  if (manageOpen) {
    return (
      <ConnectPickerManageAccountView
        session={session}
        onBack={() => setManageOpen(false)}
        onSignedOut={() => {
          setManageOpen(false);
          onSignedOut();
        }}
        onRequireSignIn={() => {
          setManageOpen(false);
          onSignedOut("Your Aurral sign-in expired. Sign in again.");
        }}
        onAccountChanged={() => {
          void loadServers(false);
        }}
      />
    );
  }

  const setupLocalHandler = onSetupLocal ? () => onSetupLocal({ ...session, handle }) : undefined;

  return (
    <ConnectPickerIdleView
      loading={loading}
      loadFailed={loadFailed}
      reauth={reauth}
      servers={servers}
      lanByInstance={lanByInstance}
      handle={handle}
      accountBar={accountBar}
      error={error}
      footer={footer}
      matchesReauthServer={matchesReauthServer}
      onRetryLoad={() => void loadServers(autoConnectSingle || Boolean(reauth))}
      onReload={() => void loadServers(true)}
      onSelectServer={(server, linkedHandle, lanAddress) =>
        void openServer(server, linkedHandle, lanAddress)
      }
      onRemoveServer={setConfirmRemove}
      onManualEntry={onManualEntry}
      onSetupLocal={setupLocalHandler}
    />
  );
}

function ConnectPickerIdleView({
  loading,
  loadFailed,
  reauth,
  servers,
  lanByInstance,
  handle,
  accountBar,
  error,
  footer,
  matchesReauthServer,
  onRetryLoad,
  onReload,
  onSelectServer,
  onRemoveServer,
  onManualEntry,
  onSetupLocal,
}: {
  loading: boolean;
  loadFailed: boolean;
  reauth?: ConnectReauthTarget | null;
  servers: ConnectDiscoveredServer[];
  lanByInstance: Record<string, string>;
  handle: string | null;
  accountBar: React.ReactNode;
  error: string | null;
  footer: React.ReactNode;
  matchesReauthServer: (server: ConnectDiscoveredServer) => boolean;
  onRetryLoad: () => void;
  onReload: () => void;
  onSelectServer: (
    server: ConnectDiscoveredServer,
    linkedHandle: string | null,
    lanAddress?: string | null,
  ) => void;
  onRemoveServer: (server: ConnectDiscoveredServer) => void;
  onManualEntry: () => void;
  onSetupLocal?: () => void;
}) {
  if (loading) {
    return (
      <Card title="Choose a server">
        <button type="button" className="btn btn-primary btn--full login-submit" disabled>
          <DotLoader size="sm" label={null} />
          Loading servers…
        </button>
      </Card>
    );
  }

  if (loadFailed) {
    return (
      <ConnectPickerLoadFailedCard
        reauth={reauth}
        accountBar={accountBar}
        footer={footer}
        onRetry={onRetryLoad}
        onManualEntry={onManualEntry}
      />
    );
  }

  if (reauth) {
    const matched = servers.find(matchesReauthServer) ?? null;
    return (
      <ConnectPickerReauthCard
        accountBar={accountBar}
        error={error}
        matched={matched}
        reauth={reauth}
        footer={footer}
        onRetry={(server) => onSelectServer(server, handle, lanByInstance[server.instanceId])}
      />
    );
  }

  if (servers.length === 0) {
    return (
      <ConnectPickerEmptyCard
        handle={handle}
        accountBar={accountBar}
        footer={footer}
        onSetupLocal={onSetupLocal}
        onManualEntry={onManualEntry}
        onReload={onReload}
      />
    );
  }

  return (
    <ConnectPickerServerList
      servers={servers}
      lanByInstance={lanByInstance}
      handle={handle}
      accountBar={accountBar}
      error={error}
      footer={footer}
      onSelectServer={onSelectServer}
      onRemoveServer={onRemoveServer}
      onManualEntry={onManualEntry}
      onSetupLocal={onSetupLocal}
    />
  );
}

function ConnectReauthCard({
  failed,
  reauth,
  onSignIn,
}: {
  failed: string | null;
  reauth: ConnectReauthTarget;
  onSignIn: () => void;
}) {
  return (
    <Card
      title="Confirm sign-in"
      subtitle="Sign in with the Aurral account linked to your current server."
    >
      {failed ? (
        <p className="login-error" role="alert">
          {failed}
        </p>
      ) : null}
      <div className="hosted-actions">
        <button type="button" className="btn btn-primary btn--full login-submit" onClick={onSignIn}>
          Continue with Aurral
        </button>
        <button
          type="button"
          className="btn btn-secondary btn--full login-submit"
          onClick={() => continueAfterConnecting(reauth.returnTo ?? "/")}
        >
          Back to Aurral
        </button>
      </div>
    </Card>
  );
}

function ConnectDirectCard({
  hasSession,
  initialAddress,
  failed,
  exit,
  onError,
  onChooseServers,
  onSignIn,
}: {
  hasSession: boolean;
  initialAddress?: string;
  failed: string | null;
  exit?: Exit;
  onError: (value: string | null) => void;
  onChooseServers: () => void;
  onSignIn: () => void;
}) {
  return (
    <Card
      subtitle={
        desktop
          ? "Sign in with your Aurral account to auto-connect your servers, preferring LAN at home."
          : "Sign in with your Aurral account to open your servers in the browser."
      }
    >
      <div className="hosted-actions">
        {hasSession ? (
          <button
            type="button"
            className="btn btn-primary btn--full login-submit"
            onClick={onChooseServers}
          >
            Choose from your servers
          </button>
        ) : (
          <button
            type="button"
            className="btn btn-primary btn--full login-submit"
            onClick={onSignIn}
          >
            Continue with Aurral
          </button>
        )}
      </div>
      <div className="login-divider">
        <span>or connect directly</span>
      </div>
      <CustomServerForm initialAddress={initialAddress} error={failed} onError={onError} />
      {exit ? <ExitFooter exit={exit} /> : null}
    </Card>
  );
}

function Connect(props: {
  initialError?: string;
  initialSession?: ConnectSession | null;
  initialAddress?: string;
  initialManual?: boolean;
  autoConnectSingle?: boolean;
  reauth?: ConnectReauthTarget | null;
  exit?: Exit;
}) {
  const reauth = props.reauth ?? null;
  const [session, setSession] = useState<ConnectSession | null>(
    () => props.initialSession ?? readConnectSession(),
  );
  const [manual, setManual] = useState(
    (props.initialManual ?? false) || Boolean(props.initialAddress),
  );
  const [autoConnect, setAutoConnect] = useState(props.autoConnectSingle ?? false);
  const [failed, setFailed] = useState<string | null>(props.initialError ?? null);
  const [signInOpen, setSignInOpen] = useState(false);

  if (session && !manual) {
    return (
      <ConnectPicker
        session={session}
        autoConnectSingle={autoConnect}
        reauth={reauth}
        exit={props.exit}
        onManualEntry={() => setManual(true)}
        onSignedOut={(message) => {
          setSession(null);
          setManual(false);
          if (message) setFailed(message);
        }}
      />
    );
  }

  const handleSignIn = () => {
    setFailed(null);
    setSignInOpen(true);
  };

  const signInModal = signInOpen ? (
    <AurralSignInModal
      open={signInOpen}
      forceFresh={Boolean(reauth)}
      title={reauth ? "Confirm your Aurral account" : "Sign in to Aurral"}
      subtitle={
        reauth
          ? "Sign in with the Aurral account linked to your current server."
          : "Access your servers and Aurral Connect."
      }
      onClose={() => setSignInOpen(false)}
      onComplete={(nextSession) => {
        setSignInOpen(false);
        setSession(nextSession);
        setAutoConnect(true);
        setManual(false);
      }}
    />
  ) : null;

  return (
    <>
      {reauth ? (
        <ConnectReauthCard failed={failed} reauth={reauth} onSignIn={handleSignIn} />
      ) : (
        <ConnectDirectCard
          hasSession={Boolean(session)}
          initialAddress={props.initialAddress}
          failed={failed}
          exit={props.exit}
          onError={setFailed}
          onChooseServers={() => setManual(false)}
          onSignIn={handleSignIn}
        />
      )}
      {signInModal}
    </>
  );
}

function ConnectCallback({ code, state }: { code: string; state: string }) {
  const [result, setResult] = useState<
    | { kind: "pending" }
    | {
        kind: "ready";
        session: ConnectSession;
        reauth: ConnectReauthTarget | null;
      }
    | { kind: "error" }
  >({ kind: "pending" });

  useEffect(() => {
    let active = true;
    void completeConnectCallback(code, state).then((outcome) => {
      if (!active) return;
      if (outcome.ok) {
        setResult({
          kind: "ready",
          session: outcome.session,
          reauth: outcome.reauth,
        });
      } else {
        setResult({ kind: "error" });
      }
    });
    return () => {
      active = false;
    };
  }, [code, state]);

  if (result.kind === "ready") {
    return <Connect initialSession={result.session} autoConnectSingle reauth={result.reauth} />;
  }
  if (result.kind === "error") {
    return <Connect initialError="Couldn't sign in with Aurral. Try again." />;
  }
  return (
    <Card title="Signing in…">
      <button type="button" className="btn btn-primary btn--full login-submit" disabled>
        <DotLoader size="sm" label={null} />
        Signing in…
      </button>
    </Card>
  );
}

const pairError = (status: number | null) => {
  if (status === 401) {
    return "This code has expired or was already used. Get a new one in Settings on your server.";
  }
  if (status === 429) return "Too many attempts. Wait a few minutes, then try again.";
  if (status === null) return "Couldn't reach this server.";
  return "Something went wrong. Try again.";
};

function Pair({ code, address }: { code: string; address: string }) {
  const [error, setError] = useState("");
  const [adding, setAdding] = useState(false);

  const add = async () => {
    setAdding(true);
    const response = await fetch(`${address}/api/auth/pair`, {
      method: "POST",
      credentials: "omit",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ code }),
      signal: AbortSignal.timeout(15_000),
    }).catch(() => null);
    const body: unknown = response?.ok ? await response.json().catch(() => null) : null;
    const user = isRecord(body) && isRecord(body.user) ? body.user : null;
    if (!isRecord(body) || typeof body.token !== "string" || typeof user?.username !== "string") {
      setAdding(false);
      return setError(pairError(response?.status ?? null));
    }
    saveServer({ address, token: body.token, username: user.username });
    continueAfterConnecting();
  };

  return (
    <Card title="Add this server?" address={address}>
      {error ? (
        <p className="login-error" role="alert">
          {error}
        </p>
      ) : null}
      <div className="hosted-actions">
        <button
          type="button"
          className="btn btn-primary btn--full login-submit"
          onClick={add}
          disabled={adding}
        >
          {adding ? <DotLoader size="sm" label={null} /> : null}
          Add server
        </button>
        <button
          type="button"
          className="btn btn-secondary btn--full login-submit"
          onClick={() => window.location.assign("/")}
        >
          Cancel
        </button>
      </div>
    </Card>
  );
}

function OpenOwnAddress({ address }: { address: string }) {
  return (
    <div className="hosted-actions">
      <a href={address} className="btn btn-primary btn--full login-submit">
        Open {hostOf(address)}
      </a>
      <button
        type="button"
        className="btn btn-secondary btn--full login-submit"
        onClick={useAnotherServer}
      >
        Use another server
      </button>
    </div>
  );
}

const backToOpenServer: Exit = { label: "Cancel", onExit: () => window.location.assign("/") };

const retryLocalServer = () =>
  void desktop?.invoke("server:start").then(() => window.location.reload());

function unsupportedSubtitle(version: string, reason: "server_too_old" | "client_too_old") {
  if (reason === "client_too_old") {
    return desktop
      ? `It runs Aurral ${version}, which needs a newer version of Aurral Desktop. Update the app, or open the server in your browser.`
      : `It runs Aurral ${version}, which needs a newer version of music.aurral.org. Open it at its own address.`;
  }
  return desktop
    ? `It runs Aurral ${version}, which is too old for this app. Update the server, or open it in your browser.`
    : `It runs Aurral ${version}, which is too old for music.aurral.org. Update the server, or open it at its own address.`;
}

function OwnAddressScreen({ address, setup }: { address: string; setup: boolean }) {
  return (
    <Card
      title={
        setup ? `Finish setting up ${hostOf(address)}` : `${hostOf(address)} has sign-in turned off`
      }
      subtitle={
        setup
          ? "Create the first account at your server's own address, then come back."
          : "A server without sign-in can only be used at its own address."
      }
    >
      <OpenOwnAddress address={address} />
    </Card>
  );
}

function Screen({ screen }: { screen: HostedScreen }) {
  switch (screen.kind) {
    case "choose":
      return desktop ? <ChooseServer bridge={desktop} /> : <Connect />;
    case "localStarting":
      return <LocalServerStarting />;
    case "localFailed":
      return (
        <LocalServerFailed
          failure={screen.failure}
          onRetry={retryLocalServer}
          secondary={{ label: "Use another server", onClick: useAnotherServer }}
        />
      );
    case "connect":
      return (
        <Connect
          initialError={screen.initialError}
          initialAddress={screen.address}
          exit={desktop ? backToOpenServer : undefined}
        />
      );
    case "connectCallback":
      return <ConnectCallback code={screen.code} state={screen.state} />;
    case "pair":
      return <Pair code={screen.code} address={screen.address} />;
    case "unreachable":
      return (
        <SavedUnreachableScreen
          address={screen.address}
          name={screen.name}
          isConnect={screen.isConnect}
          onRetry={() => window.location.reload()}
          onUseAnother={useAnotherServer}
        />
      );
    case "ownAddress":
      return <OwnAddressScreen address={screen.address} setup={screen.setup} />;
    case "unsupported":
      return (
        <Card
          title={`${hostOf(screen.address)} can't open here`}
          subtitle={unsupportedSubtitle(screen.version, screen.reason)}
        >
          <OpenOwnAddress address={screen.address} />
        </Card>
      );
  }
}

export const mountScreen = (screen: HostedScreen) => {
  initializeTheme();
  const rootElement = document.getElementById("root");
  if (!rootElement) throw new Error("Missing #root element");
  createRoot(rootElement).render(
    <StrictMode>
      <Screen screen={screen} />
    </StrictMode>,
  );
};
