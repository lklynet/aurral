import "./AuthPages.css";
import { useEffect, useRef, useState } from "react";
import type { FormEvent } from "react";
import { useAuth } from "../contexts/AuthContext";
import { useAurralAccount } from "../contexts/AurralAccountContext";
import { useDocumentTitle } from "../hooks/useDocumentTitle";
import { useSiteLogo } from "../hooks/useSiteLogo";
import { getAppBasePath } from "../utils/basePath.ts";
import { AurralSignInModal } from "../components/aurralAccount/AurralSignInModal";
import { ArrowLeft } from "../components/icons";
import { DotLoader } from "../components/DotLoader";
import { rememberShareImport } from "../utils/shareLink.ts";
import { desktop, onThisComputer, tv } from "../utils/desktop.ts";
import {
  activeServer,
  forgetActiveServer,
  HOSTED,
  hostOf,
  updateActiveServer,
} from "../utils/server.ts";
import {
  approveHubServerSignIn,
  normalizeHubOrigin,
  type ConnectSession,
  consumeHostedLoginNotice,
  randomBase64Url,
  sha256Base64Url,
} from "../hosted/connectAuth.ts";
import { CodeSignIn } from "../tv/CodeSignIn.tsx";
import { asApiError, setStoredAuth } from "../utils/api/core.ts";
import { authClient } from "../utils/api/clients/auth.ts";
import { parseResponse } from "hono/client";
import { DESKTOP_HUB_SIGN_IN_FEATURE, DESKTOP_OIDC_SIGN_IN_FEATURE } from "../../../lib/desktop.ts";

const buildApiUrl = (path: string) => {
  const basePath = getAppBasePath();
  const prefix = basePath === "/" ? "" : basePath.replace(/\/$/, "");
  return `${prefix}${path}`;
};

type HubPhase = "idle" | "starting" | "browser" | "completing";
type OidcPhase = "idle" | "starting" | "browser" | "completing";
type DirectHubStart = NonNullable<
  Awaited<
    ReturnType<typeof parseResponse<Awaited<ReturnType<typeof authClient.hub.direct.start.$post>>>>
  >
>;

function formatHubSignInFailure(failure: unknown) {
  const apiError = asApiError(failure);
  if (apiError?.response?.status === 429) {
    return "Too many sign-in attempts. Wait a few minutes, then try again.";
  }
  const data = apiError?.response?.data;
  const serverMessage =
    data && typeof data === "object" && typeof data.error === "string" ? data.error : null;
  return serverMessage || "Couldn't sign in with Aurral. Try again.";
}

function resolveHubButtonLabel(hubPhase: HubPhase) {
  if (hubPhase === "completing") return "Signing in…";
  if (hubPhase !== "idle") return "Opening Aurral…";
  return "Sign in with Aurral";
}

function resolveOidcButtonLabel(oidcPhase: OidcPhase) {
  if (oidcPhase === "completing") return "Signing in…";
  if (oidcPhase !== "idle") return "Opening SSO…";
  return "Sign in with SSO";
}

function formatOidcSignInFailure(failure: unknown) {
  const apiError = asApiError(failure);
  if (apiError?.response?.status === 429) {
    return "Too many sign-in attempts. Wait a few minutes, then try again.";
  }
  const data = apiError?.response?.data;
  const serverMessage =
    data && typeof data === "object" && typeof data.error === "string" ? data.error : null;
  return serverMessage || "Single sign-on didn't finish. Try again.";
}

function isDesktopHubSignInSupported(bootstrap: ReturnType<typeof useAuth>["bootstrap"]) {
  return (
    desktop !== null &&
    Boolean(bootstrap?.hubSignInEnabled) &&
    Boolean(bootstrap?.api.features.includes(DESKTOP_HUB_SIGN_IN_FEATURE))
  );
}

function isDesktopOidcSignInSupported(bootstrap: ReturnType<typeof useAuth>["bootstrap"]) {
  return (
    desktop !== null &&
    Boolean(bootstrap?.oidcEnabled) &&
    Boolean(bootstrap?.api.features.includes(DESKTOP_OIDC_SIGN_IN_FEATURE))
  );
}

