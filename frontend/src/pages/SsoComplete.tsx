import "./AuthPages.css";
import { useEffect, useState } from "react";
import { Link, useNavigate } from "react-router";
import { useAuth } from "../contexts/AuthContext";
import { setStoredAuth } from "../utils/api/core.ts";
import { invalidateBootstrapCache } from "../utils/appHealth.ts";
import { parseResponse } from "hono/client";
import { authClient } from "../utils/api/clients/auth.ts";
import { useDocumentTitle } from "../hooks/useDocumentTitle";
import { useSiteLogo } from "../hooks/useSiteLogo";
import { DotLoader } from "../components/DotLoader";
import { consumeShareImport } from "../utils/shareLink.ts";
import { readApiError } from "../utils/api/errors.ts";

const readHashParams = () => {
  const hash = String(window.location.hash || "").replace(/^#/, "");
  return new URLSearchParams(hash);
};

let consumedSsoParams: { code: string | null; error: string | null; provider: string } | null =
  null;

const consumeSsoParams = () => {
  if (consumedSsoParams) return consumedSsoParams;
  const params = readHashParams();
  const code = params.get("code");
  const error = params.get("error");
  const provider = params.get("provider") || "oidc";
  consumedSsoParams = { code, error, provider };
  if (code || error) {
    window.history.replaceState(null, "", `${window.location.pathname}${window.location.search}`);
  }
  return consumedSsoParams;
};

const exchangeSsoCode = (provider: string, code: string) => {
  if (provider === "google") {
    return parseResponse(authClient.google.exchange.$post({ json: { code } }));
  }
  if (provider === "hub") {
    return parseResponse(authClient.hub.exchange.$post({ json: { code } }));
  }
  return parseResponse(authClient.oidc.exchange.$post({ json: { code } }));
};

const SsoComplete = () => {
  useDocumentTitle("Signing in");
  const logo = useSiteLogo();
  const navigate = useNavigate();
  const { refreshAuth } = useAuth();
  const [ssoParams] = useState(consumeSsoParams);
  const [error, setError] = useState(
    () => ssoParams.error || (!ssoParams.code ? "Missing SSO session" : ""),
  );

  useEffect(() => {
    let cancelled = false;
    const { code, error: hashError, provider } = ssoParams;
    if (hashError || !code) return undefined;

    const exchange = exchangeSsoCode(provider, code);

    exchange
      .then((result) => {
        if ("linked" in result && result.linked) {
          if (!cancelled) {
            navigate(`/?settings=profile&connected=${provider}`, { replace: true });
          }
          return null;
        }
        if (!("token" in result) || !result.token) throw new Error("Missing SSO session token");
        setStoredAuth({ token: result.token });
        invalidateBootstrapCache();
        return refreshAuth();
      })
      .then((refreshed) => {
        if (cancelled || refreshed === null) return;
        if (refreshed) {
          navigate(consumeShareImport() || "/", { replace: true });
        } else {
          setError("Signed in, but could not load your account. Try again.");
        }
      })
      .catch((err) => {
        if (!cancelled) {
          setError(readApiError(err).error || "Failed to complete sign-in");
        }
      });

    return () => {
      cancelled = true;
    };
  }, [navigate, refreshAuth, ssoParams]);

  if (error) {
    return (
      <main className="login-page sso-complete-page">
        <div className="login-card">
          <div className="login-header">
            <img src={logo.src} alt="Aurral" className={`login-logo${logo.className}`} />
            <h1 className="login-title">Sign-in failed</h1>
            <p className="login-subtitle login-subtitle--error" role="alert">
              {error}
            </p>
          </div>
          <p className="sso-complete-error">
            <Link to="/">Back to sign in</Link>
          </p>
        </div>
      </main>
    );
  }

  return (
    <main className="login-page sso-complete-page">
      <div className="login-card sso-complete-card">
        <div className="login-header">
          <img src={logo.src} alt="Aurral" className={`login-logo${logo.className}`} />
          <h1 className="login-title">Signing you in</h1>
          <p className="login-subtitle" role="status" aria-live="polite">
            Signing in…
          </p>
        </div>
        <DotLoader size="sm" label="Completing sign-in" className="sso-complete-loader" />
      </div>
    </main>
  );
};

export default SsoComplete;
