import "./AuthPages.css";
import { lazy, Suspense, useCallback, useEffect, useRef, useState } from "react";
import { parseResponse } from "hono/client";
import { useNavigate } from "react-router";
import { onboardingClient, onboardingRestoreClient } from "../utils/api/clients/onboarding.ts";
import { setStoredAuth } from "../utils/api/core.ts";
import { invalidateBootstrapCache } from "../utils/appHealth.ts";
import { useAuth } from "../contexts/AuthContext";
import { useAurralAccount } from "../contexts/AurralAccountContext";
import { OnboardingAccount } from "./OnboardingAccount";
import {
  approveConnectLink,
  approveConnectLinkErrorMessage,
  type ConnectSession,
} from "../hosted/connectAuth.ts";
import { useDocumentTitle } from "../hooks/useDocumentTitle";
import { useSiteLogo } from "../hooks/useSiteLogo";
import {
  OnboardingStep,
  OnboardingStepHeader,
  OnboardingHint,
  ONBOARDING_STEP_COUNT,
  STEPS,
} from "./onboardingUtils.tsx";
import DownloadFolderField from "../components/DownloadFolderField";
import { DotLoader } from "../components/DotLoader";
import { getApiErrorMessage } from "../utils/api/errors.ts";
import { desktop, onThisComputer } from "../utils/desktop.ts";
import { forgetActiveServer } from "../utils/server.ts";

import { ArrowLeft } from "../components/icons";

const ConnectRestoreDialog = lazy(() => import("../components/ConnectRestoreDialog"));

type HubLinkState =
  | { state: "none"; origin: string | null }
  | { state: "pending"; code: string; expiresAt: number; origin: string }
  | { state: "linked"; handle: string; origin: string };

const HUB_POLL_MS = 2500;

const clockTime = (time: number) =>
  new Date(time).toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });

function OnboardingLocalAccountFields({
  authUser,
  authPassword,
  authPasswordConfirm,
  passwordTooShort,
  passwordMismatch,
  onAuthUserChange,
  onAuthPasswordChange,
  onAuthPasswordConfirmChange,
}: {
  authUser: string;
  authPassword: string;
  authPasswordConfirm: string;
  passwordTooShort: boolean;
  passwordMismatch: boolean;
  onAuthUserChange: (value: string) => void;
  onAuthPasswordChange: (value: string) => void;
  onAuthPasswordConfirmChange: (value: string) => void;
}) {
  return (
    <>
      <div className="onboarding-field">
        <label htmlFor="onboarding-username">Username</label>
        <input
          className="artist-input"
          id="onboarding-username"
          type="text"
          autoComplete="off"
          placeholder="Username"
          value={authUser}
          onChange={(e) => onAuthUserChange(e.target.value)}
        />
      </div>
      <div className="onboarding-field">
        <label htmlFor="onboarding-password">Password</label>
        <input
          className="artist-input"
          id="onboarding-password"
          type="password"
          autoComplete="new-password"
          placeholder="Password"
          value={authPassword}
          onChange={(e) => onAuthPasswordChange(e.target.value)}
          aria-invalid={passwordTooShort ? "true" : undefined}
        />
        {passwordTooShort ? (
          <p className="onboarding-field__error" role="alert">
            Password must be at least 8 characters.
          </p>
        ) : null}
      </div>
      <div className="onboarding-field">
        <label htmlFor="onboarding-password-confirm">Confirm password</label>
        <input
          className="artist-input"
          id="onboarding-password-confirm"
          type="password"
          autoComplete="new-password"
          placeholder="Confirm password"
          value={authPasswordConfirm}
          onChange={(e) => onAuthPasswordConfirmChange(e.target.value)}
          aria-invalid={passwordMismatch ? "true" : undefined}
        />
        {passwordMismatch ? (
          <p className="onboarding-field__error" role="alert">
            Passwords do not match.
          </p>
        ) : null}
      </div>
      {onThisComputer && (
        <OnboardingHint>
          Your phone and Subsonic apps sign in with this when they connect.
        </OnboardingHint>
      )}
    </>
  );
}