/** A TV can't open the server's sign-in page, so it signs in here and has to know which hub to ask. */
const isTvHubSignInSupported = (bootstrap: ReturnType<typeof useAuth>["bootstrap"]) =>
  tv !== null && Boolean(bootstrap?.hubSignInEnabled && bootstrap.hubSignInOrigin);

function resolveLoginAuthFlags(bootstrap: ReturnType<typeof useAuth>["bootstrap"]) {
  const desktopOidcEnabled = isDesktopOidcSignInSupported(bootstrap);
  const desktopHubEnabled = isDesktopHubSignInSupported(bootstrap);
  const webBootstrap = HOSTED ? null : bootstrap;
  const oidcEnabled = Boolean(webBootstrap?.oidcEnabled) || desktopOidcEnabled;
  const googleEnabled = Boolean(webBootstrap?.googleLoginEnabled);
  const hubEnabled =
    Boolean(webBootstrap?.hubSignInEnabled) ||
    desktopHubEnabled ||
    isTvHubSignInSupported(bootstrap);
  const hasSsoOption = oidcEnabled || googleEnabled;
  const passwordSignIn = !(oidcEnabled && bootstrap?.oidcOnly);
  return {
    desktopOidcEnabled,
    oidcEnabled,
    googleEnabled,
    desktopHubEnabled,
    hubEnabled,
    hasAuthButton: hasSsoOption || hubEnabled,
    passwordSignIn,
  };
}

function redirectToWebHubLogin() {
  const basePath = getAppBasePath();
  const query = basePath && basePath !== "/" ? `?base_path=${encodeURIComponent(basePath)}` : "";
  window.location.assign(buildApiUrl(`/api/auth/hub/login${query}`));
}

function LoginCardHeader({
  logo,
  title,
  connectNotice,
  local,
}: {
  local: boolean;
  logo: ReturnType<typeof useSiteLogo>;
  title: string;
  connectNotice: string | null;
}) {
  return (
    <div className="login-header">
      {!local && <img src={logo.src} alt="Aurral" className={`login-logo${logo.className}`} />}
      <h1 className="login-title">{title}</h1>
      {local && <p className="login-subtitle">Use your local username and password.</p>}
      {activeServer?.name ? <p className="hosted-address">{hostOf(activeServer.address)}</p> : null}
      {connectNotice ? <p className="login-subtitle">{connectNotice}</p> : null}
    </div>
  );
}

function LoginBrowserWaitingCard({
  logo,
  provider,
}: {
  logo: ReturnType<typeof useSiteLogo>;
  provider: "hub" | "oidc";
}) {
  const subtitle =
    provider === "oidc"
      ? "Finish signing in with SSO in your browser. It will return to a local 127.0.0.1 address on this computer, then bring you back here."
      : "Sign in with your Aurral account in your browser. It will return to a local 127.0.0.1 address on this computer, then bring you back here.";
  return (
    <main className="login-page">
      <div className="login-card">
        <div className="login-header">
          <img src={logo.src} alt="Aurral" className={`login-logo${logo.className}`} />
          <h1 className="login-title">Finish in your browser</h1>
          <p className="login-subtitle">{subtitle}</p>
        </div>
        <div className="hosted-actions">
          <button
            type="button"
            className="btn btn-secondary btn--full login-submit"
            onClick={() => void desktop?.invoke("signIn:cancel")}
          >
            Cancel
          </button>
        </div>
      </div>
    </main>
  );
}

