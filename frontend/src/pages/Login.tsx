import { useEffect, useRef, useState } from "react";
import type { FormEvent } from "react";
import { useAuth } from "../contexts/AuthContext";
import { useDocumentTitle } from "../hooks/useDocumentTitle";
import { useSiteLogo } from "../hooks/useSiteLogo";
import { getAppBasePath } from "../utils/basePath.ts";
import { DotLoader } from "../components/DotLoader";
import { rememberShareImport } from "../utils/shareLink.ts";
import { desktop, onThisComputer } from "../utils/desktop.ts";
import {
  activeServer,
  forgetActiveServer,
  HOSTED,
  hostOf,
  updateActiveServer,
} from "../utils/server.ts";
import { consumeHostedLoginNotice } from "../hosted/connectAuth.ts";
import { asApiError, setStoredAuth } from "../utils/api/core.ts";
import { authClient } from "../utils/api/clients/auth.ts";
import { parseResponse } from "hono/client";
import { DESKTOP_HUB_SIGN_IN_FEATURE } from "../../../lib/desktop.ts";

const buildApiUrl = (path: string) => {
  const basePath = getAppBasePath();
  const prefix = basePath === "/" ? "" : basePath.replace(/\/$/, "");
  return `${prefix}${path}`;
};

const Login = () => {
  useDocumentTitle("Sign in");
  const logo = useSiteLogo();
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [error, setError] = useState("");
  const [showLocalForm, setShowLocalForm] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [startingSso, setStartingSso] = useState(false);
  const [hubPhase, setHubPhase] = useState<"idle" | "starting" | "browser" | "completing">("idle");
  const [usingCode, setUsingCode] = useState(false);
  const [code, setCode] = useState("");
  const hubAttemptRef = useRef(0);
  const hubSignInActiveRef = useRef(false);
  const [connectNotice] = useState(() =>
    HOSTED && activeServer ? consumeHostedLoginNotice(activeServer.address) : null,
  );
  const { login, bootstrap } = useAuth();
  const oidcEnabled = !HOSTED && !!bootstrap?.oidcEnabled;
  const googleEnabled = !HOSTED && !!bootstrap?.googleLoginEnabled;
  const desktopHubEnabled =
    desktop !== null &&
    !!bootstrap?.hubSignInEnabled &&
    Boolean(bootstrap?.api?.features?.includes(DESKTOP_HUB_SIGN_IN_FEATURE));
  const hubEnabled = (!HOSTED && !!bootstrap?.hubSignInEnabled) || desktopHubEnabled;
  const hasSsoOption = oidcEnabled || googleEnabled;
  const hasAuthButton = hasSsoOption || hubEnabled;
  const passwordSignIn = !(oidcEnabled && bootstrap?.oidcOnly);
  const localFormVisible = passwordSignIn && (!hasSsoOption || showLocalForm);
  const title =
    activeServer && !onThisComputer
      ? `Sign in to ${activeServer.name || hostOf(activeServer.address)}`
      : "Sign in";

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

  const handleCodeSubmit = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    if (submitting) return;
    setSubmitting(true);
    try {
      const { token } = await parseResponse(authClient.pair.$post({ json: { code } }));
      setStoredAuth({ token });
      window.location.reload();
    } catch (failure) {
      setError(
        asApiError(failure)?.response?.status === 429
          ? "Too many sign-in attempts. Wait a few minutes, then try again."
          : "That code is wrong or has expired",
      );
      setSubmitting(false);
    }
  };

  const handleSubmit = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    if (submitting) return;
    setSubmitting(true);
    try {
      const result = await login(password, username);

      if (result.ok) {
        setError("");
      } else if (result.status === 429) {
        setError("Too many sign-in attempts. Wait a few minutes, then try again.");
      } else {
        setError("Invalid username or password");
      }
    } finally {
      setSubmitting(false);
    }
  };

  const handleOidcLogin = () => {
    if (startingSso) return;
    setStartingSso(true);
    rememberShareImport();
    window.location.assign(buildApiUrl("/api/auth/oidc/login"));
  };

  const handleGoogleLogin = () => {
    rememberShareImport();
    window.location.assign(buildApiUrl("/api/auth/google/login"));
  };

  const handleHubLogin = async () => {
    if (startingSso) return;
    if (!desktopHubEnabled || !desktop) {
      setStartingSso(true);
      rememberShareImport();
      const basePath = getAppBasePath();
      const query =
        basePath && basePath !== "/" ? `?base_path=${encodeURIComponent(basePath)}` : "";
      window.location.assign(buildApiUrl(`/api/auth/hub/login${query}`));
      return;
    }

    const attempt = ++hubAttemptRef.current;
    const isCurrent = () => hubAttemptRef.current === attempt;
    let completed = false;
    setStartingSso(true);
    setHubPhase("starting");
    setError("");
    hubSignInActiveRef.current = true;
    try {
      const redirectUri = await desktop.invoke("signIn:begin", "/api/auth/hub/callback");
      if (!isCurrent()) {
        void desktop.invoke("signIn:cancel");
        return;
      }
      const started = await parseResponse(
        authClient.hub.desktop.start.$post({ json: { returnTo: redirectUri } }),
      );
      if (!isCurrent()) {
        void desktop.invoke("signIn:cancel");
        return;
      }
      setHubPhase("browser");
      const outcome = await desktop.invoke("signIn:finish", started.authUrl);
      if (!isCurrent()) return;
      if ("error" in outcome) {
        if (outcome.error !== "cancelled") {
          setError("Sign in with Aurral didn't finish. Try again.");
        }
        return;
      }
      if (outcome.state !== started.state) {
        setError("Sign in with Aurral didn't finish. Try again.");
        return;
      }
      setHubPhase("completing");
      const session = await parseResponse(
        authClient.hub.desktop.complete.$post({
          json: { code: outcome.code, state: outcome.state, verifier: started.verifier },
        }),
      );
      if (!isCurrent()) return;
      completed = true;
      hubSignInActiveRef.current = false;
      updateActiveServer({ token: session.token, username: session.user.username });
      window.location.reload();
    } catch (failure) {
      if (!isCurrent()) return;
      void desktop.invoke("signIn:cancel");
      const apiError = asApiError(failure);
      const data = apiError?.response?.data;
      const serverMessage =
        data && typeof data === "object" && typeof data.error === "string" ? data.error : null;
      setError(
        apiError?.response?.status === 429
          ? "Too many sign-in attempts. Wait a few minutes, then try again."
          : serverMessage || "Couldn't sign in with Aurral. Try again.",
      );
    } finally {
      if (isCurrent() && !completed) {
        hubSignInActiveRef.current = false;
        setHubPhase("idle");
        setStartingSso(false);
      }
    }
  };

  if (hubPhase === "browser") {
    return (
      <main className="login-page">
        <div className="login-card">
          <div className="login-header">
            <img src={logo.src} alt="Aurral" className={`login-logo${logo.className}`} />
            <h1 className="login-title">Finish in your browser</h1>
            <p className="login-subtitle">
              Sign in with your Aurral account in your browser. It will return to a local 127.0.0.1
              address on this computer, then bring you back here.
            </p>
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

  return (
    <main className="login-page">
      <div className="login-card">
        <div className="login-header">
          <img src={logo.src} alt="Aurral" className={`login-logo${logo.className}`} />
          <h1 className="login-title">{title}</h1>
          {activeServer?.name ? (
            <p className="hosted-address">{hostOf(activeServer.address)}</p>
          ) : null}
          {connectNotice ? <p className="login-subtitle">{connectNotice}</p> : null}
        </div>

        {hasAuthButton && (
          <div className="login-sso">
            {hubEnabled && (
              <button
                type="button"
                className="btn btn-secondary btn--full login-sso-button"
                onClick={() => void handleHubLogin()}
                disabled={startingSso}
              >
                {startingSso ? (
                  <DotLoader size="sm" label={null} />
                ) : (
                  <img
                    src={logo.src}
                    alt=""
                    aria-hidden="true"
                    className={`auth-brand-mark${logo.className}`}
                  />
                )}
                {hubPhase === "completing"
                  ? "Signing in…"
                  : startingSso
                    ? "Opening aurral.org…"
                    : "Sign in with Aurral"}
              </button>
            )}
            {oidcEnabled && (
              <button
                type="button"
                className="btn btn-secondary btn--full login-sso-button"
                onClick={handleOidcLogin}
                disabled={startingSso}
              >
                {startingSso ? <DotLoader size="sm" label={null} /> : null}
                {startingSso ? "Opening SSO…" : "Sign in with SSO"}
              </button>
            )}
            {googleEnabled && (
              <button
                type="button"
                className="btn btn-secondary btn--full login-sso-button"
                onClick={handleGoogleLogin}
              >
                Sign in with Google
              </button>
            )}
            {localFormVisible && (
              <div className="login-divider">
                <span>or</span>
              </div>
            )}
          </div>
        )}

        {usingCode ? (
          <form className="login-form" onSubmit={handleCodeSubmit}>
            <div className="login-field">
              <label htmlFor="pairing-code" className="sr-only">
                Code
              </label>
              <input
                id="pairing-code"
                name="code"
                type="text"
                required
                autoComplete="one-time-code"
                autoCapitalize="characters"
                autoCorrect="off"
                spellCheck={false}
                className="login-input"
                placeholder="Code from Settings, Profile"
                value={code}
                onChange={(e) => setCode(e.target.value)}
                aria-invalid={error ? "true" : undefined}
                aria-describedby={error ? "login-error" : undefined}
              />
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
              {submitting ? "Signing in…" : "Sign in"}
            </button>
          </form>
        ) : localFormVisible ? (
          <form className="login-form" onSubmit={handleSubmit}>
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
                  onChange={(e) => setUsername(e.target.value)}
                  aria-invalid={error ? "true" : undefined}
                  aria-describedby={error ? "login-error" : undefined}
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
                  onChange={(e) => setPassword(e.target.value)}
                  aria-invalid={error ? "true" : undefined}
                  aria-describedby={error ? "login-error" : undefined}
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
              {submitting ? "Signing in…" : "Sign in"}
            </button>
          </form>
        ) : (
          <>
            {error && (
              <p id="login-error" className="login-error" role="alert">
                {error}
              </p>
            )}
            {passwordSignIn && (
              <button
                type="button"
                className="login-local-toggle"
                onClick={() => setShowLocalForm(true)}
              >
                Sign in with a local account instead
              </button>
            )}
          </>
        )}

        {HOSTED && (
          <div className="hosted-actions login-hosted">
            <div className="login-divider">
              <span>or</span>
            </div>
            <button
              type="button"
              className="btn btn-secondary btn--full login-submit"
              onClick={() => {
                setError("");
                setUsingCode(!usingCode);
              }}
            >
              {usingCode ? "Use a password" : "Use a code from Settings"}
            </button>
            <button
              type="button"
              className="login-local-toggle"
              onClick={
                onThisComputer ? () => window.location.assign("/connect") : forgetActiveServer
              }
            >
              Use another server
            </button>
          </div>
        )}
      </div>
    </main>
  );
};

export default Login;