function OnboardingHubFields({
  hubLink,
  authUser,
  onAuthUserChange,
  onCancelHubLink,
}: {
  hubLink: Exclude<HubLinkState, { state: "none" }>;
  authUser: string;
  onAuthUserChange: (value: string) => void;
  onCancelHubLink: () => void;
}) {
  const hubHost = new URL(hubLink.origin).host;
  return (
    <div className="onboarding-fields">
      {hubLink.state === "pending" ? (
        <div className="onboarding-hub-code-panel">
          <p className="onboarding-hub-option__hint">
            {hubHost} opens in a new tab with this code filled in.
          </p>
          <p className="onboarding-hub-code">{hubLink.code}</p>
          <a
            className="btn btn-secondary btn--full"
            href={`${hubLink.origin}/link?code=${hubLink.code}`}
            target="_blank"
            rel="noreferrer"
          >
            Open {hubHost}
          </a>
          <p className="onboarding-hub-option__hint">
            Waiting for {hubHost}. Expires at {clockTime(hubLink.expiresAt)}.
          </p>
        </div>
      ) : (
        <>
          <div className="onboarding-hub-linked">
            <span className="onboarding-hub-linked__avatar" aria-hidden="true">
              {hubLink.handle.slice(0, 1).toUpperCase()}
            </span>
            <div className="onboarding-hub-linked__meta">
              <span className="onboarding-hub-linked__handle">@{hubLink.handle}</span>
              <span className="onboarding-hub-linked__origin">Aurral account</span>
            </div>
            <span className="onboarding-hub-linked__status">Linked</span>
          </div>
          <div className="onboarding-field">
            <label htmlFor="onboarding-username">Username on this server</label>
            <input
              className="artist-input"
              id="onboarding-username"
              type="text"
              autoComplete="off"
              placeholder="Username"
              value={authUser}
              onChange={(e) => onAuthUserChange(e.target.value)}
            />
          </div>
        </>
      )}
      <button type="button" className="login-local-toggle" onClick={onCancelHubLink}>
        Use a local account instead
      </button>
    </div>
  );
}

function OnboardingMusicStep({
  downloadFolderPath,
  onDownloadFolderPathChange,
}: {
  downloadFolderPath: string;
  onDownloadFolderPathChange: (value: string) => void;
}) {
  return (
    <OnboardingStep>
      <OnboardingStepHeader title="Where should Aurral save your music?" />
      <div className="onboarding-field">
        <label htmlFor="onboarding-download-folder">Library folder</label>
        <DownloadFolderField
          id="onboarding-download-folder"
          value={downloadFolderPath}
          suggestFolder={!onThisComputer}
          onChange={onDownloadFolderPathChange}
          helperText="Choose a folder for new downloads. You can add music you already own later."
        />
      </div>
    </OnboardingStep>
  );
}

function useOnboardingHubLink({
  setAuthUser,
  setStep,
  setDownloadFolderPath,
  setError,
}: {
  setAuthUser: React.Dispatch<React.SetStateAction<string>>;
  setStep: React.Dispatch<React.SetStateAction<number>>;
  setDownloadFolderPath: React.Dispatch<React.SetStateAction<string>>;
  setError: React.Dispatch<React.SetStateAction<string>>;
}) {
  const { hydrateSession } = useAurralAccount();
  const [hubLink, setHubLink] = useState<HubLinkState>({ state: "none", origin: null });
  const [cancellingHub, setCancellingHub] = useState(false);
  const restoredPendingRef = useRef(false);

  const advanceDesktopHubOnboarding = useCallback(
    (handle: string) => {
      setAuthUser((prev) => (!prev.trim() || prev === "admin" ? handle : prev));
      setStep((currentStepIndex) => (currentStepIndex === 0 ? 1 : currentStepIndex));
      if (desktop) {
        void desktop
          .invoke("app:info")
          .then(({ libraryDir }) => setDownloadFolderPath((cur) => cur || libraryDir));
      }
    },
    [setAuthUser, setDownloadFolderPath, setStep],
  );

  useEffect(() => {
    let active = true;
    void parseResponse(onboardingClient["hub-link"].$get())
      .then((current) => {
        if (!active) return;
        if (!desktop || !onThisComputer || current.state === "none") {
          setHubLink({ state: "none", origin: current.origin });
          return;
        }
        if (current.state === "pending") {
          restoredPendingRef.current = true;
          setHubLink(current);
          return;
        }
        setHubLink(current);
        advanceDesktopHubOnboarding(current.handle);
      })
      .catch(() => {
        if (active) setHubLink({ state: "none", origin: "" });
      });
    return () => {
      active = false;
    };
  }, [advanceDesktopHubOnboarding]);

  const hubPending = hubLink.state === "pending";

  useEffect(() => {
    if (!hubPending) return undefined;
    let active = true;
    const poll = async () => {
      try {
        const next = await parseResponse(onboardingClient["hub-link"].$get());
        if (!active) return;
        setHubLink(next);
        if (next.state === "linked") {
          if (restoredPendingRef.current) {
            restoredPendingRef.current = false;
            advanceDesktopHubOnboarding(next.handle);
          } else {
            setAuthUser((prev) => (!prev.trim() || prev === "admin" ? next.handle : prev));
          }
        } else if (next.state === "none") {
          restoredPendingRef.current = false;
        }
      } catch {
        // Keep polling until approved or cancelled.
      }
    };
    const timer = window.setInterval(() => void poll(), HUB_POLL_MS);
    return () => {
      active = false;
      window.clearInterval(timer);
    };
  }, [advanceDesktopHubOnboarding, hubPending, setAuthUser]);

  const handleSignIn = async (signed: ConnectSession) => {
    restoredPendingRef.current = false;
    setError("");
    const next = await parseResponse(onboardingClient["hub-link"].$post()).catch(() => {
      throw new Error("Couldn't connect to Aurral. Try again.");
    });
    const approved = await approveConnectLink(signed.token, next.code, hubLink.origin);
    await hydrateSession(hubLink.origin);
    if (!approved.ok) {
      await onboardingClient["hub-link"].$delete().catch(() => null);
      throw new Error(approveConnectLinkErrorMessage(approved.reason));
    }
    const refreshed = await parseResponse(onboardingClient["hub-link"].$get()).catch(() => {
      throw new Error("Couldn't check the link to your Aurral account. Try again.");
    });
    if (refreshed.state === "none") throw new Error("Your sign-in expired. Try again.");
    setHubLink(refreshed);
    if (refreshed.state === "linked") setAuthUser(refreshed.handle);
  };

  const handleCancelHubLink = async () => {
    if (cancellingHub) return;
    restoredPendingRef.current = false;
    setCancellingHub(true);
    setHubLink({ state: "none", origin: hubLink.origin });
    setError("");
    await onboardingClient["hub-link"].$delete().catch(() => null);
    setCancellingHub(false);
  };

  return { hubLink, cancellingHub, handleSignIn, handleCancelHubLink };
}