function LoginOptions({
  hubOrigin,
  passwordSignIn,
  onShowLocal,
  logo,
  hubEnabled,
  oidcEnabled,
  googleEnabled,
  startingSso,
  hubPhase,
  oidcPhase,
  onHubLogin,
  onOidcLogin,
  onGoogleLogin,
}: {
  logo: ReturnType<typeof useSiteLogo>;
  hubEnabled: boolean;
  oidcEnabled: boolean;
  googleEnabled: boolean;
  startingSso: boolean;
  hubPhase: HubPhase;
  oidcPhase: OidcPhase;
  hubOrigin?: string;
  passwordSignIn: boolean;
  onShowLocal: () => void;
  onHubLogin: (session?: ConnectSession) => Promise<void>;
  onOidcLogin: () => void;
  onGoogleLogin: () => void;
}) {
  return (
    <div className="login-sso">
      {hubOrigin ? (
        <AurralSignInModal
          open
          hubOrigin={hubOrigin}
          onComplete={onHubLogin}
          inline={{
            local: passwordSignIn
              ? { label: "Log in with a local account", onClick: onShowLocal }
              : undefined,
          }}
        />
      ) : (
        hubEnabled && (
          <button
            type="button"
            className="btn btn-secondary btn--full login-sso-button"
            onClick={() => void onHubLogin()}
            disabled={startingSso}
          >
            {hubPhase !== "idle" ? (
              <DotLoader size="sm" label={null} />
            ) : (
              <img
                src={logo.src}
                alt=""
                aria-hidden="true"
                className={`auth-brand-mark${logo.className}`}
              />
            )}
            {resolveHubButtonLabel(hubPhase)}
          </button>
        )
      )}
      {oidcEnabled && (
        <button
          type="button"
          className="btn btn-secondary btn--full login-sso-button"
          onClick={onOidcLogin}
          disabled={startingSso}
        >
          {oidcPhase !== "idle" ? <DotLoader size="sm" label={null} /> : null}
          {resolveOidcButtonLabel(oidcPhase)}
        </button>
      )}
      {googleEnabled && (
        <button
          type="button"
          className="btn btn-secondary btn--full login-sso-button"
          onClick={onGoogleLogin}
        >
          {hubOrigin ? "Use this server’s Google login" : "Sign in with Google"}
        </button>
      )}
    </div>
  );
}

function LoginLocalForm({
  username,
  password,
  error,
  submitting,
  onUsernameChange,
  onPasswordChange,
  onSubmit,
}: {
  username: string;
  password: string;
  error: string;
  submitting: boolean;
  onUsernameChange: (value: string) => void;
  onPasswordChange: (value: string) => void;
  onSubmit: (e: FormEvent<HTMLFormElement>) => void;
}) {
  const errorId = error ? "login-error" : undefined;
  const invalid = error ? "true" : undefined;
  return (
    <form className="login-form" onSubmit={onSubmit}>
      <div className="login-fields">
        <div className="login-field">
          <label htmlFor="username" className="sr-only">
            Username
          </label>
          <input
            id="username"
            name="username"
            type="text"
            required
            autoComplete="username"
            autoCapitalize="none"
            autoCorrect="off"
            spellCheck={false}
            enterKeyHint="next"
            className="login-input"
            placeholder="Username"
            value={username}
            onChange={(e) => onUsernameChange(e.target.value)}
            aria-invalid={invalid}
            aria-describedby={errorId}
          />
        </div>
        <div className="login-field">
          <label htmlFor="password" className="sr-only">
            Password
          </label>
          <input
            id="password"
            name="password"
            type="password"
            required
            autoComplete="current-password"
            enterKeyHint="go"
            className="login-input"
            placeholder="Password"
            value={password}
            onChange={(e) => onPasswordChange(e.target.value)}
            aria-invalid={invalid}
            aria-describedby={errorId}
          />
        </div>
      </div>

      {error && (
        <p id="login-error" className="login-error" role="alert">
          {error}
        </p>
      )}

      <button
        type="submit"
        disabled={submitting}
        className="btn btn-primary btn--full login-submit"
      >
        {submitting ? <DotLoader size="sm" label={null} /> : null}
        {submitting ? "Signing in…" : "Log in"}
      </button>
    </form>
  );
}

