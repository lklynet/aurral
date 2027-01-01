import "./AuthPages.css";
import { parseResponse } from "hono/client";
import { useState } from "react";
import { DotLoader } from "../components/DotLoader";
import { useDocumentTitle } from "../hooks/useDocumentTitle";
import { useSiteLogo } from "../hooks/useSiteLogo";
import { authClient } from "../utils/api/clients/auth.ts";
import { asApiError, clearAuthStorage, setStoredAuth } from "../utils/api/core.ts";
import { serverUrl } from "../utils/server.ts";

const readCode = () => {
  const code = window.location.hash.slice(1);
  window.history.replaceState(null, "", window.location.pathname);
  return code;
};
// Once, because this takes the code out of the address.
const code = readCode();

const failure = (error: unknown) => {
  const status = asApiError(error)?.response?.status;
  if (status === 401) {
    return "This code has expired or was already used. Get a new one in Settings > Profile > Devices.";
  }
  if (status === 429) return "Too many attempts. Wait a few minutes, then try again.";
  return "Couldn't sign in. Try again.";
};

export default function PairPage() {
  useDocumentTitle("Sign in");
  const logo = useSiteLogo();
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  const signIn = async () => {
    setBusy(true);
    try {
      const { token } = await parseResponse(authClient.pair.$post({ json: { code } }));
      // Someone else may have used Aurral here before.
      clearAuthStorage();
      setStoredAuth({ token });
      window.location.replace(serverUrl("/"));
    } catch (reason) {
      setError(failure(reason));
      setBusy(false);
    }
  };

  return (
    <main className="login-page">
      <div className="login-card">
        <div className="login-header">
          <img src={logo.src} alt="Aurral" className={`login-logo${logo.className}`} />
          <h1 className="login-title">Sign in on this device?</h1>
          <p className="hosted-address">{window.location.host}</p>
        </div>
        {error ? (
          <p className="login-error" role="alert">
            {error}
          </p>
        ) : null}
        <div className="hosted-actions">
          <button
            type="button"
            className="btn btn-primary btn--full login-submit"
            onClick={() => void signIn()}
            disabled={busy}
          >
            {busy ? <DotLoader size="sm" label={null} /> : null}
            Sign in
          </button>
          <button
            type="button"
            className="btn btn-secondary btn--full login-submit"
            onClick={() => window.location.replace(serverUrl("/"))}
          >
            Cancel
          </button>
        </div>
      </div>
    </main>
  );
}