function computeOnboardingAdminValidation({
  hubState,
  cancellingHub,
  authUser,
  authPassword,
  authPasswordConfirm,
}: {
  hubState: HubLinkState["state"];
  cancellingHub: boolean;
  authUser: string;
  authPassword: string;
  authPasswordConfirm: string;
}) {
  const usingHub = hubState === "linked";
  const hubPending = hubState === "pending";
  const passwordTooShort = authPassword.length > 0 && authPassword.length < 8;
  const passwordMismatch = authPasswordConfirm.length > 0 && authPassword !== authPasswordConfirm;
  const localComplete =
    Boolean(authUser.trim()) &&
    Boolean(authPassword) &&
    !passwordTooShort &&
    authPassword === authPasswordConfirm;
  const adminComplete =
    !cancellingHub && (usingHub ? Boolean(authUser.trim()) : !hubPending && localComplete);
  return { usingHub, passwordTooShort, passwordMismatch, adminComplete };
}

function OnboardingProgressHeader({ step, onBack }: { onBack?: () => void; step: number }) {
  return (
    <div className="onboarding-progress">
      {onBack ? (
        <button type="button" className="btn btn-ghost account-back" onClick={onBack}>
          <ArrowLeft className="artist-icon-sm" />
          Back
        </button>
      ) : (
        <div className="onboarding-progress__dots" aria-hidden="true">
          {Array.from({ length: ONBOARDING_STEP_COUNT }, (_, i) => (
            <div
              key={i}
              className={`onboarding-progress__dot${i <= step ? " is-complete" : ""}${i === step ? " is-current" : ""}`}
            />
          ))}
        </div>
      )}
      <span className="onboarding-progress__count">
        Step {step + 1} of {ONBOARDING_STEP_COUNT}
      </span>
    </div>
  );
}

function OnboardingRestore() {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button type="button" className="login-local-toggle" onClick={() => setOpen(true)}>
        Restore a Connect backup
      </button>
      {open && (
        <Suspense fallback={null}>
          <ConnectRestoreDialog client={onboardingRestoreClient} onClose={() => setOpen(false)} />
        </Suspense>
      )}
    </>
  );
}

function onboardingView(
  step: number,
  hubState: HubLinkState["state"],
  localOnly: boolean,
  adminComplete: boolean,
  submitting: boolean,
) {
  const account = STEPS[step] === "admin";
  const local = account && localOnly && hubState === "none";
  return {
    account,
    local,
    showSignIn: account && !local,
    showRestore: account && hubState === "none",
    showBack: !account || local || onThisComputer,
    showFooter: !account || local || hubState === "linked",
    disabled: submitting || (account && !adminComplete),
  };
}