function useHubSignIn({
  desktopHubEnabled,
  refreshAuth,
  startingSso,
  setStartingSso,
  setError,
}: {
  desktopHubEnabled: boolean;
  refreshAuth: ReturnType<typeof useAuth>["refreshAuth"];
  startingSso: boolean;
  setStartingSso: (value: boolean) => void;
  setError: (value: string) => void;
}) {
  const { signIn, hydrateSession } = useAurralAccount();
  const [hubPhase, setHubPhase] = useState<HubPhase>("idle");
  const hubAttemptRef = useRef(0);
  const hubSignInActiveRef = useRef(false);

  useEffect(
    () => () => {
      hubAttemptRef.current += 1;
      if (hubSignInActiveRef.current) {
        hubSignInActiveRef.current = false;
        void desktop?.invoke("signIn:cancel");
      }
    },
    [],
  );

  const finishDirectSession = async (
    session: { token: string; user: { username: string } },
    isCurrent: () => boolean,
  ) => {
    if (activeServer) {
      updateActiveServer({ token: session.token, username: session.user.username });
      window.location.reload();
      return true;
    }
    setStoredAuth({ token: session.token });
    const authed = await refreshAuth();
    if (!isCurrent()) return false;
    if (!authed) setError("Couldn't finish signing in with Aurral. Try again.");
    return Boolean(authed);
  };

  const completeDirectSignIn = async (
    started: DirectHubStart,
    isCurrent: () => boolean,
    sessionToUse?: ConnectSession,
  ) => {
    const subtitle =
      activeServer && !onThisComputer
        ? `Sign in to ${activeServer.name || hostOf(activeServer.address)}.`
        : "Sign in with the Aurral account linked to this server.";
    const signed =
      sessionToUse ??
      (await signIn({
        hubOrigin: started.origin,
        title: "Sign in with Aurral",
        subtitle,
        confirmLabel: (handle) => `Sign in as @${handle}`,
      }));
    if (!isCurrent() || !signed) return false;
    if (normalizeHubOrigin(signed.origin) !== normalizeHubOrigin(started.origin)) {
      setError("This server’s sign-in settings changed. Reload and try again.");
      return false;
    }
    setHubPhase("completing");
    const approved = await approveHubServerSignIn(signed.token, started.requestId, started.origin);
    await hydrateSession(started.origin);
    if (!isCurrent()) return false;
    if (!approved.ok) {
      setError(
        approved.reason === "rate_limited"
          ? "Too many sign-in attempts. Wait a minute and try again."
          : "Couldn't finish signing in with Aurral. Try again.",
      );
      return false;
    }
    const session = await parseResponse(
      authClient.hub.direct.complete.$post({
        json: { code: approved.code, state: started.state, verifier: started.verifier },
      }),
    );
    if (!isCurrent()) return false;
    return finishDirectSession(session, isCurrent);
  };

  const completeDesktopSignIn = async (isCurrent: () => boolean) => {
    if (!desktop) return false;
    hubSignInActiveRef.current = true;
    const redirectUri = await desktop.invoke("signIn:begin", "/api/auth/hub/callback");
    if (!isCurrent()) {
      void desktop.invoke("signIn:cancel");
      return false;
    }
    const desktopStarted = await parseResponse(
      authClient.hub.desktop.start.$post({ json: { returnTo: redirectUri } }),
    );
    if (!isCurrent()) {
      void desktop.invoke("signIn:cancel");
      return false;
    }
    setHubPhase("browser");
    const outcome = await desktop.invoke("signIn:finish", desktopStarted.authUrl);
    if (!isCurrent()) return false;
    if ("error" in outcome) {
      if (outcome.error !== "cancelled") setError("Sign in with Aurral didn't finish. Try again.");
      return false;
    }
    if (outcome.state !== desktopStarted.state) {
      setError("Sign in with Aurral didn't finish. Try again.");
      return false;
    }
    setHubPhase("completing");
    const session = await parseResponse(
      authClient.hub.desktop.complete.$post({
        json: {
          code: outcome.code,
          state: outcome.state,
          verifier: desktopStarted.verifier,
        },
      }),
    );
    if (!isCurrent()) return false;
    hubSignInActiveRef.current = false;
    updateActiveServer({ token: session.token, username: session.user.username });
    window.location.reload();
    return true;
  };

  const handleHubLogin = async (signed?: ConnectSession) => {
    if (startingSso) return;
    const attempt = ++hubAttemptRef.current;
    const isCurrent = () => hubAttemptRef.current === attempt;
    let completed = false;
    setStartingSso(true);
    setHubPhase("starting");
    setError("");
    rememberShareImport();

    try {
      const started = await parseResponse(authClient.hub.direct.start.$post()).catch(() => null);
      if (!isCurrent()) return;
      if (started) {
        completed = await completeDirectSignIn(started, isCurrent, signed);
        return;
      }
      if (signed) {
        setError("Couldn't reach the server to finish signing in. Try again.");
        return;
      }
      if (!desktopHubEnabled) {
        redirectToWebHubLogin();
        return;
      }
      completed = await completeDesktopSignIn(isCurrent);
    } catch (failure) {
      if (!isCurrent()) return;
      if (hubSignInActiveRef.current) void desktop?.invoke("signIn:cancel");
      setError(formatHubSignInFailure(failure));
    } finally {
      if (isCurrent() && !completed) {
        hubSignInActiveRef.current = false;
        setHubPhase("idle");
        setStartingSso(false);
      }
    }
  };

  return { hubPhase, handleHubLogin };
}

const GENERIC_SIGN_IN_ERRORS = new Set(["failed", "invalid_request", "not_started"]);

function formatDesktopOidcError(error: string) {
  if (error === "cancelled") return null;
  return GENERIC_SIGN_IN_ERRORS.has(error) ? "Single sign-on didn't finish. Try again." : error;
}

function useOidcSignIn({
  desktopOidcEnabled,
  startingSso,
  setStartingSso,
  setError,
}: {
  desktopOidcEnabled: boolean;
  startingSso: boolean;
  setStartingSso: (value: boolean) => void;
  setError: (value: string) => void;
}) {
  const [oidcPhase, setOidcPhase] = useState<OidcPhase>("idle");
  const attemptRef = useRef(0);
  const activeRef = useRef(false);

  useEffect(
    () => () => {
      attemptRef.current += 1;
      if (activeRef.current) {
        activeRef.current = false;
        void desktop?.invoke("signIn:cancel");
      }
    },
    [],
  );

  const completeDesktopOidcSignIn = async (isCurrent: () => boolean) => {
    if (!desktop || !activeServer) return false;
    activeRef.current = true;
    const redirectUri = await desktop.invoke("signIn:begin", "/api/auth/oidc/callback");
    const codeVerifier = randomBase64Url(32);
    const codeChallenge = await sha256Base64Url(codeVerifier);
    if (!isCurrent()) {
      void desktop.invoke("signIn:cancel");
      return false;
    }

    const authorizeUrl = new URL(`${activeServer.address}/api/auth/oidc/login`);
    authorizeUrl.searchParams.set("app_redirect", redirectUri);
    authorizeUrl.searchParams.set("code_challenge", codeChallenge);

    setOidcPhase("browser");
    const outcome = await desktop.invoke("signIn:finish", authorizeUrl.toString());
    if (!isCurrent()) return false;
    if ("error" in outcome) {
      const message = formatDesktopOidcError(outcome.error);
      if (message) setError(message);
      return false;
    }

    setOidcPhase("completing");
    const session = await parseResponse(
      authClient.oidc.exchange.$post({
        json: { code: outcome.code, code_verifier: codeVerifier },
      }),
    );
    if (!isCurrent()) return false;
    if (!("token" in session) || !session.token) {
      setError("Single sign-on didn't finish. Try again.");
      return false;
    }
    activeRef.current = false;
    updateActiveServer({ token: session.token, username: session.user.username });
    window.location.reload();
    return true;
  };

  const handleOidcLogin = async () => {
    if (startingSso) return;
    rememberShareImport();
    if (!desktopOidcEnabled || !desktop || !activeServer) {
      setStartingSso(true);
      setOidcPhase("starting");
      window.location.assign(buildApiUrl("/api/auth/oidc/login"));
      return;
    }

    const attempt = ++attemptRef.current;
    const isCurrent = () => attemptRef.current === attempt;
    let completed = false;
    setStartingSso(true);
    setOidcPhase("starting");
    setError("");

    try {
      completed = await completeDesktopOidcSignIn(isCurrent);
    } catch (failure) {
      if (!isCurrent()) return;
      if (activeRef.current) void desktop.invoke("signIn:cancel");
      setError(formatOidcSignInFailure(failure));
    } finally {
      if (isCurrent() && !completed) {
        activeRef.current = false;
        setOidcPhase("idle");
        setStartingSso(false);
      }
    }
  };

  return { oidcPhase, handleOidcLogin };
}

function LoginLocalFallback({
  error,
  passwordSignIn,
  onShowLocalForm,
}: {
  error: string;
  passwordSignIn: boolean;
  onShowLocalForm: () => void;
}) {
  return (
    <>
      {error && (
        <p id="login-error" className="login-error" role="alert">
          {error}
        </p>
      )}
      {passwordSignIn && (
        <button
          type="button"
          className="btn btn-ghost account-methods__local"
          onClick={onShowLocalForm}
        >
          Log in with a local account
        </button>
      )}
    </>
  );
}