function Onboarding() {
  useDocumentTitle("Setup");
  const logo = useSiteLogo();
  const [step, setStep] = useState(0);
  const [localOnly, setLocalOnly] = useState(onThisComputer);
  const [authUser, setAuthUser] = useState("admin");
  const [authPassword, setAuthPassword] = useState("");
  const [authPasswordConfirm, setAuthPasswordConfirm] = useState("");
  const [downloadFolderPath, setDownloadFolderPath] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState("");
  const { refreshAuth } = useAuth();
  const navigate = useNavigate();

  const { hubLink, cancellingHub, handleSignIn, handleCancelHubLink } = useOnboardingHubLink({
    setAuthUser,
    setStep,
    setDownloadFolderPath,
    setError,
  });

  const { usingHub, passwordTooShort, passwordMismatch, adminComplete } =
    computeOnboardingAdminValidation({
      hubState: hubLink.state,
      cancellingHub,
      authUser,
      authPassword,
      authPasswordConfirm,
    });

  const handleNext = () => {
    setError("");
    if (desktop && onThisComputer && !downloadFolderPath) {
      void desktop
        .invoke("app:info")
        .then(({ libraryDir }) => setDownloadFolderPath((current) => current || libraryDir));
    }
    if (step < STEPS.length - 1) setStep(step + 1);
  };

  const handleBack = () => {
    setError("");
    if (step > 0) return setStep(step - 1);
    if (localOnly && !onThisComputer) return setLocalOnly(false);
    if (desktop && onThisComputer) void desktop.invoke("server:stop").then(forgetActiveServer);
  };

  const handleFinish = async () => {
    if (!adminComplete) {
      setStep(0);
      setError("Sign in with Aurral or enter a local username and password first.");
      return;
    }
    setSubmitting(true);
    setError("");
    try {
      const { token } = await parseResponse(
        onboardingClient.complete.$post({
          json: {
            authUser: authUser.trim() || "admin",
            authPassword: usingHub ? undefined : authPassword || undefined,
            useHubAccount: usingHub,
            downloadFolderPath: downloadFolderPath.trim() || undefined,
          },
        }),
      );
      if (token) setStoredAuth({ token });
      invalidateBootstrapCache();
      navigate("/welcome", { replace: true });
      if (!(await refreshAuth())) window.location.reload();
    } catch (e) {
      setError(getApiErrorMessage(e, "Failed to save"));
      setSubmitting(false);
    }
  };

  const view = onboardingView(step, hubLink.state, localOnly, adminComplete, submitting);

  return (
    <div className="onboarding-page">
      <div className="onboarding-card-shell" aria-busy={submitting}>
        <OnboardingProgressHeader step={step} onBack={view.showBack ? handleBack : undefined} />
        {view.local && (
          <OnboardingStep>
            <OnboardingStepHeader title="Create a local account" />
            <div className="onboarding-fields">
              <OnboardingLocalAccountFields
                authUser={authUser}
                authPassword={authPassword}
                authPasswordConfirm={authPasswordConfirm}
                passwordTooShort={passwordTooShort}
                passwordMismatch={passwordMismatch}
                onAuthUserChange={setAuthUser}
                onAuthPasswordChange={setAuthPassword}
                onAuthPasswordConfirmChange={setAuthPasswordConfirm}
              />
            </div>
          </OnboardingStep>
        )}

        {view.showSignIn && (
          <OnboardingStep>
            <img
              src={logo.src}
              alt="Aurral"
              className={`onboarding-logo-anchor onboarding-logo-anchor--hero${logo.className}`}
            />
            <OnboardingStepHeader
              title="Welcome to Aurral"
              titleClassName="onboarding-title--hero"
            />
            {hubLink.state === "none" ? (
              <OnboardingAccount
                origin={hubLink.origin}
                onSignIn={handleSignIn}
                onLocal={() => {
                  setError("");
                  setLocalOnly(true);
                }}
              />
            ) : (
              <OnboardingHubFields
                hubLink={hubLink}
                authUser={authUser}
                onAuthUserChange={setAuthUser}
                onCancelHubLink={() => {
                  setLocalOnly(true);
                  void handleCancelHubLink();
                }}
              />
            )}
          </OnboardingStep>
        )}

        {!view.account && (
          <OnboardingMusicStep
            downloadFolderPath={downloadFolderPath}
            onDownloadFolderPathChange={setDownloadFolderPath}
          />
        )}

        {view.showRestore && <OnboardingRestore />}

        {error && (
          <p className="onboarding-error" role="alert">
            {error}
          </p>
        )}
        {view.showFooter && (
          <button
            type="button"
            className="btn btn-primary onboarding-next"
            disabled={view.disabled}
            onClick={view.account ? handleNext : handleFinish}
            aria-busy={submitting}
          >
            {submitting ? (
              <>
                <DotLoader size="sm" label={null} />
                Saving…
              </>
            ) : (
              "Continue"
            )}
          </button>
        )}
      </div>
    </div>
  );
}

export default Onboarding;