function LoginHostedFooter() {
  if (!HOSTED) return null;
  return (
    <div className="hosted-actions login-hosted">
      <button
        type="button"
        className="login-local-toggle"
        onClick={onThisComputer ? () => window.location.assign("/connect") : forgetActiveServer}
      >
        Use another server
      </button>
    </div>
  );
}

function resolveLoginTitle(local: boolean) {
  if (activeServer && !onThisComputer) {
    return `Sign in to ${activeServer.name || hostOf(activeServer.address)}`;
  }
  return local ? "Log in to this server" : "Welcome back";
}

const Login = () => {
  useDocumentTitle("Sign in");
  const logo = useSiteLogo();
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [error, setError] = useState("");
  const [showLocalForm, setShowLocalForm] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [startingSso, setStartingSso] = useState(false);
  const [connectNotice] = useState(() =>
    HOSTED && activeServer ? consumeHostedLoginNotice(activeServer.address) : null,
  );
  const { login, bootstrap, refreshAuth } = useAuth();
  const {
    desktopOidcEnabled,
    oidcEnabled,
    googleEnabled,
    desktopHubEnabled,
    hubEnabled,
    hasAuthButton,
    passwordSignIn,
  } = resolveLoginAuthFlags(bootstrap);
  const hubOrigin = hubEnabled ? bootstrap?.hubSignInOrigin : undefined;
  const localFormVisible = passwordSignIn && (!hasAuthButton || showLocalForm);
  const showLocal = () => {
    setError("");
    setShowLocalForm(true);
  };

  const { hubPhase, handleHubLogin } = useHubSignIn({
    desktopHubEnabled,
    refreshAuth,
    startingSso,
    setStartingSso,
    setError,
  });

  const { oidcPhase, handleOidcLogin } = useOidcSignIn({
    desktopOidcEnabled,
    startingSso,
    setStartingSso,
    setError,
  });

  const handleSubmit = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    if (submitting) return;
    setSubmitting(true);
    try {
      const result = await login(password, username);
      if (result.ok) setError("");
      else if (result.status === 429) {
        setError("Too many sign-in attempts. Wait a few minutes, then try again.");
      } else {
        setError("Invalid username or password");
      }
    } finally {
      setSubmitting(false);
    }
  };

  const handleGoogleLogin = () => {
    rememberShareImport();
    window.location.assign(buildApiUrl("/api/auth/google/login"));
  };

  if (hubPhase === "browser") return <LoginBrowserWaitingCard logo={logo} provider="hub" />;
  if (oidcPhase === "browser") return <LoginBrowserWaitingCard logo={logo} provider="oidc" />;

  return (
    <main className="login-page login-page--account">
      <div className="login-card">
        {showLocalForm && (
          <button
            type="button"
            className="btn btn-ghost account-back"
            onClick={() => {
              setError("");
              setShowLocalForm(false);
            }}
          >
            <ArrowLeft className="artist-icon-sm" /> Back
          </button>
        )}
        <LoginCardHeader
          local={showLocalForm}
          logo={logo}
          title={resolveLoginTitle(localFormVisible)}
          connectNotice={connectNotice}
        />

        {!localFormVisible && (
          <LoginOptions
            logo={logo}
            hubEnabled={hubEnabled}
            hubOrigin={hubOrigin}
            passwordSignIn={passwordSignIn}
            onShowLocal={showLocal}
            oidcEnabled={oidcEnabled}
            googleEnabled={googleEnabled}
            startingSso={startingSso}
            hubPhase={hubPhase}
            oidcPhase={oidcPhase}
            onHubLogin={handleHubLogin}
            onOidcLogin={() => void handleOidcLogin()}
            onGoogleLogin={handleGoogleLogin}
          />
        )}

        {localFormVisible ? (
          <LoginLocalForm
            username={username}
            password={password}
            error={error}
            submitting={submitting}
            onUsernameChange={setUsername}
            onPasswordChange={setPassword}
            onSubmit={handleSubmit}
          />
        ) : (
          <LoginLocalFallback
            error={error}
            passwordSignIn={passwordSignIn && !hubOrigin}
            onShowLocalForm={showLocal}
          />
        )}

        {tv ? <CodeSignIn /> : null}
        <LoginHostedFooter />
      </div>
    </main>
  );
};

export default Login;
